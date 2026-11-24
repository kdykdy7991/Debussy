# AaaS V1 T050 迁移前后及回退 HTTP 兼容演练（2026-11-12）

本记录是 T050 的进程级验收证据。演练在隔离数据库上，用**两个构建产物**跑完整 HTTP 服务：
迁移前用 git HEAD（`d0b847f`）导出的旧代码构建，迁移后与回退/恢复用当前工作区代码构建
（最终定稿源码）。两次都通过 `node packages/server/dist/web/cli.js` 启动真实完整 HTTP
服务，**没有用直接组合 handler 代替服务进程**。测试用假模型、假 MCP 与临时假密钥，不涉及
生产环境、真实 Provider 或真实 MCP。

结论（本证据范围内）：**125 项断言全部通过、0 失败、0 未运行**（7 个阶段脚本 124 项 +
多实例探针 1 项）。T050 原定验收标准中可由本演练覆盖的部分已满足，可以勾选 T050；但
“真实发布形态的部署/切流/备份回退”和“高可用/故障切换”不在本轮授权与证据范围内，见
“未覆盖与限制”。

## 与既有证据的关系

- `docs/development/aaas-v1-rollback-drill-2026-11-12.md`：完成了**数据层**“前向升级 →
  写新 Key 数据 → 旧代码直连 DB → 重跑迁移”51 项断言，但明确“旧 HTTP 与 Dispatcher 未
  真正运行”。本演练补上了这一缺口。
- `docs/development/aaas-v1-acceptance-matrix-2026-11-12.md`“最新接续结果”：真实进程探针
  已覆盖新 Key 取消/过期/隔离；T050 尚缺“迁移前后以同一完整 HTTP 服务验证全部旧凭据及
  历史入口”，且旧执行链曾因无可用假模型而 `EXECUTION_FAILED`。本演练用假模型/假 MCP
  真正执行旧 Run，并给出迁移前 HEAD 完整服务基线 → 迁移后逐项对照。
- 本记录不能替代 T051 汇总、真实发布回退、备份/恢复安排或 HA 验证。

## 演练定义与边界

- **回退** = 保留 0031 schema 与新增数据，只把应用代码切到兼容模式
  （`PI_AAAS_LEGACY_ONLY=1`，同一构建、同一数据库）。迁移器只有正向脚本、无 down 迁移；
  本演练**不删列、不重写旧数据、不删除新增数据**。
- 回退窗口内旧代码不得承诺继续提供新接口：本演练验证新 Key HTTP 为 401/不可用。
- “迁移前”基线：数据库只应用 `0001`–`0030`，用 HEAD 旧代码构建的完整 HTTP 服务运行旧
  Integration 业务（Token 鉴权、prompt/input 提交、查询、取消、管理投影、平台 MCP secret、
  usage）。
- “迁移后”：同一数据库由当前构建的服务启动，启动时自动应用 `0031`；重复启动为 no-op。
- 多实例只验证**单实例互斥**（租户 Dispatcher 锁），不声称故障切换或高可用。

## 环境与版本

