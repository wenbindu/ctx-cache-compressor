use std::{
    future::Future,
    pin::Pin,
    sync::{atomic::Ordering, Arc},
    time::{Duration, Instant},
};

use axum::{
    body::Body,
    http::{header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderMap, Method, Request, StatusCode},
    Router,
};
use ctx_cache_compressor::{
    api::{routes::build_router, AppState},
    compression::{compressor::Compressor, scheduler::CompressionScheduler},
    config::{
        AppConfig, CompressionConfig, CompressionPromptConfig, LlmConfig, ServerConfig,
        TokenEstimationConfig,
    },
    error::{AppError, AppResult},
    llm::client::CompressionLlm,
    session::{
        store::SessionStore,
        types::{Message, MessageContent, Role, SessionTraceKind, ToolCall, ToolFunction},
    },
};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tokio::{task::JoinSet, time::sleep};
use tower::ServiceExt;

#[derive(Clone)]
enum MockOutcome {
    Success(String),
    Error(String),
}

#[derive(Clone)]
struct MockLlm {
    delay: Duration,
    outcome: MockOutcome,
}

impl CompressionLlm for MockLlm {
    fn compress<'a>(
        &'a self,
        _system_prompt: &'a str,
        _user_prompt: &'a str,
    ) -> Pin<Box<dyn Future<Output = AppResult<String>> + Send + 'a>> {
        Box::pin(async move {
            if !self.delay.is_zero() {
                sleep(self.delay).await;
            }

            match &self.outcome {
                MockOutcome::Success(text) => Ok(text.clone()),
                MockOutcome::Error(err) => Err(AppError::Upstream(err.clone())),
            }
        })
    }
}

fn make_config(
    every_n_turns: u32,
    keep_recent_turns: u32,
    llm_timeout_seconds: u64,
    max_retries: u32,
    session_ttl_seconds: u64,
) -> Arc<AppConfig> {
    Arc::new(AppConfig {
        server: ServerConfig {
            host: "127.0.0.1".to_string(),
            port: 0,
            max_sessions: 20_000,
            session_ttl_seconds,
            session_cleanup_interval_seconds: 60,
            max_session_bytes: 1024 * 1024,
            permissive_cors: true,
        },
        compression: CompressionConfig {
            provider_file: None,
            max_concurrent_jobs: 4,
            max_queued_jobs: 32,
            every_n_turns,
            keep_recent_turns,
            llm_timeout_seconds,
            max_retries,
            warn_on_failure: true,
            prompt: CompressionPromptConfig::default(),
        },
        llm: LlmConfig {
            base_url: "http://localhost:11434/v1".to_string(),
            api_key: "dummy".to_string(),
            model: "dummy".to_string(),
            max_tokens: 128,
            temperature: 0.0,
        },
        token_estimation: TokenEstimationConfig { chars_per_token: 3 },
    })
}

fn make_config_with_server_flags(permissive_cors: bool) -> Arc<AppConfig> {
    let mut config = (*make_config(5, 2, 2, 0, 3600)).clone();
    config.server.permissive_cors = permissive_cors;
    Arc::new(config)
}

fn make_config_with_max_sessions(max_sessions: usize) -> Arc<AppConfig> {
    let mut config = (*make_config(5, 2, 2, 0, 3600)).clone();
    config.server.max_sessions = max_sessions;
    Arc::new(config)
}

fn build_test_app<L>(config: Arc<AppConfig>, llm: Arc<L>) -> (Router, Arc<SessionStore>)
where
    L: CompressionLlm + 'static,
{
    let (state, store) = build_test_state(config, llm);
    (build_router(state), store)
}

fn build_test_state<L>(config: Arc<AppConfig>, llm: Arc<L>) -> (AppState, Arc<SessionStore>)
where
    L: CompressionLlm + 'static,
{
    let store = Arc::new(SessionStore::new(
        config.server.max_sessions,
        config.server.session_ttl_seconds,
    ));

    let compression_llm: Arc<dyn CompressionLlm> = llm.clone();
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

    let state = AppState {
        config,
        store: store.clone(),
        scheduler,
    };

    (state, store)
}

async fn call_json_owned(
    app: Router,
    method: Method,
    path: String,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let request = match body {
        Some(payload) => Request::builder()
            .method(method)
            .uri(path)
            .header("content-type", "application/json")
            .body(Body::from(payload.to_string()))
            .expect("request should build"),
        None => Request::builder()
            .method(method)
            .uri(path)
            .body(Body::empty())
            .expect("request should build"),
    };

    let response = app.oneshot(request).await.expect("request should execute");
    let status = response.status();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("body should read")
        .to_bytes();

    if bytes.is_empty() {
        return (status, Value::Null);
    }

    let json: Value = serde_json::from_slice(&bytes).expect("json response expected");
    (status, json)
}

async fn call_json(
    app: &Router,
    method: Method,
    path: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    call_json_owned(app.clone(), method, path.to_string(), body).await
}

async fn call_text(app: &Router, method: Method, path: &str) -> (StatusCode, String) {
    let request = Request::builder()
        .method(method)
        .uri(path)
        .body(Body::empty())
        .expect("request should build");

    let response = app
        .clone()
        .oneshot(request)
        .await
        .expect("request should execute");
    let status = response.status();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("body should read")
        .to_bytes();

    (
        status,
        String::from_utf8(bytes.to_vec()).expect("utf8 body expected"),
    )
}

async fn call_text_with_origin(
    app: &Router,
    method: Method,
    path: &str,
    origin: &str,
) -> (StatusCode, HeaderMap, String) {
    let request = Request::builder()
        .method(method)
        .uri(path)
        .header("origin", origin)
        .body(Body::empty())
        .expect("request should build");

    let response = app
        .clone()
        .oneshot(request)
        .await
        .expect("request should execute");
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("body should read")
        .to_bytes();

    (
        status,
        headers,
        String::from_utf8(bytes.to_vec()).expect("utf8 body expected"),
    )
}

