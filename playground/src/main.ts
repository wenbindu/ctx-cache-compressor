import { loadFiveTurns } from "./fixture";
import { readSse } from "./sse";
import { mountShell, updateThemeLabel } from "./shell";

mountShell("chat");

type Language = "zh" | "en";

type ToolCall = {
  id: string;
  type: string;
  function: {
    name: string;
    arguments: string;
  };
};

type Message = {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | Array<{ type: string; text?: string }>;
  reasoning_content?: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
};

type Trace = {
  at: string;
  kind: string;
  message: string;
  turn_count: number;
  stable_count: number;
  pending_count: number;
};

type Evaluation = {
  duration_ms: number;
  queue_ms: number;
  input_bytes: number;
  output_bytes: number;
  saved_percent: number;
  before_tokens_estimate: number;
  after_tokens_estimate: number;
  turns: number;
};

type Context = {
  system_prompt: string;
  variables: Record<string, unknown>;
  auto_compress: boolean;
  last_compression_error: string;
  turns: Array<{
    id: number;
    prompt: string;
    variables: Record<string, unknown>;
    messages: Message[];
    complete: boolean;
  }>;
  compressed_memory: Array<{
    id: number;
    prompt_summary: string;
    summary: string;
    variables: Record<string, unknown>;
  }>;
  context_version: string;
  session_id: string;
  messages: Message[];
  turn_count: number;
  is_compressing: boolean;
  compressed_turns: number;
  next_compress_at: number;
  turns_until_compression: number;
  token_estimate: number;
  stable_message_count: number;
  pending_message_count: number;
  summary_message_count: number;
  latest_summary_preview?: string;
  last_compression_evaluation?: Evaluation;
  traces: Trace[];
};

type Session = {
  mode?: string;
  session_id: string;
  created_at: string;
  last_accessed: string;
  turn_count: number;
  message_count: number;
  is_compressing: boolean;
};

type DemoConfig = {
  chat: { model: string; base_url: string; credential_configured: boolean };
  compression: { provider_file?: string; every_n_turns: number; keep_recent_turns: number };
  default_system_prompt: string;
  recommended_poll_interval_ms: number;
};

const DEFAULT_TOOLS = [
  {
    type: "function",
    function: {
      name: "set_volume",
      description: "Set the speaker volume to a percentage.",
      parameters: {
        type: "object",
        properties: {
          volume: { type: "integer", minimum: 0, maximum: 100 },
          unit: { type: "string", enum: ["percent"] },
        },
        required: ["volume"],
        additionalProperties: false,
      },
    },
  },
];

