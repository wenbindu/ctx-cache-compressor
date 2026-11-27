# Go 架构与迁移说明

原 Rust 实现的模块覆盖会话、轮次校验、压缩规划、异步调度、API 和 Lua 协议适配。主要问题是系统提示词只有当前值：更新后无法知道旧回复对应的提示词。

Go 的 `internal/cache` 管理会话、轮次、HTTP 和后台压缩；`internal/contextdiff` 管理无损差分；`internal/provider` 管理原生 OpenAI/Anthropic 协议；`internal/config` 管理 TOML/JSON 与环境覆盖。Playground 继续独立负责流式聊天、Lua 聊天适配、模拟工具结果和调试。

每轮存储 `id / prompt / variables / messages / complete`。接受 user 时记录当时的提示词和变量；全部工具调用得到结果且最终 assistant 完成后，才可压缩。旧轮次不可变，新的 prompt 不会回写旧轮次。

模型输入是逐轮对应的提示词、变量和完整消息；输出是逐轮 `id / prompt_summary / summary`。Go 检查数量、顺序、ID 和非空内容，再附回该轮原始变量。摘要必须缩小，否则保留原文。变量使用 `json.RawMessage`，不会将大整数转为 float。提示词和消息摘要依然有损，语义质量需评估真实模型。

会话表和单会话分别有锁，网络调用期间不持有会话锁。调度器限制执行中和排队中的任务数量，队列满时立即返回。后台任务只替换选中旧轮次的前缀，保留期间新增的 pending 后缀和当前提示词。失败、超时、会话删除时不写回。逻辑版本由会话随机代号和递增修订号组成；压缩不改变该版本，旧流式请求不能写入重建会话。

fetch 返回原始保留轮次 `turns`、历史压缩记录 `compressed_memory` 和可给聊天模型使用的 `messages`。后者在 user 内容中加上历史提示词/变量标记，避免把旧提示词作为新的 system 指令。活动 system 原文保留。

已压缩记录不重复摘要，避免摘要递归漂移；存储仍随记录增长，达到字节上限会拒绝新写入。会话仅在进程内保存，有 TTL，不是持久化数据库。

简化内容：Go 压缩端去掉 Lua VM、自定义压缩脚本、递归摘要合并和自定义 prompt 模板，直接支持两种 HTTP 协议；Playground 的独立 Lua 聊天和流式提交保护保留。主要路由不变，新增轮次/变量/指标字段与 auto_compress；默认端口 8013。Rust 内存数据不迁移。

模型连接配置统一使用 `.env.local` 的 `COMPRESSION_*` 和 `CHAT_*`：非空值覆盖 profile，包括 Key、URL、模型 ID、协议、输出长度及温度。压缩环境 Key 也优先于旧内联 Key。修改后重启；profile 热重载会继续遵循环境覆盖。mock 测试会隔离真实模型地址和凭据。

验证命令：`./service.sh check`、`./service.sh bench`。覆盖五轮提示词/变量对应、并发写入、失败回退、队列、TTL、工具调用、版本保护、协议映射和流式聊天。完整边界及数据模型见 [英文架构](./project-overview.md)，性能见 [记录](./performance.md)。

## 代码阅读入口

可以按要修改的功能，从下面的入口往下看：

| 流程 | 入口文件 | 重点 |
| --- | --- | --- |
| 启动与退出 | [`main.go`](../cmd/ctx-cache-compressor/main.go)、[`config.go`](../internal/config/config.go) | `run` 加载配置，创建 provider、store 和 HTTP 服务；退出时先结束 HTTP 请求，再关闭 store。 |
| 消息写入与读取 | [`store.go`](../internal/cache/store.go)、[`model.go`](../internal/cache/model.go) | `Append` 校验消息顺序，在 user 开始一轮时保存提示词和变量；`Fetch` 返回当前上下文及版本。 |
| 后台压缩 | [`compression.go`](../internal/cache/compression.go)、[`provider.go`](../internal/provider/provider.go) | `schedule → compress → finish`：截取已完成轮次，在会话锁外调用模型，校验后替换选中的旧轮次。 |
| 差分轮次提交 | [`context_diff.go`](../internal/cache/context_diff.go)、[`ledger.go`](../internal/contextdiff/ledger.go) | `AppendContextTurn` 在锁外构建候选记录，重新检查版本后整轮提交；一个 turn 可以包含多次模型调用。 |
| 差分生成与回放 | [`diff.go`](../internal/contextdiff/diff.go)、[`patch.go`](../internal/contextdiff/patch.go)、[`json.go`](../internal/contextdiff/json.go) | `Generate` 限制对齐计算量并比较补丁大小；`Apply` 检查基准版本和编辑条件；`Ledger.At` 回放指定输入版本。 |
| 流式聊天 | [`chat.ts`](../playground/src/chat.ts)、[`chat-provider.ts`](../playground/src/chat-provider.ts)、[`sse.ts`](../playground/src/sse.ts) | `chatRoute` 先写入用户消息，展示流式片段，最后带 `expected_version` 提交完整回复；`CompletionAccumulator.complete` 拒绝未正常结束的流。 |
| 页面状态 | [`main.ts`](../playground/src/main.ts)、[`diff.ts`](../playground/src/diff.ts)、[`shell.ts`](../playground/src/shell.ts) | 聊天页轮询保留正在编辑的提示词；差分页忽略过期响应；导航和主题由公共 shell 管理。 |

两种存储模式各自有独立流程：`turn-summary` 走后台摘要，`context-diff` 走记录链和无损补丁。排查请求时，先确认会话的 mode。

## Context Diff 模式

新增 `internal/contextdiff`：严格 JSON 解码、Unicode 文本差分、有界 LCS 对齐、patch 回放和不可变 turn 记录。通过 `POST /sessions {"mode":"context-diff"}` 创建，原模式默认 `turn-summary`。

首个调用保存完整 `{prompt,messages,tools,parameters,inputs}`，后续保存相对上一输入的 patch；同一 turn 的多次调用归入同一个 JSON，输出单独保存。生成和历史回放在 session 锁外计算，提交时检查 expected_version 并原子替换；最新输入已还原，TTL/删除处理整条记录链。Go 不接管聊天编排或页面资源。协议、路由、限制与 `/diff` 演示见 [Context Diff](./context-diff.zh-CN.md)。