| 项 | 值 |
| --- | --- |
| 仓库 | `/home/hello/workspace/skdy-agent-acceptance`（分支 `feat/agent-orchestration`） |
| git HEAD | `d0b847f1fc5d818671261c8e3736ba67f95e91c6` |
| 工作区状态 | AaaS V1 为未提交改动；正式跑前定稿 `git status --porcelain` 150 条、状态摘要 sha256 `c617b7a0c84790861eb2bb11898953c62f948e2f01b7f823e145062be20f8f31` |
| 被测源码树 | `runtimes/pi/packages/server/src` 244 个文件，树摘要 sha256 `9134d0cd17cc9eb989365743592d70f8b264c3cfde7b7917c56e0cba7b1986eb` |
| 定稿关键文件 | `orchestration/store.ts` `427334ad1a9e4ad69e0f39e73db357a86d56c42c8420cc8265afb8850d6996cb`；`orchestration/api-key-boundary.ts` `96d0a7c940b9ed70403869de9260b1c79c44093d6b5b97a06568c36bf7e97b6c`（与 lead 定稿哈希一致） |
| 当前构建（迁移后/回退/恢复） | `/tmp/t050-build`，`npm run build:offline` 全量离线构建；`packages/server/dist/web/cli.js` sha256 `ab1e12211c3c3d2852968f4e89b7188c1e4d4cdac7e7ee646266fa28d0cce9a9`；`dist/index.js` `807b47cb39ba8c013d74abafbe664ac6f18f16c913157b2ba7913c1ded2b2cad`；`packages/server/dist` 全树 sha256 `cfabefee7879721b1d573a68660392f7b2b2e6627fbc953c8e7e66b7654fa7e2`；dist 内含 31 个迁移；`packages/coding-agent/dist/index.js` `de74c5324f2b38317eb3f9ae36ef47b41e130a4501637a0e5fce555a3e1c065b` |
| 迁移前 HEAD 构建 | `/tmp/t050-head2`：`git archive HEAD runtimes/pi` + 离线构建；`dist/web/cli.js` 与 index.js 哈希同入口文件；`packages/server/dist` 全树 sha256 `ac9e668db23beb351551c34a3c0b9dfb3733fbade9eccf47a519d8c96894bfa4`；dist 内含 29 个迁移（HEAD 无 0030/0031） |
| Node | v22.23.2；PostgreSQL 15.18（`127.0.0.1:5433`，本地测试实例） |
| 演练数据库 | `aaas_t050_20261112_1916`（独立数据库，tenant `3d0960ac-c351-4303-b874-c6b2df46cb04`；**保留供复核**） |
| Redis | 专用容器 `aaas-t050-redis-11121926`（`redis:7-alpine`，`127.0.0.1:18867`），演练结束后已停止并删除 |
| 临时密钥 | `/tmp/t050-drill/keys/`：假主密钥（32 字节 canonical base64）、假 Ed25519 密钥对、假管理 token；均为演练假值，未写入仓库 |
| 假模型 / 假 MCP | 假 OpenAI 兼容模型 `127.0.0.1:18866`；假 Streamable HTTP MCP `127.0.0.1:18868`（记录每个请求的 `Authorization`） |
| 服务端口 | 迁移前 HEAD 18865；迁移后当前构建 18865；回退 18869；第二实例 18870 |
| 证据脚本 | 仓库 `specs/001-aaas-task-api-v1/evidence/process-drill/t050/`（本次运行快照）；执行副本 `/tmp/t050-drill/` |

说明：HEAD 基线构建在 `runtime/conversation-runtime.ts` 使用了与工作区同源的**仅类型**修正
（`ConversationRuntimeEvent.type` 改为 `PiSessionRuntimeEvent["type"]`）以通过编译，不改变
运行时行为；该修正只存在于临时构建副本，未写入仓库。所有服务进程一律使用构建产物
`dist/web/cli.js`，`node --experimental-strip-types` 只用于夹具/验证脚本，未用于服务进程。

## 进程生命周期（PID / 端口 / 退出码）

| 进程 | 构建 | 模式 | 端口 | PID | 启动 | 停止 | 退出码 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| pre-baseline-head | HEAD `d0b847f` | 普通 | 18865 | 2610052 | 19:26:44 | SIGINT 19:26:49 | 0 |
| current-post | 当前构建 | 普通，启动自动应用 0031 | 18865 | 2610887 | 19:26:49 | SIGINT 19:26:56 | 0 |
| rollback | 当前构建 | `PI_AAAS_LEGACY_ONLY=1` | 18869 | 2611645 | 19:26:56 | SIGINT 19:27:05 | 0 |
| restore | 当前构建 | 普通 | 18865 | 2612870 | 19:27:05 | SIGINT 19:27:10 | 0 |
| second-instance | 当前构建 | 普通（锁探针） | 18870 | 一次性前台进程 | 19:27:08 左右 | 启动失败自动退出 | **1**（`Another orchestration dispatcher already owns this tenant`） |

所有 SIGINT 关闭均正常退出（exit 0），无 SIGKILL。

## 阶段与逐项断言

断言日志见 `t050/results/*.log`。总计 **125 通过 / 0 失败 / 0 未运行**。

### A. 迁移前状态：0001–0030 + HEAD 旧代码夹具（`10-*`，3 项）

