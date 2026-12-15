# 技术设计：Router V1

**日期**：2026-11-18
**状态**：第一阶段已交付契约与存储基础。第二阶段的共享执行内核、旧入口接线验收和 worker 退出证据验证已完成。Router 对外接线与数据库调度的验收安排在第四阶段。

**依据**：[已冻结实施设计](./implementation-design.md)、[规格](./spec.md)、[Constitution](../../.specify/memory/constitution.md)。

## 设计结论

在现有 AaaS V1 的独立 API Key、PostgreSQL 迁移和手写 OpenAPI/契约哈希机制内增量加入 Router 领域对象。旧 AaaS `/runs`、Integration、Conversation、Version、审计和 Usage 的表与读取路径不重写；新 Router 只新增自己的表与可空扩展列，历史行不回填。第一阶段不接业务路由，只交付可验证的契约和存储不变量。

## 复用与落点

- Router MCP 会话使用 Operation 的信号和资源清理机制。工具工厂按 Server 缓存正在建立或已建立的会话，保留每次调用的授权、平台凭据读取和审计。凭据变化时先关闭旧会话。工具错误不自动重放调用。

- Key 身份与鉴权：复用 `aaas_api_keys`、`ak_` 前缀和现有 Key principal；不新建身份体系。
- 契约：复用 Zod 请求校验 + 手写 OpenAPI 对象 + `scripts/check-aaas-contract.mjs` 哈希门禁；新增 `router-contracts.ts`、`router-api-documentation.ts`，不改写旧 `aaasOpenApi` 三条路径。
- 存储：复用 `runMigrations` 的按文件名排序、单事务、advisory lock 和 `_migrations` 记账；新增 `0035_router_v1.sql`。
- 追踪：复用 `orchestration_llm_calls` 与 `mcp_call_audits`，新增 Router Operation 归属列。LLM 追踪使用生成的 UUID 主键，保留 `UNIQUE (turn_id, call_index)` 以兼容旧 `ON CONFLICT` 写入。
- 测试：复用隔离 PostgreSQL schema、`vitest` 单文件定点运行方式；不用 Mock 代替数据库约束验证。

## 第一阶段实现边界

1. **契约**：六条核心接口 `POST /api/aaas/v1/tasks`、`POST /api/aaas/v1/tasks/{id}/inputs`、`GET /api/aaas/v1/tasks/{id}`、`GET /api/aaas/v1/operations/{id}`、`GET /api/aaas/v1/tasks/{id}/events`、`POST /api/aaas/v1/tasks/{id}/cancel` 的请求/响应 Zod Schema、OpenAPI 文档对象、错误码表；保留 MCP 概要与详情发现契约。写入接口要求 `Idempotency-Key`，创建返回 201、追加返回 202、幂等重投返回原资源并标记 `duplicate: true`。
2. **存储**：`router_tasks`、`router_operations`、`router_task_events`、`router_operation_credentials`、`router_idempotency`；`aaas_api_keys` 直接能力与修订字段；MCP Revision/Tool 敏感规则（NULL＝未登记，数组＝明确登记，可为空数组）；LLM 追踪与 MCP 审计的 Operation 归属。
3. **数据库不变量**：Task 内 Operation 序号与唯一 History 序号分别唯一；跨租户/跨 Task 引用由复合外键拒绝；同一 Task 最多一个 Operation 持有执行/清理占用；fence 单调；冻结快照与上下文提交边界随 Operation 保存。
4. **明确不做**：Router 业务路由、调度、凭据注入、能力回填与旧 Key 迁移、管理端；这些接口在文档中是目标，当前不可调用。

## 数据模型要点

- `router_tasks` 不设 `status` 列。永久取消用 `canceled_at`；活跃性由排队/运行 Operation 与占用推导；`fence_token` 单调递增，租约与 worker 字段只存在于 Operation；`max_pending_operations` 默认 4。
- `router_operations` 不保存输入正文，只保存 `input_event_sequence`；序号、状态、冻结快照与 hash、上下文基线/提交边界、结果、错误、Usage、凭据窗口、租约/fence 及 `holds_task_occupancy` 随 Operation 保存。`CHECK (state <> 'running' OR holds_task_occupancy)` 保证运行态必然占用；`(tenant_id, task_id) WHERE holds_task_occupancy` 部分唯一索引保证一个 Task 只能有一个有效占用，终态未清理时仍可持有。
- `router_task_events` 只有一个按 Task 唯一的递增 `sequence`，既是 History 顺序也是公开游标来源；`user.message` 保存唯一输入正文，公开 Events 为视图投影。
- `router_operation_credentials` 只存密封密文、nonce、tag、key 版本与有效期，不进入事件和上下文；`dimension` 区分 connection/tool。
- `router_idempotency` 以 `(tenant_id, key_id, request_scope, scope_id, idempotency_key)` 为主键：创建时 `scope_id = key_id`，追加时 `scope_id = task_id`；记录规范化版本、摘要与对应 Task/Operation。
- 所有 Operation、事件、凭据与幂等记录都通过 `(tenant_id, ...)` 复合外键指向 Task/Operation，跨租户与跨 Task 引用在数据库层失败。

## 第二阶段可依赖的数据边界

