//! HTTP routes: vaults, devices, blobs, listings, and history.

use axum::body::Body;
use axum::extract::{DefaultBodyLimit, FromRequestParts, Path, Query, State};
use axum::http::{StatusCode, header, request::Parts};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post, put};
use axum::{Json, Router};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use futures_util::TryStreamExt;
use object_store::ObjectStoreExt;
use serde::Deserialize;
use serde_json::json;
use tokio_util::io::ReaderStream;

use crate::config::{ENROLMENT_TTL_MS, format_size};
use crate::db::{code_hash, human_code, now_ms, random_id, random_token, sha256, valid_blob_id};
use crate::protocol::{
    ApiErrorBody, CreateEnrolment, CreateShare, CreateVaultRequest, DeviceInfo, Enrolment, JoinRequest, Joined, Listing, RenameDevice, Share, UpdateShare,
    VaultInfo, VersionEntry,
};
use crate::{AppState, Event, blobs, sync, ws};

/** The release version the image was built for, or Cargo.toml's for local builds. */
pub const VERSION: &str = match option_env!("REDSYNC_VERSION") {
    Some(version) if !version.is_empty() => version,
    _ => env!("CARGO_PKG_VERSION"),
};

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/", get(health))
        .route("/health", get(health))
        .route("/v1/vaults", post(create_vault))
        .route("/v1/vaults/{vault}", get(get_vault_info))
        .route("/v1/vaults/{vault}/enrolments", post(create_enrolment))
        .route("/v1/vaults/{vault}/devices", get(list_devices).post(join_vault))
        .route("/v1/vaults/{vault}/devices/{device}", patch(rename_device).delete(revoke_device))
        .route("/v1/vaults/{vault}/shares", get(list_shares).post(create_share))
        .route("/v1/vaults/{vault}/shares/{share}", patch(update_share).delete(delete_share))
        .route("/v1/vaults/{vault}/members", post(add_member))
        .route(
            "/v1/vaults/{vault}/blobs/{blob}",
            put(put_blob).get(get_blob).layer(DefaultBodyLimit::disable()),
        )
        .route("/v1/vaults/{vault}/files", get(list_files))
        .route("/v1/vaults/{vault}/versions", get(file_versions))
        .route("/v1/ws", get(ws::upgrade))
        .layer(axum::middleware::from_fn(log_request))
        .with_state(state)
}

/** One line per request: method, path (never the query or headers, which may hold tokens), status, time taken. */
async fn log_request(request: axum::extract::Request, next: axum::middleware::Next) -> Response {
    let (method, path) = (request.method().clone(), request.uri().path().to_owned());
    let started = std::time::Instant::now();
    let response = next.run(request).await;
    let status = response.status();
    let duration_ms = started.elapsed().as_micros() as f64 / 1000.0;
    if path == "/health" {
        tracing::debug!(%method, path, status = status.as_u16(), duration_ms, "Handled request");
    } else if status.is_server_error() {
        tracing::error!(%method, path, status = status.as_u16(), duration_ms, "Handled request");
    } else if status.is_client_error() {
        tracing::warn!(%method, path, status = status.as_u16(), duration_ms, "Handled request");
    } else {
        tracing::info!(%method, path, status = status.as_u16(), duration_ms, "Handled request");
    }
    response
}

