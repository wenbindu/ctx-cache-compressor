use std::sync::Arc;

use axum::Router;
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt, EnvFilter};

use crate::{
    api::AppState,
    compression::{compressor::Compressor, scheduler::CompressionScheduler},
    config::AppConfig,
    error::AppResult,
    llm::client::{CompressionLlm, LlmClient},
    session::store::SessionStore,
};

pub fn init_tracing() {
    let env_filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));

    tracing_subscriber::registry()
        .with(env_filter)
        .with(tracing_subscriber::fmt::layer().json())
        .init();
}

pub fn build_app_state(config: Arc<AppConfig>) -> AppResult<AppState> {
    let store = Arc::new(SessionStore::new(
        config.server.max_sessions,
        config.server.session_ttl_seconds,
    ));
    store
        .clone()
        .spawn_ttl_cleanup_with_interval(config.server.session_cleanup_interval_seconds);

    let compression_llm: Arc<dyn CompressionLlm> = Arc::new(LlmClient::new(
        config.llm.clone(),
        config.compression.provider_file.clone(),
    )?);
    let compressor = Arc::new(Compressor::new(
        compression_llm,
        config.compression.prompt.clone(),
    ));
    let scheduler = Arc::new(CompressionScheduler::with_limits(
        compressor,
        config.compression.every_n_turns,
        config.compression.keep_recent_turns,
        config.compression.llm_timeout_seconds,
        config.compression.max_retries,
        config.compression.warn_on_failure,
        config.compression.max_concurrent_jobs,
        config.compression.max_queued_jobs,
    ));

    Ok(AppState {
        config,
        store,
        scheduler,
    })
}

pub async fn serve(config: Arc<AppConfig>, app: Router, service_name: &str) -> anyhow::Result<()> {
    let listener = tokio::net::TcpListener::bind(config.bind_addr()).await?;
    tracing::info!(
        service = service_name,
        address = %listener.local_addr()?,
        "ctx-cache-compressor started"
    );

    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            #[cfg(unix)]
            {
                let mut terminate =
                    tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                        .expect("install SIGTERM handler");
                tokio::select! { _ = tokio::signal::ctrl_c() => {}, _ = terminate.recv() => {} }
            }
            #[cfg(not(unix))]
            {
                let _ = tokio::signal::ctrl_c().await;
            }
        })
        .await?;

    Ok(())
}
