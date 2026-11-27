# Context Diff v1

状态：**已实现 Go 引擎、API 和独立 Playground `/diff` 页面**。[English](./context-diff.md)

核心定义：首个模型输入保存完整上下文，后续输入保存相对上一版的可执行差分。重点跟踪 prompt、messages、tools、parameters 和其他重要 inputs。

```text
C_i = { prompt, messages, tools, parameters, inputs }
D_i = diff(C_(i-1), C_i)
apply(C_(i-1), D_i) == C_i
```

等号表示 JSON 值、字符串内容、数组顺序一致，不要求 HTTP 序列化空格和对象键顺序一致。编辑距离只是“变化有多大”的数值；这里需要的是能够还原内容的编辑操作。

## 完整上下文

| 字段 | 内容 | 差分方式 |
| --- | --- | --- |
| `prompt` | 按实际顺序排列的指令块，每块包含 `role`、`content`；保存渲染后的真实指令 | 块增删改，再对变化的文本做编辑 |
| `messages` | 本次请求实际携带的历史和当前用户输入 | 通常追加；编辑、插入、裁剪或摘要替换必须显式记录 |
| `tools` | 工具名称、描述、参数 schema 及其他定义字段 | 比较完整定义；同名工具也可能发生变化 |
| `parameters` | 实际 model、temperature、输出限制、tool_choice、输出格式等非密钥参数 | 按字段增删改，保留 provider 特有字段 |
| `inputs` | variables、额外请求字段、检索输入、不可变附件引用等 | 结构化差分；引用内容在约定保留期内必须可取回 |

快照必须包含这五个字段，即使值为空。缺失字段、`null`、`false`、`0`、空字符串和空容器必须区分。变量与数值由宿主程序直接复制，不经模型改写，也不经 float64 转换损失精度。

此规范化结构将指令块放在对话消息之前。接入适配器必须保持 provider 实际指令优先级和顺序；无法可逆映射的输入应暂时拒绝，不能悄悄移动穿插在历史里的指令。本草案并不声明兼容所有 provider 的原始请求结构。

API key、Authorization 等保留在 `.env.local` 或环境变量，不进入上下文记录。重试、超时属于运行元数据。`parameters.model` 记录实际使用的模型，不改变配置来源；示例中的 `fixture-model` 仅为占位符。

## 每个用户 turn 一个 JSON

顶层字段为 `schema`、`session_id`、`turn_id`、`calls`。通常 `calls` 只有一项；工具调用或多次 agent 调用可以有多项，每项分别记录输入和输出。

一次调用包含：

- `revision`：session 内从 1 连续递增的模型输入版本；与当前 HTTP `context_version` 是不同概念。
- `kind`：第一个输入为 `snapshot`，后续为 `patch`。
- 快照包含完整 `context`，不含 `diff_context`。
- 差分包含 `diff_context: {base_revision, ops}`，不含 `context`；基线必须是紧邻的上一输入版本。
- `output: {messages: [...]}`：本次调用有效完成的输出，独立于其输入。

上下文的时点是“调用模型之前”。本轮回复当时还不存在，不能倒填进本轮输入。只有下一次请求实际携带该回复时，它才通过 patch 进入 messages。回放程序不能自动追加 `output`。

工具请求是 assistant 输出；工具执行结果进入下一次请求的 messages。turn 内按顺序暂存各次调用，通过有效完成及应用的上下文版本检查后，原子提交完整 turn。未完成的流保留为 pending，不作为成功输出封存。Go 缓存服务不因此接管聊天、工具执行或流式编排。

## Patch 操作

