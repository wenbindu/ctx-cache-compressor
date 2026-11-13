import { readSse } from "./sse";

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
  compressed_region_message_count: number;
  compressed_region_char_count: number;
  stable_output_message_count: number;
  stable_output_char_count: number;
  summary_char_count: number;
  retained_recent_message_count: number;
};

type Context = {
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
    continueChat: "继续 / 重试", stopChat: "停止", compressionProvider: "压缩配置",
    streaming: "生成中 · 尚未写入缓存", streamingTools: "正在接收工具调用参数",
    streamSaved: "完整回复已写入缓存", streamInterrupted: "生成未完成。已保留用户消息；可继续 / 重试。",
    localPlayground: "本地调试台",
    checking: "检查中",
    online: "服务正常",
    offline: "服务不可用",
    turns: "轮次",
    tokens: "估算 Tokens",
    stable: "Stable",
    pending: "Pending",
    summaries: "摘要",
    nextCompression: "距压缩",
    conversation: "对话",
    contextStream: "Context Stream",
    noSession: "暂无 Session",
    newSession: "新建",
    fullContext: "完整上下文",
    emptyTitle: "创建 Session 开始调试",
    emptyBody: "普通对话与 Tool Call 都会显示在同一条上下文流中。",
    toolResults: "模拟 Tool Result",
    submitAndContinue: "提交并继续",
    systemPrompt: "System Prompt",
    message: "消息",
    toolMode: "模拟 Tool Call",
    refresh: "刷新",
    send: "发送",
    toolDefinition: "Tools 定义 JSON",
    runtime: "运行配置",
    sharedModel: "独立模型",
    readOnly: "只读",
    strategy: "压缩策略",
    configHelp: "聊天由 Playground 调用，压缩由 Rust 调用，分别使用独立的 Lua provider 和凭据。",
    compression: "压缩观察",
    latestSummary: "最新摘要",
    idle: "空闲",
    compressing: "压缩中",
    sessions: "Sessions",
    delete: "删除",
    traces: "事件追踪",
    apiKeyReady: "已配置",
    apiKeyMissing: "未配置",
    noSummary: "尚未生成摘要",
    noSessions: "暂无缓存 Session",
    noTraces: "暂无事件",
    created: "Session 已创建",
    deleted: "Session 已删除",
    sent: "消息已完成",
    toolRequested: "模型返回了 Tool Call，请填写模拟结果",
    toolCompleted: "Tool Result 已提交并完成后续回答",
    confirmDelete: "确定删除当前 Session？",
    invalidTools: "Tools JSON 格式不正确",
    requiredMessage: "请输入消息",
    requestFailed: "请求失败",
    messages: "条消息",
    turn: "轮",
    argument: "参数",
    result: "模拟结果 JSON",
  },
  en: {
    continueChat: "Continue / Retry", stopChat: "Stop", compressionProvider: "Compression config",
    streaming: "Streaming · not yet committed", streamingTools: "Receiving tool arguments",
    streamSaved: "Complete response committed", streamInterrupted: "Generation incomplete. User message preserved; continue or retry.",
    localPlayground: "Local playground",
    checking: "Checking",
    online: "Service online",
    offline: "Service unavailable",
    turns: "Turns",
    tokens: "Est. tokens",
    stable: "Stable",
    pending: "Pending",
    summaries: "Summaries",
    nextCompression: "Until compression",
    conversation: "Conversation",
    contextStream: "Context Stream",
    noSession: "No session",
    newSession: "New",
    fullContext: "full context",
    emptyTitle: "Create a session to begin",
    emptyBody: "Chat and tool calls appear in the same context stream.",
    toolResults: "Simulated Tool Results",
    submitAndContinue: "Submit & continue",
    systemPrompt: "System prompt",
    message: "Message",
    toolMode: "Simulate tool call",
    refresh: "Refresh",
    send: "Send",
    toolDefinition: "Tools definition JSON",
    runtime: "Runtime config",
    sharedModel: "Independent models",
    readOnly: "Read only",
    strategy: "Strategy",
    configHelp: "Chat runs in Playground. Compression runs in Rust. Each uses its own Lua provider and credentials.",
    compression: "Compression",
    latestSummary: "Latest summary",
    idle: "Idle",
    compressing: "Compressing",
    sessions: "Sessions",
    delete: "Delete",
    traces: "Traces",
    apiKeyReady: "Configured",
    apiKeyMissing: "Missing",
    noSummary: "No summary yet",
    noSessions: "No cached sessions",
    noTraces: "No trace events",
    created: "Session created",
    deleted: "Session deleted",
    sent: "Message completed",
    toolRequested: "The model returned tool calls; provide simulated results",
    toolCompleted: "Tool results submitted and completion finished",
    confirmDelete: "Delete the current session?",
    invalidTools: "Tools JSON is invalid",
    requiredMessage: "Enter a message",
    requestFailed: "Request failed",
    messages: "messages",
    turn: "turns",
    argument: "Arguments",
    result: "Simulated result JSON",
  },
};