async fn create_session(app: &Router) -> String {
    let (status, body) = call_json(app, Method::POST, "/sessions", Some(json!({}))).await;
    assert_eq!(status, StatusCode::OK);
    body["session_id"]
        .as_str()
        .expect("session id is required")
        .to_string()
}

async fn append_payload(app: &Router, session_id: &str, payload: Value) -> (StatusCode, Value) {
    call_json(
        app,
        Method::POST,
        &format!("/sessions/{session_id}/messages"),
        Some(payload),
    )
    .await
}

async fn append_text(
    app: &Router,
    session_id: &str,
    role: &str,
    content: &str,
) -> (StatusCode, Value) {
    append_payload(
        app,
        session_id,
        json!({
            "role": role,
            "content": content,
        }),
    )
    .await
}

async fn fetch_context(app: &Router, session_id: &str) -> (StatusCode, Value) {
    call_json(
        app,
        Method::GET,
        &format!("/sessions/{session_id}/context"),
        None,
    )
    .await
}

async fn wait_until_compression_finishes(
    store: &Arc<SessionStore>,
    session_id: &str,
    timeout: Duration,
) {
    let start = Instant::now();

    loop {
        let session = store
            .get(session_id)
            .expect("session should exist while waiting for compression");
        let is_compressing = {
            let guard = session.read().await;
            guard.is_compressing.load(Ordering::Relaxed)
        };

        if !is_compressing {
            return;
        }

        assert!(
            start.elapsed() <= timeout,
            "compression did not finish within {timeout:?}"
        );
        sleep(Duration::from_millis(10)).await;
    }
}

fn assistant_tool_call_payload(call_id: &str) -> Value {
    json!({
        "role": "assistant",
        "content": Value::Null,
        "tool_calls": [
            {
                "id": call_id,
                "type": "function",
                "function": {
                    "name": "search",
                    "arguments": "{\"q\":\"rust axum\"}"
                }
            }
        ]
    })
}

fn assistant_duplicate_tool_call_payload() -> Value {
    json!({
        "role": "assistant",
        "content": Value::Null,
        "tool_calls": [
            {
                "id": "call_dup",
                "type": "function",
                "function": {
                    "name": "search",
                    "arguments": "{\"q\":\"rust\"}"
                }
            },
            {
                "id": "call_dup",
                "type": "function",
                "function": {
                    "name": "lookup",
                    "arguments": "{\"q\":\"axum\"}"
                }
            }
        ]
    })
}

async fn assert_concurrent_session_appends(session_count: usize) {
    let config = make_config(100, 2, 2, 0, 3600);
    let llm = Arc::new(MockLlm {
        delay: Duration::ZERO,
        outcome: MockOutcome::Success("unused".to_string()),
    });
    let (app, store) = build_test_app(config, llm);

    let mut tasks = JoinSet::new();
    for idx in 0..session_count {
        let app_clone = app.clone();
        tasks.spawn(async move {
            let session_id = format!("session-{idx}");

            let (status, _) = call_json_owned(
                app_clone.clone(),
                Method::POST,
                format!("/sessions/{session_id}/messages"),
                Some(json!({ "role": "user", "content": "hello" })),
            )
            .await;
            assert_eq!(status, StatusCode::OK);

            let (status, _) = call_json_owned(
                app_clone,
                Method::POST,
                format!("/sessions/{session_id}/messages"),
                Some(json!({ "role": "assistant", "content": "world" })),
            )
            .await;
            assert_eq!(status, StatusCode::OK);
        });
    }

    while let Some(result) = tasks.join_next().await {
        result.expect("task should finish cleanly");
    }

    assert_eq!(store.len(), session_count);

    for idx in 0..session_count {
        let session_id = format!("session-{idx}");
        let session = store.get(&session_id).expect("session should exist");
        let guard = session.read().await;
        assert_eq!(guard.turn_count, 1);
    }
}

fn tool_result_payload(call_id: &str) -> Value {
    json!({
        "role": "tool",
        "content": "tool result",
        "tool_call_id": call_id,
        "name": "search"
    })
}

#[tokio::test]
async fn scenario_1_normal_five_turns_trigger_compression_and_reduce_length() {
    let config = make_config(5, 2, 2, 0, 3600);
    let llm = Arc::new(MockLlm {
        delay: Duration::from_millis(10),
        outcome: MockOutcome::Success("compressed memory".to_string()),
    });
    let (app, store) = build_test_app(config, llm);

    let session_id = create_session(&app).await;

    let mut triggered = false;
    for idx in 1..=5 {
        let (status, _) = append_text(&app, &session_id, "user", &format!("u{idx}")).await;
        assert_eq!(status, StatusCode::OK);

        let (status, body) = append_text(&app, &session_id, "assistant", &format!("a{idx}")).await;
        assert_eq!(status, StatusCode::OK);
        if idx == 5 {
            triggered = body["compression_triggered"]
                .as_bool()
                .expect("compression_triggered should be bool");
        }
    }

    assert!(triggered, "5th turn should trigger compression");
    wait_until_compression_finishes(&store, &session_id, Duration::from_secs(3)).await;

    let (status, body) = fetch_context(&app, &session_id).await;
    assert_eq!(status, StatusCode::OK);

    let messages = body["messages"]
        .as_array()
        .expect("messages should be array");
    assert!(messages.len() < 10, "compressed context should be shorter");
    assert_eq!(
        body["turn_count"]
            .as_u64()
            .expect("turn_count should be number"),
        5
    );

    let has_summary = messages.iter().any(|message| {
        message["role"] == "system"
            && message["content"]
                .as_str()
                .map(|text| text.starts_with("[CONTEXT SUMMARY]"))
                .unwrap_or(false)
    });
    assert!(has_summary, "summary system message should exist");
}

