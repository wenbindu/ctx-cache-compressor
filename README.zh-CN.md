# ctx-cache-compressor

[English](./README.md)

> 会话上下文缓存＋按完整轮次异步压缩。

Rust 负责上下文状态和后台压缩；调用方负责聊天、流式输出、工具执行和模型行为。Bun + Vanilla TypeScript Playground 是独立的本地调试客户端，不属于生产核心服务。

## 核心保证

- `full context = stable + pending`；append / fetch 不等待压缩模型。
- 只压缩已完成的轮次，最近轮次保留原文。
- 压缩失败、摘要过大、结果过期，都保留已接收的历史。
- 当前 system prompt 保留原文，可以随每一条新 user 消息变化。
- 条件写入拒绝过期聊天结果，包括会话删除后重建的情况。

会话在进程内存中，按 TTL 过期。它不是持久数据库、Agent 运行时、LLM 网关，也不兼容 Redis 协议。

## 本地启动

```bash
./service.sh install
# 在 .env.local 分别设置 COMPRESSION_API_KEY 和 CHAT_API_KEY。
# 编辑 providers/compression.example.json 与 providers/chat.example.json，
# 或复制为已忽略的 *.local.json，并指定对应路径。
./service.sh build
./service.sh start
```

Rust 使用 8080 端口，Playground 默认地址为 `http://127.0.0.1:3000`。两个二进制可独立运行。`service.sh` 只在自己的进程中加载环境文件，不修改调用它的 shell。已有本地配置不会被覆盖，升级见下文。

```bash
# 只运行 Rust，不需要聊天凭据或 Bun：
COMPRESSION_API_KEY=... docker compose up --build
```

Compose 将 8080 绑定到本机回环地址，以只读方式挂载 provider / adapter 目录。容器只包含 Rust、Lua adapter 和压缩配置。API 没有内置鉴权，不应直接暴露公网。

## 核心 API

| 路由 | 职责 |
| --- | --- |
| `GET /health`、`GET /info` | 健康状态、运行配置，不返回凭据 |
| `POST /sessions` | 创建会话，可传 `system_prompt` |
| `GET /sessions`、`DELETE /sessions/{id}` | 列出 / 删除缓存会话 |
| `POST /sessions/{id}/messages` | 校验并追加消息，可附带版本条件 |
| `GET /sessions/{id}/context` | 获取合并上下文、版本、压缩状态及追踪 |
| `POST /sessions/{id}/compact` | 在完整轮次边界请求异步压缩 |

应用调用流程：

```text
追加 user + 当前 system prompt → 获取 context/version
→ 调用自己的聊天模型（向自己的界面流式输出）
→ 携带 expected_version 提交完整 assistant
```

追加示例：

```json
{
  "role": "user",
  "content": "目标改变了，现在重点分析部署。",
  "system_prompt": "你是一个简洁的基础设施助手。",
  "expected_version": "<GET context 返回的 context_version>"
}
```

不传 `system_prompt` 表示保留；传 `""` 表示清除。单独写入 `role=system` 只允许在空会话 / 完整轮次边界替换当前指令，不再作为历史消息追加。旧指令版本不是审计日志。user text 是普通历史，目标变化不会覆盖之前的 user 消息。

追加响应和上下文都有 `context_version`。写入时作为 `expected_version` 传回；冲突或会话过期返回 409，应重新获取并协调，不能盲目重试。压缩只改变历史表示，不改变该逻辑版本。兼容的无版本追加仍可自动创建会话。

`compact`：成功排队 / 正在压缩返回 202；没有可压缩内容返回 200；轮次未完成返回 409；队列满返回 503。它遵守 `keep_recent_turns`，不同步返回摘要。按轮次阈值自动触发仍然保留。

消息支持纯文本、文本 parts、函数工具调用和结果元数据。工具结果需要 `tool_call_id` 与 `name`；所有调用得到结果并收到最终 assistant 才完成一轮。不支持多模态内容。

## 聊天和压缩独立的 Lua provider

| 使用方 | 配置入口 | 示例凭据 |
| --- | --- | --- |
| Rust 后台压缩 | `compression.provider_file` | `COMPRESSION_API_KEY` |
| Bun Playground 聊天 | `PLAYGROUND_CHAT_PROVIDER_FILE` | `CHAT_API_KEY` |

两者使用相同 Lua 5.3 adapter ABI。已提供 OpenAI 兼容 Chat Completions 与 Anthropic Messages adapter，并不表示兼容所有厂商的所有接口。

profile 定义端点、模型、生成选项、脚本路径和凭据引用。Lua 只转换请求 / 响应 / 流事件；宿主负责 HTTP、凭据、超时和安全提交。新增 API 通过修改 profile 和脚本完成，不必修改或重新编译 Rust。每次模型调用检查文件；无效更新保留上一份有效版本；同一个请求固定使用同一份脚本直到解析完响应。

详见 [Lua 接口与约束](./docs/lua-adapters.md)。

## Playground 聊天流

`GET /playground/config` 与 `POST /playground/chat` **只属于 Bun**。Rust 不再有 `/demo/*` 或聊天生成接口。

流中的文本 / 工具参数只是临时展示；收到合法完成标记和结束原因后，才一次性追加完整 assistant。取消、截断、工具参数不完整，不提交半条回复。已接收的 user 消息保留，获取上下文后使用“继续 / 重试”。网络也可能在提交成功后断开，因此重试前必须先获取上下文。实际工具执行仍由调用方负责。

## 配置与升级

核心配置优先级：默认值 → `config.toml`（或 `--config PATH` / `CTX_CACHE_COMPRESSOR_CONFIG_FILE`）→ `CTX_CACHE_COMPRESSOR__...` 环境覆盖。核心阈值、资源限制在启动时加载，provider 在每次模型调用时检查更新。

```bash
ctx-cache-compressor --config config.example.toml --check-config
ctx-cache-compressor --version
```

`--check-config` 校验配置与 Lua 契约，不调用模型，不验证凭据和上游可用性。

从原先共用 `[llm]` 的版本迁移：

1. 设置 `compression.provider_file`，或环境变量 `CTX_CACHE_COMPRESSOR__COMPRESSION__PROVIDER_FILE`，指向压缩 profile。
2. 设置 `PLAYGROUND_CHAT_PROVIDER_FILE` 指向独立聊天 profile；将各自的凭据注入各自进程。
3. 把依赖 Rust `/demo/*` 的业务调用改成“追加 / 获取 / 调用模型 / 追加”的流程。
4. 将 `role=system` 视为当前指令更新，不作为历史追加。

未指定压缩 profile 时，旧 `[llm]` / `OPENAI_API_KEY` 仍通过内置 Lua adapter 工作，但**只用于压缩**。指定 profile 后，以 profile 为准，不借用旧凭据。Playground 不读取 Rust 模型配置。

## 开发与部署

```bash
./service.sh check
# Rust 格式/测试/构建 + Playground 类型检查/测试/独立二进制构建
```

测试使用模拟模型，本地 HTTP 集成测试需要监听临时回环端口，不需要真实 API key。

参阅 [架构与边界](./docs/project-overview.zh-CN.md)、[Lua ABI](./docs/lua-adapters.md)、[发布部署](./docs/release.md)。生产包不包含 Playground。