const elements = {
  serviceStatus: byId<HTMLElement>("serviceStatus"),
  languageButton: byId<HTMLButtonElement>("languageButton"),
  themeButton: byId<HTMLButtonElement>("themeButton"),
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
  metricStable: byId<HTMLElement>("metricStable"),
  metricPending: byId<HTMLElement>("metricPending"),
  metricSummaries: byId<HTMLElement>("metricSummaries"),
  metricNext: byId<HTMLElement>("metricNext"),
};

let activeStream: AbortController | null = null;
let language: Language = localStorage.getItem("playground-language") === "en" ? "en" : "zh";
let currentSessionId = localStorage.getItem("playground-session") || "";
let currentContext: Context | null = null;
let sessions: Session[] = [];
let pendingToolCalls: ToolCall[] = [];
let pollInterval = 1_500;
let pollTimer: number | undefined;
let toastTimer: number | undefined;
let busy = false;

initializeTheme();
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

  elements.themeButton.addEventListener("click", () => {
    const root = document.documentElement;
    const next = root.dataset.theme === "dark" ? "light" : "dark";
    root.dataset.theme = next;
    localStorage.setItem("playground-theme", next);
    updateThemeButton();
  });

  elements.toolMode.addEventListener("change", () => {
    elements.toolDefinition.hidden = !elements.toolMode.checked;
  });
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
  elements.configModel.textContent = config.chat.model;
  elements.configBaseUrl.textContent = config.chat.base_url;
  elements.configBaseUrl.title = config.chat.base_url;
  byId("configCompression").textContent = config.compression.provider_file || "Rust [llm] (compression only)";
  elements.configApiKey.textContent = config.chat.credential_configured
    ? t("apiKeyReady")
    : t("apiKeyMissing");
  elements.configStrategy.textContent = `${config.compression.every_n_turns} / keep ${config.compression.keep_recent_turns}`;
  elements.systemPrompt.value ||= config.default_system_prompt;
  pollInterval = Math.max(800, config.recommended_poll_interval_ms || 1_500);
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
    sessions = response.sessions;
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
    if (syncInstructions) {
      const first = currentContext.messages[0];
      elements.systemPrompt.value = first?.role === "system" && !messageText(first).startsWith("[CONTEXT SUMMARY]") ? messageText(first) : "";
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
  if (!userMessage.trim()) { notify(t("requiredMessage"), true); return; }
  try {
    await runChat({
      session_id: currentSessionId || undefined, user_message: userMessage,
      system_prompt: elements.systemPrompt.value, tools: configuredTools(),
    });
  } catch (error) { notify(errorMessage(error), true); }
}

async function continueChat(): Promise<void> {
  if (busy || !currentSessionId) return;
  try { await runChat({ session_id: currentSessionId, continue: true, tools: configuredTools() }); }
  catch (error) { notify(errorMessage(error), true); }
}

async function runChat(payload: Record<string, unknown>): Promise<void> {
  activeStream = new AbortController();
  setBusy(true);
  const section = byId("streamSection"), output = byId("streamOutput"), status = byId("streamStatus");
  section.hidden = false;
  output.textContent = "";
  status.textContent = t("streaming");
  let completed = false;
  try {
    const response = await fetch("/playground/chat", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(payload), signal: activeStream.signal,
    });
    if (!response.ok) {
      const error = await response.json() as { error?: string };
      throw new Error(error.error || `HTTP ${response.status}`);
    }
    if (!response.body) throw new Error("missing stream body");
    // Core context snapshots can exceed a provider delta's 256 KiB frame limit.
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
      if (event.event === "complete") { completed = true; break; }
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
    // Fetch after each write so partial submission failures can be retried safely.
    await refreshContext();
    for (const call of [...pendingToolCalls]) {
      await api(`/sessions/${encodeURIComponent(currentSessionId)}/messages`, {
        method: "POST",
        body: JSON.stringify({
          role: "tool", tool_call_id: call.id, name: call.function.name,
          content: results.get(call.id) || "{}", expected_version: currentContext?.context_version,
        }),
      });
      // Avoid replacing the remaining tool textareas before their values are submitted.
      currentContext = await api<Context>(`/sessions/${encodeURIComponent(currentSessionId)}/context`);
    }
    setBusy(false);
    await continueChat();
  } catch (error) { notify(errorMessage(error), true); }
  finally { setBusy(false); await refreshContext(false); }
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
  renderSessions();
  renderContext();
}

