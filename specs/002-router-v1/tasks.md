# Tasks: Router V1

**Input**：[规格](./spec.md)、[实施设计](./implementation-design.md)、[方案](./plan.md)、[契约](./contracts.md)、Constitution、根 AGENTS.md、`runtimes/pi/AGENTS.md`。
**状态**：五阶段实现与隔离环境定点验收已完成。生产切换单独验证并授权。

## Router MCP 会话复用

- [x] 在 Router Operation 内按 Server 复用 MCP 会话。隔离 PostgreSQL 和本地 MCP HTTP 验证同轮 9 次调用只握手一次、不同轮次独立握手。受控测试覆盖并发、凭据轮换、权限复验与取消清理。定点通过 74 项。扩大验证时，管理员 History 返回测试工具结果的断言在关闭复用后也失败。

## 第一阶段：契约与存储基础（本轮）

- [x] R001 同步最终实施设计、Spec、Plan、Tasks 与正式契约，区分旧 AaaS、Router 目标与第一阶段的交付状态；明确五阶段顺序及两项后续验收门槛（`specs/002-router-v1/*`）
- [x] R002 定义六条核心接口的 Zod 请求/响应 Schema、错误码与进度字段白名单（`runtimes/pi/packages/server/src/orchestration/router-contracts.ts`）
- [x] R003 定义六条接口与 MCP 发现的 OpenAPI 文档对象，纳入契约哈希清单（`runtimes/pi/packages/server/src/orchestration/router-api-documentation.ts`、`scripts/aaas-contract-hashes.json`）
- [x] R004 新增 `0035_router_v1.sql`：五张 Router 表、Key 直接能力与修订、MCP 敏感规则 NULL/空数组区分、追踪 Operation 归属；不回填历史
- [x] R005 建立租户/跨 Task 复合外键、Operation 序号/History 序号/事件游标唯一约束、单有效执行占用与租约/fence 字段、冻结快照与上下文提交边界
- [x] R006 隔离库用代表性旧 schema 与旧记录升级，验证旧 `/runs`、Conversation、Integration、历史 Version、审计与 Usage 的读取路径
- [x] R007 定点验证约束拒绝、合法写入、单占用（含终态清理占用）与旧 LLM `ON CONFLICT (turn_id, call_index)` 可用、新旧归属隔离
- [x] R008 定点校验六接口与 MCP 发现的 Schema/OpenAPI/错误码一致性，并运行本轮相关契约与迁移测试

## 第二阶段：共享执行内核与 worker 退出证据

- [x] R010 抽取共享执行内核，统一执行、取消传播、凭据保护与 Usage 的底层入口
  - **第一部分已完成（2026-11-18）**：共享 Pi 单次执行与取消入口已实现（`src/runtime/pi-execution.ts`），Chat 与 AaaS 两条既有生产路径在 `managedTurnExecutor` 汇合进入该入口；Router Operation 归属入口已实现（`src/orchestration/router-operation-execution.ts`），不需要 Conversation/Work Item/Assignment。证据与调用链见 `plan.md`「第二阶段 R010 第一部分实现记录」。
  - **第二部分已完成（2026-11-18）**：AaaS 与 Router Operation 共用 MCP 工具保护及 Usage 采集。Router 工具连接前和握手后复验授权与凭据期限，外部取消可传到在途工具调用，凭据泄漏拦截将 Operation 判失败。成功、失败、取消保留已确认 Usage，按 `call_index` 去重。证据见 Plan 的 R010 第二部分。
  - **第三部分已完成（2026-11-18）**：经真实 HTTP 入口验证 Key Run、旧 Integration Run、Integration 事件与 Chat Turn 使用共享执行、MCP 工具工厂与 Usage 采集。验证已有 Run 在途取消和打开期取消，Router 仍通过内部 Operation 入口验证。证据见 Plan 的 R010 第三部分。数据库授权、租约、正式清理与 Router 对外同源验收留到第四阶段。
- [x] R011 验证现有进程模型能否提供可操作的 worker 退出证据，记录可用信号与缺口（结论与证据见下方「第二阶段 R011 结果（2026-11-18）」）

