use anyhow::{Result, bail};
use redsync_server::{State, admin, config, db, export, router, snapshots, spawn_background};
use tokio::net::TcpListener;
use tracing_subscriber::EnvFilter;
use tokio::signal::unix::{SignalKind, signal};

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let serving = matches!(args.as_slice(), [] | ["serve"]);
    // Before the settings are read, so a mistake in them is logged like anything else.
    if serving && let Err(error) = start_log() {
        eprintln!("{error:#}");
        std::process::exit(1);
    }
    if let Err(error) = run(&args).await {
        if serving {
            tracing::error!("{error:#}");
        } else {
            eprintln!("{error:#}");
        }
        std::process::exit(1);
    }
}

async fn run(args: &[&str]) -> Result<()> {
    let config = config::Config::from_env()?;
    match args {
        [] | ["serve"] => serve(config).await,
        ["restore"] => {
            println!("{}", snapshots::restore(&config, config::store_from_env()?.as_ref()).await?);
            Ok(())
        }
        ["export", vault, folder] => {
            let passphrase = std::env::var("REDSYNC_PASSPHRASE").ok();
            let report = export::export(config::store_from_env()?.as_ref(), vault, std::path::Path::new(folder), passphrase.as_deref()).await?;
            println!("{report}");
            Ok(())
        }
        ["snapshot"] => {
            let state = State::new(config.clone(), db::Db::open(&config.db_path())?, config::store_from_env()?);
            println!("Snapshots written: {}", snapshots::run(&state).await?);
            Ok(())
        }
        ["help" | "--help" | "-h"] => {
            println!("{}", admin::USAGE);
            Ok(())
        }
        _ => {
            println!("{}", admin::run(&db::open(&config.db_path())?, args)?);
            Ok(())
        }
    }
}

fn start_log() -> Result<()> {
    let mut filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    // Every commit, change sent, and blob stored or fetched; never a path, as unencrypted vaults' path IDs are paths.
    if matches!(std::env::var("REDSYNC_DEBUG").as_deref(), Ok("1" | "true" | "yes")) {
        filter = filter.add_directive("redsync_server=debug".parse()?);
    }
    let log = tracing_subscriber::fmt().with_env_filter(filter);
    match std::env::var("REDSYNC_LOG_FORMAT").as_deref().unwrap_or("text") {
        "json" => log.json().flatten_event(true).init(),
        // Colours only on a terminal; docker logs and journald show the escape codes otherwise.
        "text" => log.with_ansi(std::io::IsTerminal::is_terminal(&std::io::stdout())).init(),
        other => bail!("REDSYNC_LOG_FORMAT must be json or text, not {other}"),
    }
    // Otherwise a panic is several lines of plain text.
    std::panic::set_hook(Box::new(|panic| tracing::error!("{panic}")));
    Ok(())
}

async fn serve(config: config::Config) -> Result<()> {
    let store = config::store_from_env()?;
    let db = db::Db::open(&config.db_path())?;
    let state = State::new(config, db, store);
    spawn_background(&state);
    let address = std::env::var("REDSYNC_LISTEN").unwrap_or_else(|_| "0.0.0.0:8080".into());
    let listener = TcpListener::bind(&address).await?;
    tracing::info!("listening on {address}");
    axum::serve(listener, router(state)).with_graceful_shutdown(shutdown()).await?;
    Ok(())
}

async fn shutdown() {
    let mut terminate = signal(SignalKind::terminate()).expect("SIGTERM handler");
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = terminate.recv() => {}
    }
}