数据库 `aaas_t050_20261112_1916` 只应用 `0001`–`0030`（30 条迁移，无 0031 列/表）。用 HEAD
代码路径创建：租户、旧 Integration（`oi_` Token、settings、工具绑定 `fixture_lookup`↔
`fixture_token`）、平台 MCP server/修订/工具 + 平台 secret（AES-GCM 密封）、独立编排配置
与版本（平台配置目标）、4 条稳定历史 Run（completed-prompt / completed-input / cancelled /
failed，各带 principal/conversation/event/旧格式密封凭据/assignment）、1 条旧 embed usage
事件（`turn/end`，30 tokens）。

| 断言 | 结果 |
| --- | --- |
| 旧 Integration 经 HEAD store 创建 | 通过 |
| 四条稳定历史 Run 创建 | 通过 |
| 迁移前 schema 仅 0001–0030 | 通过（`rows=30`） |

### B. 迁移前 HEAD 完整 HTTP 服务基线（`20-*`，20 项）

HEAD 构建启动完整 HTTP 服务，仅 HTTP 验证旧入口与旧凭据语义，并留下迁移前数据。

| 断言组 | 覆盖内容 | 结果 |
| --- | --- | --- |
| pre-L1/L1b | 旧 `oi_` Token 鉴权成功；无效 Token 401 | 通过 |
| pre-L2/L2b/L2c | 旧接口 `prompt` 契约 202 → Dispatcher+假模型 completed；假 MCP 观测到**解密后的平台 secret** 作为 Authorization，工具调用 1 次 | 通过 |
| pre-L3 | 旧接口 `input` 契约 202 → completed | 通过 |
| pre-L4/L4b | 旧 request_hash 幂等重投返回同一 Run（duplicate=true, completed）；同键异体 409 `EVENT_CONFLICT` | 通过 |
| pre-L5 | 运行中取消：observed running → 200 cancel → cancelled | 通过 |
| pre-L6 | 四条历史 Run 均 200，状态 completed/completed/cancelled/failed，字段集合一致 | 通过 |
| pre-L7…L7f | 管理端：集成列表、work-items 列表/详情、配置投影、catalog、无管理 token 401 | 通过 |
| pre-L8 | 管理端 debug-runs 创建 Run → completed | 通过 |
| pre-L9 | 旧 events 业务入口 202 → 对应 work item succeeded（入口实际路径见“偏差记录”） | 通过 |
| pre-L10 | usage 投影：embed 旧 usage 事件计入（10/20/30 tokens） | 通过 |

### C. 迁移前在途 Run 与不可变快照（`15-*`，3 项）

用 HEAD 代码路径创建 queued / running 历史 Run（queued 有 queued assignment；running 有
running assignment），并在迁移前冻结“旧数据不可变列”快照（11 条 Run 及其
principal/conversation/event/凭据/assignment/MCP/版本/usage，checksum
`f676b4fb60f9f3b2f60515c3364177b19dea755681711591cc73ddac2cf00ad9`）。

| 断言 | 结果 |
| --- | --- |
| 迁移前 queued Run = queued | 通过 |
| 迁移前 running Run = running | 通过 |
| 11 条夹具 Run 的迁移前不可变快照 | 通过 |

### D. 当前构建启动自动应用 0031（`30-*`，11 项）

同一数据库启动当前构建完整服务；启动阶段 `runMigrations` 应用 0031。迁移只新增，不改写旧行。

| 断言 | 结果 |
| --- | --- |
| 0031 恰好应用一次（ledger 30→31，last=`0031_aaas_api_key_v1.sql`） | 通过 |
| 既有 0001–0030 ledger 行不变 | 通过 |
| 只新增 5 张 `aaas_*` 表 | 通过 |
| work_items 新增 `key_id/task_id/capability_snapshot/hash`，integrations 新增 `kind` | 通过 |
| 旧夹具行共享列 checksum 迁移前后一致（`f676b4fb…`） | 通过 |
| 旧 Integration `kind='legacy'`（不回填） | 通过 |
| 旧 Work Item `key_id IS NULL`、无 capability 回填（11 条，0 非空） | 通过 |
| 迁移前 queued Run 由迁移后 Dispatcher 领取并 completed（执行语义，非迁移改写） | 通过 |
| 迁移前 running Run 重启后 fail-closed：failed / `EXECUTION_INTERRUPTED` | 通过 |
| 迁移后服务可用 | 通过 |

### E. 迁移后：旧接口/旧凭据/历史投影 + 新 Key/隔离（`40-*`，44 项）