## 第三阶段：Key-centric 与 MCP 迁移（已完成，2026-11-18）

- [x] R020 回填 Key 直接能力及修订，改造发现与受理共用有效能力解析
  - `src/orchestration/router-capability-contracts.ts`、`router-capability.ts`：直接能力（模型/受支持参数、MCP Revision 与精确工具白名单、Skill Revision/artifact hash、执行策略）、`resolveCapabilityScope`、`resolveEffectiveCapabilities`；`saveDirectCapabilities` 以 `expected capability revision` 做 CAS 并写审计，保存前校验租户、目录资源、Revision 与策略限制。
  - `api-key.ts` 暴露 scope 读取与修订视图；`api-key-runs.ts` 的 `mcpServers/mcpServer` 与受理共用解析；`api-key-http.ts` 读取 `X-Router-Capability-Scope` 并透传。Router-only、双入口显式 Router、双入口无选择、旧 Key 四类行为已定点验证；旧 `/runs` 仍走原兼容契约。
- [x] R021 回填 MCP Revision/Tool 敏感规则，Operation 冻结独立快照
  - 0035 的 `sensitive_bindings` 列贯通仓储；`publishMcpSensitiveRules` 区分 NULL/空数组，批量规则冻结为精确工具集合，校验顶层字符串参数、重复与悬空映射；Schema 同步只继承仍适用规则，新增/变更工具保持 NULL 直到规则发布。
  - `buildRouterCapabilitySnapshot`/`verifyRouterCapabilitySnapshot` 提供第四阶段受理可直接调用的 V2 快照接口：确定性 sha256 摘要，含 Key 修订、模型/策略、MCP Revision/认证/精确工具/原始 Schema 与 hash、敏感映射、Skill Revision/artifact hash；凭据值不进入快照。
- [x] R022 旧 Key 迁移与双入口显式能力范围接线；旧客户端无选择参数保持旧行为
  - `router-key-migration.ts` 提供 `migrateRouterKeys`（`dryRun` 默认 true）与 `resolveMigrationSourceVersion`：固定版本、显式跟随配置、平台默认三种源模式；显式关联失效列入待处理清单，禁止静默回落。CAS 仅回填未配置 Key，保留逻辑 ID、旧入口资格、原配置关联及历史记录；重复执行复用等价 Revision，不覆盖人工编辑。迁移日志与审计不输出凭据值。
  - 仅隔离库执行，未执行生产迁移；生产切换的预演结果、回退边界与遗留项见 `plan.md`「第三阶段实现记录」。

## 第四阶段：Router 主链路与故障注入（已完成，2026-11-18）

- [x] R030 实现受理、串行调度、上下文、取消/失败传播与 `operation.progress` 游标轮询
  - `src/orchestration/router-runtime.ts` 接通六条 `/api/aaas/v1` 路由；受理事务内做幂等、租户/Key/Task 归属、能力快照冻结、输入 History、Operation、密封凭据与初始事件；输入正文只存 `user.message`。同一 Task 按 Operation 序号串行执行，复用共享 Pi/MCP 执行入口，不创建旧 Conversation/Run/Work Item/Assignment。
- [x] R031 双 worker 故障注入、执行终止与清理验收
  - 隔离 PostgreSQL 中两个进程竞争领取。SIGSTOP 加租约过期保留占用，核验同宿主同 PID 命名空间的进程退出后清理。陈旧 fence 拒绝迟到终态，崩溃恢复保留已记录的 Usage。
- [x] R032 用实际调用链证明执行、取消传播、凭据保护与 Usage 采集同源
  - 公开 HTTP 入口与本地 MCP HTTP 跑通同一 Task 四次输入。已确认用量通过 API 汇总，未知用量保留空值，失败部分结果留在内部 History。旧入口沿用 R010 同源证据。
- [x] R033 凭据窗口受理/领取/工具调用前复验与取消竞争、终态不改写
  - 受理按前序排队数与保守预算检查有效期，领取及每次工具调用前复验；Task 取消由事务裁决，已提交终态不可改写，失败时取消当时已排队的后继 Operation。