#[derive(Debug)]
pub enum ApiError {
    BadRequest(&'static str),
    Unauthorized,
    Forbidden(&'static str),
    /// Devices of the vault must be updated first; the message names them.
    Outdated(String),
    InvalidCode,
    NotFound,
    TooLarge,
    QuotaExceeded,
    Internal(anyhow::Error),
}

impl<E: Into<anyhow::Error>> From<E> for ApiError {
    fn from(error: E) -> Self {
        Self::Internal(error.into())
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let (status, error, message) = match self {
            Self::BadRequest(message) => (StatusCode::BAD_REQUEST, "badRequest", message),
            Self::Unauthorized => (StatusCode::UNAUTHORIZED, "unauthorized", "The device token is not valid."),
            Self::Forbidden(message) => (StatusCode::FORBIDDEN, "forbidden", message),
            Self::Outdated(message) => {
                return (StatusCode::CONFLICT, Json(ApiErrorBody { error: "outdated".into(), message })).into_response();
            }
            Self::InvalidCode => (StatusCode::FORBIDDEN, "invalidCode", "The code is not valid or has expired."),
            Self::NotFound => (StatusCode::NOT_FOUND, "notFound", "Not found."),
            Self::TooLarge => (StatusCode::PAYLOAD_TOO_LARGE, "tooLarge", "The file is larger than the server allows."),
            Self::QuotaExceeded => (StatusCode::INSUFFICIENT_STORAGE, "quotaExceeded", "Storage on the server is full."),
            Self::Internal(error) => {
                tracing::error!("request failed: {error:#}");
                (StatusCode::INTERNAL_SERVER_ERROR, "internal", "The server failed; see its log.")
            }
        };
        (status, Json(ApiErrorBody { error: error.into(), message: message.into() })).into_response()
    }
}

pub type ApiResult<T> = Result<T, ApiError>;

/// The device behind the request's bearer token.
#[derive(Clone, Debug)]
pub struct Auth {
    pub device_id: String,
    pub vault_id: String,
    /// "full", "member", or "limited" (docs/shared-folders.md).
    pub role: String,
}

impl Auth {
    fn check(&self, vault_id: &str) -> ApiResult<()> {
        if self.vault_id == vault_id { Ok(()) } else { Err(ApiError::NotFound) }
    }

    /// Setup links and other devices: not for a device that joined with a share link.
    fn manages(&self) -> ApiResult<()> {
        if self.role == "limited" { Err(ApiError::Forbidden("This device may only synchronise.")) } else { Ok(()) }
    }

    /// Shared folders: only a device of the vault itself, not one standing in for it in a shared folder.
    fn full(&self) -> ApiResult<()> {
        if self.role == "full" { Ok(()) } else { Err(ApiError::Forbidden("Only a device of the vault itself can do this.")) }
    }
}

/// A device (d, its vault v, the vault's owner u) that may connect: not revoked, its owner and vault not removed,
/// and for a member, the device it stands in for not revoked either.
const ACTIVE: &str = "d.revoked = 0 AND u.removed_at IS NULL AND v.removed_at IS NULL
    AND (d.parent_device_id IS NULL OR EXISTS(SELECT 1 FROM devices p WHERE p.id = d.parent_device_id AND p.revoked = 0))";

/// Whether a connected device may stay connected; checked by the WebSocket every 30 s.
pub fn device_active(connection: &Connection, device_id: &str) -> rusqlite::Result<bool> {
    connection.query_row(
        &format!(
            "SELECT EXISTS(SELECT 1 FROM devices d JOIN vaults v ON v.id = d.vault_id JOIN users u ON u.id = v.user_id
             WHERE d.id = ?1 AND {ACTIVE})"
        ),
        [device_id],
        |r| r.get(0),
    )
}

impl FromRequestParts<AppState> for Auth {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> ApiResult<Self> {
        let token = parts
            .headers
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.strip_prefix("Bearer "))
            .ok_or(ApiError::Unauthorized)?;
        authenticate(state, token).await?.ok_or(ApiError::Unauthorized)
    }
}

/// A device that is not revoked and whose owner is not removed.
pub async fn authenticate(state: &AppState, token: &str) -> anyhow::Result<Option<Auth>> {
    let token_hash = sha256(token.as_bytes());
    state
        .db
        .call(move |c| {
            c.query_row(
                &format!(
                    "SELECT d.id, d.vault_id, d.role FROM devices d
                     JOIN vaults v ON v.id = d.vault_id JOIN users u ON u.id = v.user_id
                     WHERE d.token_hash = ?1 AND {ACTIVE}"
                ),
                [token_hash],
                |r| Ok(Auth { device_id: r.get(0)?, vault_id: r.get(1)?, role: r.get(2)? }),
            )
            .optional()
        })
        .await
        .map_err(Into::into)
}

async fn health() -> Json<serde_json::Value> {
    Json(json!({ "status": "ok", "version": VERSION }))
}

fn check_name(name: &str) -> ApiResult<()> {
    let length = name.trim().chars().count();
    if (1..=100).contains(&length) { Ok(()) } else { Err(ApiError::BadRequest("Names must have 1 to 100 characters.")) }
}

