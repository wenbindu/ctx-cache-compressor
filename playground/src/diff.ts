import {
  fixtureCalls,
  expectedInputs,
  labels,
  sameJSON,
  type ModelContext,
  type Turn,
} from "./diff-fixture";
import { mountShell } from "./shell";

mountShell("diff");

type Metrics = {
  calls: number;
  full_input_bytes: number;
  stored_input_bytes: number;
  saved_percent: number;
  duration_ms: number;
};

type View = {
  session_id: string;
  context_version: string;
  turn_count: number;
  revision: number;
  context: ModelContext;
  metrics: Metrics;
  record?: Turn;
};

type Tab = "changes" | "patch" | "context" | "chat";
const fields = ["prompt", "messages", "tools", "parameters", "inputs"] as const;
const restored = new Map<number, ModelContext>();
const expected = new Map<number, ModelContext>();
const demoTurns = new Set<number>();
let session = "";
let version = "";
let turns: Turn[] = [];
let selectedTurn = 0;
let selectedCall = 0;
let tab: Tab = "changes";
let busy = false;
let fixtureIndex = 0;
let selectionRequest = 0;

function el<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element #${id}`);
  return element as T;
}

async function api<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data as T;
}

function status(text: string, error = false): void {
  el("status").hidden = !text;
  el("status").textContent = text;
  el("status").classList.toggle("alert-danger", error);
  el("status").classList.toggle("alert-secondary", !error);
  el("status").classList.toggle("error", error);
}

function controls(): void {
  for (const id of ["run", "step", "verify", "export", "prepare", "append"]) {
    const needsSession = id !== "run" && id !== "step";
    const finished = id === "step" && fixtureIndex >= labels.length;
    el<HTMLButtonElement>(id).disabled = busy || (needsSession && turns.length === 0) || finished;
  }
}

async function task(fn: () => Promise<void>): Promise<void> {
  if (busy) return;
  busy = true;
  controls();
  try {
    await fn();
  } catch (error) {
    status(error instanceof Error ? error.message : String(error), true);
  } finally {
    busy = false;
    controls();
  }
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = "") {
  const element = document.createElement(tag);
  element.textContent = text;
  element.className = className;
  return element;
}

function json(value: unknown): HTMLElement {
  return node("pre", JSON.stringify(value, null, 2), "json");
}

function bytes(value: number): string {
  return value < 1024 ? `${value} B` : `${(value / 1024).toFixed(2)} KB`;
}

async function create(): Promise<void> {
  const data = await api<{ session_id: string; context_version: string }>("/sessions", {
    mode: "context-diff",
  });
  selectionRequest++;
  session = data.session_id;
  version = data.context_version;
  turns = [];
  fixtureIndex = 0;
  selectedTurn = 0;
  selectedCall = 0;
  restored.clear();
  expected.clear();
  demoTurns.clear();
  el("sessionLabel").textContent = session.slice(0, 12);
  el("sessionLabel").title = session;
  el<HTMLTextAreaElement>("editor").value = "";
}

function update(data: View): void {
  version = data.context_version;
  if (data.record) turns.push(data.record);
  el("counts").textContent = `${data.turn_count} / ${data.revision}`;
  el("fullBytes").textContent = bytes(data.metrics.full_input_bytes);
  el("patchBytes").textContent = bytes(data.metrics.stored_input_bytes);
  el("saved").textContent = `${data.metrics.saved_percent.toFixed(1)}%`;
  el("duration").textContent = `${data.metrics.duration_ms.toFixed(2)} ms`;
}

async function loadRevision(revision: number): Promise<ModelContext> {
  // Replay through Go even when the browser already has this revision.
  const requestedSession = session;
  const data = await api<{ context: ModelContext }>(
    `/sessions/${requestedSession}/context-revisions/${revision}`,
  );
  // Revision numbers restart per session; a late response must not fill the new session's cache.
  if (session !== requestedSession) return data.context;
  const original = expected.get(revision);
  if (original && !sameJSON(original, data.context)) {
    throw new Error(`请求 ${revision} 的回放结果与原始输入不同`);
  }
  restored.set(revision, data.context);
  return data.context;
}

async function nextFixture(): Promise<void> {
  if (!session) await create();
  status(`正在保存第 ${fixtureIndex + 1} 轮…`);
  const data = await api<View>(`/sessions/${session}/context-turns`, {
    expected_version: version,
    completed: true,
    turn_id: turns.length + 1,
    calls: fixtureCalls(fixtureIndex),
  });
  demoTurns.add(turns.length);
  update(data);
  for (const call of data.record!.calls) {
    expected.set(call.revision, expectedInputs.get(call.revision)!);
    await loadRevision(call.revision);
  }
  fixtureIndex++;
  await select(turns.length - 1, 0);
  status(`已保存第 ${fixtureIndex} 轮`);
}