## 第五阶段：旧入口退出与综合验收（隔离验收完成）

- [x] R040 按 Key 确认切换及回退。隔离库验证旧 Run 新建受限、旧 Run 重放/历史/Usage 保留、回退后可新建，以及旧配置写入关闭后的历史读取。
- [x] R041 管理端 Key 直接能力、Router Task/Operation/History/Usage、占用状态和 MCP Revision 规则。隔离 HTTP 验证管理员、租户、Key 范围和安全 History 摘要，前端定点验证 Router 签发与未知 Usage。组成路径复跑 R010。

## 第一阶段验证结果（2026-11-18）

- 隔离数据库 `router_v1_<pid>_<ts>` 从 0001..0034 基线升级，基线同时包含真实 Chat 会话、旧 `oi_` Integration Run 和 Key-owned Run；升级仅应用 `0035_router_v1.sql`，重跑为空，记录快照一致。
- `router-migration.test.ts` **8/8**：Chat 仓储/事件、管理端会话列表/详情、旧 `oi_` HTTP `/runs/{id}`、Key Run/Usage 读取；跨租户/跨 Key/跨 Task 引用拒绝；Operation 序号与单一 History sequence 重复拒绝；创建按 Key、追加按 Key+Task 的幂等隔离（跨 Task 可复用、同 Task 重复被拒）；输入正文只存 `user.message` 且可按 Operation 顺序取回；Task 指针与 Key/Task 绑定；已领取未开始、运行与终态清理占用；追踪新旧归属互斥、纯 Router 调用无需旧对象且 `ON CONFLICT (turn_id, call_index)` 仍可用。
- `router-contracts.test.ts` **8/8**：可选凭据与 `credentials_expires_at`、分页默认 50/上限 200、平铺响应、Task 清理状态与原因、取消 `canceled_at`、公开事件字符串序号与 `task.cleanup_completed`、`429 QUEUE_FULL`、错误码与 HTTP 状态配对一致。
- 本轮相关七组定点测试合计 **77 通过 / 1 跳过 / 0 失败**；跳过项为既有 `configuration-migration.test.ts` 条件用例，记为未运行。契约哈希门禁通过。
- 只读 `tsgo --noEmit` 仍有既有诊断，均在本轮未修改的测试文件；新增文件 0 诊断。未运行会写全仓的 `npm run check`，未运行全量测试。

## 第二阶段 R011 结果（2026-11-18）

**结论**：现有进程模型可提供**连接级**与**存活级**证据，不提供**进程级退出**证据；缺少原实例退出证据时必须保留执行占用。

- **实际进程模型（代码核对，未运行验证）**：执行在服务进程内完成（无独立执行子进程）；跨进程唯一所有权凭据是 dispatcher 在专用保留连接上持有的 PostgreSQL 会话级 advisory lock `debussy:orchestration:<tenant>`；dispatcher 每 500ms 校验该连接并在失效时自隔离；仓库内无 worker 心跳、进程登记或 OS 级 supervisor。
- **观测**（真实 `startOrchestrationDispatcher`，隔离库 `r011_*`，原始记录 `evidence/worker-exit/results/evidence.jsonl`，脚手架 `evidence/worker-exit/`；本轮**没有运行中的 Assignment**）：
  - 正常退出：worker 记录 `closing`/`closed`；实验父进程记录 `childExit.code=0`；开始轮询后 2ms 观察到锁空闲；替代 worker 可取锁。终态落库与中止在途路径本轮**未发生**。
  - 强制退出：实验父进程**直接记录** `childExit.signal=SIGKILL`；开始轮询后 2ms 观察到锁空闲；替代 worker 可取锁且锁持有者 `(backend pid, backend_start)` 改变。现有部署**没有等价监督记录**，该退出信号只存在于本轮实验父进程。
  - 仅失联：`SIGSTOP` 冻结后进程存活、锁仍被持有，替代 worker 取锁失败（`Another orchestration dispatcher already owns this tenant`）→ 可作存活证明；此情形不得释放占用。
  - 补充实证：冻结中 `pg_terminate_backend` 使库侧显示锁空闲、替代 worker 接管，而原 OS 进程仍存活 → 锁释放**不能单独**作为进程退出证据；`(pid, /proc starttime)` 与 PG `(pid, backend_start)` 可做 PID 复用安全比对。
  - 时延口径：S1/S2 与 S4 观察到的 2ms 是**从开始轮询查询起观察到锁空闲**的耗时。