- **Operation 归属**：`router_operations.tenant_id/task_id/operation_sequence` 与 `router_tasks` 复合外键；模型调用写入 `orchestration_llm_calls.router_operation_id`，工具审计写入 `mcp_call_audits.router_operation_id`。旧行的这些列为 NULL，旧查询无需改写。
- **fence 与租约**：`router_tasks.fence_token` 是单调并发守卫；有效占用与租约字段只在 `router_operations`：`holds_task_occupancy/claimed_at/worker_instance_id/lease_token/lease_expires_at/queue_deadline`。提交结果必须校验 fencing token；数据库不验证进程存活。
- **密封凭据引用**：`router_operation_credentials` 的 `dimension/server_id/tool_name/credential_id`、密文、nonce、tag、key 版本和 `expires_at`；凭据不进入事件、进度和上下文。领取与工具调用前的复验逻辑由后续主链路阶段实现。
- **History 写入**：`router_task_events.sequence/operation_id/event_type/public_visible/schema_version/payload`，只有一个按 Task 唯一的递增序号；`user.message/assistant.message/tool.call/tool.result` 为原始事实，公开读取走 `router_task_public_events` 视图。上下文提交边界由 `router_operations.context_baseline_sequence/context_committed_sequence/context_snapshot/context_snapshot_hash` 记录。
- **模型/工具调用关联**：LLM 追踪的旧 `(turn_id, call_index)` 主键被生成的 UUID 主键替代，并以保留的 `(turn_id, call_index)` 唯一约束支撑原 `ON CONFLICT` 写入；另有 `(router_operation_id, call_index)` 唯一约束和互斥归属 CHECK。纯 Router 调用可不写任何旧归属列，MCP 审计同样拒绝新旧归属混写。
- **执行占用**：`router_operations.holds_task_occupancy` 配合部分唯一索引，同一 Task 仅一个「已领取未开始」、运行或终态清理占用。第二阶段只验证「现有进程模型能提供哪些 worker 退出证据」，不实现调度与清理；占用释放、正式清理与双 worker 故障验收属第四阶段，届时必须维持该不变量。

## 兼容与验证策略

- Router 表均为新增；历史表只加列或替换追踪表主键（UUID 默认主键 + 保留的 `(turn_id, call_index)` 唯一约束），不删历史业务列、不回填业务数据。旧审计写入 SQL 与旧 `ON CONFLICT (turn_id, call_index)` 语句不改。
- 隔离库中先建旧 schema（≤0034）并写入代表性旧记录，再应用 0035；分别验证旧读取路径、约束拒绝、合法写入、占用唯一、唯一键兼容和契约一致性。
- 契约静态一致性与运行时验收分开报告；`skipIf` 跳过或缺少隔离库时记为未运行，不计入通过。
- 不运行全量测试与写盘式全仓检查；只运行本轮相关定点测试、迁移脚本和契约门禁。

## 第二阶段 R011 验证记录（2026-11-18）

### 实际进程模型

本节结论来自当前代码核对，本轮未以运行验证。

- **执行发生在服务进程内**：`src/orchestration/compose.ts` 组装 `startOrchestrationDispatcher`；执行链为 `OrchestrationService.execute` → `ConversationService.executeTurn` → `conversation-runtime-manager`，全程在同一个 Node 进程内。`src/orchestration`、`src/runtime`、`src/coding-agent` 中没有派生执行子进程的代码（`src/legacy/rpc-process.ts` 的 `pi --mode rpc` 子进程只服务 legacy Instance 路径，不在 Router/AaaS 调用链上）。因此当前模型中的「worker 实例」= 整个服务进程，单个 Operation 没有独立进程边界。
- **跨进程唯一所有权凭据是 PostgreSQL 会话级 advisory lock**：key 为 `debussy:orchestration:<tenant>`，由 dispatcher 在一条专用保留连接上 `pg_try_advisory_lock(hashtextextended(key,0))` 获取（`src/orchestration/dispatcher.ts:13-26`）；获取失败直接抛 `Another orchestration dispatcher already owns this tenant`。同一租户因此只有一个 dispatcher。
- **dispatcher 自隔离**：每 500ms 在该保留连接上执行 `select pg_backend_pid()`；连接失效或 backend 变化时置 `stopped=true`、中止在途执行并停止领取新工作（`dispatcher.ts:88-97`）。
- **正常退出路径**：`src/web/cli.ts` 的 SIGINT/SIGTERM → `startWebServer` handle `close()` → `orchestration.close()` → `dispatcher.close()`：先给在途 Key Run 落 `EXECUTION_INTERRUPTED`，再 `service.abort` 中止执行，最后 `pg_advisory_unlock` 并释放连接。
- **重启后恢复**：新的 dispatcher 先取到同一把 advisory lock，再由 `recover()` 把残留 `state='running'` 的 Key Run 落 `EXECUTION_INTERRUPTED`，旧 legacy Run 走「已提交输出可救、否则中断」分支（`dispatcher.ts:30-79`）。
- **没有心跳、没有 worker 登记**：仓库内没有 Router/AaaS 的 worker 心跳表、进程登记表或 OS 级 supervisor 定义；后端在 `scripts/start-admin-dev.sh` 中以前台 `tsx` 方式运行，仓库内无 systemd unit、k8s manifest 或承载后端的 Compose 服务。
- **仓库内现成的子进程监督先例**（可作后续独立 worker 模型的实现参照）：`src/legacy/rpc-process.ts` 监听 `ChildProcess` 的 `exit`/`error` 事件并给出 `(code, signal)`；`src/legacy/supervisor.ts` 的 `handleUnexpectedRpcExit` 据此收敛实例状态。该模式不覆盖 Router/AaaS 路径。

### 复现命令

环境：Linux、Node v22.23.2、PostgreSQL 15.18（一次性隔离库 `r011_*`）。脚手架见 `evidence/worker-exit/`，原始观测见 `evidence/worker-exit/results/evidence.jsonl`。

```bash
cd specs/002-router-v1/evidence/worker-exit
node setup.mjs "$ADMIN_URL" "$DB"                            # 只创建新隔离库 + 迁移 0001..0035；同名库存在即失败
node scenarios.mjs  "$URL" "$TENANT" "$DB"                  # S1 正常退出 / S2 强制退出 / S3 仅失联 / S4 连接级故障
node scenarios2.mjs "$URL" "$TENANT"                        # S5 库证据与进程存活冲突 / S6 PID 复用安全身份
node drop.mjs "$ADMIN_URL" "$DB"                            # 清理必须显式执行
```

