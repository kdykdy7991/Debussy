# 隔离进程验收夹具

这些脚本是 2026-11-12 演练使用的原始夹具快照，**不是自动化发布或迁移脚本**。它们使用固定的本机路径、端口、测试数据库名和测试凭据，必须先检查并按隔离环境调整；禁止指向生产或共享业务库。`seed.mts` 和 `seed-mcp.mts` 会写数据库，重复执行不是幂等操作。密钥和 `fixture.json` 均为临时生成的测试值，不在本目录保存。

演练使用独立 PostgreSQL 数据库 `aaas_acceptance_20261112_1715`、独立 Redis 容器、临时目录 `/tmp/aaas-process-drill`，以及 `/tmp/aaas-isolated-build` 下从工作区复制并离线构建的代码。模型监听 18766，MCP 监听 18767，服务监听 18765。先生成临时 Ed25519 密钥、管理员令牌和 32 字节测试主密钥，配置 `PI_PUBLISHING_ENABLED`、`PI_DATABASE_URL`、`PI_REDIS_URL`、租户、令牌及签名密钥环境变量；以 `node packages/server/dist/web/cli.js` 启动隔离构建的正式入口。对照各脚本内的绝对路径进行调整，且不要使用其他服务的数据库或 Redis。

`fake-model-mcp.mjs` 和 `fake-mcp.mts` 提供本地可控模型和 MCP；`fake-mcp-stateful.mts` 对会话关闭延迟 15 秒。`seed*.mts` 创建测试配置、授权和待处理数据；`check-mcp`、`check-isolation`、`check-expiry`、`check-auth`、`check-init`、`check-echo`、`check-cancel-mcp`、`check-terminal` 和 `start-switch`/`check-switch` 分别执行对应探针。`SAME_KEY=1` 可让隔离探针两次请求使用同一 Key。部分脚本需要 `/tmp/aaas-process-drill/fixture.json` 与前一步生成的日志，执行顺序和结果见验收矩阵。

这些脚本保留了当次测试使用的假密钥字面量和环境约定；没有将管理员令牌、临时私钥、API Key 或数据库内容写入仓库。`check-cancel-mcp` 对连接断开和 MCP SDK 回调分别记录：曾因未观察到 SDK 回调而失败，后来确认 HTTP 连接被中断，但未将其改称为远程业务已终止。

2026-11-17 契约调整说明：本目录是历史证据快照，保留原样不改。`seed-mcp.mts`、`second-key.mts` 与 `t050/` 中调用 `setGrants`、`/{key_id}/grants` 接口或检查 `aaas_key_mcp_grants` 表的步骤属于当时的 Key 授权契约；该授权层现已移除，Server 范围改由执行配置定义。这些历史结果仅证明当时的行为，不代表当前实现；如需在新契约下重跑，须先按现行代码调整夹具（去掉授权步骤，改为执行配置范围与任务选择），不得直接照搬。