路径采用 [RFC 6901 JSON Pointer](https://www.rfc-editor.org/rfc/rfc6901)，`~0` 表示 `~`，`~1` 表示 `/`。所有操作严格按数组顺序执行，后一个操作看到前一个操作的结果。

V1 使用 [RFC 6902](https://www.rfc-editor.org/rfc/rfc6902) 的 `add`、`remove`、`replace`、`test` 值操作语义，另增加 `splice_text`。本版本拒绝 `move`、`copy` 和未知操作。因此这是 **自定义 Context Diff 格式，不是完整标准 JSON Patch**，不能标为 `application/json-patch+json`。

路径必须指向 context 内的字段，不支持空路径替换整个文档；五个必填字段不能删除。数组下标基于当前中间状态，`-` 仅用于数组 `add`。`add` 要求父节点存在；其他三个标准操作要求目标存在。追加两条消息要写两个 `add`，不能把消息数组作为一个消息元素追加。

```json
{"op":"splice_text","path":"/prompt/1/content","start":2,"delete":"语文","insert":"历史"}
```

该操作把 `你是语文老师。` 变为 `你是历史老师。`：

1. 目标必须是字符串。`start` 是执行这一操作时字符串中的零基 **Unicode 标量值下标**，不是 UTF-8 字节下标，也不是 JavaScript 的 UTF-16 下标。
2. 从 `start` 开始的原文必须精确匹配 `delete`；不匹配则拒绝。空 `delete` 表示插入，空 `insert` 表示删除。
3. 不做 Unicode 归一化、不 trim、不模糊匹配；非法 Unicode 标量序列应拒绝。
4. 针对同一原文生成多处编辑时，应从后向前输出不重叠的操作，或逐次重新计算下标。回放始终按顺序执行。

此操作同样可用于消息文本和工具描述。大幅改写时，`replace` 某个字段可能比同时携带删除文本与插入文本更短。

未提及的路径保持不变；`ops: []` 表示输入完全未变。`replace /tools` 为 `[]` 表示清空工具；没有 tools 操作则保留原工具。工具定义表示“能调用什么”，实际调用及结果则记录在 output 和 messages 中。

## 生成与回放规则

1. 捕获实际完整输入，与上一份已还原输入比较；不能相对首轮或上一轮回复计算差分。
2. 对对象递归比较，对数组保持顺序。常见 messages 追加场景先检查精确公共前缀；工具定义即使名称相同也要比较其内部字段。
3. Go 实现先去掉共同文本前后缀，再以 Unicode 字符为单位做有界 LCS 对齐：单次文本比较最多 65,536 个单元，一次请求差分共用 1,000,000 单元预算。超出时退回单段中间文本替换，并按编码体积选择 splice 或字段 replace。Levenshtein 距离数值不能用于回放，最少编辑次数也不一定对应最少字节。
4. 按编码体积选择文本编辑或字段替换。`A → B → A` 仍然有两次变化，不能因为回到旧 prompt 就抹掉中间过程。
5. 在副本上依次应用 patch，检查 session、基线版本、操作、大小限制与最终形状。整个 turn 回放成功后才提交；错误保留原 head 和原始记录。
6. 保持一份已还原的最新上下文，避免 fetch 从头回放。历史版本目前在锁外从首份快照回放，checkpoint 是后续优化。TTL 和删除以完整 session 为单位，不会留下失去基线的 patch。

JSON 解码拒绝重复键、非法 Unicode 和超过 64 层的嵌套。数值保留十进制表示，单个数值最多 1,024 字符，比较过程不经 float64 或展开巨大指数。每轮最多 32 次调用，每次输出最多 256 条 assistant 消息，每个 patch 最多 4,096 操作。session 字节限制包含记录和最新上下文；中间状态回放工作量上限为该字节限制的 32 倍。V1 暂不定义哈希。

## API 与演示

通过 `POST /sessions {"mode":"context-diff"}` 创建会话，共用原有 TTL、删除、大小限制和 `context_version` 乐观版本检查。此模式保存无损差分；已有会话默认属于 `turn-summary`。对 diff 会话调用 `messages` 或 `compact` 返回 409。

| 路由 | 用途 |
| --- | --- |
| `POST /sessions/{id}/context-turns` | 从完整输入生成差分，或导入并验证一轮记录；整轮原子提交 |
| `GET /sessions/{id}/context-turns` | 获取记录、最新完整输入、版本与累计指标 |
| `GET /sessions/{id}/context-revisions/{revision}` | 回放某次请求的完整输入 |
| `GET /sessions/{id}/context` | diff 模式下返回最新完整输入及指标 |

生成请求包含 `expected_version`、`completed:true`、连续的 `turn_id` 和 `calls:[{context,output}]`。`context` 为上述五个字段，`output` 为 `{"messages":[完整 assistant 输出]}`。参考[英文文档的完整 JSON](./context-diff.md#api-and-demo)。

导入时，以 `record` 替代 `turn_id`/`calls`，仍需 `expected_version` 和 `completed:true`；record 的 session_id 必须匹配目标会话。客户端声明调用已经有效完成；服务验证消息形状并拒绝以待调用工具结束的最终输出，不执行或检查外部模型流本身。格式错误返回 400，旧版本或基线冲突返回 409，大小/工作量超限返回 413，版本不存在返回 404。整轮失败不会提交其中任何调用。差分计算在 session 锁外进行，提交时再次核对版本。

打开 `http://127.0.0.1:3000/diff`，点击「载入示例」或「追加一轮」。页面提交完整输入，由 Go 现场生成差分并回放，浏览器再与原始输入比较。可以查看变化对照、每轮 JSON、完整输入、模拟对话与工具结果，导出 JSONL，或自己修改下一轮输入和预设回复。原聊天 Playground 仍在 `/`。此演示不调用模型；浏览器编辑器拒绝不安全的大整数，大数请用原始 JSON API 提交。

服务启动后运行 `python3 scripts/context_diff_smoke.py`，验证生成、回放和错误回滚。Go 测试还覆盖原始手写 patch 导入、Unicode、数值保真、并发和原子提交。可用 `go test ./internal/contextdiff -run '^$' -bench BenchmarkFiveTurns -benchmem` 测量完整五轮生成与回放路径。

## 五轮样例与验收

[five-turns.jsonl](../testdata/context-diff/five-turns.jsonl) 有五行，每行恰好一个完整 turn JSON。[expected-contexts.json](../testdata/context-diff/expected-contexts.json) 给出六次请求分别应还原出的完整上下文；第二轮包含一次工具调用续接。

| 轮次 | 输入版本 | 验证内容 |
| --- | --- | --- |
| 1 | 1 | 语文老师，完整 prompt、messages、空 tools、参数和变量 |
| 2 | 2、3 | 换历史老师；增加 lookup_history；修改变量、tool_choice；追加消息；再追加工具调用和模拟结果 |
| 3 | 4 | 换数学老师；移除历史工具；修改 temperature 和变量；追加消息 |
| 4 | 5 | 老师不变，规则由提交前不给答案改为提交后可以确认答案 |
| 5 | 6 | 回到最初语文 prompt；移除数学模式，增加课程进度；追加消息 |

回复和工具结果均为人工编写的测试数据，没有调用真实模型或工具。样例优先覆盖变化类型，并未优化到最小 patch。原有晚餐聊天 fixture 保留。

验收应检查：所有输入逐一精确还原；本轮输出没有提前混入输入；同一 turn 的不同调用仍有独立输入；细小规则变化及回到旧 prompt 不丢失；错误基线、非法路径、文本不匹配及中途失败不能部分修改 head。补充中文/emoji 下标、工具 schema 单独变化、消息修改/裁剪、路径转义、大数、缺失/null/false/空值等用例。

## 与压缩的关系

这是无损差分表示，语义摘要是后续单独评测的一层。若摘要替换了实际请求里的 messages，这个替换也必须记录为显式差分；原始记录按配置的保留期保存。

调用模型之前，应用先还原出完整且受支持的 provider 请求。把自定义 patch 直接发给无状态模型接口，不会自动恢复历史。存储字节、差分生成/回放耗时和实际模型输入 token 必须分别统计。保持最新上下文已还原，使 append/fetch 不等待后台摘要；压缩仍仅在完整 turn 边界提交，保留当前指令和 pending 消息。
