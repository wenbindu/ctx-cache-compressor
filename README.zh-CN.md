# ctx-cache-compressor

**Context Diff 演示：**启动服务后打开 **http://127.0.0.1:3000/diff**，点击「载入示例」。Go 现场生成并回放 prompt、messages、tools 和参数的差分；五轮中文老师切换包含六次请求及模拟工具续接。演示不调用模型，无需 API key，可查看变化、导出每轮 JSON，或编辑下一轮输入。[协议与 API](./docs/context-diff.zh-CN.md)。

[English](./README.md)

Go 实现的会话上下文缓存，内置按轮次异步压缩。Bun + TypeScript Playground 独立运行，负责聊天、流式输出和调试。 两页共用 Bootstrap 5.3.9 样式、导航和左右栏布局，样式随程序本地打包，不依赖 CDN。

## 启动与重启

需要 Go 1.24+、Bun 1.4+；本地服务管理脚本还使用 Python 3 创建独立后台进程会话。

```bash
./service.sh install
# 在 .env.local 中配置两组模型的 Key、URL 和 Model ID
./service.sh build
./service.sh start
./service.sh status
./service.sh restart       # 或 ./service.sh start force
./service.sh logs core -f
./service.sh stop
```

Go API 固定为 **http://127.0.0.1:8013**，覆盖旧配置的其他端口；Playground 默认 **http://127.0.0.1:3000**，可用 `PLAYGROUND_PORT` 修改。

两个进程分别使用 `.run/ctx-cache-compressor.pid`、`.run/ctx-cache-playground.pid` 和同名 `.log` 文件。脚本有操作锁、PID 归属检查、端口冲突提示及健康检查；启动输出地址、PID、日志位置和失败原因，不会终止占用端口的其他项目。修改源码后先 build 再 restart。`BUN_BIN` 可指定 Bun 路径，install 保留已有本地配置。

## 模型配置统一放在 .env.local

编辑项目根目录下已被 Git 忽略的 `.env.local`，聊天和压缩分别配置：

```dotenv
COMPRESSION_API_KEY=你的压缩模型Key
COMPRESSION_BASE_URL=https://api.deepseek.com
COMPRESSION_MODEL=deepseek-v4-flash
COMPRESSION_ADAPTER=openai
COMPRESSION_MAX_TOKENS=2048
COMPRESSION_TEMPERATURE=0.2

CHAT_API_KEY=你的聊天模型Key
CHAT_BASE_URL=https://api.deepseek.com
CHAT_MODEL=deepseek-v4-flash
CHAT_ADAPTER=openai
CHAT_MAX_TOKENS=4096
CHAT_TEMPERATURE=0.7
```

`MODEL` 就是模型 ID；`BASE_URL` 填 API 基础地址（服务商要求时包含 `/v1`，不要填完整 `/chat/completions` 路径）。OpenAI 兼容接口用 `ADAPTER=openai`，Anthropic 用 `anthropic`。Key 要与 URL 对应；使用同一账号时两组可填相同 Key。

**非空的 `COMPRESSION_*` / `CHAT_*` 优先于 provider JSON 和旧 `[llm]` 配置。** 空值或未设置时保留下层配置。`COMPRESSION_API_KEY` 已配置就会覆盖旧内联 Key，不再需要额外选择 profile 来避开旧 Key。显式 Key 也会覆盖 profile 的凭据文件引用。聊天与压缩仍各自使用自己的 Key。

改完运行 `./service.sh restart`。脚本会加载 `.env.local`；直接启动 Go 二进制需要自行导出环境变量。Docker 使用 `docker compose --env-file .env.local up --build`，只转发压缩配置。

一般使用不必编辑两个 provider JSON。它们保留给自定义聊天 Lua、凭据文件等高级配置；需要时用 `compression.provider_file` / `CTX_CACHE_COMPRESSOR__COMPRESSION__PROVIDER_FILE` 和 `PLAYGROUND_CHAT_PROVIDER_FILE` 选择。修改 JSON 不会覆盖显式环境变量。

只运行 Go：`go run ./cmd/ctx-cache-compressor`。Docker：`COMPRESSION_API_KEY=... docker compose up --build`。生产镜像不含 Playground 或 Lua 运行时。API 无鉴权，应在可信本地/私有网络内使用。

## 修复：每轮拥有自己的提示词和变量

原实现只有一份当前系统提示词，更新时会丢失旧轮次对应的指令。现在每轮保存：

```text
Turn = id + 当轮 prompt + variables 快照 + user/assistant/tool messages + complete
```

接收 user 消息时原子记录提示词、变量；工具调用和结果属于同一轮，最终 assistant 回复后才算完成。下一轮修改提示词不会改写上一轮。

压缩输入包含每个旧轮次自己的 **prompt + variables + 全部消息**。模型分别输出该轮的 `prompt_summary` 和 `summary`；Go 检查 ID、顺序、覆盖范围，并直接附回原始变量，变量值不会经模型重写。大整数、嵌套结构、null 均按 JSON 值保留。提示词和消息正文属于有损摘要，模型语义质量需要实际评估。

最近 `keep_recent_turns` 轮原样保留；已经压缩的记录不重复摘要，减少漂移。活动系统提示词始终保持原文。缓存不是永久存储，也不是固定长度记忆：记录仍可能增长至会话字节上限。

压缩期间继续追加和读取；`full context = stable + pending`。失败、超时、不完整或没有缩小的摘要不替换原数据。后台压缩不改变逻辑版本，且不会覆盖并发写入、恢复已删除会话。

