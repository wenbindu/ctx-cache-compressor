# 架构与产品边界

[English](./project-overview.md)

## 设计结论

将项目定位为**有状态的上下文工具**，不是聊天服务。会话 ID、TTL、增量追加、获取上下文和异步压缩共同构成清晰的状态型契约。如果未来调用方只需要 `compress(messages)`，可以另加无状态入口，但当前没有实现，也不需要为此破坏现有缓存模型。

演进方向是：Rust 内嵌 HTML → 独立 Bun Playground → Rust 移除聊天编排。Lua 是协议适配点，不是新的 Agent 运行时。

```text
业务应用 / 本地 Playground
  ├─ append、fetch、compact ──► Rust 上下文服务
  │                              └─ 有界压缩调度器
  │                                  └─ 压缩 profile + Lua → 模型
  └─ 聊天 profile + Lua → 流式聊天模型
       └─ 完整 assistant + expected_version → Rust append
```

业务应用完全可以用自己的聊天 SDK。聊天 Lua 是 Playground 的示例实现，不是使用核心服务的前提。

## 职责划分

| 关注点 | 归属 |
| --- | --- |
| 消息结构、顺序、会话容量和 TTL | Rust 会话服务 |
| 当前指令、版本、stable/pending 一致性 | Rust 会话服务 |
| 压缩选择、压缩提示词、重试、安全替换 | Rust 压缩器 |
| 厂商请求格式、鉴权 header 描述、响应 / 事件映射 | 运维安装的 Lua |
| HTTP、读取凭据、重定向策略、资源与超时限制 | Rust / Bun 宿主 |
| 聊天提示词、流式 UI、工具执行、聊天重试 | 业务应用 / 本地 Playground |

不把聊天计费路由、Agent、任意 I/O 插件、工具执行或 UI 放回 Rust。也不为了“像 Nginx”照搬其多进程架构。值得借鉴的是：小型原生服务、显式配置、启动前校验、可重载扩展文件、非 root 部署、有界后台工作和可观察状态。

## 会话一致性

`stable` 保存当前指令、可选摘要和未压缩历史；后台压缩快照时，新消息写入 `pending`。获取始终返回二者，不等待模型。

完整轮次为 `user → assistant`，或 `user → assistant(tool_calls) → 工具结果 → … → 最终 assistant`。压缩期间允许继续产生新轮次，但选中的历史快照必须结束于完整边界。

区分三种版本：

- `stable_revision`：内部历史表示版本，防止过期压缩结果覆盖历史。
- `context_version`：消息追加 / 指令更新时变化的 UUID，作为外部条件写入令牌；仅压缩不变化。
- `instruction_revision`：用于观察当前指令更新次数的单调版本。

user 消息及其可选 system prompt 在同一把会话锁内校验、提交。压缩不摘要当前指令，提交时重新取**此时最新**的指令，不使用旧快照中的副本。因此更新指令不会无谓废弃历史压缩，也不会被旧结果覆盖。

不传 / 传 null 的 `system_prompt` 表示保留，空字符串表示清除。不保存旧 system prompt 原文。若历史角色 / 规则必须可审计，或换任务需要完全清空语义，应由业务归档或创建新会话；更新 system prompt 不等于清空旧历史。

## 压缩语义

输入为“已有摘要＋较早的完整轮次”，近期轮次保留原文，通过校验才替换。压缩比例的分母包含旧摘要，避免拿很大的旧摘要只与很短的新增对话比较，导致正常滚动摘要被拒绝。

压缩提示词明确把序列化历史当数据，优先保留较新的纠正和最终用户目标，不包含 provider reasoning 元数据。当前 system prompt 不作为可摘要历史传入。这些只是质量约束，不是对注入和语义损失的形式保证。摘要仍沿用 `[CONTEXT SUMMARY]` system 消息表示；调用方必须把它视为派生的、不可信的历史资料，而不是新的指令权威。

排队任务占用快照和容量名额，活跃模型调用另有限制。自动队列满时追加仍成功，后续完整轮次再尝试调度；显式 compact 则返回 503。任务失败会合回 pending，释放标志和名额。每次重试是新的模型调用，因此可以观察到更新后的有效 provider 配置。

## 流式与并发

只有 Bun 客户端调用聊天模型。SSE 分帧、分段 UTF-8、多行 data、工具参数拼接、结束原因和取消处理均在 Rust 外。完整合法的回复携带获取时的上下文版本条件写入。

Playground 限制同时进行的流，并在本进程内限制同会话一个流；已经输出的流不自动重试。其他客户端依赖版本比较协调，不受该本地锁保护。如果连接在提交成功后断开，需先获取上下文再继续。这里提供的是过期写保护，不是请求 exactly-once，也不是两个服务之间的持久事务。

## 代码地图

- `src/session/`：规范消息、校验、轮次解析、TTL 存储。
- `src/api/`：只有 sessions、append、fetch、compact、health/info。
- `src/compression/`：提示词、计划、调度、安全替换、诊断。
- `src/llm/`：压缩 trait、受限 Lua、复用 HTTP 连接。
- `adapters/`、`providers/`：共享 Lua 脚本与独立 JSON 配置。
- `playground/src/chat*.ts`、`lua-adapter.ts`、`sse.ts`：示例客户端编排和流处理。
- `playground/src/main.ts`：Vanilla TypeScript 调试界面。
- `service.sh`、Dockerfile、发布脚本：本地与生产生命周期。

## 仍然存在的限制

单进程内存缓存：重启丢会话，副本不共享状态；SIGTERM 优雅关闭 HTTP，但不持久化，也不保证排空全部压缩任务。会话字节上限是准入检查，不是精确进程内存核算；尚无全局 maxmemory / 淘汰策略。token 是字符估算，不是厂商 tokenizer。没有租户鉴权、持久幂等、真实语义质量评分，也不是可执行任意第三方代码的强沙箱。

公开生产部署前，需要网络隔离或鉴权、容量压测、目标模型的事实保留 / 新目标优先 / 工具结果 / 注入评测，以及容器和停机验证。“摘要更短”和“mock 测试通过”不代表事实准确。

详见 [Lua 契约](./lua-adapters.md) 与 [部署](./release.md)。