const copy: Record<Language, Record<string, string>> = {
  zh: {
    chatPage: "对话压缩",
    diffPage: "上下文差分",
    chatModel: "聊天模型",
    noPrompt: "未设置提示词",
    toolCall: "调用工具",
    invalidVariables: "变量需要填写 JSON 对象",
    variables: "变量（JSON）",
    loadFixture: "载入示例",
    compressNow: "压缩",
    fixtureLoaded: "已载入 5 轮",
    compressionQueued: "压缩任务已排队",
    nothingToCompress: "没有可压缩的旧轮次",
    continueChat: "继续 / 重试",
    stopChat: "停止",
    compressionProvider: "压缩配置",
    streaming: "正在回复…",
    streamingTools: "正在接收工具调用参数",
    streamSaved: "回复已保存",
    streamInterrupted: "回复中断，消息已保留。点击「继续 / 重试」重新生成。",
    checking: "检查中",
    online: "服务正常",
    offline: "服务不可用",
    turns: "轮次",
    tokens: "估算 tokens",
    summaries: "摘要",
    nextCompression: "距下次压缩",
    conversation: "对话",
    noSession: "选择会话",
    newSession: "新建",
    emptyTitle: "暂无消息",
    toolResults: "工具结果",
    submitAndContinue: "提交并继续",
    systemPrompt: "本轮提示词",
    message: "消息",
    toolMode: "启用工具",
    refresh: "刷新",
    send: "发送",
    toolDefinition: "工具定义（JSON）",
    runtime: "模型配置",
    strategy: "自动压缩",
    compressionResult: "压缩结果",
    idle: "空闲",
    compressing: "压缩中",
    sessions: "会话",
    delete: "删除",
    traces: "运行记录",
    apiKeyReady: "已配置",
    apiKeyMissing: "未配置",
    noSummary: "尚未生成摘要",
    noSessions: "暂无会话",
    noTraces: "暂无事件",
    created: "会话已创建",
    deleted: "会话已删除",
    confirmDelete: "确定删除当前会话？",
    invalidTools: "工具定义需要填写 JSON 数组",
    requiredMessage: "请输入消息",
    requestFailed: "请求失败",
    messages: "条消息",
    turn: "轮",
    argument: "参数",
    result: "工具结果",
  },
  en: {
    chatPage: "Chat",
    diffPage: "Context diff",
    chatModel: "Chat model",
    noPrompt: "No prompt set",
    toolCall: "Tool call",
    invalidVariables: "Variables must be a JSON object",
    variables: "Turn variables (JSON)",
    loadFixture: "Load example",
    compressNow: "Compress",
    fixtureLoaded: "Loaded 5 turns",
    compressionQueued: "Compression queued",
    nothingToCompress: "No older turns available to compress",
    continueChat: "Continue / Retry",
    stopChat: "Stop",
    compressionProvider: "Compression config",
    streaming: "Replying…",
    streamingTools: "Receiving tool arguments",
    streamSaved: "Reply saved",
    streamInterrupted: "Generation incomplete. User message preserved; continue or retry.",
    checking: "Checking",
    online: "Service online",
    offline: "Service unavailable",
    turns: "Turns",
    tokens: "Est. tokens",
    summaries: "Summaries",
    nextCompression: "Until compression",
    conversation: "Conversation",
    noSession: "No session",
    newSession: "New",
    emptyTitle: "No messages yet",
    toolResults: "Enter tool results",
    submitAndContinue: "Submit & continue",
    systemPrompt: "System prompt",
    message: "Message",
    toolMode: "Enable tools",
    refresh: "Refresh",
    send: "Send",
    toolDefinition: "Tools definition JSON",
    runtime: "Model settings",
    strategy: "Strategy",
    compressionResult: "Compression result",
    idle: "Idle",
    compressing: "Compressing",
    sessions: "Sessions",
    delete: "Delete",
    traces: "Activity",
    apiKeyReady: "Configured",
    apiKeyMissing: "Missing",
    noSummary: "No summary yet",
    noSessions: "No cached sessions",
    noTraces: "No trace events",
    created: "Session created",
    deleted: "Session deleted",
    confirmDelete: "Delete the current session?",
    invalidTools: "Tools JSON is invalid",
    requiredMessage: "Enter a message",
    requestFailed: "Request failed",
    messages: "messages",
    turn: "turns",
    argument: "Arguments",
    result: "Tool result",
  },
};

const elements = {
  serviceStatus: byId<HTMLElement>("serviceStatus"),
  languageButton: byId<HTMLButtonElement>("languageButton"),
  sessionSelect: byId<HTMLSelectElement>("sessionSelect"),
  newSessionButton: byId<HTMLButtonElement>("newSessionButton"),
  deleteSessionButton: byId<HTMLButtonElement>("deleteSessionButton"),
  refreshButton: byId<HTMLButtonElement>("refreshButton"),
  messageList: byId<HTMLElement>("messageList"),
  composerForm: byId<HTMLFormElement>("composerForm"),
  systemPrompt: byId<HTMLTextAreaElement>("systemPrompt"),
  userMessage: byId<HTMLTextAreaElement>("userMessage"),
  sendButton: byId<HTMLButtonElement>("sendButton"),
  toolMode: byId<HTMLInputElement>("toolMode"),
  toolDefinition: byId<HTMLElement>("toolDefinition"),
  toolsJson: byId<HTMLTextAreaElement>("toolsJson"),
  pendingToolSection: byId<HTMLElement>("pendingToolSection"),
  pendingToolList: byId<HTMLElement>("pendingToolList"),
  submitToolResultsButton: byId<HTMLButtonElement>("submitToolResultsButton"),
  configModel: byId<HTMLElement>("configModel"),
  configBaseUrl: byId<HTMLElement>("configBaseUrl"),
  configApiKey: byId<HTMLElement>("configApiKey"),
  configStrategy: byId<HTMLElement>("configStrategy"),
  compressionState: byId<HTMLElement>("compressionState"),
  summaryPreview: byId<HTMLElement>("summaryPreview"),
  evaluation: byId<HTMLElement>("evaluation"),
  sessionList: byId<HTMLElement>("sessionList"),
  traceList: byId<HTMLElement>("traceList"),
  traceCount: byId<HTMLElement>("traceCount"),
  toast: byId<HTMLElement>("toast"),
  metricTurns: byId<HTMLElement>("metricTurns"),
  metricTokens: byId<HTMLElement>("metricTokens"),
  metricSummaries: byId<HTMLElement>("metricSummaries"),
  metricNext: byId<HTMLElement>("metricNext"),
};