脚手架不读取默认连接串：隔离实例的连接必须显式传入，库名必须匹配 `r011_*`，维护库必须是 `postgres` 或以 `_test` 结尾；`setup.mjs` 不删除任何数据库，输出不含凭据。

观察者视角的租户锁查询（`$TENANT` 为租户 UUID）：

```sql
select l.pid, s.backend_start, s.state
from pg_locks l join pg_stat_activity s on s.pid = l.pid
where l.locktype='advisory' and l.objsubid=1
  and l.classid::bigint = ((hashtextextended('debussy:orchestration:<tenant>',0) >> 32) & 4294967295)
  and l.objid::bigint   =  (hashtextextended('debussy:orchestration:<tenant>',0) & 4294967295);
```

### 三种情形的观察结果

标注约定：**观测**＝本轮实验 JSONL 直接记录（`evidence/worker-exit/results/evidence.jsonl`）；**代码核对**＝依据当前代码推断，本轮未运行验证；**未证实**＝本轮缺少可核验记录。

实验 worker 在空隔离库上不会 claim 任何 Run（`store.claim` 在无 queued assignment 时返回空），因此**本轮全程没有运行中的 Assignment**。

| 情形 | 观测（实验直接记录） | 代码核对 | 结论 |
| --- | --- | --- | --- |
| 正常退出（S1） | worker 记录 `closing`/`closed` 事件；实验父进程记录 `childExit.code=0`；开始轮询后 2ms 观察到锁空闲；替代 worker 以新身份取到锁 | `dispatcher.close()` 会先给在途 Key Run 落 `EXECUTION_INTERRUPTED`、再中止在途执行、最后 `pg_advisory_unlock`（`dispatcher.ts:168-208`） | 本轮**无运行中的 Assignment**，终态落库与中止在途两条路径**未在实验中发生**，`EXECUTION_INTERRUPTED` 属代码核对结果而非观测；退出证据只有「优雅关闭完成 + 父进程收到退出码」，且是协作式自证 |
| 强制退出（S2） | 实验父进程**直接记录** `childExit.signal=SIGKILL`；开始轮询后 2ms 观察到锁空闲；替代 worker 取到锁，锁持有者 `(backend pid, backend_start)` 与原实例不同 | 无 | 该 SIGKILL 是**实验父进程的直接证据**；现有部署没有等价的监督记录（仓库内无 supervisor/systemd unit/k8s manifest），生产环境不会自动产生同样的退出信号记录；锁释放由 PostgreSQL 后端观察到，属连接级证据 |
| 仅失联（S3） | 冻结后 `/proc` 状态 `T`、进程存活；advisory lock 仍被持有（PG backend 仍 `idle`）；替代 worker 取锁失败，报 `Another orchestration dispatcher already owns this tenant` | dispatcher 每 500ms 校验保留连接，失效时置 `stopped` 并中止在途执行、停止领取新工作（`dispatcher.ts:88-97`） | 存在可用的**存活证明**；此情形下即使租约过期也不得释放执行占用 |
| 连接级故障（S4） | JSONL 只记录 `lockFree=true`、`osProcessAlive=false`、`dispatcherSelfFenced=false`；开始轮询后 2ms 观察到锁空闲；替代 worker 取锁成功 | 无 | 驱动异常原因（stderr 中的 `postgres.js` 报错文本）**未随 JSONL 落盘，降为未证实**；本轮不对进程死亡成因下结论，也不断言 dispatcher 自隔离是否发生 |
| 库证据与进程存活冲突（S5） | 冻结中被 `pg_terminate_backend` 后：锁空闲（`dbSaysLockFree=true`）、替代 worker 取锁成功（`replacementResult=ready`），而原 OS 进程仍存活（`osProcessAlive=true`） | 无 | advisory lock 是**连接级**证据，不能单独证明原 worker 进程已退出 |
| 身份比对（S6） | `(os pid, /proc starttime)` 判定同一进程成功、starttime 不同即识别 PID 复用、进程被杀后 `/proc/<pid>` 不存在 | 无 | 进程身份可用 starttime 做复用安全比对；但当前模型**没有把任何 worker 身份写入数据库** |

时延口径：S1/S2 与 S4 观察到的 2ms 是**从开始轮询查询起观察到锁空闲**的耗时，既不是数据库执行释放动作的耗时，也不是端到端退出耗时。

### 第四阶段可采用的退出判定条件

1. **终态提交不等于执行结束**：Operation 终态落库后仍可能处于清理阶段（回调、收尾、释放资源）。因此**不得**以 worker 自写的终态记录作为释放执行占用的依据；终态行存在只说明业务结果已提交。
2. **释放占用只接受三类证据之一**：
   - 可核验的**执行实例退出**：由进程外部观察者给出退出事实（退出码/信号或等价确认），且该事实与 `worker_instance_id` 指向同一实例；
   - **隔离环境终止**：运行环境提供该执行已被终止或隔离的确认；
   - **正常路径确认该执行及其回调已经结束**：确认执行及其全部回调已 settle，而不只是终态行已落库。
   其余信号——advisory lock 释放、租约过期、心跳超时、终态行存在——都**不构成**释放依据。
