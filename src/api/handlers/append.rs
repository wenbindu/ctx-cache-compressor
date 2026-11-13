use std::sync::atomic::Ordering;

use axum::{
    extract::{Path, State},
    Json,
};
use tracing::instrument;

use crate::{
    api::{
        dto::{AppendMessageRequest, AppendMessageResponse},
        AppState,
    },
    compression::{
        compressor::Compressor, scheduler::CompressionSnapshot, trigger::should_trigger_compression,
    },
    error::{AppError, AppResult},
    session::{
        turn::is_at_turn_boundary,
        types::{Message, Role, SessionTraceKind},
        validator::{validate_append, validate_message_shape},
    },
};

pub async fn append_message_to_session(
    state: &AppState,
    session_id: &str,
    incoming: Message,
) -> AppResult<AppendMessageResponse> {
    append_with_options(state, session_id, incoming, None, None).await
}

pub async fn append_with_options(
    state: &AppState,
    session_id: &str,
    incoming: Message,
    system_prompt: Option<String>,
    expected_version: Option<String>,
) -> AppResult<AppendMessageResponse> {
    validate_message_shape(&incoming)?;
    if system_prompt.is_some() && incoming.role != Role::User {
        return Err(AppError::BadRequest(
            "system_prompt is only accepted with role=user".into(),
        ));
    }
    if incoming.role == Role::System && incoming.is_context_summary() {
        return Err(AppError::BadRequest(
            "context summaries are reserved for the compressor".into(),
        ));
    }
    let every_n_turns = state.config.compression.every_n_turns.max(1);
    let session = if expected_version.is_some() {
        state
            .store
            .get(session_id)
            .ok_or_else(|| AppError::Conflict("session expired or was deleted".into()))?
    } else {
        state
            .store
            .get_or_create_with_id(session_id, every_n_turns)?
    };
    let mut snapshot_to_compress: Option<CompressionSnapshot> = None;

    let mut response = {
        let mut guard = session.write().await;
        if expected_version
            .as_ref()
            .is_some_and(|version| *version != guard.context_version)
        {
            return Err(AppError::Conflict(
                "context changed; fetch before retrying".into(),
            ));
        }

        let existing = guard.full_messages();
        if incoming.role == Role::System {
            if !existing.is_empty()
                && !is_at_turn_boundary(&existing)
                && !existing.iter().all(|m| m.role == Role::System)
            {
                return Err(AppError::Conflict("system updates require a completed turn; attach system_prompt to the next user message".into()));
            }
        } else {
            validate_append(&existing, &incoming)?;
        }
        let mut candidate = existing;
        let next_prompt = if incoming.role == Role::System {
            Some(incoming.content_text())
        } else {
            system_prompt
        };
        if let Some(prompt) = next_prompt.as_ref() {
            if prompt.starts_with(crate::session::types::CONTEXT_SUMMARY_PREFIX) {
                return Err(AppError::BadRequest(
                    "system prompt uses reserved summary prefix".into(),
                ));
            }
            if candidate
                .first()
                .is_some_and(|m| m.role == Role::System && !m.is_context_summary())
            {
                candidate.remove(0);
            }
            if !prompt.is_empty() {
                candidate.insert(0, Message::text(Role::System, prompt.clone()));
            }
        }
        if incoming.role != Role::System {
            candidate.push(incoming.clone());
        }
        if serde_json::to_vec(&candidate)?.len() > state.config.server.max_session_bytes {
            return Err(AppError::BadRequest(
                "session byte limit exceeded; accepted messages were preserved".into(),
            ));
        }
        if let Some(prompt) = next_prompt {
            guard.set_system_prompt(prompt);
        }
        guard.context_version = uuid::Uuid::new_v4().to_string();
        guard.touch();
        if incoming.role == Role::System {
            return Ok(AppendMessageResponse {
                context_version: guard.context_version.clone(),
                turn_count: guard.turn_count,
                message_count: guard.message_count(),
                compression_triggered: false,
            });
        }

        let incoming_is_assistant_final = incoming.is_assistant_final();
        let trace_kind = match incoming.role {
            Role::System => SessionTraceKind::SystemMessageAppended,
            Role::User => SessionTraceKind::UserMessageAppended,
            Role::Assistant => SessionTraceKind::AssistantMessageAppended,
            Role::Tool => SessionTraceKind::ToolMessageAppended,
        };
        let trace_message = if guard.is_compressing.load(Ordering::Relaxed) {
            "message appended into pending buffer"
        } else {
            "message appended into stable buffer"
        };

        if guard.is_compressing.load(Ordering::Relaxed) {
            guard.pending.push(incoming);
        } else {
            guard.stable.push(incoming);
            guard.stable_revision = guard.stable_revision.saturating_add(1);
        }
        guard.push_trace(trace_kind, trace_message);

        let merged_view = guard.full_messages();
        let at_turn_boundary = is_at_turn_boundary(&merged_view);
        let turn_completed = incoming_is_assistant_final && at_turn_boundary;
        if turn_completed {
            guard.turn_count = guard.turn_count.saturating_add(1);
        }
        let mut compression_triggered = false;
        if should_trigger_compression(
            turn_completed,
            at_turn_boundary,
            guard.turn_count,
            guard.next_compress_at,
        ) && Compressor::plan(&guard.stable, state.config.compression.keep_recent_turns)
            .is_some()
            && guard
                .is_compressing
                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
        {
            compression_triggered = true;
            let trace_message = format!(
                "compression triggered at turn {} with {} stable messages",
                guard.turn_count,
                guard.stable.len()
            );
            guard.push_trace(SessionTraceKind::CompressionTriggered, trace_message);
            snapshot_to_compress = Some(CompressionSnapshot {
                messages: guard.stable.clone(),
                stable_revision: guard.stable_revision,
            });
        }

        AppendMessageResponse {
            context_version: guard.context_version.clone(),
            turn_count: guard.turn_count,
            message_count: guard.message_count(),
            compression_triggered,
        }
    };

    if let Some(snapshot) = snapshot_to_compress {
        if !state.scheduler.schedule(session.clone(), snapshot) {
            let mut guard = session.write().await;
            let pending = std::mem::take(&mut guard.pending);
            guard.stable.extend(pending);
            guard.is_compressing.store(false, Ordering::SeqCst);
            guard.push_trace(
                SessionTraceKind::CompressionFailed,
                "compression queue full; retry at next completed turn",
            );
            response.compression_triggered = false;
        }
    }

    Ok(response)
}

#[instrument(skip(state, payload), fields(session_id = %session_id))]
pub async fn append_message(
    State(state): State<AppState>,
    Path(session_id): Path<String>,
    Json(payload): Json<AppendMessageRequest>,
) -> AppResult<Json<AppendMessageResponse>> {
    let system_prompt = payload.system_prompt.clone();
    let expected_version = payload.expected_version.clone();
    let incoming: Message = payload.into();
    Ok(Json(
        append_with_options(
            &state,
            &session_id,
            incoming,
            system_prompt,
            expected_version,
        )
        .await?,
    ))
}