let activeStream: AbortController | null = null;
let language: Language = localStorage.getItem("playground-language") === "en" ? "en" : "zh";
let currentSessionId = localStorage.getItem("playground-session") || "";
let currentContext: Context | null = null;
let modelConfig: DemoConfig | null = null;
let sessions: Session[] = [];
let pendingToolCalls: ToolCall[] = [];
let toolResultsSession = "";
const toolResultCards = new Map<string, { call: ToolCall; element: HTMLElement }>();
let pollInterval = 1_500;
let pollTimer: number | undefined;
let toastTimer: number | undefined;
let busy = false;

applyLanguage();
elements.toolsJson.value = JSON.stringify(DEFAULT_TOOLS, null, 2);
bindEvents();
void boot();

async function boot(): Promise<void> {
  await Promise.allSettled([loadConfig(), refreshHealth(), refreshSessions()]);
  if (currentSessionId) {
    await refreshContext(false, true);
  }
  schedulePoll();
}

function bindEvents(): void {
  elements.languageButton.addEventListener("click", () => {
    language = language === "zh" ? "en" : "zh";
    localStorage.setItem("playground-language", language);
    applyLanguage();
    renderAll();
  });

  elements.toolMode.addEventListener("change", () => {
    elements.toolDefinition.hidden = !elements.toolMode.checked;
  });
  byId("fixtureButton").addEventListener("click", () => void loadFixture());
  byId("compressButton").addEventListener("click", () => void compressNow());
  elements.newSessionButton.addEventListener("click", () => void createSession());
  elements.deleteSessionButton.addEventListener("click", () => void deleteCurrentSession());
  elements.refreshButton.addEventListener("click", () => void refreshAll(true));
  elements.composerForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void sendMessage();
  });
  elements.submitToolResultsButton.addEventListener("click", () => void submitToolResults());
  byId<HTMLButtonElement>("stopButton").addEventListener("click", () => activeStream?.abort());
  byId<HTMLButtonElement>("continueButton").addEventListener("click", () => void continueChat());
  elements.sessionSelect.addEventListener("change", () => {
    selectSession(elements.sessionSelect.value);
  });
}

async function loadConfig(): Promise<void> {
  const config = await api<DemoConfig>("/playground/config");
  modelConfig = config;
  renderConfig();
  elements.systemPrompt.value ||= config.default_system_prompt;
  pollInterval = Math.max(800, config.recommended_poll_interval_ms || 1_500);
}

function renderConfig(): void {
  if (!modelConfig) return;
  const { chat, compression } = modelConfig;
  elements.configModel.textContent = chat.model;
  elements.configBaseUrl.textContent = chat.base_url;
  elements.configBaseUrl.title = chat.base_url;
  byId("configCompression").textContent = compression.provider_file?.split(/[\\/]/).at(-1) || ".env.local / config";
  byId("configCompression").title = compression.provider_file || "";
  elements.configApiKey.textContent = t(chat.credential_configured ? "apiKeyReady" : "apiKeyMissing");
  elements.configStrategy.textContent = language === "zh"
    ? `每 ${compression.every_n_turns} 轮，保留最近 ${compression.keep_recent_turns} 轮`
    : `Every ${compression.every_n_turns} turns, keep ${compression.keep_recent_turns}`;
}

async function refreshHealth(): Promise<void> {
  try {
    await api<{ status: string }>("/health");
    setServiceStatus(true);
  } catch {
    setServiceStatus(false);
  }
}