3. **`/proc` 核验的附加条件**：用 `/proc/<pid>` 判定进程是否退出时，观察者还必须能确认**原宿主**、**启动标识**（boot/start identifier）与 **PID 命名空间**；任一项无法确认（跨主机、跨容器、跨 PID 命名空间，或无法取得启动标识），该核验视为不可核验 → **保留占用**。
4. **身份比对**：worker 实例身份用 `(worker_instance_id UUID, os pid, /proc starttime)`；PG 后端身份用 `(pid, backend_start)`；两者都不得单独用 pid，避免 PID 复用误判（S6）。
5. **服务重启**：重启后的 worker 取到 advisory lock 只表明**当时锁可取得**，不能据此推断旧实例已退出或旧连接已断；必须再满足第 2 条的证据要求才可把旧占用转为可清理。
6. **监督方不可达 / 证据不足**：拿不到监督者证据，或无法完成第 3 条核验时，只允许把占用标记为「疑似失联」，**保留 `holds_task_occupancy`**，不得因租约过期自动释放。

### 证据适用范围与缺口

- **观测**（本轮实验直接记录，原始记录在 `evidence/worker-exit/results/evidence.jsonl`）：租户 advisory lock 的排他性；S1 优雅关闭完成与父进程收到 `code=0`；S2 父进程直接记录 `signal=SIGKILL`、锁在轮询开始后 2ms 观察到空闲、替代 worker 取锁且锁持有者身份改变；S3 冻结后进程存活且锁仍持有、替代 worker 取锁失败；S4 只记录锁空闲、进程已不存活、`dispatcherSelfFenced=false`；S5 库侧空闲与进程存活同时成立；S6 `(pid, starttime)` 身份比对行为。
- **代码核对**（未在本轮运行验证）：执行发生在服务进程内；`dispatcher.close()` 的终态落库与中止在途顺序；重启后 `recover()` 落 `EXECUTION_INTERRUPTED`；dispatcher 的保留连接自隔离；SIGINT/SIGTERM → handle `close()` → `orchestration.close()` → `dispatcher.close()` 的接线。
- **未证实**：
  - S4 中进程死亡的成因：stderr 报错文本未随 JSONL 落盘，本轮无原始日志可核。
  - 真实「进程 hung 但事件循环仍在转」的仅失联形态：当前模型无心跳，本轮只能用 `SIGSTOP`（等价最强模拟）。
  - 部署环境差异：PG 主备切换、连接中断/网络分区、容器编排重启、跨主机 worker 均未验证。
  - `postgres.js` 保留连接被中断时的行为是当前驱动版本的表现，未做版本兼容性验证。
  - 生产部署中的退出监督记录：当前部署没有等价于实验父进程的监督记录，进程级退出证据在生产中尚不存在。
- **需要后续解决的缺口**：
  1. **库内没有任何 worker 身份写入方**：`router_operations.worker_instance_id` / `lease_token` / `lease_expires_at` 目前只有列、没有运行时写入，重启后无法用库内数据比对「原实例」。第四阶段落地前必须先确定写入时机与身份构成。
  2. **缺少进程级退出观察者**：仓库内没有后端进程的 supervisor/心跳/登记，强制退出场景除了「PG 连接断开」没有别的退出证据；需要引入外部监督者或服务内自登记（`worker_instance_id` + OS 身份 + 心跳）。
  3. **连接级证据与进程级证据的判定规则尚未落到代码**：当前只有锁，没有把「锁释放」翻译成「原 worker 已退出」的可执行判定；第四阶段的退出判定必须显式区分这两级证据，并按上文第 2 条只接受三类释放依据。
  4. 若后续把执行拆成独立 worker 进程，可直接复用 `src/legacy/rpc-process.ts` + `src/legacy/supervisor.ts` 已有的 `(code, signal)` 退出事件模式，届时进程级退出证据才是一等信号。

## 第二阶段 R010 第一部分实现记录（共享 Pi 单次执行与取消入口）

### 实际调用链与汇合点

共享入口：`src/runtime/pi-execution.ts` 的 `createPiExecutionEntry()`。托管 Turn 和 Router Operation 通过各自的 `AbortSignal` 将取消传给同一执行入口。

| 调用方 | 路径 | 进入共享入口的位置 |
| --- | --- | --- |
| Chat / Published（Embed） | `createEmbedServices` → `managedTurnExecutor` | `managedTurnExecutor` 调用 `entry.execute` |
| AaaS 编排和 Integration | `composeOrchestration` → `createOrchestrationTurnExecutor` → `managedTurnExecutor` | 同上 |
| Router Operation（内部） | `createRouterOperationExecutor` → `PiRuntimeAdapter.open` | `createRouterOperationExecutor` 调用 `entry.execute` |

两条既有生产路径（Chat 与 AaaS）在 `managedTurnExecutor` 汇合到同一个共享入口；旧入口自身不再实现 prompt/进度/取消逻辑，只保留 RuntimeManager 生命周期与取消入口形状。

### 共享入口的接口

`src/runtime/pi-execution.ts`：

- **用户输入**：`PiExecutionRequest.input`；
- **结构化上下文**：`PiExecutionRequest.context`（冻结的历史 `history` 与引用检索 `retrieval`）；
- **进度回调**：`PiExecutionRequest.onProgress`（转发 Runtime 的真实结构化增量）；
- **取消信号**：`PiExecutionRequest.signal`（AbortSignal）与 `PiExecutionEntry.cancel(identity)`；
- **执行截止**：`PiExecutionRequest.deadlineMs`（到期按取消处理并中止底层 Pi）；
- **归属**：`PiExecutionIdentity` = `{ kind: "conversation", conversationId }` | `{ kind: "router_operation", operationId }`；同一归属同一时刻只允许一次执行；
- **结果**：`PiExecutionOutcome` = `completed` / `cancelled` / `failed`，携带输出文本、thinking、provider 用量与逐次 LLM 用量。

取消语义：先在活跃表标记「已取消」，再 `runtime.abort()`，因此**底层 Pi 一定收到中止信号，已取消的执行不会返回成功**；取消时保留已流出的文本/thinking 与已确认的用量，不伪造缺失值。

