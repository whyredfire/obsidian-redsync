//! The WebSocket each device keeps open: catch-up, commits, and live changes.

use std::time::Duration;

use anyhow::{Context, Result, bail};
use axum::extract::State;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::response::Response;
use futures_util::stream::SplitSink;
use futures_util::{SinkExt, StreamExt};
use rusqlite::params;
use tokio::sync::broadcast::error::RecvError;

use crate::db::now_ms;
use crate::protocol::{ClientMessage, CommitResult, PROTOCOL_VERSION, ServerMessage};
use crate::{AppState, Event, api, config, sync};

const PAGE: i64 = 500;
const CLOSE_UNSUPPORTED: u16 = 4000;
const CLOSE_UNAUTHORIZED: u16 = 4001;
const CLOSE_REVOKED: u16 = 4003;

type Sender = SplitSink<WebSocket, Message>;

pub async fn upgrade(State(state): State<AppState>, upgrade: WebSocketUpgrade) -> Response {
    upgrade.max_message_size(16 << 20).on_upgrade(move |socket| async move {
        if let Err(error) = session(state, socket).await {
            tracing::debug!("connection ended: {error:#}");
        }
    })
}

async fn send(sender: &mut Sender, message: &ServerMessage) -> Result<()> {
    sender.send(Message::Text(serde_json::to_string(message)?.into())).await?;
    Ok(())
}

async fn close(sender: &mut Sender, code: u16, reason: &'static str) -> Result<()> {
    sender.send(Message::Close(Some(CloseFrame { code, reason: reason.into() }))).await?;
    Ok(())
}

async fn session(state: AppState, socket: WebSocket) -> Result<()> {
    let (mut sender, mut receiver) = socket.split();

    let first = tokio::time::timeout(Duration::from_secs(10), receiver.next()).await.context("no hello within 10 s")?;
    let Some(Ok(Message::Text(text))) = first else { bail!("expected hello") };
    let ClientMessage::Hello { vault, token, epoch, since, protocol, plugin, shares } = serde_json::from_str(&text)? else {
        bail!("expected hello");
    };
    if protocol != PROTOCOL_VERSION {
        tracing::warn!("device refused: protocol {protocol}, this server speaks {PROTOCOL_VERSION}");
        return close(&mut sender, CLOSE_UNSUPPORTED, "unsupported protocol version").await;
    }
    if config::release(&plugin) < config::release(config::OLDEST_PLUGIN) {
        tracing::warn!("device refused: plug-in {plugin}, the oldest this server works with is {}", config::OLDEST_PLUGIN);
        return close(&mut sender, CLOSE_UNSUPPORTED, "unsupported plug-in version").await;
    }
    let auth = match api::authenticate(&state, &token).await? {
        Some(auth) if auth.vault_id == vault => auth,
        _ => {
            tracing::warn!(vault, "device refused: unknown or revoked token");
            return close(&mut sender, CLOSE_UNAUTHORIZED, "unauthorized").await;
        }
    };
    let device_id = auth.device_id.clone();
    let (device, vault_id) = (device_id.clone(), vault.clone());
    let has_shares = state
        .db
        .call(move |c| -> rusqlite::Result<bool> {
            c.execute("UPDATE devices SET shares = ?1 WHERE id = ?2", params![shares, device])?;
            c.query_row("SELECT EXISTS(SELECT 1 FROM vaults WHERE parent_id = ?1 AND removed_at IS NULL)", [vault_id], |r| r.get(0))
        })
        .await?;
    // It would synchronise the shared folders through this vault as well.
    if has_shares && !shares {
        tracing::warn!(device = device_id, vault, plugin, "device refused: the vault has shared folders, which it does not support");
        return close(&mut sender, CLOSE_UNSUPPORTED, "shared folders unsupported").await;
    }
    tracing::info!(device = device_id, vault, plugin, "device connected from seq {since}");
    let result = connected(&state, sender, receiver, auth, epoch, since, &plugin).await;
    tracing::info!(device = device_id, vault, "device disconnected{}", result.as_ref().err().map(|e| format!(": {e:#}")).unwrap_or_default());
    result
}

