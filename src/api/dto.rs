use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::session::types::{
    CompressionEvaluationSnapshot, Message, MessageContent, Role, SessionTraceEvent, ToolCall,
};

#[derive(Debug, Clone, Deserialize)]
pub struct CreateSessionRequest {
    #[serde(default)]
    pub system_prompt: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CreateSessionResponse {
    pub session_id: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SessionListItemResponse {
    pub session_id: String,
    pub created_at: DateTime<Utc>,
    pub last_accessed: DateTime<Utc>,
    pub turn_count: u32,
    pub message_count: usize,
    pub is_compressing: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ListSessionsResponse {
    pub sessions: Vec<SessionListItemResponse>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AppendMessageRequest {
    /// Atomically replace active instructions when appending a user message.
    #[serde(default)]
    pub system_prompt: Option<String>,
    /// Reject stale writes, including writes into a recreated session.
    #[serde(default)]
    pub expected_version: Option<String>,
    pub role: Role,
    #[serde(default)]
    pub content: Option<MessageContent>,
    #[serde(default)]
    pub reasoning_content: Option<String>,
    #[serde(default)]
    pub tool_calls: Option<Vec<ToolCall>>,
    #[serde(default)]
    pub tool_call_id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
}

impl From<AppendMessageRequest> for Message {
    fn from(value: AppendMessageRequest) -> Self {
        Message {
            role: value.role,
            content: value.content,
            reasoning_content: value.reasoning_content,
            tool_calls: value.tool_calls,
            tool_call_id: value.tool_call_id,
            name: value.name,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct AppendMessageResponse {
    pub context_version: String,
    pub turn_count: u32,
    pub message_count: usize,
    pub compression_triggered: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct FetchContextResponse {
    pub context_version: String,
    pub instruction_revision: u64,
    pub session_id: String,
    pub messages: Vec<Message>,
    pub turn_count: u32,
    pub is_compressing: bool,
    pub compressed_turns: u32,
    pub next_compress_at: u32,
    pub turns_until_compression: u32,
    pub token_estimate: usize,
    pub stable_message_count: usize,
    pub pending_message_count: usize,
    pub summary_message_count: usize,
    pub latest_summary_preview: Option<String>,
    pub last_compression_evaluation: Option<CompressionEvaluationSnapshot>,
    pub last_compression_triggered_at: Option<DateTime<Utc>>,
    pub last_compression_finished_at: Option<DateTime<Utc>>,
    pub traces: Vec<SessionTraceEvent>,
}

#[derive(Debug, Clone, Serialize)]
pub struct HealthResponse {
    pub status: String,
    pub sessions: usize,
    pub version: String,
}