async function refreshSessions(): Promise<void> {
  try {
    const response = await api<{ sessions: Session[] }>("/sessions");
    sessions = response.sessions.filter(session => session.mode !== "context-diff");
    if (currentSessionId && !sessions.some((item) => item.session_id === currentSessionId)) {
      currentSessionId = "";
      currentContext = null;
      localStorage.removeItem("playground-session");
    }
    renderSessions();
  } catch (error) {
    setServiceStatus(false);
    throw error;
  }
}

async function refreshContext(showError = true, syncInstructions = false): Promise<void> {
  if (!currentSessionId) {
    currentContext = null;
    renderContext();
    return;
  }

  try {
    currentContext = await api<Context>(
      `/sessions/${encodeURIComponent(currentSessionId)}/context`,
    );
    // Polls refresh history, not the next turn's draft. Sync editors only when explicitly requested.
    if (syncInstructions) {
      elements.systemPrompt.value = currentContext.system_prompt;
      byId<HTMLTextAreaElement>("variablesJson").value = JSON.stringify(currentContext.variables, null, 2);
    }
    renderContext();
    setServiceStatus(true);
  } catch (error) {
    if (showError) notify(errorMessage(error), true);
  }
}

async function refreshAll(showSuccess = false): Promise<void> {
  await Promise.allSettled([refreshHealth(), refreshSessions(), refreshContext(false)]);
  if (showSuccess) notify(t("refresh"));
}

async function createSession(): Promise<void> {
  if (busy) return;
  setBusy(true);
  try {
    const payload = elements.systemPrompt.value
      ? { system_prompt: elements.systemPrompt.value }
      : {};
    const response = await api<{ session_id: string }>("/sessions", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    selectSession(response.session_id, false);
    await refreshAll();
    notify(t("created"));
  } catch (error) {
    notify(errorMessage(error), true);
  } finally {
    setBusy(false);
  }
}

async function deleteCurrentSession(): Promise<void> {
  if (!currentSessionId || busy || !window.confirm(t("confirmDelete"))) return;
  setBusy(true);
  try {
    await api(`/sessions/${encodeURIComponent(currentSessionId)}`, { method: "DELETE" });
    currentSessionId = "";
    currentContext = null;
    localStorage.removeItem("playground-session");
    await refreshSessions();
    renderContext();
    notify(t("deleted"));
  } catch (error) {
    notify(errorMessage(error), true);
  } finally {
    setBusy(false);
  }
}

function configuredTools(): unknown[] | undefined {
  if (!elements.toolMode.checked) return undefined;
  const tools: unknown = JSON.parse(elements.toolsJson.value);
  if (!Array.isArray(tools) || tools.length === 0) throw new Error(t("invalidTools"));
  return tools;
}

async function sendMessage(): Promise<void> {
  if (busy) return;
  const userMessage = elements.userMessage.value;
  if (!userMessage.trim()) {
    notify(t("requiredMessage"), true);
    return;
  }
  try {
    await runChat({
      session_id: currentSessionId || undefined,
      user_message: userMessage,
      system_prompt: elements.systemPrompt.value,
      variables: configuredVariables(),
      tools: configuredTools(),
    });
  } catch (error) {
    notify(errorMessage(error), true);
  }
}

async function continueChat(): Promise<void> {
  if (busy || !currentSessionId) return;
  try {
    await runChat({ session_id: currentSessionId, continue: true, tools: configuredTools() });
  } catch (error) {
    notify(errorMessage(error), true);
  }
}

async function runChat(payload: Record<string, unknown>): Promise<void> {
  activeStream = new AbortController();
  setBusy(true);
  const section = byId("streamSection");
  const output = byId("streamOutput");
  const status = byId("streamStatus");
  section.hidden = false;
  output.textContent = "";
  status.textContent = t("streaming");
  let completed = false;
  try {
    const response = await fetch("/playground/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: activeStream.signal,
    });
    if (!response.ok) {
      const error = await response.json() as { error?: string };
      throw new Error(error.error || `HTTP ${response.status}`);
    }
    if (!response.body) throw new Error("missing stream body");
    // Context events include the full history, so allow larger frames than model deltas.
    for await (const event of readSse(response.body, 8 * 1024 * 1024, 2 * 1024 * 1024)) {
      const data = JSON.parse(event.data);
      if (event.event === "context" || event.event === "complete") {
        currentSessionId = data.session_id;
        localStorage.setItem("playground-session", currentSessionId);
        currentContext = data.context;
        if (event.event === "context" && !payload.continue) elements.userMessage.value = "";
        renderContext();
      }
      if (event.event === "delta") output.textContent += data.text;
      if (event.event === "tool_delta") status.textContent = t("streamingTools");
      if (event.event === "error") throw new Error(data.error);
      if (event.event === "complete") {
        completed = true;
        break;
      }
    }
    if (!completed) throw new Error(t("streamInterrupted"));
    status.textContent = t("streamSaved");
    section.hidden = true;
  } catch (error) {
    status.textContent = t("streamInterrupted");
    notify(activeStream.signal.aborted ? t("streamInterrupted") : errorMessage(error), true);
  } finally {
    activeStream = null;
    setBusy(false);
    await refreshAll();
  }
}