`context.messages` 可直接交给聊天模型：当前 system + assistant 历史摘要 + 带提示词/变量来源标记的近期消息。旧提示词是历史数据，不重新作为系统指令生效。`context.turns` 提供近期原始消息。

## 五轮示例与性能观察

点击 **载入示例**：创建关闭自动压缩的新会话，载入 [固定测试数据](./testdata/five-turns.json)。内容是中文微信式“下班约饭”：从商量吃什么，到改预算、改时间地点、朋友加入、最后确认。每轮提示词不同，时间、预算、人数和忌口有对应变量；回复是预设内容，不消耗聊天模型调用。

![载入五轮示例后的 Playground](./docs/playground.png)

展开各轮提示词和变量，再点 **压缩**，调用已配置的压缩模型。默认压缩 1–3 轮，4–5 轮保持原样。面板显示工作耗时、排队时间、压缩区域前后字节数/节省比例、完整上下文估算 token 数；失败原因也会显示。字节统计包含提示词和变量，token 只是字符估算，不是计费数据。

```bash
./service.sh check  # Go 格式、vet、竞态测试、构建和 Playground 验证
./service.sh bench  # 本地 mock 案例与基准，不代表实际模型性能
```

见 [性能记录](./docs/performance.md)。本地 mock 验证数据结构和并发安全，不能证明真实模型摘要的准确性。

服务启动后，可运行 `node playground/test/ui-smoke.cjs` 检查两页交互、JSONL 导出、键盘切换、手机布局，以及刷新和切换会话时的工具结果输入。需要 Playwright 和 Chrome；可用 `PLAYWRIGHT_MODULE` 指定已安装的 Playwright 包路径。测试使用预设数据，不调用模型，结束时只删除自己创建的会话。截图默认写入 `.run/ui/`，设置 `UPDATE_SCREENSHOTS=1` 可更新 `docs/` 中的 README 截图。

## API

| 路由 | 用途 |
| --- | --- |
| `GET /health`、`GET /info` | 健康与非敏感运行配置 |
| `POST /sessions` | 创建，可传 system_prompt / variables / auto_compress |
| `GET /sessions`、`DELETE /sessions/{id}` | 列表、删除 |
| `POST /sessions/{id}/messages` | 消息追加与可选版本条件写入 |
| `GET /sessions/{id}/context` | 消息、原始轮次、摘要、版本、指标、追踪 |
| `POST /sessions/{id}/compact` | 手动请求异步压缩 |

```json
{"role":"user","content":"改七点一刻吧，帮我确认下今晚怎么安排～","system_prompt":"像朋友发微信一样简短确认，以最新约饭时间为准。","variables":{"人数":3,"时间":"19:15","人均预算":50},"expected_version":"<context_version>"}
```

省略提示词/变量表示继承；空字符串清除提示词，空对象清除变量。变量作为 JSON 上下文传递，不做模板插值。两个字段仅允许在 user 追加时设置；独立 system 消息只能在空会话/已完成轮次边界更新提示词。

应用流程：追加 user → fetch 上下文/版本 → 调用聊天模型并流式展示 → 使用 `expected_version` 追加完整 assistant。版本过期或会话失效返回 409。兼容未带版本的 user/system 追加自动建会话。支持文字、文字 parts 和函数工具调用；工具结果需匹配未完成的 ID 与名称；拒绝多模态输入。

compact：202 已排队/执行中，200 无可压缩旧轮次，409 当前轮未完成，503 队列已满。仍遵循保留最近轮次配置。`auto_compress:false` 只关闭该会话的自动压缩。

## 配置与迁移

优先级：默认值 → config.toml / `--config FILE` / `CTX_CACHE_COMPRESSOR_CONFIG_FILE` → `CTX_CACHE_COMPRESSOR__...` 环境变量。支持 TOML/JSON；provider 相对路径以配置文件目录为基准。核心配置启动时加载，provider 每次调用重读，错误修改保留最近有效配置。

Go 压缩直接支持 `openai` / `anthropic` 协议；两个标准旧 Lua 路径可作为协议别名，但不再执行自定义压缩 Lua，也不使用旧的自定义压缩提示词模板。结构化输出契约固定。Playground 保留 Lua 聊天适配器与独立 CHAT_API_KEY。

未选择 provider 时兼容旧 `[llm]`，非空 COMPRESSION_API_KEY 优先于旧内联 key；两者均未设置时才回退 OPENAI_API_KEY。选择 provider 后不会借用旧 key。Rust 内存会话不做迁移，重启为空缓存；Rust 源码和构建系统已替换为 Go。API 主要路由保留，压缩评估改为字节/耗时字段，messages 增加轮次来源信息。

详见 [架构](./docs/project-overview.zh-CN.md)、[Context Diff 协议](./docs/context-diff.zh-CN.md)、[Provider](./docs/lua-adapters.md)、[发布](./docs/release.md)。

创建差分会话：`POST /sessions {"mode":"context-diff"}`。原会话默认 `turn-summary`。新路由：

| 路由 | 用途 |
| --- | --- |
| `POST /sessions/{id}/context-turns` | 带 expected_version 原子提交完整一轮；完整输入生成 patch，或导入 record |
| `GET /sessions/{id}/context-turns` | 记录、最新完整输入与指标 |
| `GET /sessions/{id}/context-revisions/{revision}` | 回放指定输入版本 |

差分模式的 `GET context` 返回最新五字段完整输入；`messages`/`compact` 返回 409。共用 session TTL 和字节限制。差分生成不调用模型，存储字节节省不代表 token 节省。