function renderTimeline(): void {
  el("timeline").replaceChildren(...turns.map((turn, index) => {
    const button = node("button", "", `list-group-item list-group-item-action turn${index === selectedTurn ? " active" : ""}`);
    button.type = "button";
    button.setAttribute("aria-pressed", String(index === selectedTurn));
    button.append(
      node("span", String(index + 1).padStart(2, "0"), "number"),
      node("strong", demoTurns.has(index) ? labels[index]! : `自定义第 ${index + 1} 轮`),
      node("span", `${turn.calls.length} 次请求 · ${index === 0 ? "完整快照" : "差分"}`),
    );
    button.onclick = () => showSelection(index, 0);
    return button;
  }));
}

function showSelection(turn: number, call: number): void {
  void select(turn, call).catch(error => status(String(error), true));
}

async function select(turn: number, call: number): Promise<void> {
  const request = ++selectionRequest;
  selectedTurn = turn;
  selectedCall = call;
  renderTimeline();
  const current = turns[turn]!.calls[call]!;
  const wanted = [current.revision];
  if (current.revision > 1) wanted.push(current.revision - 1);
  await Promise.all(wanted.filter(revision => !restored.has(revision)).map(loadRevision));
  // Clicking another turn can finish first; only the latest selection may repaint the view.
  if (request !== selectionRequest) return;

  el("title").textContent = `第 ${turn + 1} 轮 · ${demoTurns.has(turn) ? labels[turn] : "自定义输入"}`;
  el("revisionLabel").textContent = `请求 ${current.revision} · ${current.kind === "snapshot" ? "完整快照" : "差分"}`;
  el("callButtons").replaceChildren(...turns[turn]!.calls.map((item, index) => {
    const button = node("button", `请求 ${item.revision}`, `btn btn-outline-secondary${index === call ? " active" : ""}`);
    button.setAttribute("aria-pressed", String(index === call));
    button.onclick = () => showSelection(turn, index);
    return button;
  }));

  renderView();
}

function marked(before: string, after: string, side: "before" | "after"): HTMLElement {
  const oldChars = Array.from(before);
  const newChars = Array.from(after);
  let prefix = 0;
  let suffix = 0;
  while (prefix < oldChars.length && prefix < newChars.length && oldChars[prefix] === newChars[prefix]) {
    prefix++;
  }
  while (suffix < oldChars.length - prefix && suffix < newChars.length - prefix &&
         oldChars[oldChars.length - 1 - suffix] === newChars[newChars.length - 1 - suffix]) {
    suffix++;
  }
  // Highlight the changed span for reading; the actual patch is generated by Go.
  const chars = side === "before" ? oldChars : newChars;
  const result = node("p", "", "prompt-block");
  result.append(document.createTextNode(chars.slice(0, prefix).join("")));
  if (chars.length - prefix - suffix > 0) {
    result.append(node(side === "before" ? "del" : "ins", chars.slice(prefix, chars.length - suffix).join("")));
  }
  result.append(document.createTextNode(chars.slice(chars.length - suffix).join("")));
  return result;
}

function comparison(field: typeof fields[number], before: ModelContext | undefined, after: ModelContext): HTMLElement {
  const group = node("div", "", "comparison");
  for (const side of ["before", "after"] as const) {
    const box = node("section");
    box.append(node("h3", side === "before" ? "上次输入" : "本次输入"));
    if (field === "prompt") {
      const old = before?.prompt || [];
      const next = after.prompt;
      if (!before && side === "before") {
        box.append(node("p", "—", "prompt-block"));
      } else {
        for (let index = 0; index < Math.max(old.length, next.length); index++) {
          const content = side === "before" ? old[index]?.content : next[index]?.content;
          if (content !== undefined) {
            box.append(marked(old[index]?.content || "", next[index]?.content || "", side));
          }
        }
      }
    } else {
      box.append(json(side === "before" ? before?.[field] ?? null : after[field]));
    }
    group.append(box);
  }
  return group;
}

function renderChat(view: HTMLElement, turn: Turn, context: ModelContext): void {
  const user = [...context.messages].reverse().find(message => message.role === "user");
  if (user) {
    const bubble = node("div", String(user.content ?? ""), "bubble user");
    bubble.prepend(node("small", "用户"));
    view.append(bubble);
  }
  for (const call of turn.calls) {
    for (const message of call.output.messages) {
      if (message.tool_calls) {
        const card = node("div", `请求 ${call.revision} · 工具调用`, "tool-card");
        card.append(json(message.tool_calls));
        view.append(card);
      } else {
        const bubble = node("div", String(message.content ?? ""), "bubble");
        bubble.prepend(node("small", "老师"));
        view.append(bubble);
      }
    }
  }
  for (const message of context.messages.filter(item => item.role === "tool")) {
    view.append(node("div", `工具结果 · ${message.name}\n${message.content}`, "tool-card"));
  }
}