- **代码核对（未运行验证）**：`dispatcher.close()` 会落 `EXECUTION_INTERRUPTED` 并中止在途；`recover()` 在重启后把残留 running assignment 落 `EXECUTION_INTERRUPTED`；dispatcher 保留连接失效时自隔离；SIGINT/SIGTERM → handle `close()` → `orchestration.close()` → `dispatcher.close()` 接线。
- **未证实**：`recover()`/`close()` 对残留 running assignment 的落库行为未以真实数据运行；真实「hung 但事件循环仍在转」的仅失联形态（无心跳，只用 `SIGSTOP` 等价模拟）；S4 进程死亡的成因（stderr 报错文本未随 JSONL 落盘）；PG 主备切换、连接中断/网络分区、容器编排重启、跨主机 worker；`postgres.js` 保留连接被中断时的行为为当前驱动版本表现，未做版本兼容验证；生产部署缺少等价于实验父进程的退出监督记录。
- **需要后续解决的缺口**：① `router_operations.worker_instance_id`/`lease_token`/`lease_expires_at` 无任何运行时写入方，重启后无法用库内数据比对原实例；② 缺少进程级退出观察者（无 supervisor/心跳/自登记）；③「锁释放 → 原 worker 已退出」的判定规则尚未落到代码，第四阶段必须显式区分连接级与进程级证据；④ 若后续把执行拆为独立 worker 进程，可复用 `src/legacy/rpc-process.ts` + `src/legacy/supervisor.ts` 的 `(code, signal)` 退出事件模式。
- **第四阶段可采用的退出判定条件（收紧）**：终态提交不等于执行结束，**不得**以 worker 自写的终态记录释放占用；释放只接受三类证据之一——可核验的执行实例退出（外部观察者给出且与 `worker_instance_id` 同实例）、隔离环境终止、正常路径确认该执行及其回调已 settle；用 `/proc` 核验时还必须能确认**原宿主、启动标识与 PID 命名空间**，无法确认即视为不可核验并保留占用；advisory lock 释放、租约过期、心跳超时、终态行存在都不构成释放依据；监督方不可达或证据不足时保留 `holds_task_occupancy`。完整条件见 `plan.md`「第四阶段可采用的退出判定条件」。

## 第三阶段验证结果（2026-11-18）