### Router Operation 归属

- `src/orchestration/router-operation-execution.ts` 只做归属与生命周期：**不创建 Conversation、Work Item 或 Assignment**，也不写任何 Router 业务表；
- 内存会话 id 即 operation id（`src/runtime/pi-runtime-adapter.ts:86` `scope.sessionId ?? scope.conversationId`），执行结束即关闭会话，不进入会话池；
- 为此把 Scope 拆成 `RuntimeScope`（不要求存在 Conversation）与 `ScopeContext`（必须有真实 Conversation）：`src/runtime/scope-context.ts`；`ConversationRuntime.scope` 随之放宽为 `RuntimeScope`；
- Router Operation 以独立的执行来源提供工具授权、凭据与审计归属，详见 R010 第二部分。

### 验证

```bash
cd runtimes/pi/packages/server
node ../../node_modules/vitest/dist/cli.js --run test/runtime/pi-execution.test.ts \
  test/runtime/pi-execution-wiring.test.ts test/orchestration/router-operation-execution.test.ts
node ../../node_modules/vitest/dist/cli.js --run test/runtime test/orchestration test/embed
npx tsgo -p tsconfig.test.json --noEmit
```

- 新增定点测试：`test/runtime/pi-execution.test.ts`（5 项：成功执行、运行中取消、并发防御、执行截止、取消不命中）、`test/runtime/pi-execution-wiring.test.ts`（2 项：生产形状执行器进入共享入口、取消也走共享入口）、`test/orchestration/router-operation-execution.test.ts`（4 项：Router 归属执行、运行中取消、取消不命中、白名单拒绝）——**11 项全部通过**。
- `test/runtime` 全部 9 个文件 91 项通过；`test/orchestration/conversation-executor.test.ts`、`test/runtime/turn-executor-usage.test.ts` 等既有执行路径测试通过（旧入口行为未变：进度转发、取消→interrupted、部分输出与用量保留、迟到取消不改变已完成终态）。
- 全量子集 `test/runtime test/orchestration test/embed`：13 个文件失败 / 27 项失败 / 372 通过 / 123 跳过。**失败均为既有失败**：把本次改动的 4 个文件按改前内容还原到 `/tmp` 副本后重跑同一子集，失败文件集合是当前工作区的**真子集**（基线 20 个失败文件 / 52 项失败），逐项对照没有新增失败；embed 侧失败为 401/400 鉴权与契约类断言，编排侧为 OpenAPI securitySchemes 与迁移 0034，与执行入口无关。
- 只读 `tsgo --noEmit`：剩余诊断均在本次未修改的文件（`src/protocol.ts`、`src/coding-agent/*`、若干既有测试的 `realtimeVoice` / `cacheReadReported` / `DebugSessionFactory` 形状），本次新增与修改文件 0 诊断。

### 本小任务未做（留给后续小任务）

- 旧执行入口的全面接线与同源验收（执行/取消传播/凭据保护/Usage 采集同源证明）；
- 工具保护与 Usage 采集的进一步归并（Router 工具边界、凭据窗口复验）；
- Router 公开路由、调度、占用与正式清理、Key/MCP 迁移、管理端。

## 第二阶段 R010 第二部分实现记录（共享 MCP 工具保护与 Usage 采集）

### 来源适配器

新增 `src/runtime/execution-source.ts`：一次执行的凭据来源适配器 `McpExecutionSource`，回答三件事——本次执行的凭据从哪来、调用前要不要复验、这次调用记到谁名下。它提供：

- `boundary`（可选）：调用前复验 `checkFresh`、自带连接凭据 `connectionCredential`、已知秘密 `secrets`、鉴权/连接失败与返回检查的致命标记；
- `toolBindings` / `toolCredentials`：平台注入哪些参数、该次调用能拿到哪些凭据；
- `markFatal` / `recordAudit`：致命边界与审计归属。

共享工具工厂 `src/publishing/mcp/runtime-tools.ts` 的 `createMcpRuntimeToolFactory` 统一消费该适配器。它优先使用 `scope.credentialSource`，其次调用组合层的 `executionSource`，再按来源应用工具保护与审计归属。

保留的行为（未改语义）：模型可见 Schema 的敏感参数过滤（`orchestration/protected-tool.ts` 的 `protectTool`）、连接凭据与工具参数凭据的隔离、发送前注入、MCP 返回检查（`orchestration/api-key-boundary.ts` 的 `checkMcpResult`）、取消传播、致命守卫（`McpRunGuard`）。凭据值只出现在受保护的调用路径上，不进入模型上下文、进度、错误或公开事件。

### 两条调用链

| 调用方 | 凭据来源 | 进入共享保护的位置 |
| --- | --- | --- |
| AaaS 编排（已接线） | `orchestration/compose.ts` → `createOrchestrationExecutionSource`。Key-owned Run 使用其密封凭据及安全边界。旧 Integration 保留其凭据来源和返回口径 | `createMcpRuntimeToolFactory` → `protectTool` |
| Router Operation（内部） | `createRouterOperationExecutor` → `createRouterExecutionSource`。只使用本次请求的密封凭据，缺必需凭据或过期时失败 | 同一工厂与保护函数 |

两条链路进入**同一份**保护实现（工厂 + `protectTool` + `checkMcpResult`）；差别只在来源适配器提供的凭据与归属。

Router 的执行方为 MCP 提供 `authorizeMcpCall`。连接前与握手后均复验授权和凭据期限，未提供授权回调时拒绝打开带 MCP 能力的执行。失败边界中止 Pi 并使用稳定错误码，已确认 Usage 随失败结果返回。外部取消信号经共享执行入口传入 Pi，Router 工具调用检查传入的信号并丢弃取消后返回的内容。受控连接验证此传递，数据库授权回调及审计写入接线留到第四阶段。