#[tokio::test]
async fn scenario_2_tool_chain_only_triggers_after_final_assistant() {
    let config = make_config(1, 0, 2, 0, 3600);
    let llm = Arc::new(MockLlm {
        delay: Duration::from_millis(10),
        outcome: MockOutcome::Success("summary".to_string()),
    });
    let (app, _store) = build_test_app(config, llm);

    let session_id = create_session(&app).await;

    let (status, body) = append_text(&app, &session_id, "user", "need search").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["compression_triggered"], false);

    let (status, body) =
        append_payload(&app, &session_id, assistant_tool_call_payload("call_1")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["compression_triggered"], false);

    let (status, body) = append_payload(&app, &session_id, tool_result_payload("call_1")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["compression_triggered"], false);

    let (status, body) = append_text(&app, &session_id, "assistant", "final answer").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["compression_triggered"], true);
}

#[tokio::test]
async fn scenario_tool_call_duplicate_ids_and_results_are_rejected() {
    let config = make_config(5, 2, 2, 0, 3600);
    let llm = Arc::new(MockLlm {
        delay: Duration::ZERO,
        outcome: MockOutcome::Success("summary".to_string()),
    });
    let (app, _store) = build_test_app(config, llm);

    let duplicate_session_id = create_session(&app).await;
    let (status, _) = append_text(&app, &duplicate_session_id, "user", "need tools").await;
    assert_eq!(status, StatusCode::OK);
    let (status, body) = append_payload(
        &app,
        &duplicate_session_id,
        assistant_duplicate_tool_call_payload(),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(
        body["error"]
            .as_str()
            .map(|text| text.contains("duplicate tool_call id"))
            .unwrap_or(false),
        "duplicate tool call ids should be rejected"
    );

    let session_id = create_session(&app).await;
    let (status, _) = append_text(&app, &session_id, "user", "need search").await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) =
        append_payload(&app, &session_id, assistant_tool_call_payload("call_1")).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = append_payload(&app, &session_id, tool_result_payload("call_1")).await;
    assert_eq!(status, StatusCode::OK);
    let (status, body) = append_payload(&app, &session_id, tool_result_payload("call_1")).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(
        body["error"]
            .as_str()
            .map(|text| text.contains("already resolved"))
            .unwrap_or(false),
        "duplicate tool result should be rejected"
    );
}

#[tokio::test]
async fn scenario_3_compression_timeout_degrades_and_merges_pending_without_loss() {
    let config = make_config(1, 0, 1, 0, 3600);
    let llm = Arc::new(MockLlm {
        delay: Duration::from_millis(1500),
        outcome: MockOutcome::Success("too late summary".to_string()),
    });
    let (app, store) = build_test_app(config, llm);

    let session_id = create_session(&app).await;

    let (status, _) = append_text(&app, &session_id, "user", "u1").await;
    assert_eq!(status, StatusCode::OK);
    let (status, body) = append_text(&app, &session_id, "assistant", "a1").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["compression_triggered"], true);

    let (status, _) = append_text(&app, &session_id, "user", "u2").await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = append_text(&app, &session_id, "assistant", "a2").await;
    assert_eq!(status, StatusCode::OK);

    wait_until_compression_finishes(&store, &session_id, Duration::from_secs(4)).await;

    let (status, body) = fetch_context(&app, &session_id).await;
    assert_eq!(status, StatusCode::OK);
    let messages = body["messages"]
        .as_array()
        .expect("messages should be array");
    assert_eq!(messages.len(), 4);
    let contents: Vec<&str> = messages
        .iter()
        .filter_map(|message| message["content"].as_str())
        .collect();
    assert!(contents.contains(&"u1"));
    assert!(contents.contains(&"a1"));
    assert!(contents.contains(&"u2"));
    assert!(contents.contains(&"a2"));

    let has_summary = messages.iter().any(|message| {
        message["role"] == "system"
            && message["content"]
                .as_str()
                .map(|text| text.starts_with("[CONTEXT SUMMARY]"))
                .unwrap_or(false)
    });
    assert!(!has_summary, "failed compression should not inject summary");
}

#[tokio::test]
async fn scenario_4_append_during_compression_goes_to_pending_and_fetch_sees_full_view() {
    let config = make_config(1, 0, 2, 0, 3600);
    let llm = Arc::new(MockLlm {
        delay: Duration::from_millis(600),
        outcome: MockOutcome::Success("summary".to_string()),
    });
    let (app, _store) = build_test_app(config, llm);

    let session_id = create_session(&app).await;

    let (status, _) = append_text(&app, &session_id, "user", "u1").await;
    assert_eq!(status, StatusCode::OK);
    let (status, body) = append_text(&app, &session_id, "assistant", "a1").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["compression_triggered"], true);

    let (status, _) = append_text(&app, &session_id, "user", "u2").await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = append_text(&app, &session_id, "assistant", "a2").await;
    assert_eq!(status, StatusCode::OK);

    let (status, body) = fetch_context(&app, &session_id).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["is_compressing"], true);

    let messages = body["messages"]
        .as_array()
        .expect("messages should be array");
    let contents: Vec<&str> = messages
        .iter()
        .filter_map(|message| message["content"].as_str())
        .collect();
    assert_eq!(body["stable_message_count"], 2);
    assert_eq!(body["pending_message_count"], 2);
    assert_eq!(messages.len(), 4);
    assert!(contents.contains(&"u1"));
    assert!(contents.contains(&"a1"));
    assert!(contents.contains(&"u2"));
    assert!(contents.contains(&"a2"));
}

