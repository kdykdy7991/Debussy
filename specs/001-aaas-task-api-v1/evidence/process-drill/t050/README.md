# T050 迁移前后及回退 HTTP 兼容演练脚本快照（2026-11-12）

本目录是 T050 演练脚本的只读快照，不是产品代码，也不属于仓库构建/测试入口。
所有脚本只操作隔离的 PostgreSQL 数据库、专用 Redis 容器、本机回环端口 18865–18870
与临时目录 `/tmp/t050-drill`。不含生产凭据；`keys/` 下的假主密钥/假 Ed25519 密钥/
假管理 token 只存在于 `/tmp/t050-drill/keys`，未复制进仓库。

| 文件 | 用途 |
| --- | --- |
| `run-all.sh` | 全流程驱动：HEAD 迁移前基线 → 当前构建 0031 迁移后验证 → 回退模式 → 恢复普通模式 → 单实例锁探针 → 清理 |
| `prepare-db-0030.mts` | 新建隔离库并只应用 `0001`–`0030` 迁移 |
| `common.ts` | 环境常量、HTTP 调用、断言与等待辅助 |
| `snapshot.ts` | 迁移前后“旧数据不可变列”checksum 与 0031 行级不变量 |
| `10-create-base-fixtures.mts` | 用 HEAD（d0b847f）代码路径创建旧 Integration / 历史 Run / 平台 MCP secret / 旧 usage 事件 |
| `20-pre-baseline.mts` | 在 0030 库上启动 HEAD 完整 HTTP 服务并记录迁移前基线 |
| `15-create-inflight.mts` | 用 HEAD 代码路径创建 queued/running 历史 Run 并冻结迁移前快照 |
| `30-migration-check.mts` | 当前构建启动应用 0031 后：迁移只新增、旧行不变、在途 Run 的 Dispatcher 续跑语义 |
| `40-post-migration.mts` | 迁移后旧接口/旧凭据/旧投影复验；新 Key 创建与入口/隔离验证；保留回退用 queued Key Run |
| `50-rollback.mts` | `PI_AAAS_LEGACY_ONLY=1`：旧接口可用、新 Key HTTP 不可用、保留任务不被领取/凭据不被清理、数据不变 |
| `60-restore.mts` | 切回普通模式：迁移 no-op、保留 queued Key Run 被执行、历史结果不变 |
| `70-multi-instance.sh` | 第一个普通实例持锁时，第二个普通实例启动被租户 Dispatcher 锁拒绝（仅单实例互斥） |
| `start-service.sh` | 以构建产物 `packages/server/dist/web/cli.js` 启动完整 HTTP 服务 |
| `fake-model.mjs` | 假 OpenAI 兼容模型（确定性工具调用/慢响应标记） |
| `fake-mcp.mts` | 假 Streamable HTTP MCP，记录 Authorization 以证平台 secret 与任务凭据的使用 |
| `cleanup.sh` | 停止测试进程、删除专用 Redis 容器、删除临时库 |
| `results/*.log` | 本次正式跑的逐项断言日志（PASS/FAIL） |

## 复现前置：数据库连接串由环境变量提供（脚本不含明文口令）

证据脚本不保存本地测试库口令。复现前需设置环境变量 `PG_ADMIN_URL`，值为本机**一次性测试**
PostgreSQL 的管理库连接串（user/password/host/port/admin-db）：

```bash
export PG_ADMIN_URL='postgresql://<user>:<password>@127.0.0.1:5433/skdy_agent_test'
cd /tmp/t050-drill && bash run-all.sh
```

`common.ts` 的 `pgUrl(<db>)` 会在同一实例/凭据下切换到演练专用数据库；`run-all.sh`、
`start-service.sh`、`70-multi-instance.sh`、`cleanup.sh` 都要求 `PG_ADMIN_URL` 已导出，未
设置时立即报错退出，不会回退到任何内置口令。`cleanup.sh` 的恢复步骤同样使用该环境变量；
演练专用 Redis 容器、假模型/假 MCP 与临时密钥仍位于 `/tmp/t050-drill`，不写入仓库。

复现说明与逐项结果见 `docs/development/aaas-v1-t050-http-compat-2026-11-12.md`。
脚本依赖的构建副本路径 `/tmp/t050-build`（当前工作区构建）与 `/tmp/t050-head2`（HEAD
导出构建）属于临时目录，仓库中不保存。HEAD 构建在类型声明上与当前依赖存在一个仅类型的
构建阻断（`runtime/conversation-runtime.ts` 的事件 type 联合），正式跑前对该副本做了
**仅类型**修正（`PiSessionRuntimeEvent["type"]`，与工作区同源修正），不改变运行时行为；
`api-key-boundary.ts` 的格式化差异与实际哈希记录在该证据文档中。
