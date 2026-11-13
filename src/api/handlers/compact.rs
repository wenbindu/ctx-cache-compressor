use crate::{
    api::AppState,
    compression::{compressor::Compressor, scheduler::CompressionSnapshot},
    error::{AppError, AppResult},
    session::{turn::is_at_turn_boundary, types::SessionTraceKind},
};
use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use std::sync::atomic::Ordering;

/// Explicit tool operation: enqueue compaction and immediately return the live context status.
pub async fn compact(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> AppResult<(StatusCode, Json<serde_json::Value>)> {
    let session = state
        .store
        .get(&id)
        .ok_or_else(|| AppError::NotFound("session not found".into()))?;
    let mut guard = session.write().await;
    guard.touch();
    if guard.is_compressing.load(Ordering::Relaxed) {
        return Ok((
            StatusCode::ACCEPTED,
            Json(serde_json::json!({"scheduled":false,"is_compressing":true})),
        ));
    }
    if guard
        .stable
        .iter()
        .all(|m| m.role == crate::session::types::Role::System)
    {
        return Ok((
            StatusCode::OK,
            Json(serde_json::json!({"scheduled":false,"is_compressing":false})),
        ));
    }
    if !is_at_turn_boundary(&guard.stable) {
        return Err(AppError::Conflict(
            "compaction requires a completed turn".into(),
        ));
    }
    if Compressor::plan(&guard.stable, state.config.compression.keep_recent_turns).is_none() {
        return Ok((
            StatusCode::OK,
            Json(serde_json::json!({"scheduled":false,"is_compressing":false})),
        ));
    }
    let snapshot = CompressionSnapshot {
        messages: guard.stable.clone(),
        stable_revision: guard.stable_revision,
    };
    guard.is_compressing.store(true, Ordering::SeqCst);
    if !state.scheduler.schedule(session.clone(), snapshot) {
        guard.is_compressing.store(false, Ordering::SeqCst);
        return Err(AppError::Busy(
            "compression queue is full; retry later".into(),
        ));
    }
    guard.push_trace(
        SessionTraceKind::CompressionTriggered,
        "explicit compaction requested",
    );
    Ok((
        StatusCode::ACCEPTED,
        Json(serde_json::json!({"scheduled":true,"is_compressing":true})),
    ))
}