#[tokio::test]
async fn scenario_5_successful_compression_results_in_summary_plus_pending_and_clears_pending() {
    let config = make_config(1, 0, 2, 0, 3600);
    let llm = Arc::new(MockLlm {
        delay: Duration::from_millis(500),
        outcome: MockOutcome::Success("summary body".to_string()),
    });
    let (app, store) = build_test_app(config, llm);

    let session_id = create_session(&app).await;

    let (status, _) = append_text(&app, &session_id, "user", "u1").await;
    assert_eq!(status, StatusCode::OK);
    let (status, body) = append_text(&app, &session_id, "assistant", "a1").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["compression_triggered"], true);

    let (status, _) = append_text(&app, &session_id, "user", "u2").await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = append_text(&app, &session_id, "assistant", "a2").await;
    assert_eq!(status, StatusCode::OK);

    wait_until_compression_finishes(&store, &session_id, Duration::from_secs(4)).await;

    let session = store.get(&session_id).expect("session should exist");
    let guard = session.read().await;

    assert!(
        guard.pending.is_empty(),
        "pending must be drained after merge"
    );
    assert_eq!(guard.stable.len(), 3);
    assert!(guard.stable[0].is_context_summary());
    assert_eq!(guard.stable[1].content_text(), "u2");
    assert_eq!(guard.stable[2].content_text(), "a2");
    let success_trace = guard
        .traces
        .iter()
        .rev()
        .find(|trace| trace.kind == SessionTraceKind::CompressionSucceeded)
        .expect("compression success trace should exist");
    assert!(success_trace.message.contains("prompt input 2 messages"));
    assert!(success_trace
        .message
        .contains("compressed region 2 messages"));
    assert!(success_trace.message.contains("stable output 1 messages"));
    assert!(success_trace.message.contains("summary"));
    assert!(success_trace.message.contains("retained 0 recent messages"));
    let evaluation = guard
        .last_compression_evaluation
        .as_ref()
        .expect("last compression evaluation should be stored");
    assert_eq!(evaluation.prompt_input_message_count, 2);
    assert_eq!(evaluation.compressed_region_message_count, 2);
    assert_eq!(evaluation.stable_output_message_count, 1);
    drop(guard);

    let (status, body) = fetch_context(&app, &session_id).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body["last_compression_evaluation"]["prompt_input_message_count"],
        2
    );
    assert_eq!(
        body["last_compression_evaluation"]["compressed_region_message_count"],
        2
    );
    assert_eq!(
        body["last_compression_evaluation"]["stable_output_message_count"],
        1
    );
}

#[tokio::test]
async fn scenario_oversized_compression_summary_degrades_without_loss() {
    let config = make_config(1, 0, 2, 0, 3600);
    let llm = Arc::new(MockLlm {
        delay: Duration::ZERO,
        outcome: MockOutcome::Success("x".repeat(10_000)),
    });
    let (app, store) = build_test_app(config, llm);

    let session_id = create_session(&app).await;
    let (status, _) = append_text(&app, &session_id, "user", "u1").await;
    assert_eq!(status, StatusCode::OK);
    let (status, body) = append_text(&app, &session_id, "assistant", "a1").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["compression_triggered"], true);

    wait_until_compression_finishes(&store, &session_id, Duration::from_secs(2)).await;

    let (status, body) = fetch_context(&app, &session_id).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["summary_message_count"], 0);
    assert!(body["last_compression_evaluation"].is_null());
    let messages = body["messages"]
        .as_array()
        .expect("messages should be array");
    assert!(messages
        .iter()
        .any(|message| message["role"] == "user" && message["content"] == "u1"));
    assert!(messages
        .iter()
        .any(|message| message["role"] == "assistant" && message["content"] == "a1"));
    let traces = body["traces"].as_array().expect("traces should be array");
    assert!(traces
        .iter()
        .any(|trace| trace["kind"] == "compression_failed"
            && trace["message"]
                .as_str()
                .unwrap_or_default()
                .contains("compression summary did not reduce compressed region")));
}

#[tokio::test]
async fn scenario_fetch_after_compression_returns_summary_recent_detail_and_pending_detail() {
    let config = make_config(2, 1, 2, 0, 3600);
    let llm = Arc::new(MockLlm {
        delay: Duration::from_millis(500),
        outcome: MockOutcome::Success("summary for u1 a1".to_string()),
    });
    let (app, store) = build_test_app(config, llm);

    let session_id = create_session(&app).await;

    for (user_text, assistant_text) in [("u1", "a1"), ("u2", "a2")] {
        let (status, _) = append_text(&app, &session_id, "user", user_text).await;
        assert_eq!(status, StatusCode::OK);
        let (status, body) = append_text(&app, &session_id, "assistant", assistant_text).await;
        assert_eq!(status, StatusCode::OK);
        if assistant_text == "a2" {
            assert_eq!(body["compression_triggered"], true);
        }
    }

    let (status, _) = append_text(&app, &session_id, "user", "u3").await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = append_text(&app, &session_id, "assistant", "a3").await;
    assert_eq!(status, StatusCode::OK);

    wait_until_compression_finishes(&store, &session_id, Duration::from_secs(4)).await;

    let (status, body) = fetch_context(&app, &session_id).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["is_compressing"], false);
    assert_eq!(body["stable_message_count"], 5);
    assert_eq!(body["pending_message_count"], 0);
    assert_eq!(body["summary_message_count"], 1);

    let messages = body["messages"]
        .as_array()
        .expect("messages should be array");
    assert_eq!(messages.len(), 5);

    let contents: Vec<&str> = messages
        .iter()
        .filter_map(|message| message["content"].as_str())
        .collect();
    assert!(
        contents
            .iter()
            .any(|text| text.starts_with("[CONTEXT SUMMARY]") && text.contains("summary for u1 a1")),
        "compressed older detail should be represented by summary"
    );
    assert!(contents.contains(&"u2"));
    assert!(contents.contains(&"a2"));
    assert!(contents.contains(&"u3"));
    assert!(contents.contains(&"a3"));
    assert!(!contents.contains(&"u1"));
    assert!(!contents.contains(&"a1"));
}