旧入口套件（post-L1…L10，25 项）与迁移前基线逐项对照：

| 断言组 | 覆盖内容 | 结果 |
| --- | --- | --- |
| post-L1…L6 | 旧 Token 鉴权/提交 prompt+input/旧幂等/取消/历史 Run 投影 | 通过 |
| post-L2c | 旧 Run 仍用**平台 MCP secret**（解密后）调用假 MCP（日志累计工具调用 2 次，含本阶段 1 次） | 通过 |
| post-L7…L9 | 管理列表/详情/配置/catalog/debug-runs/events 投影 | 通过 |
| post-L10 | usage embed totals 与迁移前一致 | 通过 |
| 40.1–40.3 | 历史 Run 状态+字段集合、配置投影字段集合、usage totals 与迁移前基线一致 | 通过 |

新 Key 与新入口（HTTP）：

| 断言 | 结果 |
| --- | --- |
| 40.4/40.5/40.6 | 管理端先绑定平台配置+工具凭据映射，再创建 Key（201，`ak_` 仅返回一次），再授权 MCP Server | 通过 |
| 40.7–40.11 | 新入口 MCP metadata（凭据参数隐藏）、提交+执行 completed、幂等重投、运行中取消、usage 投影 | 通过 |
| 40.12 | 管理端 Key 列表 | 通过 |

载体隔离（旧入口对已知载体 ID 也拒绝）：

| 断言 | 结果 |
| --- | --- |
| 40.13 | 旧管理集成列表不含内部载体（listed=1） | 通过 |
| 40.14 | 旧管理 work-items（carrier 维度）不含 Key Run | 通过 |
| 40.15/40.16/40.17 | 旧管理配置读取/改名轮换/debug-runs 对已知载体 ID 均 404 | 通过 |
| 40.18 | 旧 Token 读取/取消 Key Run 均 404 | 通过 |
| 40.19 | Key Run `key_id` 非空、能力快照 hash 64 位；载体 `kind='internal_key_carrier'` | 通过 |
| 40.20 | 新 Key Run MCP 调用使用**任务凭据**（`Bearer t050-key-connection-secret`），非平台 secret | 通过 |

回退准备：

| 断言 | 结果 |
| --- | --- |
| 40.21 | 3 条慢旧 Run 占满 Dispatcher 并发槽（构造保留队列） | 通过 |
| 40.22 | 通过 HTTP 受理的新 Key Run 保持 queued 供回退步骤 | 通过 |
| 40.23 | 迁移后旧入口仍能投影 legacy queued/running | 通过 |
| 40.24 | 第二条 Key 任务保留为 running（模拟回退前在途执行） | 通过 |

### F. 回退模式 `PI_AAAS_LEGACY_ONLY=1`（`50-*`，32 项）

同一构建、同一数据库，以回退模式启动完整服务：

| 断言组 | 覆盖内容 | 结果 |
| --- | --- | --- |
| 50.0/50.1 | 回退进程可用；保留 Key Run 启动前为 queued/queued | 通过 |
| rollback-L1…L10 | 旧 Token 鉴权、prompt+input 提交、幂等重投、运行中取消、历史 Run、管理投影、debug-runs、events、usage 全部可用；旧 Run 使用平台 MCP secret 完成（日志累计工具调用 4 次，含本阶段 2 次） | 通过 |
| 50.2 | 新 Key 提交 401 `UNAUTHORIZED` | 通过 |
| 50.3 | 新 Key usage/mcp-servers/run 读取 401；新 Key 管理接口 404（不可用） | 通过 |
| 50.4/50.4b | 保留的 queued Key Run 与 running Key Run 均未被领取/重置，3 秒后仍为 queued/running | 通过 |
| 50.5/50.4c | 两类保留 Key 任务的密封凭据均未被清理（sealed entries=2） | 通过 |
| 50.6 | Key 幂等记录未被改动（4 条） | 通过 |
| 50.7 | 旧数据不可变 checksum 与迁移前一致（`f676b4fb…`） | 通过 |
| 50.8/50.9 | 0031 表/迁移/Key 行/载体/授权均保留（未删列、未删表、未删新增数据） | 通过 |
| 50.10 | 回退模式旧管理列表仍隐藏载体（兼容构建保留 kind 防护） | 通过 |