### Usage 采集

- 共享入口沿用 provider 调用边界与 `call_index`（`coding-agent/runtime.ts` 的 `llmCallCounter`），采集器按 `callIndex` 合并进度与调用追踪，**同一次调用只计一次**；
- 成功、失败、取消都保留本次执行已确认的用量。未上报的用量保持未知（`usageReported:false`），部分采集通过 `partial` 标记。共享入口识别 provider 已报告的失败终态，即使 prompt 调用正常返回。ConversationService 在已有 `turn/failed` 事件保留失败用量，旧 Usage 查询口径保持。
- Router 通过 Operation 归属接收用量与调用追踪（`router-operation-execution.ts` 的 `onLlmTrace` 与执行结果）；旧入口沿用原有读取口径，本轮未新增统计写入链，数据库写入沿用既有 `orchestration_llm_calls` / `mcp_call_audits` 边界（Router 归属列 `router_operation_id` 已由 0035 提供）。

### 验证

- 在 `runtimes/pi/packages/server` 用 `node ../../node_modules/vitest/dist/cli.js --run --no-cache` 运行定点用例。最终 MCP 组 4 文件、65 项通过（`router-operation-mcp`、`api-key-execution`、`mcp-bridge`、`mcp-runtime-tools`）。覆盖连接前及握手后授权拒绝、凭据期限、平台 secret 隔离、在途工具取消、敏感返回阻断、Operation 审计归属及既有入口兼容。
- 执行与用量组 4 文件、48 项通过（`router-operation-execution`、`pi-execution`、`turn-executor-usage`、`turn-cancel-persistence`）。覆盖执行与取消、进度和追踪去重、provider 失败及既有失败终态事件的用量。
- 先前交付记录中的 `active-version-migration`、`api-key-legacy-compat` T042/T044 和 Embed 401/400 断言仍属于未在本次收尾复跑的既有失败。只读 `tsgo -p tsconfig.test.json --noEmit` 仍报 14 条既有诊断，本次接手修改的文件无诊断。

### 本小任务未做（留给后续小任务）

- Router 的数据库领取、租约、fence 写入与过期扫描——第四阶段；本轮 Router 凭据来自请求的密封来源，审计写入由调用方提供（Operation 行存在后才有库内归属行）；
- Key/MCP 迁移、Router 公开路由与调度、正式清理、管理端。

## 第二阶段 R010 第三部分验证记录（旧入口与共享执行内核）

- `managedTurnExecutor` 在请求 Runtime 之前登记取消信号，信号从打开阶段持续到共享 Pi 执行入口。打开期间取消时无需发送 prompt。打开失败会释放活跃 Turn 登记，下一次执行仍可进入。
- 隔离 PostgreSQL 验收使用真实 `composeOrchestration` 和 `createEmbedServices`，经 HTTP 提交 Key Run、旧 `oi_` Run、Integration 事件和 Chat Turn。应用通过真实工具工厂与本地 MCP 服务通信，Pi 会话为受控替代。校验旧 Prompt 覆盖、Integration 与 Chat 的 User 输入、Key 工具参数过滤和注入、旧入口平台凭据路径、已确认 Usage 持久化，以及 Key Run 在途取消。
- Router 内部验收复用 `router-operation-mcp.test.ts`，覆盖 Operation 归属、调用前授权、凭据保护和在途工具取消。R032 保留用于第四阶段验证 Router 公开路由和真实数据库占用接线后仍走相同实现。
- `api-key-execution.test.ts` 41 项通过。执行接线与兼容性组 5 个文件共 46 项通过，覆盖 `pi-execution-wiring`、`turn-executor-usage`、`conversation-executor`、`router-operation-mcp` 和 `compatibility-build`。契约哈希通过。类型检查的既有诊断见上一部分。

## 第三阶段实现记录（2026-11-18）

### 实际修改

- 新增 `src/orchestration/router-capability-contracts.ts`：`DirectCapabilities`、敏感规则批量/展开结构、V2 `RouterCapabilitySnapshot` 及其 Zod 校验。
- 新增 `src/orchestration/router-capability.ts`：`saveDirectCapabilities`（CAS、审计）、`resolveCapabilityScope`、`resolveEffectiveCapabilities`、`buildRouterCapabilitySnapshot`、`verifyRouterCapabilitySnapshot`、`publishMcpSensitiveRules`、`inheritSensitiveBindings`。
- 新增 `src/orchestration/router-key-migration.ts`：`resolveMigrationSourceVersion`、`readMigrationRuntimeSpec`、`toSensitiveRuleBatches`、`validateAuthTokenSample`、`migrateRouterKeys`。
- 修改 `api-key.ts`/`api-key-runs.ts`/`api-key-http.ts`：Key scope 读取、发现共用解析、`X-Router-Capability-Scope` 透传；`publishing/repositories.ts` 与 `persistence/postgres/repositories/mcp-servers.ts` 贯通 `sensitive_bindings`（对 0034 基线做列存在性兼容）；`publishing/control/service.ts`/`http.ts` 新增敏感规则发布接口并在工具同步时只继承仍适用规则。
- 更新 `scripts/aaas-contract-hashes.json` 三个变更文件哈希；契约门禁通过。

### 迁移命令（仅隔离环境）

```bash
# 隔离库由测试脚手架自动创建/销毁，库名 router_cap_<pid>_<ts>
cd runtimes/pi/packages/server
node ../../node_modules/vitest/dist/cli.js --run --no-cache test/orchestration/router-capability.test.ts
```

程序入口（`dryRun` 默认 true，生产切换前必须先预演）：

```ts
await migrateRouterKeys({ client, repos, tenantId, dryRun: true });   // 预演
await migrateRouterKeys({ client, repos, tenantId, dryRun: false });  // 隔离环境执行
```