#[tokio::test]
async fn scenario_stale_compression_result_does_not_overwrite_changed_stable_context() {
    let config = make_config(1, 0, 2, 0, 3600);
    let llm = Arc::new(MockLlm {
        delay: Duration::from_millis(300),
        outcome: MockOutcome::Success("stale summary".to_string()),
    });
    let (app, store) = build_test_app(config, llm);

    let session_id = create_session(&app).await;
    let (status, _) = append_text(&app, &session_id, "user", "u1").await;
    assert_eq!(status, StatusCode::OK);
    let (status, body) = append_text(&app, &session_id, "assistant", "a1").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["compression_triggered"], true);

    {
        let session = store.get(&session_id).expect("session should exist");
        let mut guard = session.write().await;
        guard.stable.push(Message::text(
            Role::System,
            "stable changed while compressing",
        ));
        guard.stable_revision = guard.stable_revision.saturating_add(1);
    }

    wait_until_compression_finishes(&store, &session_id, Duration::from_secs(2)).await;

    let (status, body) = fetch_context(&app, &session_id).await;
    assert_eq!(status, StatusCode::OK);
    let messages = body["messages"]
        .as_array()
        .expect("messages should be array");
    assert!(
        messages.iter().any(|message| message["content"]
            .as_str()
            .map(|content| content == "stable changed while compressing")
            .unwrap_or(false)),
        "stable mutation should be preserved"
    );
    assert_eq!(body["summary_message_count"], 0);
}

#[tokio::test]
async fn scenario_6_concurrent_100_sessions_append_without_deadlock() {
    assert_concurrent_session_appends(100).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "load"]
async fn scenario_6_concurrent_1000_sessions_append_without_deadlock() {
    assert_concurrent_session_appends(1_000).await;
}

#[tokio::test]
async fn scenario_7_ttl_expiration_removes_session_and_later_access_recreates_it() {
    let config = make_config(100, 2, 2, 0, 1);
    let llm = Arc::new(MockLlm {
        delay: Duration::ZERO,
        outcome: MockOutcome::Success("unused".to_string()),
    });
    let (app, store) = build_test_app(config, llm);
    store.clone().spawn_ttl_cleanup_with_interval(1);

    let session_id = create_session(&app).await;
    assert!(store.get(&session_id).is_some());

    sleep(Duration::from_secs(3)).await;
    assert!(
        store.get(&session_id).is_none(),
        "session should expire via ttl"
    );

    let (status, _) = append_text(&app, &session_id, "user", "recreated").await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        store.get(&session_id).is_some(),
        "session should be recreated on append"
    );
}

#[tokio::test]
async fn scenario_ttl_cleanup_skips_session_while_compressing() {
    let config = make_config(100, 2, 2, 0, 1);
    let llm = Arc::new(MockLlm {
        delay: Duration::ZERO,
        outcome: MockOutcome::Success("unused".to_string()),
    });
    let (app, store) = build_test_app(config, llm);
    store.clone().spawn_ttl_cleanup_with_interval(1);

    let session_id = create_session(&app).await;
    let session = store.get(&session_id).expect("session should exist");
    {
        let guard = session.write().await;
        guard.is_compressing.store(true, Ordering::SeqCst);
    }

    sleep(Duration::from_secs(3)).await;

    assert!(
        store.get(&session_id).is_some(),
        "ttl cleanup must not remove a session while compression is in progress"
    );
}

#[tokio::test]
async fn scenario_fetch_context_refreshes_last_accessed() {
    let config = make_config(100, 2, 2, 0, 3600);
    let llm = Arc::new(MockLlm {
        delay: Duration::ZERO,
        outcome: MockOutcome::Success("unused".to_string()),
    });
    let (app, store) = build_test_app(config, llm);

    let session_id = create_session(&app).await;
    let before = {
        let session = store.get(&session_id).expect("session should exist");
        let guard = session.read().await;
        guard.last_accessed
    };

    sleep(Duration::from_millis(10)).await;

    let (status, _) = fetch_context(&app, &session_id).await;
    assert_eq!(status, StatusCode::OK);

    let after = {
        let session = store.get(&session_id).expect("session should exist");
        let guard = session.read().await;
        guard.last_accessed
    };
    assert!(
        after > before,
        "fetching context should refresh session last_accessed"
    );
}

#[tokio::test]
async fn scenario_fetch_context_exposes_compression_windows() {
    let config = make_config(5, 2, 2, 0, 3600);
    let llm = Arc::new(MockLlm {
        delay: Duration::ZERO,
        outcome: MockOutcome::Success("unused".to_string()),
    });
    let (app, _store) = build_test_app(config, llm);

    let session_id = create_session(&app).await;
    let (status, body) = fetch_context(&app, &session_id).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["next_compress_at"], 5);
    assert_eq!(body["turns_until_compression"], 5);

    let (status, _) = append_text(&app, &session_id, "user", "hello").await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = append_text(&app, &session_id, "assistant", "world").await;
    assert_eq!(status, StatusCode::OK);

    let (status, body) = fetch_context(&app, &session_id).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["turn_count"], 1);
    assert_eq!(body["next_compress_at"], 5);
    assert_eq!(body["turns_until_compression"], 4);
}

#[tokio::test]
async fn scenario_8_tool_call_chain_crossing_stable_and_pending_boundary_is_valid() {
    let config = make_config(1, 0, 2, 0, 3600);
    let llm = Arc::new(MockLlm {
        delay: Duration::ZERO,
        outcome: MockOutcome::Success("summary".to_string()),
    });
    let (app, store) = build_test_app(config, llm);

    let session_id = "boundary-session".to_string();
    let session = store
        .get_or_create_with_id(&session_id, 1)
        .expect("session should be created");

    {
        let mut guard = session.write().await;
        guard.stable = vec![
            Message::text(Role::User, "u1"),
            Message {
                role: Role::Assistant,
                content: None,
                reasoning_content: None,
                tool_calls: Some(vec![ToolCall {
                    id: "call_1".to_string(),
                    call_type: "function".to_string(),
                    function: ToolFunction {
                        name: "search".to_string(),
                        arguments: "{\"q\":\"ctx\"}".to_string(),
                    },
                }]),
                tool_call_id: None,
                name: None,
            },
        ];
        guard.stable_revision = guard.stable_revision.saturating_add(1);
        guard.pending.clear();
        guard.turn_count = 0;
        guard.next_compress_at = 1;
        guard.is_compressing.store(true, Ordering::SeqCst);
    }

    let (status, body) = append_payload(&app, &session_id, tool_result_payload("call_1")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["compression_triggered"], false);

    let (status, body) = append_text(&app, &session_id, "assistant", "final").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["turn_count"], 1);
    assert_eq!(body["compression_triggered"], false);
}