async function submitToolResults(): Promise<void> {
  if (!currentSessionId || pendingToolCalls.length === 0 || busy) return;
  const results = new Map(pendingToolCalls.map(call => [call.id,
    document.querySelector<HTMLTextAreaElement>(`[data-tool-result="${CSS.escape(call.id)}"]`)?.value.trim() || "{}",
  ]));
  setBusy(true);
  try {
    // Refresh the version before each write; already submitted results are skipped on retry.
    await refreshContext();
    for (const call of [...pendingToolCalls]) {
      await api(`/sessions/${encodeURIComponent(currentSessionId)}/messages`, {
        method: "POST",
        body: JSON.stringify({
          role: "tool",
          tool_call_id: call.id,
          name: call.function.name,
          content: results.get(call.id) || "{}",
          expected_version: currentContext?.context_version,
        }),
      });
      // Update the version without rerendering the form during submission.
      currentContext = await api<Context>(`/sessions/${encodeURIComponent(currentSessionId)}/context`);
    }
    setBusy(false);
    await continueChat();
  } catch (error) {
    notify(errorMessage(error), true);
  } finally {
    setBusy(false);
    await refreshContext(false);
  }
}

function selectSession(sessionId: string, refresh = true): void {
  if (activeStream) return;
  currentSessionId = sessionId;
  if (sessionId) localStorage.setItem("playground-session", sessionId);
  else localStorage.removeItem("playground-session");
  renderSessions();
  if (refresh) void refreshContext(true, true);
}

function renderAll(): void {
  renderConfig();
  renderSessions();
  renderContext();
}

function renderSessions(): void {
  elements.sessionList.replaceChildren();
  elements.sessionSelect.replaceChildren();

  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = t("noSession");
  elements.sessionSelect.append(placeholder);

  if (sessions.length === 0) {
    const empty = document.createElement("div");
    empty.className = "helper";
    empty.textContent = t("noSessions");
    elements.sessionList.append(empty);
  }

  for (const session of sessions) {
    const option = document.createElement("option");
    option.value = session.session_id;
    option.textContent = `${shortId(session.session_id)} · ${session.turn_count} ${t("turn")}`;
    elements.sessionSelect.append(option);

    const button = document.createElement("button");
    button.type = "button";
    button.className = `list-group-item list-group-item-action session-item${session.session_id === currentSessionId ? " active" : ""}`;
    button.addEventListener("click", () => selectSession(session.session_id));

    const id = document.createElement("span");
    id.className = "session-id";
    id.textContent = shortId(session.session_id);
    id.title = session.session_id;
    const count = document.createElement("span");
    count.className = "session-count";
    count.textContent = `${session.message_count} ${t("messages")}`;
    button.append(id, count);
    elements.sessionList.append(button);
  }

  elements.sessionSelect.value = currentSessionId;
  elements.deleteSessionButton.disabled = !currentSessionId || busy;
}