### 第四阶段可直接使用的接口

- `resolveEffectiveCapabilities({ client, repos, tenantId, principal, scope, selected?, expectedRevision?, tx? })`：返回 `RouterEffectiveCapabilities`；发现与受理共用，显式 Router 缺失/无效能力直接失败，不回退旧配置。
- `buildRouterCapabilitySnapshot({ keyId, effective })` → `{ snapshot, digest }`；`verifyRouterCapabilitySnapshot(raw, digest)` 在消费前校验。第四阶段受理事务写入 Operation 的 `capability_snapshot`/`capability_snapshot_hash` 后，可直接用同一函数复验。
- `saveDirectCapabilities(...)` 与 `publishMcpSensitiveRules(...)` 供管理端/迁移复用；均带修订 CAS 与审计。

### 预演结果、回退边界与遗留项

- 隔离库预演显示源版本、迁移匹配与待处理原因；固定版本/显式跟随/平台默认三种模式都能解析，显式关联失效列入待处理清单，不静默使用平台默认。
- 回填只作用于 `direct_capabilities IS NULL AND direct_capability_revision = 0` 的 Key，且不改 `orchestration_version_id/orchestration_configuration_id`；回退边界是“删除该 Key 的直接能力与修订并保留原配置关联”，历史 Run/Version/审计不受影响。旧逐工具凭据继续由旧入口解释。
- 未运行生产迁移；智慧工单 39 条 `authToken → tool_credential` 映射以纯规则用例与预演查到的数据校验，未直接读取生产数据库。旧入口实际关闭、管理端 UI、受理事务写入 Operation、凭据窗口与租约接线仍在第四/五阶段。
- 新增/变更工具在敏感规则发布前保持 NULL，Router 不得授权；旧映射空数组可迁为明确空规则；未登记、规则冲突、失效引用与无法无损转换的逐工具凭据进入人工清单。

### 审核修复（2026-11-18）

- 旧 `/runs` 受理事务在幂等重放之后读取当前 Key 能力范围：Router-only Key 拒绝新建旧 Run（`403 CAPABILITY_SCOPE_REQUIRED`），已受理请求的重放与历史读取不变；dual/legacy 保持原契约。对 0034 及以前基线以列存在性判断，不引入升级前置条件。
- 有效能力解析改为先按整份冻结 Revision 校验敏感规则，再按 Key 工具白名单投影工具与规则；只要求被授权工具已登记规则（NULL 与 `[]` 仍区分）。A/B 两工具、B 有规则而 Key 只授权 A 时，发现与快照都只包含 A 和 A 的规则。
- 迁移源一致性：平台默认模式改用旧 `/runs` 实际生效版本（平台配置的当前配置 active version 优先于存储指针）；固定/显式关联失效入人工清单；MCP 以源 RuntimeSpec 的 Revision 为准，按源工具 Schema/认证复用或新增规则等价 Revision，不移动目录当前指针；可等价模型参数保留，不可转换的 Key 在预演和应用中均入人工清单且不回填。
- MCP HTTP 契约：Router 详情补齐连接凭据条目并保留工具凭据条目；敏感规则发布路径与规则体的 Server ID 统一为 `mcp_<uuid>` 或裸 UUID 后比较，跨 Server 规则仍拒绝。

### 迁移收口修复（2026-11-18）

- Revision 编号统一由 MCP 仓储在锁定 Server 的事务内按该 Server 已存在的最大 Revision 分配；正常发布保留 `expectedRevision` 校验并推进当前指针，迁移冻结保留指针不变，避免撞主键。
- 迁移应用采用仓储事务实际分配的编号。预演结果中标记 `created: true` 的 Revision 编号是估计值。如果正常发布在迁移读目录后抢先占用该编号，迁移仍使用实际冻结的 Revision 回填 Key。
- 等价 Revision 复用严格区分 NULL 与 `[]`，并核对白名单工具的规则登记与本次迁移规则一致；旧映射明确为空时冻结显式空规则 Revision，未登记仍入人工清单。修复后迁移 Key 可被 `resolveEffectiveCapabilities` 实际解析。

### 验证

- 新增定点测试 12/12 通过；审核修复新增定点 5/5 通过；受影响定点组共 99 项通过。
- 契约哈希门禁通过；本轮改动文件只读类型检查 0 诊断。未运行全量测试、全仓写盘检查、生产迁移、部署或 Git 提交。

## 第四阶段实现记录（2026-11-18）

### 实际修改

- 新增 `src/orchestration/router-runtime.ts`：`RouterRuntime` 提供六条 HTTP 路由、受理事务、幂等与 History/Operation/密封凭据写入、只读视图、取消、按序号领取与串行执行、fence/实例校验、进度事件、Usage/追踪/审计写入和占用清理。
- 修改 `src/orchestration/compose.ts`：装配 RouterRuntime 并挂载其 HTTP handler；`legacyOnly` 时不启动 Router。
- `test/orchestration/router-runtime.test.ts` 通过真实 HTTP、隔离库、受控 Pi 会话和本地 MCP HTTP 服务验收。双 worker 由 `router-worker.fixture.ts` 启动独立进程。
- 契约哈希门禁覆盖装配、旧 Key 入口和 Router 实际 HTTP 实现。

### 验收口径与边界