#[tokio::test]
async fn scenario_9_fetch_during_compression_returns_quickly_without_waiting_llm() {
    let config = make_config(1, 0, 2, 0, 3600);
    let llm = Arc::new(MockLlm {
        delay: Duration::from_millis(900),
        outcome: MockOutcome::Success("summary".to_string()),
    });
    let (app, _store) = build_test_app(config, llm);

    let session_id = create_session(&app).await;

    let (status, _) = append_text(&app, &session_id, "user", "u1").await;
    assert_eq!(status, StatusCode::OK);
    let (status, body) = append_text(&app, &session_id, "assistant", "a1").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["compression_triggered"], true);

    let start = Instant::now();
    let (status, body) = fetch_context(&app, &session_id).await;
    let elapsed = start.elapsed();

    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["is_compressing"], true);
    assert!(
        elapsed < Duration::from_millis(50),
        "fetch should return quickly during compression, elapsed={elapsed:?}"
    );
}

#[tokio::test]
async fn scenario_10_threshold_keeps_triggering_every_n_completed_turns_after_compression() {
    let config = make_config(3, 2, 2, 0, 3600);
    let llm = Arc::new(MockLlm {
        delay: Duration::from_millis(20),
        outcome: MockOutcome::Success("summary".to_string()),
    });
    let (app, store) = build_test_app(config, llm);

    let session_id = create_session(&app).await;

    let mut trigger_turns = Vec::new();
    for idx in 1..=6 {
        let (status, _) = append_text(&app, &session_id, "user", &format!("u{idx}")).await;
        assert_eq!(status, StatusCode::OK);

        let (status, body) = append_text(&app, &session_id, "assistant", &format!("a{idx}")).await;
        assert_eq!(status, StatusCode::OK);

        if body["compression_triggered"] == Value::Bool(true) {
            trigger_turns.push(
                body["turn_count"]
                    .as_u64()
                    .expect("turn_count should be number"),
            );
            wait_until_compression_finishes(&store, &session_id, Duration::from_secs(2)).await;
        }
    }

    assert_eq!(
        trigger_turns,
        vec![3, 6],
        "compression should trigger at turn 3 and turn 6"
    );

    let (status, body) = fetch_context(&app, &session_id).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["turn_count"], 6);
    assert_eq!(body["is_compressing"], false);
}