async fn connected(
    state: &AppState,
    mut sender: Sender,
    mut receiver: futures_util::stream::SplitStream<WebSocket>,
    api::Auth { vault_id: vault, device_id, .. }: api::Auth,
    epoch: Option<String>,
    since: i64,
    plugin: &str,
) -> Result<()> {
    let deprecated = config::release(plugin) < config::release(config::DEPRECATED_BELOW);
    let reports = config::release(plugin) >= config::release(config::REPORTS_APPLIED_FROM);

    // Subscribe before reading the log, so no change falls between the two.
    let mut events = state.subscribe(&vault);
    let (vault_id, device) = (vault.clone(), device_id.clone());
    let (vault_epoch, head, reset) = state
        .db
        .call(move |c| -> Result<_> {
            let (vault_epoch, head, reset) = sync::catch_up_state(c, &vault_id, epoch.as_deref(), since)?;
            let seen = if reset { head } else { since };
            c.execute("UPDATE devices SET last_seen = ?1, cursor_seq = ?2 WHERE id = ?3", params![now_ms(), seen, device])?;
            Ok((vault_epoch, head, reset))
        })
        .await?;
    send(&mut sender, &ServerMessage::Welcome { epoch: vault_epoch.clone(), head_seq: head, device_id: device_id.clone(), deprecated }).await?;
    let mut cursor = if reset {
        tracing::debug!(device = device_id, vault, "its seq {since} is from another history or older than the log; it compares every file (server at {head})");
        send(&mut sender, &ServerMessage::Reset { epoch: vault_epoch }).await?;
        head
    } else {
        since
    };
    cursor = backfill(state, &mut sender, &vault, &device_id, cursor).await?;

    let outcome = live(state, &mut sender, &mut receiver, &mut events, &vault, &device_id, &mut cursor).await;
    // Thinning the history keeps the versions a device last saw (sync::thin_history), and the devices list counts
    // what it has not: the last change it applied. Plug-ins that report it (in their hello and pings) have stored it
    // already, also when they fail straight after connecting; older ones are taken to have applied what they were sent.
    if !reports {
        let device = device_id.clone();
        state.db.call(move |c| c.execute("UPDATE devices SET cursor_seq = ?1 WHERE id = ?2", params![cursor, device])).await?;
    }
    outcome
}