function renderContext(): void {
  const context = currentContext;
  if (!context) {
    renderEmptyContext();
    renderMetrics(null);
    renderCompression(null);
    renderTraces([]);
    renderPendingTools([]);
    return;
  }

  elements.messageList.replaceChildren();
  if (context.system_prompt) elements.messageList.append(renderMessage({ role: "system", content: context.system_prompt }));
  if (context.compressed_memory.length) elements.messageList.append(renderMessage({role: "assistant", content: "[CONTEXT SUMMARY]\n" + memoryText(context)}));
  for (const turn of context.turns) {
    const details = document.createElement("details");
    details.className = "turn-context";
    const title = document.createElement("summary");
    title.textContent = `${turn.id} · ${t("systemPrompt")}`;
    const body = document.createElement("pre");
    body.textContent = `${turn.prompt || t("noPrompt")}\n\n${JSON.stringify(turn.variables, null, 2)}`;
    details.append(title, body);
    elements.messageList.append(details);
    for (const message of turn.messages) elements.messageList.append(renderMessage(message));
  }
  if (context.messages.length === 0) renderEmptyContext();

  renderMetrics(context);
  renderCompression(context);
  renderTraces(context.traces);
  renderPendingTools(findPendingToolCalls(context.messages));
}

function renderEmptyContext(): void {
  elements.messageList.replaceChildren();
  const empty = document.createElement("div");
  empty.className = "empty-state";
  const title = document.createElement("strong");
  title.textContent = t("emptyTitle");
  empty.append(title);
  elements.messageList.append(empty);
}

function renderMessage(message: Message): HTMLElement {
  const article = document.createElement("article");
  const summary = messageText(message).startsWith("[CONTEXT SUMMARY]");
  article.className = `message ${message.role}${summary ? " summary" : ""}`;

  const role = document.createElement("div");
  role.className = "message-role";
  role.textContent = summary ? "summary" : message.role;

  const body = document.createElement("div");
  body.className = "message-content";
  const text = document.createElement("div");
  text.textContent = messageText(message) || (message.tool_calls?.length ? t("toolCall") : "—");
  body.append(text);

  for (const call of message.tool_calls || []) {
    const tool = document.createElement("div");
    tool.className = "tool-call";
    tool.textContent = `${call.function.name} (${call.id})\n${prettyJson(call.function.arguments)}`;
    body.append(tool);
  }

  if (message.tool_call_id) {
    const meta = document.createElement("div");
    meta.className = "message-meta";
    meta.textContent = `tool_call_id: ${message.tool_call_id}`;
    body.append(meta);
  }

  article.append(role, body);
  return article;
}

function renderMetrics(context: Context | null): void {
  elements.metricTurns.textContent = String(context?.turn_count || 0);
  elements.metricTokens.textContent = formatNumber(context?.token_estimate || 0);
  elements.metricSummaries.textContent = String(context?.summary_message_count || 0);
  elements.metricNext.textContent = !context ? "—" : context.auto_compress
    ? String(context.turns_until_compression)
    : language === "zh" ? "手动" : "Manual";
}

function renderCompression(context: Context | null): void {
  elements.compressionState.textContent = context?.is_compressing ? t("compressing") : t("idle");
  elements.compressionState.classList.toggle("active", Boolean(context?.is_compressing));
  elements.summaryPreview.textContent = context?.compressed_memory.length ? memoryText(context) : t("noSummary");

  byId<HTMLButtonElement>("compressButton").disabled = busy || !context || context.is_compressing || context.turns.at(-1)?.complete === false;
  const evaluation = context?.last_compression_evaluation;
  if (context?.last_compression_error) {
    elements.evaluation.textContent = context.last_compression_error;
  } else if (evaluation) {
    const duration = evaluation.duration_ms.toFixed(1);
    const queue = evaluation.queue_ms.toFixed(1);
    const saved = evaluation.saved_percent.toFixed(1);
    elements.evaluation.textContent = [
      language === "zh"
        ? `${evaluation.turns} 轮 · ${duration} ms（排队 ${queue} ms）`
        : `${evaluation.turns} turns · ${duration} ms (queue ${queue} ms)`,
      `${formatNumber(evaluation.input_bytes)} → ${formatNumber(evaluation.output_bytes)} bytes · ${saved}% ${language === "zh" ? "减少" : "saved"}`,
      `${t("tokens")}: ${formatNumber(evaluation.before_tokens_estimate)} → ${formatNumber(evaluation.after_tokens_estimate)}`,
    ].join("\n");
  } else {
    elements.evaluation.textContent = "—";
  }
}