function renderView(): void {
  if (!turns.length) return;
  const turn = turns[selectedTurn]!;
  const call = turn.calls[selectedCall]!;
  const after = restored.get(call.revision);
  const before = restored.get(call.revision - 1);
  const view = el("view");
  if (!after) {
    view.replaceChildren(node("p", "读取中…", "empty-state"));
    return;
  }
  view.replaceChildren();
  switch (tab) {
    case "patch":
      view.append(json(turn));
      return;
    case "context":
      view.append(json(after));
      return;
    case "chat":
      renderChat(view, turn, after);
      return;
  }
  for (const field of fields) {
    view.append(node("h3", field, "field-heading"));
    view.append(before && sameJSON(before[field], after[field])
      ? node("div", "未变", "unchanged")
      : comparison(field, before, after));
  }
}

async function runExample(): Promise<void> {
  await create();
  for (let index = 0; index < labels.length; index++) await nextFixture();
  await select(3, 0);
  status("已载入 5 轮 / 6 次请求");
}

async function verify(): Promise<void> {
  for (const turn of turns) {
    for (const call of turn.calls) await loadRevision(call.revision);
  }
  status(`校验通过（${restored.size} 次请求）`);
}

function exportTurns(): void {
  const content = turns.map(turn => JSON.stringify(turn)).join("\n") + "\n";
  const link = node("a");
  link.href = URL.createObjectURL(new Blob([content], { type: "application/x-ndjson" }));
  link.download = `context-diff-${session.slice(0, 8)}.jsonl`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function prepare(): void {
  const last = turns.at(-1)!.calls.at(-1)!;
  const context = structuredClone(restored.get(last.revision)!);
  // The last reply belongs to this next input, never to the input that produced it.
  context.messages.push(...last.output.messages, { role: "user", content: "换种说法再讲讲～" });
  const output = { messages: [{ role: "assistant", content: "好，我们换个例子。" }] };
  el<HTMLTextAreaElement>("editor").value = JSON.stringify([{ context, output }], null, 2);
}

function safeNumbers(value: unknown): void {
  if (typeof value === "number" &&
      (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
    throw new Error("数字超出浏览器精确表示范围，请通过 API 提交原始 JSON。");
  }
  if (value && typeof value === "object") Object.values(value).forEach(safeNumbers);
}

async function append(): Promise<void> {
  const raw = el<HTMLTextAreaElement>("editor").value;
  const calls = JSON.parse(raw) as Array<{ context: ModelContext }>;
  safeNumbers(calls);
  if (!Array.isArray(calls) || calls.length === 0) throw new Error("calls 必须是非空数组");
  // Send the editor text unchanged to preserve JSON number literals.
  const data = await api<View>(`/sessions/${session}/context-turns`,
    `{"expected_version":${JSON.stringify(version)},"completed":true,"turn_id":${turns.length + 1},"calls":${raw}}`,
  );
  update(data);
  fixtureIndex = labels.length;
  for (const [index, call] of data.record!.calls.entries()) {
    expected.set(call.revision, calls[index]!.context);
    await loadRevision(call.revision);
  }
  await select(turns.length - 1, 0);
  status("已保存");
}

function selectTab(button: HTMLButtonElement): void {
  tab = button.dataset.tab as Tab;
  for (const item of document.querySelectorAll<HTMLButtonElement>("[data-tab]")) {
    item.classList.toggle("active", item === button);
    item.setAttribute("aria-selected", String(item === button));
    item.tabIndex = item === button ? 0 : -1;
  }
  el("view").setAttribute("aria-labelledby", button.id);
  renderView();
}

el("run").onclick = () => void task(runExample);
el("step").onclick = () => void task(nextFixture);
el("verify").onclick = () => void task(verify);
el("export").onclick = exportTurns;
el("prepare").onclick = prepare;
el("append").onclick = () => void task(append);

const tabs = [...document.querySelectorAll<HTMLButtonElement>("[data-tab]")];
for (const [index, button] of tabs.entries()) {
  button.onclick = () => selectTab(button);
  button.onkeydown = event => {
    let next = index;
    if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") next = (index + tabs.length - 1) % tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    else return;
    event.preventDefault();
    tabs[next]!.focus();
    selectTab(tabs[next]!);
  };
}

void api<{ status: string }>("/health").then(() => {
  el("health").textContent = "服务正常";
  el("serviceStatus").classList.add("online");
}).catch(() => {
  el("health").textContent = "未连接";
  el("serviceStatus").classList.add("offline");
  status("无法连接服务，请运行 ./service.sh start。", true);
});
controls();
