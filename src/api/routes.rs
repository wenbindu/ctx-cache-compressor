use axum::{
    routing::{delete, get, post},
    Router,
};
use tower_http::{cors::CorsLayer, trace::TraceLayer};

use crate::api::{
    handlers::{
        append::append_message,
        compact::compact,
        fetch::fetch_context,
        health::{health, info},
        session::{create_session, delete_session, list_sessions},
    },
    AppState,
};

pub fn build_router(state: AppState) -> Router {
    finalize_router(core_routes(), state)
}

fn core_routes() -> Router<AppState> {
    Router::new()
        .route("/health", get(health))
        .route("/info", get(info))
        .route("/sessions", get(list_sessions).post(create_session))
        .route("/sessions/{session_id}", delete(delete_session))
        .route("/sessions/{session_id}/messages", post(append_message))
        .route("/sessions/{session_id}/context", get(fetch_context))
        .route("/sessions/{session_id}/compact", post(compact))
}

fn finalize_router(router: Router<AppState>, state: AppState) -> Router {
    let permissive_cors = state.config.server.permissive_cors;
    let mut router = router.layer(TraceLayer::new_for_http());

    if permissive_cors {
        router = router.layer(CorsLayer::permissive());
    }

    router.with_state(state)
}