function renderSessions(): void {
  replaceChildren(elements.sessionList);
  replaceChildren(elements.sessionSelect);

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
    button.className = `session-item${session.session_id === currentSessionId ? " active" : ""}`;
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

  replaceChildren(elements.messageList);
  for (const message of context.messages) {
    elements.messageList.append(renderMessage(message));
  }
  if (context.messages.length === 0) renderEmptyContext();

  renderMetrics(context);
  renderCompression(context);
  renderTraces(context.traces);
  renderPendingTools(findPendingToolCalls(context.messages));
}

function renderEmptyContext(): void {
  replaceChildren(elements.messageList);
  const empty = document.createElement("div");
  empty.className = "empty-state";
  const title = document.createElement("strong");
  title.textContent = t("emptyTitle");
  const body = document.createElement("span");
  body.textContent = t("emptyBody");
  empty.append(title, body);
  elements.messageList.append(empty);
}

function renderMessage(message: Message): HTMLElement {
  const article = document.createElement("article");
  const summary = message.role === "system" && messageText(message).startsWith("[CONTEXT SUMMARY]");
  article.className = `message ${message.role}${summary ? " summary" : ""}`;

  const role = document.createElement("div");
  role.className = "message-role";
  role.textContent = summary ? "summary" : message.role;

  const body = document.createElement("div");
  body.className = "message-content";
  const text = document.createElement("div");
  text.textContent = messageText(message) || (message.tool_calls?.length ? "Tool call requested" : "—");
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
  elements.metricStable.textContent = String(context?.stable_message_count || 0);
  elements.metricPending.textContent = String(context?.pending_message_count || 0);
  elements.metricSummaries.textContent = String(context?.summary_message_count || 0);
  elements.metricNext.textContent = context ? String(context.turns_until_compression) : "—";
}

function renderCompression(context: Context | null): void {
  elements.compressionState.textContent = context?.is_compressing ? t("compressing") : t("idle");
  elements.compressionState.classList.toggle("active", Boolean(context?.is_compressing));
  elements.summaryPreview.textContent = context?.latest_summary_preview || t("noSummary");

  const evaluation = context?.last_compression_evaluation;
  elements.evaluation.textContent = evaluation
    ? [
        `compressed ${evaluation.compressed_region_message_count} messages / ${evaluation.compressed_region_char_count} chars`,
        `output ${evaluation.stable_output_message_count} messages / ${evaluation.stable_output_char_count} chars`,
        `summary ${evaluation.summary_char_count} chars · retained ${evaluation.retained_recent_message_count}`,
      ].join("\n")
    : "—";
}

function renderTraces(traces: Trace[]): void {
  replaceChildren(elements.traceList);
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
  replaceChildren(elements.pendingToolList);

  for (const call of calls) {
    const card = document.createElement("div");
    card.className = "tool-result-card";
    const title = document.createElement("div");
    title.className = "tool-result-title";
    const name = document.createElement("span");
    name.textContent = call.function.name;
    const id = document.createElement("span");
    id.textContent = call.id;
    title.append(name, id);

    const argsLabel = document.createElement("label");
    argsLabel.textContent = t("argument");
    const args = document.createElement("div");
    args.className = "tool-call";
    args.textContent = prettyJson(call.function.arguments);

    const resultLabel = document.createElement("label");
    resultLabel.textContent = t("result");
    const result = document.createElement("textarea");
    result.rows = 3;
    result.dataset.toolResult = call.id;
    result.value = defaultToolResult(call);
    card.append(title, argsLabel, args, resultLabel, result);
    elements.pendingToolList.append(card);
  }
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
    // Preserve provider output when arguments are not valid JSON.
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
  elements.userMessage.placeholder = language === "zh"
    ? "输入一条消息，观察上下文增长与压缩..."
    : "Enter a message and observe context growth and compression...";
  void refreshHealth();
}

function initializeTheme(): void {
  const stored = localStorage.getItem("playground-theme");
  const preferred = window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  document.documentElement.dataset.theme = stored === "light" || stored === "dark" ? stored : preferred;
  updateThemeButton();
}

function updateThemeButton(): void {
  elements.themeButton.textContent = document.documentElement.dataset.theme === "dark" ? "☀" : "☾";
}

function setServiceStatus(online: boolean): void {
  elements.serviceStatus.classList.toggle("online", online);
  elements.serviceStatus.classList.toggle("offline", !online);
  const label = elements.serviceStatus.lastElementChild;
  if (label) label.textContent = online ? t("online") : t("offline");
}

function setBusy(next: boolean): void {
  busy = next;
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
  elements.toast.classList.toggle("error", isError);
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

function replaceChildren(element: Element): void {
  element.replaceChildren();
}

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element #${id}`);
  return element as T;
}