/// Commits from the device and changes from the others, until the connection ends.
async fn live(
    state: &AppState,
    sender: &mut Sender,
    receiver: &mut futures_util::stream::SplitStream<WebSocket>,
    events: &mut tokio::sync::broadcast::Receiver<Event>,
    vault: &str,
    device_id: &str,
    cursor: &mut i64,
) -> Result<()> {
    let mut applied = None;
    let mut ping = tokio::time::interval(Duration::from_secs(30));
    ping.tick().await;
    loop {
        tokio::select! {
            incoming = receiver.next() => match incoming {
                Some(Ok(Message::Text(text))) => match serde_json::from_str(&text)? {
                    ClientMessage::Commit { req, ops } => {
                        let (vault_id, device, request) = (vault.to_owned(), device_id.to_owned(), req.clone());
                        let count = ops.len();
                        let proposed: Vec<(i64, Option<String>)> = ops.iter().map(|op| (op.base_version, op.blob_id.clone())).collect();
                        let (results, changes) = state.db.call(move |c| sync::commit(c, &vault_id, &device, &request, &ops)).await?;
                        for ((base, blob), result) in proposed.iter().zip(&results) {
                            let content = blob.as_deref().map_or("a deletion".into(), |id| format!("content {}", crate::blobs::short(id)));
                            let outcome = match result {
                                CommitResult::Ok { version, seq } => format!("version {version} as change {seq}"),
                                CommitResult::Conflict { version, .. } => format!("conflict, the server has version {version}"),
                                CommitResult::MissingBlob => "content not uploaded yet".into(),
                            };
                            tracing::debug!(device = device_id, vault, "{content} on version {base}: {outcome}");
                        }
                        let conflicts = results.iter().filter(|r| matches!(r, CommitResult::Conflict { .. })).count();
                        let missing = results.iter().filter(|r| matches!(r, CommitResult::MissingBlob)).count();
                        tracing::info!(device = device_id, vault, "{count} changes sent, {} accepted, {conflicts} conflicts, {missing} awaiting content", changes.len());
                        for change in changes {
                            state.publish(vault, Event::Change(change));
                        }
                        send(sender, &ServerMessage::Result { req, results }).await?;
                    }
                    ClientMessage::Ping { seq } => {
                        if seq.is_some() && seq != applied {
                            applied = seq;
                            let device = device_id.to_owned();
                            state.db.call(move |c| c.execute("UPDATE devices SET last_seen = ?1, cursor_seq = ?2 WHERE id = ?3", params![now_ms(), seq, device])).await?;
                        }
                        send(sender, &ServerMessage::Pong).await?;
                    }
                    ClientMessage::Hello { .. } => bail!("hello sent twice"),
                },
                Some(Ok(Message::Close(_))) | None => return Ok(()),
                Some(Ok(_)) => {}
                Some(Err(error)) => return Err(error.into()),
            },
            event = events.recv() => match event {
                Ok(Event::Change(change)) if change.seq == *cursor + 1 => {
                    let after = std::mem::replace(cursor, change.seq);
                    tracing::debug!(device = device_id, vault, "sent change {}", change.seq);
                    send(sender, &ServerMessage::Changes { after, up_to: *cursor, items: vec![change], more: false }).await?;
                }
                // A gap (or a missed message): read the log instead.
                Ok(Event::Change(change)) if change.seq > *cursor => *cursor = backfill(state, sender, vault, device_id, *cursor).await?,
                Ok(Event::Revoked(id)) if id == device_id => return close(sender, CLOSE_REVOKED, "revoked").await,
                Ok(Event::SharesChanged) => send(sender, &ServerMessage::SharesChanged).await?,
                Ok(_) => {}
                Err(RecvError::Lagged(skipped)) => {
                    tracing::debug!(device = device_id, vault, "{skipped} live changes missed, reading the log");
                    *cursor = backfill(state, sender, vault, device_id, *cursor).await?;
                }
                Err(RecvError::Closed) => return Ok(()),
            },
            _ = ping.tick() => {
                sender.send(Message::Ping(Default::default())).await?;
                // Also catches revocations made with the admin command, which cannot reach this process.
                let device = device_id.to_owned();
                let active = state.db.call(move |c| api::device_active(c, &device)).await?;
                if !active {
                    return close(sender, CLOSE_REVOKED, "revoked").await;
                }
            }
        }
    }
}

/// Sends every logged change after `cursor` in pages; returns the new cursor.
async fn backfill(state: &AppState, sender: &mut Sender, vault: &str, device_id: &str, mut cursor: i64) -> Result<i64> {
    loop {
        let (vault_id, from) = (vault.to_owned(), cursor);
        let mut items = state.db.call(move |c| sync::changes_since(c, &vault_id, from, PAGE + 1)).await?;
        if items.is_empty() {
            return Ok(cursor);
        }
        let more = items.len() as i64 > PAGE;
        items.truncate(PAGE as usize);
        cursor = items.last().map_or(cursor, |change| change.seq);
        tracing::debug!(device = device_id, vault, "sent {} logged changes after {from}, up to {cursor}", items.len());
        send(sender, &ServerMessage::Changes { after: from, items, up_to: cursor, more }).await?;
        if !more {
            return Ok(cursor);
        }
    }
}