pub fn vault_info(connection: &Connection, vault_id: &str) -> rusqlite::Result<VaultInfo> {
    connection.query_row(
        "SELECT v.id, v.name, v.epoch, v.encrypted, v.kdf_salt, v.key_check, u.quota_bytes,
           (SELECT COALESCE(SUM(b.size), 0) FROM blobs b JOIN vaults o ON o.id = b.vault_id WHERE o.user_id = v.user_id)
         FROM vaults v JOIN users u ON u.id = v.user_id WHERE v.id = ?1",
        [vault_id],
        |r| {
            Ok(VaultInfo {
                id: r.get(0)?,
                name: r.get(1)?,
                epoch: r.get(2)?,
                encrypted: r.get(3)?,
                kdf_salt: r.get(4)?,
                key_check: r.get(5)?,
                quota_bytes: r.get(6)?,
                used_bytes: r.get(7)?,
            })
        },
    )
}

fn add_device(tx: &Transaction, vault_id: &str, name: &str, role: &str, parent_device: Option<&str>) -> rusqlite::Result<Joined> {
    let device_id = random_id();
    let token = random_token();
    tx.execute(
        "INSERT INTO devices(id, vault_id, name, token_hash, created_at, role, parent_device_id) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![device_id, vault_id, name.trim(), sha256(token.as_bytes()), now_ms(), role, parent_device],
    )?;
    Ok(Joined { vault: vault_info(tx, vault_id)?, device_id, token, sealed: None })
}

async fn create_vault(State(state): State<AppState>, Json(request): Json<CreateVaultRequest>) -> ApiResult<Json<Joined>> {
    check_name(&request.name)?;
    check_name(&request.device_name)?;
    let key_material = [&request.kdf_salt, &request.key_check];
    if request.encrypted && key_material.iter().any(|value| value.is_none()) {
        return Err(ApiError::BadRequest("An encrypted vault needs kdfSalt and keyCheck."));
    }
    if key_material.iter().any(|value| value.as_ref().is_some_and(|v| v.len() > 1024)) {
        return Err(ApiError::BadRequest("kdfSalt and keyCheck must be shorter than 1024 characters."));
    }
    let invite_hash = code_hash(&request.invite);
    let joined = state
        .db
        .call(move |c| -> ApiResult<Joined> {
            let tx = c.transaction()?;
            let now = now_ms();
            let user_id: String = tx
                .query_row(
                    "SELECT i.user_id FROM invites i JOIN users u ON u.id = i.user_id
                     WHERE i.code_hash = ?1 AND i.used = 0 AND i.expires_at > ?2 AND u.removed_at IS NULL",
                    params![invite_hash, now],
                    |r| r.get(0),
                )
                .optional()?
                .ok_or(ApiError::InvalidCode)?;
            tx.execute("UPDATE invites SET used = 1 WHERE code_hash = ?1", [&invite_hash])?;
            let vault_id = random_id();
            tx.execute(
                "INSERT INTO vaults(id, user_id, name, created_at, epoch, encrypted, kdf_salt, key_check)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    vault_id,
                    user_id,
                    request.name.trim(),
                    now,
                    random_id(),
                    request.encrypted,
                    request.kdf_salt,
                    request.key_check
                ],
            )?;
            let joined = add_device(&tx, &vault_id, &request.device_name, "full", None)?;
            tx.commit()?;
            Ok(joined)
        })
        .await?;
    Ok(Json(joined))
}

async fn get_vault_info(State(state): State<AppState>, auth: Auth, Path(vault): Path<String>) -> ApiResult<Json<VaultInfo>> {
    auth.check(&vault)?;
    Ok(Json(state.db.call(move |c| vault_info(c, &vault)).await?))
}

async fn create_enrolment(
    State(state): State<AppState>,
    auth: Auth,
    Path(vault): Path<String>,
    body: axum::body::Bytes,
) -> ApiResult<Json<Enrolment>> {
    auth.check(&vault)?;
    auth.manages()?;
    // An empty body is allowed: plug-in 0.1.0 sends none.
    let request: CreateEnrolment = if body.is_empty() {
        CreateEnrolment::default()
    } else {
        serde_json::from_slice(&body).map_err(|_| ApiError::BadRequest("The body is not a valid enrolment request."))?
    };
    let (sealed, limited) = (request.sealed, request.limited);
    if sealed.as_ref().is_some_and(|s| s.len() > 4096) {
        return Err(ApiError::BadRequest("sealed must be shorter than 4096 characters."));
    }
    let code = human_code();
    let expires_at = now_ms() + ENROLMENT_TTL_MS;
    let hash = code_hash(&code);
    state
        .db
        .call(move |c| {
            c.execute(
                "INSERT INTO enrolments(code_hash, vault_id, expires_at, sealed, limited) VALUES(?1, ?2, ?3, ?4, ?5)",
                params![hash, vault, expires_at, sealed, limited],
            )
        })
        .await?;
    Ok(Json(Enrolment { code, expires_at }))
}

