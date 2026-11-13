use axum::{extract::State, Json};
use tracing::instrument;

use crate::api::{dto::HealthResponse, AppState};

#[instrument(skip(state))]
pub async fn health(State(state): State<AppState>) -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok".to_string(),
        sessions: state.store.len(),
        version: env!("CARGO_PKG_VERSION").to_string(),
    })
}

pub async fn info(State(state): State<AppState>) -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "storage": "process-local-memory", "sessions": state.store.len(),
        "compression": {
            "provider_file": state.config.compression.provider_file,
            "every_n_turns": state.config.compression.every_n_turns,
            "keep_recent_turns": state.config.compression.keep_recent_turns,
            "max_concurrent_jobs": state.config.compression.max_concurrent_jobs,
            "max_queued_jobs": state.config.compression.max_queued_jobs,
        }
    }))
}