### G. 恢复普通模式 + 单实例锁（`60-*` 11 项 + `70` 1 项）

停止回退进程，再用同一构建、同一数据库以普通模式启动：

| 断言 | 结果 |
| --- | --- |
| 60.1 | 重复启动迁移 no-op（仍 31 条、0031 最后） | 通过 |
| 60.2/60.3 | 保留的 queued Key Run 被领取并 completed（result=`fixture t050 final answer`）；usage 计入 | 通过 |
| 60.9b | 保留的 running Key 任务恢复后 fail-closed：failed / `EXECUTION_INTERRUPTED` | 通过 |
| 60.4/60.5 | 历史旧 Run 状态与 completed result 不变 | 通过 |
| 60.6 | 旧数据不可变 checksum 全程不变（`f676b4fb…`） | 通过 |
| 60.7/60.8 | 0031 schema 与 Key 行/幂等记录保留 | 通过 |
| 60.9 | 载体仍为 internal 且旧管理面不可见 | 通过 |
| 70.1 | 第一个普通实例持租户 Dispatcher 锁时，第二个普通实例启动失败 `Another orchestration dispatcher already owns this tenant`，exit=1（**仅单实例互斥，不证明 HA/故障切换**） | 通过 |

## 关键数据点

- 旧数据不可变 checksum：迁移前 = 迁移后 = 回退后 = 恢复后 =
  `f676b4fb60f9f3b2f60515c3364177b19dea755681711591cc73ddac2cf00ad9`（11 条 Run 及其关联行、
  平台 MCP secret、版本、usage 事件；`key_id`/`kind`/0031 列等新增列不在旧行改写范围内）。
- 迁移 ledger：`30 → 31`，唯一新增 `0031_aaas_api_key_v1.sql`；多次重启/第二实例启动均未再新增。
- 迁移前 11 条夹具 Run 状态变化（预期执行语义）：
  - completed-prompt/completed-input/cancelled/failed 保持原状态（旧 Run 不被迁移/回退改动）；
  - queued `be4932b5-…`：迁移后启动时被 Dispatcher 领取并 succeeded；
  - running `6d20e21c-…`：重启后 fail-closed `EXECUTION_INTERRUPTED`。
- Key 任务生命周期：正常 Key Run `35c6f81d-…` succeeded；取消 `2bc02454-…` cancelled；
  回退保留 queued `039cb8b4-…`（回退期 queued → 恢复后 succeeded）；
  回退保留 running `7f29dcd9-…`（回退期保持 running → 恢复后 failed/`EXECUTION_INTERRUPTED`）。
- 载体：`42257ddf-8e87-40ab-a3a0-b90a65505dca`（`kind='internal_key_carrier'`），旧入口不可见/不可写；
  旧 Integration：`7f4b3911-6e05-4431-bdfb-e9a593928b0b`（`kind='legacy'`）。
- MCP Authorization：旧 Run 使用解密后的平台 secret（迁移前/迁移后/回退三阶段均观测到）；
  新 Key Run 使用请求携带的任务连接凭据（40.20）。

## 失败与偏差记录（如实区分）

**本次正式跑（上表进程/哈希所对应的运行）0 失败。** 正式跑前的脚本/夹具迭代中发现并修正了
以下问题；它们均为演练脚本或环境时序问题，**不是产品缺陷**，且迭代结果不作为通过证据：

1. 假 MCP 在 `state.json` 写入平台 secret 之前启动，导致旧平台 secret 被假 MCP 拒绝（401）；
   夹具时序修正后通过。属于演练环境问题。
2. 假模型把已被“工具参数凭据映射”从公开 schema 中移除的 `token` 参数一并传给 MCP，运行时
   `tool/error: must not have additional properties`；修正为只传 `query`（凭据由运行时注入），
   随后 MCP 工具调用成功、假 MCP 观测到平台 secret / 任务凭据。
3. 旧 events 业务入口：`POST /api/aaas/v1/events` 会被 `aaas && integration` 分支先行处理并
   返回 404；HEAD 与当前代码在该路径的行为一致，实际可用入口是
   `POST /api/orchestration/v1/events`。这是**既有实现行为**（非本次变更引入），演练按实际
   入口验证；未修改产品代码。建议在产品文档/后续任务中补充说明，避免验收误判。