- 隔离库 `router_cap_<pid>_<ts>` 从 0001..0035 建立；新增 `test/orchestration/router-capability.test.ts` **12/12 通过**（6 项纯规则 + 6 项数据库用例），覆盖四类发现行为、CAS 冲突与跨租户拒绝、审计、公开 Schema 过滤、快照确定性与摘要校验、敏感规则 NULL/空数组/冲突、规则 Revision 复用与迁移幂等。
- 回归定点组：`router-migration.test.ts`、`api-key-mcp.test.ts`、`api-key-runs.test.ts`、`api-key-http.test.ts`、`mcp-runtime-tools.test.ts` 共 **59/59 通过**；`control-http.test.ts`、`control-service.test.ts`、`mcp-auto-sync.test.ts` 共 **39/39 通过**。
- `node scripts/check-aaas-contract.mjs` 契约哈希匹配（已按实际行为更新三个变更文件哈希）；本轮改动文件的只读 `tsgo` 诊断 0 条，仓库既有诊断仍在未修改文件。
- 审核修复复核（2026-11-18）：新增 `test/orchestration/router-phase3-audit-fixes.test.ts` **5/5 通过**，覆盖 Router-only Key 拒绝新建旧 Run 且保留幂等重放/历史读取、整份 Revision 校验后按白名单投影 A/B 工具、平台默认按当前生效版本取源且迁移不动 MCP 当前指针并保留可等价模型参数、HTTP 发现连接凭据与规则发布 Server ID 两种形式；连同受影响既有定点组共 **99/99 通过**。契约哈希门禁通过。
- 迁移收口复核（2026-11-18）：`router-phase3-audit-fixes.test.ts` 扩展为同一 Key 的旧 Run 兼容证据、Revision 统一分配（迁移前后指针为 2、迁移引用 3、正常发布到 4）、NULL/`[]` 区分与迁移后能力解析、未登记规则继续入人工清单；该文件 **5/5 通过**，受影响 6 组定点共 **64/64 通过**，契约哈希门禁通过。
- Revision 分配竞争复核：在迁移读取目录后正常发布先占用 Revision 3。修复前复现迁移误报 `pending`。修复后迁移使用实际冻结的 Revision 4，正常发布指针保持为 3，后续发布到 5 时迁移 Key 仍引用 4。`router-phase3-audit-fixes.test.ts` **5/5 通过**，契约哈希门禁通过。
- 第四阶段审核修复验证：`router-runtime.test.ts` **6/6 通过**，含本地 MCP HTTP、跨 worker 取消、双进程 SIGSTOP/SIGKILL 和陈旧 fence。连同 `router-contracts`、`router-operation-execution`、`router-operation-mcp`、`router-capability` 共 **38/38 通过**。契约哈希门禁通过。跨宿主与生产环境未验证。
- 第五阶段验证：后端 7 个相关测试文件 **62/62**，管理员前端 2 个定点文件 **20/20**；另单跑 `api-key-execution.test.ts -t 'R010 composed'` **1/1**。契约哈希、前端类型检查及新管理代码 lint 通过。
- 未运行：全量测试、生产迁移、预发布浏览器验收、真实外部 provider 和 MCP、跨宿主恢复演练。

## 验证边界

- 本轮只做隔离库升级与定点验证，不运行全量测试、不写盘式全仓检查、不提交、不部署。
- Router 目标契约的静态通过与运行时验收分别报告；缺少隔离库或测试被跳过记为未运行。
- 不变量由数据库保证的部分：租户/归属引用、序号与游标唯一、单有效执行占用、追踪归属外键。并发行为（实际进程退出、迟到提交、双 worker 清理）须在后续阶段以真实运行验证。

## 管理端职责收敛

- [x] 接入管理、执行记录与历史链接收口。前端定点验证菜单、来源与路由别名。隔离 PostgreSQL 验证 Chat 与旧 Run 状态筛选、Router 查询及旧 Integration 的配置、凭据、迁移和调试。
- [x] 接入 Router Usage 并统一来源筛选。验证跨租户与跨 Key 读取边界、时间范围、完整和部分用量及未知字段。汇总时每条 Operation 只计一次。

验证记录：前端重点回归 66 项通过，后端重点回归 48 项通过，旧集成配置兼容 13 项通过。两项真实 Qwen 回归与浏览器人工验收未运行。契约门禁、定点 lint 和前端类型检查通过。服务端类型检查仍有未修改文件的既有诊断。

- [x] 退役旧 API Key 创建入口，收起旧管理入口。已验证有效 Key 的提交和重放返回 410，无效 Key 返回 401，历史 Run 查询与取消、Integration 与 Router 的回归通过。定点前端用例 46 项和受影响后端用例 88 项通过。已验证本地指定测试 Key、旧 Run、会话及关联用量记录删除，旧 API Key Run 余量为 0。未做当前开发服务的浏览器验收。
- [x] 公开 Swagger 复用六条 Router OpenAPI 定义。HTTP 契约与 Schema 定点测试 12 项通过，覆盖已发布路径、Schema 引用、API Key 鉴权和旧文档路径。

Swagger 页面收口为 Router V1 与 MCP 发现。Integration OpenAPI 保留独立地址，已退役的 Key Run 路径退出 API Key 文档。HTTP 契约、Schema 与代理定点测试共 14 项通过。

### MCP 自动更新

- [x] 实现六小时检查、Server 策略和同版本规则继承。
- [x] 实现 Key 跟随和管理界面，验证权限、凭据和版本兼容。