function renderTraces(traces: Trace[]): void {
  elements.traceList.replaceChildren();
  elements.traceCount.textContent = String(traces.length);
  if (traces.length === 0) {
    const empty = document.createElement("div");
    empty.className = "helper";
    empty.textContent = t("noTraces");
    elements.traceList.append(empty);
    return;
  }

  for (const trace of [...traces].reverse().slice(0, 30)) {
    const item = document.createElement("div");
    item.className = "trace-item";
    const kind = document.createElement("div");
    kind.className = "trace-kind";
    kind.textContent = trace.kind;
    const message = document.createElement("div");
    message.className = "trace-message";
    message.textContent = trace.message;
    const time = document.createElement("div");
    time.className = "trace-time";
    time.textContent = `${formatTime(trace.at)} · turn ${trace.turn_count} · ${trace.stable_count}+${trace.pending_count}`;
    item.append(kind, message, time);
    elements.traceList.append(item);
  }
}

function renderPendingTools(calls: ToolCall[]): void {
  pendingToolCalls = calls;
  elements.pendingToolSection.hidden = calls.length === 0;
  if (toolResultsSession !== currentSessionId) {
    toolResultCards.clear();
    elements.pendingToolList.replaceChildren();
    toolResultsSession = currentSessionId;
  }

  const pendingIds = new Set(calls.map(call => call.id));
  for (const [id, card] of toolResultCards) {
    if (!pendingIds.has(id)) {
      card.element.remove();
      toolResultCards.delete(id);
    }
  }

  calls.forEach((call, index) => {
    let card = toolResultCards.get(call.id);
    if (!card || card.call.function.name !== call.function.name ||
        card.call.function.arguments !== call.function.arguments) {
      card?.element.remove();
      card = { call, element: renderToolResult(call) };
      toolResultCards.set(call.id, card);
    }
    // Polling must leave an unchanged textarea in place to preserve typing and focus.
    const current = elements.pendingToolList.children[index] ?? null;
    if (current !== card.element) elements.pendingToolList.insertBefore(card.element, current);
  });
}

function renderToolResult(call: ToolCall): HTMLElement {
  const card = document.createElement("div");
  card.className = "tool-result-card";
  const title = document.createElement("div");
  title.className = "tool-result-title";
  const name = document.createElement("span");
  name.textContent = call.function.name;
  const id = document.createElement("span");
  id.textContent = call.id;
  title.append(name, id);

  const argsLabel = document.createElement("div");
  argsLabel.dataset.i18n = "argument";
  argsLabel.textContent = t("argument");
  const args = document.createElement("div");
  args.className = "tool-call";
  args.textContent = prettyJson(call.function.arguments);

  const resultLabel = document.createElement("label");
  resultLabel.dataset.i18n = "result";
  resultLabel.textContent = t("result");
  const result = document.createElement("textarea");
  result.className = "form-control form-control-sm font-monospace";
  result.rows = 3;
  result.id = `tool-result-${call.id}`;
  resultLabel.htmlFor = result.id;
  result.dataset.toolResult = call.id;
  result.value = defaultToolResult(call);
  card.append(title, argsLabel, args, resultLabel, result);
  return card;
}

function findPendingToolCalls(messages: Message[]): ToolCall[] {
  const resolved = new Set(
    messages
      .filter((message) => message.role === "tool" && message.tool_call_id)
      .map((message) => message.tool_call_id as string),
  );
  return messages.flatMap((message) => message.tool_calls || []).filter((call) => !resolved.has(call.id));
}

function defaultToolResult(call: ToolCall): string {
  let args: unknown = call.function.arguments;
  try {
    args = JSON.parse(call.function.arguments);
  } catch {
    // Show malformed arguments as received.
  }
  return JSON.stringify({ ok: true, tool: call.function.name, received: args }, null, 2);
}

function applyLanguage(): void {
  document.documentElement.lang = language === "zh" ? "zh-CN" : "en";
  elements.languageButton.textContent = language === "zh" ? "EN" : "中";
  for (const node of document.querySelectorAll<HTMLElement>("[data-i18n]")) {
    const key = node.dataset.i18n;
    if (key && copy[language][key]) node.textContent = copy[language][key];
  }
  updateThemeLabel();
  void refreshHealth();
}