4. 第一版旧数据 checksum 把“新增的 Key 载体 Integration”计入了租户全量 integrations 查询，导致
   回退/恢复阶段误报 checksum 变化；修正为只对比迁移前夹具 Integration（新增数据单独断言），
   随后 checksum 全程一致。

正式跑过程中未发现需要 lead 修复的产品缺陷，未使用 `send_message` 报缺陷。

## 未覆盖与限制

- 未运行/未授权：真实发布流程（打包、部署旧镜像、停流量/切流）、备份与恢复安排、数据库降级
  （迁移器无 down 脚本，计划也禁止删列/重写旧数据）。
- 未运行：真实 Qwen/Provider、真实 MCP 服务、真实凭据与密钥轮换；假模型/假 MCP 只证明协议
  与执行链路，不代表真实服务行为。
- 多实例仅验证**单实例互斥**；未测试多租户、分布式调度、故障切换、滚动升级等 HA 架构。
- 规模有限：11 条迁移前夹具 Run + 4 条 Key Run + 3 条占位旧 Run，未做大规模数据/并发压测。
- 未覆盖凭据过期清理竞争窗口、真实取消对远端 MCP 业务的影响（沿用既有 T029/T034 证据的
  限制）。
- 回退模式是当前构建的兼容开关（`PI_AAAS_LEGACY_ONLY=1`），不是“旧代码进程”：它仍保留
  当前代码的 kind/key_id 防护，因此回退窗口内旧管理面看不到载体（若换成真正 HEAD 代码，
  该暴露面仍存在，见既有回退演练的残余风险 1）。
- 本记录的生产就绪性判断依赖 T051 汇总与其他阶段证据；T050 通过不自动代表 T051/T056 通过。

## 复现步骤

```bash
# 1) 准备（临时目录，全部为演练假值；本记录对应的运行即此脚本产生）
#    - /tmp/t050-drill/keys/{master-key.b64,admin-token,private.pem,public.pem}：假密钥
#    - /tmp/t050-build：当前工作区 runtimes/pi 副本（npm run build:offline）
#    - /tmp/t050-head2：git archive HEAD runtimes/pi 导出副本（npm run build:offline）
# 2) 跑完整流程（新建隔离库 aaas_t050_20261112_1916、专用 Redis 容器；结束时清理进程与容器）
cd /tmp/t050-drill && bash run-all.sh
# 3) 关键日志
#    /tmp/t050-drill/logs/driver.log、process-lifecycle.log、cleanup.log、
#    logs/*-results.log、logs/pre-baseline-head.log、logs/current-post.log、
#    logs/rollback.log、logs/restore.log、logs/second-instance.log
```

脚本快照在 `specs/001-aaas-task-api-v1/evidence/process-drill/t050/`；`/tmp` 目录为临时副本。

## 清理与恢复（本次结束状态）

- 所有测试服务进程、假模型/假 MCP 已停止；专用 Redis 容器已删除；`docker ps -a` 中无
  `aaas-t050*` 容器；无遗留演练进程。
- 隔离数据库 `aaas_t050_20261112_1916` **保留供复核**（不在公共 `skdy_agent_test` schema
  或其他业务库中）。复核后恢复步骤：
  `psql "postgresql://skdy:<本地测试库口令>@127.0.0.1:5433/skdy_agent_test" -c 'drop database aaas_t050_20261112_1916 with (force);'`
- 本次演练未修改产品/测试代码，未 `git commit`、未部署、未运行 `npm test`/全量 vitest/`npm run check`。
- 证据写入仓库仅两处：本文件与
  `specs/001-aaas-task-api-v1/evidence/process-drill/t050/`。

## T050 验收结论

在本记录的证据范围内，T050 要求中的：迁移前后及回退后旧 API/凭据语义一致、旧数据不被回填
或改写、迁移只新增且可重复 no-op、回退前保留新增数据与 queued/running 任务、回退不提供新
接口、恢复后保留任务可继续执行、记录环境/版本/复现/清理证据、多实例仅锁拒绝，均已由真实
完整 HTTP 服务进程验证并通过。**可以勾选 T050**（以假模型/假 MCP、非发布流程、单实例互斥
三项限制为前提）；未覆盖项见上节，不能据此宣称生产发布回退或高可用已验证。