#[tokio::test]
async fn scenario_11_keep_recent_zero_recompresses_full_window_except_persona() {
    let config = make_config(3, 0, 2, 0, 3600);
    let llm = Arc::new(MockLlm {
        delay: Duration::from_millis(20),
        outcome: MockOutcome::Success("summary".to_string()),
    });
    let (app, store) = build_test_app(config, llm);

    let (status, body) = call_json(
        &app,
        Method::POST,
        "/sessions",
        Some(json!({"system_prompt": "你是测试助手"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let session_id = body["session_id"]
        .as_str()
        .expect("session id is required")
        .to_string();

    let mut trigger_turns = Vec::new();
    for idx in 1..=6 {
        let (status, _) = append_text(&app, &session_id, "user", &format!("u{idx}")).await;
        assert_eq!(status, StatusCode::OK);

        let (status, body) = append_text(&app, &session_id, "assistant", &format!("a{idx}")).await;
        assert_eq!(status, StatusCode::OK);

        if body["compression_triggered"] == Value::Bool(true) {
            trigger_turns.push(
                body["turn_count"]
                    .as_u64()
                    .expect("turn_count should be number"),
            );
            wait_until_compression_finishes(&store, &session_id, Duration::from_secs(2)).await;
        }
    }

    assert_eq!(trigger_turns, vec![3, 6]);

    let (status, body) = fetch_context(&app, &session_id).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["turn_count"], 6);
    assert_eq!(body["compressed_turns"], 6);
    assert_eq!(body["is_compressing"], false);

    let messages = body["messages"]
        .as_array()
        .expect("messages should be array");
    assert_eq!(
        messages.len(),
        2,
        "only persona + latest summary should remain"
    );
    assert_eq!(messages[0]["role"], "system");
    assert_eq!(messages[0]["content"], "你是测试助手");
    assert_eq!(messages[1]["role"], "system");
    assert!(
        messages[1]["content"]
            .as_str()
            .map(|text| text.starts_with("[CONTEXT SUMMARY]"))
            .unwrap_or(false),
        "latest summary should be present"
    );
}

#[tokio::test]
async fn scenario_compression_error_path_with_retry_count_zero() {
    let config = make_config(1, 0, 2, 0, 3600);
    let llm = Arc::new(MockLlm {
        delay: Duration::from_millis(5),
        outcome: MockOutcome::Error("forced failure".to_string()),
    });
    let (app, store) = build_test_app(config, llm);

    let session_id = create_session(&app).await;
    let (status, _) = append_text(&app, &session_id, "user", "u1").await;
    assert_eq!(status, StatusCode::OK);
    let (status, body) = append_text(&app, &session_id, "assistant", "a1").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["compression_triggered"], true);

    wait_until_compression_finishes(&store, &session_id, Duration::from_secs(2)).await;
    let (status, body) = fetch_context(&app, &session_id).await;
    assert_eq!(status, StatusCode::OK);

    let messages = body["messages"]
        .as_array()
        .expect("messages array expected");
    assert_eq!(messages.len(), 2);
}

#[tokio::test]
async fn scenario_rust_service_does_not_serve_playground_assets() {
    let config = make_config(5, 2, 2, 0, 3600);
    let llm = Arc::new(MockLlm {
        delay: Duration::ZERO,
        outcome: MockOutcome::Success("hello from playground".to_string()),
    });
    let (app, _store) = build_test_app(config, llm);

    let (status, body) = call_text(&app, Method::GET, "/compressor").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(body.is_empty());

    let (root_status, root_body) = call_text(&app, Method::GET, "/").await;
    assert_eq!(root_status, StatusCode::NOT_FOUND);
    assert!(root_body.is_empty());

    let (config_status, _) = call_json(&app, Method::GET, "/demo/config", None).await;
    assert_eq!(config_status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn scenario_removed_legacy_page_routes_return_not_found() {
    let config = make_config(5, 2, 2, 0, 3600);
    let llm = Arc::new(MockLlm {
        delay: Duration::ZERO,
        outcome: MockOutcome::Success("hello from legacy aliases".to_string()),
    });
    let (app, _store) = build_test_app(config, llm);

    let (status, body) = call_text(&app, Method::GET, "/dashboard").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(body.is_empty());

    let (status, body) = call_text(&app, Method::GET, "/playground-example").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(body.is_empty());

    let (status, body) = call_text(&app, Method::GET, "/ex/dashboard").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(body.is_empty());

    let (status, body) = call_text(&app, Method::GET, "/ex/playground").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(body.is_empty());

    let (status, body) = call_text(&app, Method::GET, "/ctx-compressor-playground").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(body.is_empty());
}

#[tokio::test]
async fn scenario_demo_routes_and_permissive_cors_can_be_disabled() {
    let config = make_config_with_server_flags(false);
    let llm = Arc::new(MockLlm {
        delay: Duration::ZERO,
        outcome: MockOutcome::Success("demo disabled".to_string()),
    });
    let (app, _store) = build_test_app(config, llm);

    let (status, _) = call_json(&app, Method::GET, "/health", None).await;
    assert_eq!(status, StatusCode::OK);

    let (status, _) = call_text(&app, Method::GET, "/compressor").await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (status, _) = call_text(&app, Method::POST, "/demo/chat").await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (status, headers, _) =
        call_text_with_origin(&app, Method::GET, "/health", "https://example.com").await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        headers.get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none(),
        "disabled permissive CORS should not add access-control-allow-origin"
    );
}

#[tokio::test]
async fn scenario_single_router_exposes_core_routes_only_when_demo_is_disabled() {
    let config = make_config_with_server_flags(true);
    let llm = Arc::new(MockLlm {
        delay: Duration::ZERO,
        outcome: MockOutcome::Success("api only".to_string()),
    });
    let (app, _store) = build_test_app(config, llm);

    let (status, _) = call_json(&app, Method::GET, "/health", None).await;
    assert_eq!(status, StatusCode::OK);

    let (status, _) = call_json(&app, Method::POST, "/sessions", Some(json!({}))).await;
    assert_eq!(status, StatusCode::OK);

    let (status, _) = call_text(&app, Method::GET, "/compressor").await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (status, _) = call_text(&app, Method::GET, "/demo/config").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn scenario_sessions_endpoint_lists_active_sessions() {
    let config = make_config(5, 2, 2, 0, 3600);
    let llm = Arc::new(MockLlm {
        delay: Duration::ZERO,
        outcome: MockOutcome::Success("list sessions".to_string()),
    });
    let (app, _store) = build_test_app(config, llm);

    let session_a = create_session(&app).await;
    let session_b = create_session(&app).await;

    let (status, body) = call_json(&app, Method::GET, "/sessions", None).await;
    assert_eq!(status, StatusCode::OK);

    let sessions = body["sessions"]
        .as_array()
        .expect("sessions should be an array");
    assert!(
        sessions
            .iter()
            .any(|session| session["session_id"] == session_a),
        "session_a should be present"
    );
    assert!(
        sessions
            .iter()
            .any(|session| session["session_id"] == session_b),
        "session_b should be present"
    );
}

#[tokio::test]
async fn scenario_max_sessions_is_enforced_under_concurrent_creation() {
    let config = make_config_with_max_sessions(1);
    let llm = Arc::new(MockLlm {
        delay: Duration::ZERO,
        outcome: MockOutcome::Success("capacity test".to_string()),
    });
    let (app, store) = build_test_app(config, llm);

    let mut tasks = JoinSet::new();
    for _ in 0..20 {
        let app_clone = app.clone();
        tasks.spawn(async move {
            let (status, _body) = call_json_owned(
                app_clone,
                Method::POST,
                "/sessions".to_string(),
                Some(json!({})),
            )
            .await;
            status
        });
    }

    let mut created = 0usize;
    let mut rejected = 0usize;
    while let Some(result) = tasks.join_next().await {
        match result.expect("session creation task should complete") {
            StatusCode::OK => created += 1,
            StatusCode::SERVICE_UNAVAILABLE => rejected += 1,
            status => panic!("unexpected session creation status: {status}"),
        }
    }

    assert_eq!(created, 1);
    assert_eq!(rejected, 19);
    assert_eq!(store.len(), 1);
}

#[tokio::test]
async fn changing_system_and_user_during_compression_preserves_latest_instructions_and_all_pending_turns(
) {
    let config = make_config(1, 0, 2, 0, 3600);
    let (app, store) = build_test_app(
        config,
        Arc::new(MockLlm {
            delay: Duration::from_millis(250),
            outcome: MockOutcome::Success("older facts".into()),
        }),
    );
    let id = create_session(&app).await;
    let (status, _) = append_payload(&app, &id, json!({"role":"user","content":"old task with sufficiently detailed facts","system_prompt":"old policy"})).await;
    assert_eq!(status, StatusCode::OK);
    let (_, response) = append_text(&app, &id, "assistant", "completed old task").await;
    assert_eq!(response["compression_triggered"], true);
    for i in 0..3 {
        let (status, _) = append_payload(&app, &id, json!({"role":"user","content":format!("new goal {i}"),"system_prompt":format!("new policy {i}")})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            append_text(&app, &id, "assistant", &format!("new answer {i}"))
                .await
                .0,
            StatusCode::OK
        );
    }
    wait_until_compression_finishes(&store, &id, Duration::from_secs(2)).await;
    let (_, context) = fetch_context(&app, &id).await;
    assert_eq!(context["messages"][0]["content"], "new policy 2");
    assert_eq!(context["summary_message_count"], 1);
    assert_eq!(context["pending_message_count"], 0);
    assert_eq!(context["instruction_revision"], 4);
    let messages = context["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 8);
    for i in 0..3 {
        assert_eq!(messages[2 + i * 2]["content"], format!("new goal {i}"));
    }
    assert!(!context.to_string().contains("old policy"));
}

#[tokio::test]
async fn cleared_system_prompt_is_not_resurrected_by_compression() {
    let (app, store) = build_test_app(
        make_config(1, 0, 2, 0, 3600),
        Arc::new(MockLlm {
            delay: Duration::from_millis(100),
            outcome: MockOutcome::Success("summary".into()),
        }),
    );
    let id = create_session(&app).await;
    append_payload(
        &app,
        &id,
        json!({"role":"user","content":"first goal","system_prompt":"remove me"}),
    )
    .await;
    append_text(&app, &id, "assistant", "done").await;
    append_payload(
        &app,
        &id,
        json!({"role":"user","content":"new goal","system_prompt":""}),
    )
    .await;
    let (_, before) = fetch_context(&app, &id).await;
    wait_until_compression_finishes(&store, &id, Duration::from_secs(2)).await;
    let (_, after) = fetch_context(&app, &id).await;
    assert!(!after.to_string().contains("remove me"));
    assert_eq!(before["context_version"], after["context_version"]);
    assert_eq!(append_payload(&app, &id, json!({"role":"assistant","content":"continued", "expected_version":before["context_version"]})).await.0, StatusCode::OK);
}

#[tokio::test]
async fn stale_versions_cannot_write_into_modified_or_recreated_sessions() {
    let (app, _) = build_test_app(
        make_config(100, 2, 2, 0, 3600),
        Arc::new(MockLlm {
            delay: Duration::ZERO,
            outcome: MockOutcome::Success("unused".into()),
        }),
    );
    let id = create_session(&app).await;
    let (_, context) = fetch_context(&app, &id).await;
    append_text(&app, &id, "user", "current user").await;
    assert_eq!(append_payload(&app, &id, json!({"role":"assistant","content":"stale", "expected_version":context["context_version"]})).await.0, StatusCode::CONFLICT);
    let (_, context) = fetch_context(&app, &id).await;
    call_text(&app, Method::DELETE, &format!("/sessions/{id}")).await;
    append_text(&app, &id, "user", "recreated user").await;
    assert_eq!(append_payload(&app, &id, json!({"role":"assistant","content":"stale", "expected_version":context["context_version"]})).await.0, StatusCode::CONFLICT);
}

#[tokio::test]
async fn rejected_append_cannot_change_system_prompt_or_context_version() {
    let mut config = (*make_config(100, 2, 2, 0, 3600)).clone();
    config.server.max_session_bytes = 512;
    let (app, _) = build_test_app(
        Arc::new(config),
        Arc::new(MockLlm {
            delay: Duration::ZERO,
            outcome: MockOutcome::Success("unused".into()),
        }),
    );
    let id = create_session(&app).await;
    append_text(&app, &id, "system", "original policy").await;
    let (_, before) = fetch_context(&app, &id).await;
    assert_eq!(
        append_payload(
            &app,
            &id,
            json!({"role":"user","content":"x".repeat(1000),"system_prompt":"wrong policy"})
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    let (_, after) = fetch_context(&app, &id).await;
    assert_eq!(before["messages"], after["messages"]);
    assert_eq!(before["context_version"], after["context_version"]);
}

#[tokio::test]
async fn explicit_compaction_is_nonblocking_turn_aware_and_bounded() {
    let mut config = (*make_config(100, 0, 2, 0, 3600)).clone();
    config.compression.max_concurrent_jobs = 1;
    config.compression.max_queued_jobs = 1;
    let (app, store) = build_test_app(
        Arc::new(config),
        Arc::new(MockLlm {
            delay: Duration::from_millis(350),
            outcome: MockOutcome::Success("facts".into()),
        }),
    );
    let mut ids = Vec::new();
    for _ in 0..3 {
        let id = create_session(&app).await;
        assert_eq!(
            call_json(&app, Method::POST, &format!("/sessions/{id}/compact"), None)
                .await
                .0,
            StatusCode::OK
        );
        append_text(&app, &id, "user", "a long detailed user request").await;
        let path = format!("/sessions/{id}/compact");
        assert_eq!(
            call_json(&app, Method::POST, &path, None).await.0,
            StatusCode::CONFLICT
        );
        append_text(&app, &id, "assistant", "a complete detailed answer").await;
        ids.push(id);
    }
    for id in &ids[..2] {
        let result = tokio::time::timeout(
            Duration::from_millis(200),
            call_json(&app, Method::POST, &format!("/sessions/{id}/compact"), None),
        )
        .await
        .unwrap();
        assert_eq!(result.0, StatusCode::ACCEPTED);
        assert_eq!(result.1["scheduled"], true);
    }
    let (_, already_running) = call_json(
        &app,
        Method::POST,
        &format!("/sessions/{}/compact", ids[0]),
        None,
    )
    .await;
    assert_eq!(already_running["scheduled"], false);
    assert_eq!(
        call_json(
            &app,
            Method::POST,
            &format!("/sessions/{}/compact", ids[2]),
            None
        )
        .await
        .0,
        StatusCode::SERVICE_UNAVAILABLE
    );
    let (_, rejected) = fetch_context(&app, &ids[2]).await;
    assert_eq!(rejected["is_compressing"], false);
    assert_eq!(rejected["messages"].as_array().unwrap().len(), 2);
    for id in &ids[..2] {
        wait_until_compression_finishes(&store, id, Duration::from_secs(2)).await;
    }
    assert_eq!(
        call_json(
            &app,
            Method::POST,
            &format!("/sessions/{}/compact", ids[2]),
            None
        )
        .await
        .0,
        StatusCode::ACCEPTED
    );
}

fn _tool_message(call_id: &str) -> Message {
    Message {
        role: Role::Tool,
        content: Some(MessageContent::Text("result".to_string())),
        reasoning_content: None,
        tool_calls: None,
        tool_call_id: Some(call_id.to_string()),
        name: Some("search".to_string()),
    }
}