function setServiceStatus(online: boolean): void {
  elements.serviceStatus.classList.toggle("online", online);
  elements.serviceStatus.classList.toggle("offline", !online);
  const label = elements.serviceStatus.lastElementChild;
  if (label) label.textContent = online ? t("online") : t("offline");
}

function setBusy(next: boolean): void {
  busy = next;
  byId<HTMLButtonElement>("fixtureButton").disabled = next;
  renderCompression(currentContext);
  elements.sendButton.disabled = next;
  byId<HTMLButtonElement>("stopButton").disabled = activeStream === null;
  byId<HTMLButtonElement>("continueButton").disabled = next || !currentSessionId;
  elements.newSessionButton.disabled = next;
  elements.refreshButton.disabled = next;
  elements.submitToolResultsButton.disabled = next;
  elements.sessionSelect.disabled = next;
  elements.deleteSessionButton.disabled = next || !currentSessionId;
}

function schedulePoll(): void {
  if (pollTimer) window.clearTimeout(pollTimer);
  // Reschedule after each fetch to avoid overlapping polls on a slow service.
  pollTimer = window.setTimeout(async () => {
    if (!busy && !document.hidden) await refreshAll();
    schedulePoll();
  }, pollInterval);
}

async function api<T = unknown>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body) headers.set("content-type", "application/json");
  const response = await fetch(path, { ...init, headers });
  const contentType = response.headers.get("content-type") || "";
  const body = contentType.includes("application/json")
    ? await response.json()
    : await response.text();
  if (!response.ok) {
    const message = typeof body === "object" && body && "error" in body
      ? String((body as { error: unknown }).error)
      : String(body || `${response.status} ${response.statusText}`);
    throw new Error(message);
  }
  return body as T;
}

function notify(message: string, isError = false): void {
  if (toastTimer) window.clearTimeout(toastTimer);
  elements.toast.textContent = message;
  elements.toast.classList.toggle("alert-danger", isError);
  elements.toast.classList.toggle("alert-secondary", !isError);
  elements.toast.classList.add("visible");
  toastTimer = window.setTimeout(() => elements.toast.classList.remove("visible"), 3_200);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : `${t("requestFailed")}: ${String(error)}`;
}

function messageText(message: Message): string {
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content.map((part) => part.text || "").filter(Boolean).join("\n");
  }
  return "";
}

function prettyJson(value: string): string {
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value;
  }
}

function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : date.toLocaleTimeString();
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat(language === "zh" ? "zh-CN" : "en-US").format(value);
}

function shortId(value: string): string {
  return value.length > 18 ? `${value.slice(0, 8)}…${value.slice(-6)}` : value;
}

function t(key: string): string {
  return copy[language][key] || key;
}

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element #${id}`);
  return element as T;
}

function configuredVariables(): Record<string, unknown> {
  const value: unknown = JSON.parse(byId<HTMLTextAreaElement>("variablesJson").value);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(t("invalidVariables"));
  return value as Record<string, unknown>;
}

async function loadFixture(): Promise<void> {
  if (busy) return;
  setBusy(true);
  try {
    currentSessionId = await loadFiveTurns(api);
    localStorage.setItem("playground-session", currentSessionId);
    await refreshSessions();
    await refreshContext(true, true);
    notify(t("fixtureLoaded"));
  } catch (error) {
    notify(errorMessage(error), true);
  } finally {
    setBusy(false);
  }
}

async function compressNow(): Promise<void> {
  if (busy || !currentSessionId || currentContext?.is_compressing) return;
  setBusy(true);
  try {
    const result = await api<{ is_compressing: boolean }>(
      `/sessions/${encodeURIComponent(currentSessionId)}/compact`, { method: "POST" },
    );
    await refreshContext();
    notify(t(result.is_compressing ? "compressionQueued" : "nothingToCompress"));
  } catch (error) {
    notify(errorMessage(error), true);
  } finally {
    setBusy(false);
  }
}

function memoryText(context: Context): string {
  return context.compressed_memory.map(memory => [
    `${t("turn")} ${memory.id} · ${memory.prompt_summary}`,
    memory.summary,
    `${t("variables")}: ${JSON.stringify(memory.variables)}`,
  ].join("\n")).join("\n\n");
}