async fn join_vault(State(state): State<AppState>, Path(vault): Path<String>, Json(request): Json<JoinRequest>) -> ApiResult<Json<Joined>> {
    check_name(&request.device_name)?;
    let hash = code_hash(&request.code);
    let joined = state
        .db
        .call(move |c| -> ApiResult<Joined> {
            let tx = c.transaction()?;
            let (sealed, limited): (Option<String>, bool) = tx
                .query_row(
                    "SELECT e.sealed, e.limited OR v.parent_id IS NOT NULL FROM enrolments e
                     JOIN vaults v ON v.id = e.vault_id JOIN users u ON u.id = v.user_id
                     WHERE e.code_hash = ?1 AND e.vault_id = ?2 AND e.used = 0 AND e.expires_at > ?3
                       AND u.removed_at IS NULL AND v.removed_at IS NULL",
                    params![hash, vault, now_ms()],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?
                .ok_or(ApiError::InvalidCode)?;
            // Handed over once: forgotten as soon as it is used.
            tx.execute("UPDATE enrolments SET used = 1, sealed = NULL WHERE code_hash = ?1", [&hash])?;
            // A device joining a shared folder with a link may only synchronise it.
            let mut joined = add_device(&tx, &vault, &request.device_name, if limited { "limited" } else { "full" }, None)?;
            joined.sealed = sealed;
            tx.commit()?;
            Ok(joined)
        })
        .await?;
    Ok(Json(joined))
}

async fn list_devices(State(state): State<AppState>, auth: Auth, Path(vault): Path<String>) -> ApiResult<Json<Vec<DeviceInfo>>> {
    auth.check(&vault)?;
    auth.manages()?;
    let devices = state
        .db
        .call(move |c| {
            // Devices report what they applied every 20 s, so younger changes are still on their way.
            let settled = now_ms() - 60_000;
            c.prepare(
                "SELECT id, name, created_at, last_seen,
                   (SELECT COUNT(*) FROM versions v WHERE v.vault_id = d.vault_id AND v.seq > d.cursor_seq AND v.device_id != d.id AND v.created_at < ?2),
                   role
                 FROM devices d WHERE vault_id = ?1 AND revoked = 0
                   AND (d.parent_device_id IS NULL OR EXISTS(SELECT 1 FROM devices p WHERE p.id = d.parent_device_id AND p.revoked = 0))
                 ORDER BY created_at",
            )?
            .query_map(params![&vault, settled], |r| {
                    let id: String = r.get(0)?;
                    Ok(DeviceInfo {
                        this_device: id == auth.device_id,
                        id,
                        name: r.get(1)?,
                        created_at: r.get(2)?,
                        last_seen: r.get(3)?,
                        behind: r.get(4)?,
                        role: r.get(5)?,
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()
        })
        .await?;
    Ok(Json(devices))
}

async fn rename_device(
    State(state): State<AppState>,
    auth: Auth,
    Path((vault, device)): Path<(String, String)>,
    Json(request): Json<RenameDevice>,
) -> ApiResult<Json<serde_json::Value>> {
    auth.check(&vault)?;
    if device != auth.device_id {
        auth.manages()?;
    }
    check_name(&request.name)?;
    let updated = state
        .db
        .call(move |c| {
            let updated = c.execute(
                "UPDATE devices SET name = ?1 WHERE id = ?2 AND vault_id = ?3 AND revoked = 0",
                params![request.name.trim(), device, vault],
            )?;
            // Its stand-ins in shared folders carry its name.
            c.execute("UPDATE devices SET name = ?1 WHERE parent_device_id = ?2", params![request.name.trim(), device])?;
            Ok::<_, rusqlite::Error>(updated)
        })
        .await?;
    if updated == 0 { Err(ApiError::NotFound) } else { Ok(Json(json!({ "renamed": true }))) }
}

async fn revoke_device(State(state): State<AppState>, auth: Auth, Path((vault, device)): Path<(String, String)>) -> ApiResult<Json<serde_json::Value>> {
    auth.check(&vault)?;
    if device != auth.device_id {
        auth.manages()?;
    }
    let device_id = device.clone();
    let vault_id = vault.clone();
    let (updated, members) = state
        .db
        .call(move |c| -> rusqlite::Result<(usize, Vec<(String, String)>)> {
            let updated = c.execute("UPDATE devices SET revoked = 1 WHERE id = ?1 AND vault_id = ?2 AND revoked = 0", params![device_id, vault_id])?;
            // Its stand-ins in shared folders go with it (authenticate refuses them); told here so they disconnect at once.
            let members = c
                .prepare("SELECT id, vault_id FROM devices WHERE parent_device_id = ?1 AND revoked = 0")?
                .query_map([&device_id], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok((updated, members))
        })
        .await?;
    if updated == 0 {
        return Err(ApiError::NotFound);
    }
    state.publish(&vault, Event::Revoked(device));
    for (member, share) in members {
        state.publish(&share, Event::Revoked(member));
    }
    Ok(Json(json!({ "revoked": true })))
}

// Shared folders (docs/shared-folders.md): a share is a vault whose parent_id is the vault it belongs to.

fn check_seal(seal: &str) -> ApiResult<()> {
    if seal.is_empty() || seal.len() > 8192 { Err(ApiError::BadRequest("seal must have 1 to 8192 characters.")) } else { Ok(()) }
}

async fn create_share(State(state): State<AppState>, auth: Auth, Path(vault): Path<String>, Json(request): Json<CreateShare>) -> ApiResult<Json<Joined>> {
    auth.check(&vault)?;
    auth.full()?;
    check_seal(&request.seal)?;
    let key_material = [&request.kdf_salt, &request.key_check];
    if request.encrypted && key_material.iter().any(|value| value.is_none()) {
        return Err(ApiError::BadRequest("An encrypted vault needs kdfSalt and keyCheck."));
    }
    if key_material.iter().any(|value| value.as_ref().is_some_and(|v| v.len() > 1024)) {
        return Err(ApiError::BadRequest("kdfSalt and keyCheck must be shorter than 1024 characters."));
    }
    let parent = vault.clone();
    let joined = state
        .db
        .call(move |c| -> ApiResult<Joined> {
            let tx = c.transaction()?;
            let (user_id, grandparent): (String, Option<String>) =
                tx.query_row("SELECT user_id, parent_id FROM vaults WHERE id = ?1", [&parent], |r| Ok((r.get(0)?, r.get(1)?)))?;
            if grandparent.is_some() {
                return Err(ApiError::BadRequest("A shared folder cannot hold another."));
            }
            // A device that does not know about shared folders would synchronise the folder through this vault as well.
            let outdated = tx
                .prepare("SELECT name FROM devices WHERE vault_id = ?1 AND revoked = 0 AND role = 'full' AND shares = 0 ORDER BY created_at")?
                .query_map([&parent], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            if !outdated.is_empty() {
                return Err(ApiError::Outdated(format!(
                    "Update Red Sync on {}, or disconnect {}, before sharing a folder.",
                    outdated.join(", "),
                    if outdated.len() == 1 { "it" } else { "them" }
                )));
            }
            let share_id = random_id();
            tx.execute(
                "INSERT INTO vaults(id, user_id, name, created_at, epoch, encrypted, kdf_salt, key_check, parent_id, seal)
                 VALUES(?1, ?2, 'Shared folder', ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![share_id, user_id, now_ms(), random_id(), request.encrypted, request.kdf_salt, request.key_check, parent, request.seal],
            )?;
            let name: String = tx.query_row("SELECT name FROM devices WHERE id = ?1", [&auth.device_id], |r| r.get(0))?;
            let joined = add_device(&tx, &share_id, &name, "member", Some(&auth.device_id))?;
            tx.commit()?;
            Ok(joined)
        })
        .await?;
    tracing::info!(vault, share = joined.vault.id, "shared folder created");
    state.publish(&vault, Event::SharesChanged);
    Ok(Json(joined))
}

async fn list_shares(State(state): State<AppState>, auth: Auth, Path(vault): Path<String>) -> ApiResult<Json<Vec<Share>>> {
    auth.check(&vault)?;
    auth.full()?;
    let shares = state
        .db
        .call(move |c| {
            c.prepare(
                "SELECT id, seal, encrypted, kdf_salt, key_check, created_at FROM vaults
                 WHERE parent_id = ?1 AND removed_at IS NULL ORDER BY created_at",
            )?
            .query_map([&vault], |r| {
                Ok(Share {
                    id: r.get(0)?,
                    seal: r.get(1)?,
                    encrypted: r.get(2)?,
                    kdf_salt: r.get(3)?,
                    key_check: r.get(4)?,
                    created_at: r.get(5)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()
        })
        .await?;
    Ok(Json(shares))
}

async fn update_share(
    State(state): State<AppState>,
    auth: Auth,
    Path((vault, share)): Path<(String, String)>,
    Json(request): Json<UpdateShare>,
) -> ApiResult<Json<serde_json::Value>> {
    auth.check(&vault)?;
    auth.full()?;
    check_seal(&request.seal)?;
    let parent = vault.clone();
    let updated = state
        .db
        .call(move |c| {
            c.execute("UPDATE vaults SET seal = ?1 WHERE id = ?2 AND parent_id = ?3 AND removed_at IS NULL", params![request.seal, share, parent])
        })
        .await?;
    if updated == 0 {
        return Err(ApiError::NotFound);
    }
    state.publish(&vault, Event::SharesChanged);
    Ok(Json(json!({ "updated": true })))
}

/// Stops sharing: every device of the share is disconnected, and its data deleted after REMOVED_USER_GRACE_MS.
async fn delete_share(State(state): State<AppState>, auth: Auth, Path((vault, share)): Path<(String, String)>) -> ApiResult<Json<serde_json::Value>> {
    auth.check(&vault)?;
    auth.full()?;
    let (parent, share_id) = (vault.clone(), share.clone());
    let devices = state
        .db
        .call(move |c| -> ApiResult<Vec<String>> {
            let tx = c.transaction()?;
            let removed = tx.execute(
                "UPDATE vaults SET removed_at = ?1 WHERE id = ?2 AND parent_id = ?3 AND removed_at IS NULL",
                params![now_ms(), share_id, parent],
            )?;
            if removed == 0 {
                return Err(ApiError::NotFound);
            }
            let devices = tx
                .prepare("SELECT id FROM devices WHERE vault_id = ?1 AND revoked = 0")?
                .query_map([&share_id], |r| r.get(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            tx.execute("UPDATE devices SET revoked = 1 WHERE vault_id = ?1", [&share_id])?;
            tx.commit()?;
            Ok(devices)
        })
        .await?;
    tracing::info!(vault, share, "shared folder stopped, {} devices disconnected", devices.len());
    // Without its snapshots, neither a restore nor an export brings the stopped share back; its files go after the
    // grace period. The folder's notes are on the parent's devices, which upload them to the parent vault again.
    let snapshots: Vec<_> = state.store.list(Some(&object_store::path::Path::from(format!("vaults/{share}/snapshots")))).try_collect().await?;
    for snapshot in snapshots {
        state.store.delete(&snapshot.location).await?;
    }
    for device in devices {
        state.publish(&share, Event::Revoked(device));
    }
    state.publish(&vault, Event::SharesChanged);
    Ok(Json(json!({ "removed": true })))
}

/// A device of the parent vault joins one of its shares as a member, without a setup link. Asking again gives the
/// same member a new token (a device that lost it, such as after reinstalling).
async fn add_member(State(state): State<AppState>, auth: Auth, Path(share): Path<String>) -> ApiResult<Json<Joined>> {
    auth.full()?;
    let joined = state
        .db
        .call(move |c| -> ApiResult<Joined> {
            let tx = c.transaction()?;
            let belongs: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM vaults WHERE id = ?1 AND parent_id = ?2 AND removed_at IS NULL)",
                params![share, auth.vault_id],
                |r| r.get(0),
            )?;
            if !belongs {
                return Err(ApiError::NotFound);
            }
            let existing: Option<String> = tx
                .query_row(
                    "SELECT id FROM devices WHERE vault_id = ?1 AND parent_device_id = ?2 AND revoked = 0",
                    params![share, auth.device_id],
                    |r| r.get(0),
                )
                .optional()?;
            let joined = match existing {
                Some(device_id) => {
                    let token = random_token();
                    tx.execute("UPDATE devices SET token_hash = ?1 WHERE id = ?2", params![sha256(token.as_bytes()), device_id])?;
                    Joined { vault: vault_info(&tx, &share)?, device_id, token, sealed: None }
                }
                None => {
                    let name: String = tx.query_row("SELECT name FROM devices WHERE id = ?1", [&auth.device_id], |r| r.get(0))?;
                    add_device(&tx, &share, &name, "member", Some(&auth.device_id))?
                }
            };
            tx.commit()?;
            Ok(joined)
        })
        .await?;
    Ok(Json(joined))
}

// Every answer has a body: Obsidian's HTTP client on Android fails on empty ones ("Stream closed").
async fn put_blob(
    State(state): State<AppState>,
    auth: Auth,
    Path((vault, blob)): Path<(String, String)>,
    body: Body,
) -> ApiResult<(StatusCode, Json<serde_json::Value>)> {
    auth.check(&vault)?;
    if !valid_blob_id(&blob) {
        return Err(ApiError::BadRequest("Invalid blob ID."));
    }
    if blobs::exists(&state, &vault, &blob).await? {
        tracing::debug!(vault, "blob {} already stored", blobs::short(&blob));
        return Ok((StatusCode::OK, Json(json!({ "stored": true }))));
    }
    let size = blobs::receive(&state, &vault, &blob, body).await?;
    tracing::debug!(vault, "blob {} received, {size} bytes", blobs::short(&blob));
    let (vault_id, blob_id) = (vault.clone(), blob.clone());
    let stored = state
        .db
        .call(move |c| -> ApiResult<()> {
            let tx = c.transaction()?;
            let info = vault_info(&tx, &vault_id)?;
            let known: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM blobs WHERE vault_id = ?1 AND blob_id = ?2)",
                params![vault_id, blob_id],
                |r| r.get(0),
            )?;
            if known {
                return Ok(());
            }
            if info.used_bytes + size > info.quota_bytes {
                tracing::warn!(vault = vault_id, "upload refused, quota of {} reached", format_size(info.quota_bytes));
                return Err(ApiError::QuotaExceeded);
            }
            let now = now_ms();
            tx.execute(
                "INSERT INTO blobs(vault_id, blob_id, size, created_at, last_access) VALUES(?1, ?2, ?3, ?4, ?4)",
                params![vault_id, blob_id, size, now],
            )?;
            tx.commit()?;
            Ok(())
        })
        .await;
    if let Err(ApiError::QuotaExceeded) = stored {
        blobs::discard(&state, &vault, &blob).await;
    }
    stored?;
    state.upload.notify_one();
    Ok((StatusCode::CREATED, Json(json!({ "stored": true }))))
}

async fn get_blob(State(state): State<AppState>, auth: Auth, Path((vault, blob)): Path<(String, String)>) -> ApiResult<Response> {
    auth.check(&vault)?;
    if !valid_blob_id(&blob) || !blobs::exists(&state, &vault, &blob).await? {
        return Err(ApiError::NotFound);
    }
    let path = blobs::ensure_cached(&state, &vault, &blob).await?;
    let file = tokio::fs::File::open(&path).await?;
    let length = file.metadata().await?.len();
    state.touch(&vault, &blob);
    Ok((
        [(header::CONTENT_TYPE, "application/octet-stream".to_owned()), (header::CONTENT_LENGTH, length.to_string())],
        Body::from_stream(ReaderStream::new(file)),
    )
        .into_response())
}

async fn list_files(State(state): State<AppState>, auth: Auth, Path(vault): Path<String>) -> ApiResult<Json<Listing>> {
    auth.check(&vault)?;
    Ok(Json(state.db.call(move |c| sync::listing(c, &vault)).await?))
}

#[derive(Deserialize)]
struct VersionsQuery {
    path: String,
}

async fn file_versions(
    State(state): State<AppState>,
    auth: Auth,
    Path(vault): Path<String>,
    Query(query): Query<VersionsQuery>,
) -> ApiResult<Json<Vec<VersionEntry>>> {
    auth.check(&vault)?;
    let versions = state
        .db
        .call(move |c| {
            c.prepare(
                "SELECT version, seq, blob_id, meta, device_id, created_at FROM versions
                 WHERE vault_id = ?1 AND path_id = ?2 ORDER BY version DESC",
            )?
            .query_map(params![vault, query.path], |r| {
                Ok(VersionEntry {
                    version: r.get(0)?,
                    seq: r.get(1)?,
                    blob_id: r.get(2)?,
                    meta: r.get(3)?,
                    device_id: r.get(4)?,
                    created_at: r.get(5)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()
        })
        .await?;
    Ok(Json(versions))
}