- R030：六条接口全部通过 HTTP 调用；创建 201、追加 202、幂等重投返回原资源，异请求 409；输入正文只在 `user.message`。
- R031：两个独立进程在隔离库竞争领取。持有者 SIGSTOP 且租约过期后继续占用，SIGKILL 后替代 worker 核验退出并终止原 Operation，保留已记录 Usage，取消已排队后继。单独注入陈旧 fence 验证迟到终态提交被拒绝。正常完成等待共享执行资源和持久回调结束。
- R032：经公开 HTTP 验证同一 Task 四次输入、结构化 History、真实 MCP 工具往返、失败隔离、已确认 Usage 与进度。使用本地 MCP HTTP 和受控 Pi 会话，旧入口同源沿用 R010 的实际路径证据。
- R033：共享 Task 行锁裁决追加、进度、取消和终态写入。验证并发追加 4 个等待名额、跨 worker 取消，以及受理、领取与 MCP 握手后凭据有效期。
- Router 用同宿主、同 Linux boot ID、同 PID 命名空间下的 `/proc` 和进程启动时间核验退出。证据不可核验时保留占用。恢复扫描已到期占用，内部 `RouterRuntime.cleanup(operationId)` 使用同样的证据校验。
- 未新增数据库迁移；未执行生产迁移、未部署、未提交，管理端与旧入口退出留第五阶段。

### 验证

- 审核修复后，`router-runtime.test.ts` 6 项，连同 Router 契约、共享执行、MCP 和有效能力共 5 个文件、38 项通过。契约哈希门禁通过。改动 TS 文件未见类型诊断，仓库其他文件仍有既有诊断。

## 第五阶段实施范围

- 管理操作沿用 AaaS Key 的管理员鉴权和租户边界。直接能力保存与范围切换均核验修订并写审计。已有 Key 配置直接能力后先进入双入口，切为 Router-only 需管理员明确确认调用方已迁移。回退只恢复有切换记录且仍有可用旧配置的 Key。
- Key 页面默认创建 Router-only Key，提供直接能力编辑及按 Key 查看 Task、Operation、Usage 和 History。旧执行配置进入兼容入口。租户已存在 Router-only Key 且已无未撤销的旧入口 Key 时，旧 AaaS 专用配置写入退役，保留历史读取和共享编排能力。
- 管理读取复用 Router 的 Task 和 Operation 投影。内部 History 返回审计摘要，省略原始工具参数、原始工具结果和模型思考。清理状态报告当前占用和证据边界。

### Key 切换与回退

1. 对待迁移 Key 运行第三阶段预演，处理待人工项。双入口灰度期间让调用方显式指定 `X-Router-Capability-Scope: router`，核对实际 Task、MCP 权限、Usage 和审计。
2. 调用方完成迁移后，在该 Key 的「直接能力」面板确认并切为 Router-only。核对旧 Run 新提交返回 403，原幂等重放、详情和历史 Usage 可读。切换记录保留原配置关联。
3. 需回退时，通过同一面板恢复双入口，服务验证该 Key 的旧配置仍可用并记录回退。调用方随后可按原 `/runs` 契约提交。历史 Operation 保留其受理时的冻结快照。新创建的 Router-only Key 不提供旧入口回退。
4. 所有旧入口 Key 退出后，旧 AaaS 当前配置、默认绑定和版本凭据映射写入关闭。管理端保留只读历史，旧 Integration 和 Chat 的共享配置与运行接口继续使用原入口。恢复已切换的 Key 后，兼容写入随之恢复。

第五阶段定点验收通过。后端 62 项、前端 20 项、实际装配同源用例 R010 1 项。既有 T042/T044 断言对齐当前 FR-012 管理投影与文档管理员鉴权。旧 Integration 的授权与身份隔离仍由同一兼容套件覆盖。

## 风险与门槛

- 执行时从冻结快照引用的不可变 MCP Revision 读取端点，并使用冻结规则注入敏感参数。Skill 内容从固定 Revision 解析并校验 artifact hash。
- 进程退出观察在同宿主和同 PID 命名空间内有效。跨宿主、容器重建及生产部署环境尚未验证。
- 生产旧入口退出需要调用方完成迁移并获得授权。按 Key 切换和回退只在隔离环境演练。

## 管理端职责收敛

1. 接入管理复用 Key 管理及 Integration 的管理与调试组件。工作项、调试记录和 Router 查询进入执行记录，新旧链接均可访问。
2. 沿用会话详情与 Integration 工作项详情；补充租户内的 Router 执行列表，在原 Key 边界内读取详情、用量和脱敏 History。执行操作沿用已有管理权限。
3. 在管理端 Usage 响应增加按时间范围读取的 Router Operation 行。四类来源复用同一聚合规则；沿用旧响应字段，每条 Operation 只从已存用量读取一次，不加 Task 或调用追踪中的重复数值。

Router 调用轨迹通过管理员读取 `/api/admin/v1/aaas/keys/{key_id}/router/operations/{operation_id}/trajectory`，从已存的 LLM 追踪和 MCP 审计投影时间、模型或工具名、状态、耗时及固定字段，按记录时间分页。Task History 与公开 Events 契约保持原样。

链接兼容使用原路径作为别名。`#/aaas-keys` 打开接入管理的 API Key 页，`#/aaas-configurations` 打开兼容配置，`#/orchestration` 打开 Integration 执行记录，`#/conversations/{id}` 继续打开历史详情。Integration 的创建、凭据、配置与调试从接入管理打开，调试历史归执行记录管理。

退役旧创建入口在 API Key HTTP 边界实施。有效 Key 调用旧 POST 返回 410，创建与重放均停止。历史查询、取消和 Integration 路由沿原分发链处理。移除公开文档的新建入口、常规管理导航中的旧 Run 与旧配置入口，保留历史原路径。已确认的本地测试数据按精确 Key、Run、会话归属，在单事务内清理及校验。

### MCP 自动更新

Server 保存自动扫描与规则继承开关，Key 的直接能力按服务保存可选跟随模式。沿用现有审批规则校验、同步版本和 Key 乐观锁。同步、重试及规则发布后按租户推进符合条件的 Key，托管凭据按新版本重新密封。禁止跨地址或认证方式迁移。保留已受理轮次的冻结快照。
