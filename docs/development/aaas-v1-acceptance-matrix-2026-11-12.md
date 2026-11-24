# AaaS V1 验收矩阵与进程演练（2026-11-12）

本记录是阶段证据，不是最终验收。代码基线 HEAD 为 `d0b847f1fc5d818671261c8e3736ba67f95e91c6`，被测内容包含工作区未提交变更；原工作区状态见 `.baseline/git-status-before.txt`，本次接续开始状态记录在 `/tmp/aaas-acceptance-3-status.txt`。下面“部分通过”表示列出的断言通过，不代表任务所有要求通过。两个真实 Qwen 取消用例未运行。

## 2026-11-12 最终集中收口（现行结论，覆盖下方全部较早状态）

本轮不再扩大测试面或新增流程文档：只做定点复核、真实缺陷修复、已有证据映射和 Tasks/矩阵更新。**未提交 Git、未部署、未新增功能。**

### 定点复核（T014/T015/T035/T037/T038）与修复

| 任务 | 结论 | 说明 |
| --- | --- | --- |
| T014 旧入口/投影载体隔离 | **通过（修复 1 处）** | 逐路由核对旧 HTTP、store、configuration、publishing control 会话/Usage 投影；已知载体 ID 不可见/不可读/不可写。修复 `service.migrateConfiguration` 使用 `getLegacyIntegration`，已知载体 migrate 从不统一的 409 改为 404；`api-key-legacy-compat` 11/11。 |
| T015 `ak_`/`oi_` 互斥分流 | **通过** | 共享 `GET`/`cancel` 只被 `ak_` 认领，`oi_` 主动交回旧 handler；认证失败即结束、不回退；Key 数据访问强制 principal。无独立 `IntegrationPrincipal` 类型属形式落点差异，不改代码。 |
| T037 跨 Key 隔离 | **通过** | 查询/取消/Usage/投影全部 `(tenant,key_id)`；跨 Key 与不存在响应一致；`task_id` 不参与归属；旧 Token 触达不到载体任务。 |
| T038 凭据保护 | **通过（含口径提示）** | trace 原样落库但无平台业务凭据进入模型上下文/结果/错误/日志/审计的路径；先 inspect 后交付、固定错误、输入检查成立。**口径提示**：Key 受理/生命周期无独立 `audit_events` 行；若 T012/T025 的“审计”要求独立审计表则子项未满足（非泄露、非核心功能阻塞）。 |
| T035 失败终态时序 | **通过（修复 1 处真实缺陷）** | 修复前：非 401/403、非安全命中的**连接层失败**只作为普通 Tool 错误交给模型，模型继续作答时 Run 可 completed。修复后：`connectionFailed()` 以 `markIfAbsent` 记录通用 `EXECUTION_FAILED`（不覆盖 `MCP_AUTH_FAILED`/`MCP_RESULT_BLOCKED` 等更具体码），`runtime-tools` 在 `connect` 失败且非取消时标记，`service`/`dispatcher` 纳入致命与恢复列表；新增服务级回归（模型继续作答仍 failed/`EXECUTION_FAILED`/result=null），401→`MCP_AUTH_FAILED` 既有断言保持通过。另确认致命标记在 `persistFatal` 后 `void abortTurn`，不再等待取消完成才落终态；初始化异常先 `void close()` 再检查。 |

### 真实缺陷修复（T024）

平台凭据映射此前只做形状校验：不校验 Server/Tool/参数是否真实存在、是否顶层字符串、是否重复；多余 Tool/credential 被静默忽略；不支持 Schema 到执行期才失败。本轮修复：
- `ApiKeyStore.setPlatformConfiguration`：校验绑定版本存在、`runtime_spec_hash` 一致，Server/Tool/参数真实存在且为顶层字符串、无重复，并用 `modelToolSchema` 在注册期拒绝不支持 Schema（422 `INVALID_BINDING`/`INVALID_VERSION`）。
- `api-key-runs`：受理时防御性重校验映射（409 `INVALID_EXECUTION_SPEC`）；拒绝未启用 Tool 或未配置 credential id 的多余凭据（400 `INVALID_CREDENTIAL`）。
- 新增负向用例：非法/重复映射注册被拒；额外 Tool/额外 credential 不创建 Run（工作项计数不变）；合法映射与必需凭据仍通过。

### 证据映射后勾选的任务

T014、T015、T023、T024、T026、T030、T032、T033、T035、T037、T038、T039、T040、T041、T042、T043、T044、T047、T049。
附注：T026/T047 的 23505 恢复、轮换/配置变更后同幂等键重投、轮换与提交竞争以代码顺序/行锁与相邻用例收口，未逐项直测；T049 的 Key 级“可用 Usage >0”数值分支未直测（T046 聚合机制已测）；T042/T043/T044 主要由 T050 完整 HTTP 演练覆盖；T023/T032 旧表中“执行侧未装配快照 / AAD 未分维”的早期记录已过时，当前代码与测试已实现并覆盖。

### 保持未勾选与建议（不擅自宣布通过）

| 任务 | 原因 | 建议 |
| --- | --- | --- |
| T007/T008 | 实现落在新模块 `api-key.ts`/`api-key-runs.ts`/`api-key-contracts.ts`，非任务指定文件；功能与测试成立 | 不为文件落点改代码；建议将任务要求调整为行为/契约口径后关闭 |
| T018 | 功能验证完成；缺 `npm run check` 整体运行（首步 `--write` 会改全仓） | 与 T055 合并为门禁例外/替代检查口径 |
| T036 | 同/跨 Key 隔离测试通过；租户容量与载体状态影响未验证 | 低风险；补容量/状态专项验证后可勾选 |
| T048 | 幂等/轮换主要断言有证据；轮换后同幂等键重投、摘要密钥旧版本不可用分支未直接验证 | 低风险；补 1 个定向用例或明确接受 |
| T055 | 全仓既有 Biome/TS 问题；`npm run check` 首步写盘，不在本轮修复范围 | 发布门禁批准例外，或单独立项清理 |
| T056 | 被上述未闭环/例外项阻塞 | 口径决策后签署完成条件 |

### 本轮回归与检查（定稿代码）

- 完整回归（23 文件，隔离 PostgreSQL + 假模型/假 MCP）：**228 passed / 2 skipped / 0 failed**（新增 T024/T035 各 1 项后由 226→228；2 项真实 Qwen 仍为未运行）。
- 契约门禁：更新 5 个内部变更文件哈希后 `check-aaas-contract.mjs` 匹配；`api-documentation.test.ts` 3/3、`vite-aaas-proxy.test.ts` 2/2。
- 本轮改动文件 Biome 写盘复检通过；全仓 `tsgo --noEmit` 仍为 8 条既有诊断，全仓只读 Biome 仍为 17E/16W/4I，均在未修改的既有文件（同前节归因，本轮未新增）。
- 真实 Qwen 2 项：门控与真实端点缺失，**未运行**，不计入通过。
- T050 证据基于本轮修复前的构建 `ab1e1221…`；本轮改动仅涉及新 Key 连接失败分类、平台映射校验、carrier migrate 404，未触及 T050 已验证的旧接口/迁移/回退兼容路径。按“不重复已充分验证测试”的要求未重跑 T050，最终回归覆盖新行为；T050 勾选结论不变。

### 对两个问题的回答

1. **AaaS V1 核心功能是否完成？** 按现有实现与证据：**核心功能已完成**——独立 Key 生命周期与归属、Run 提交/查询/取消/幂等、能力快照与执行隔离、MCP 查询与双层凭据、统一返回安全边界、旧接口/历史数据兼容、基础 Usage 均有实现和代表性验证；本轮未发现“核心功能尚未开发”的模块。
2. **还有哪些具体问题真正阻止交付？** **没有已确认的核心功能缺陷**。真正阻止“按原定全部验收条件宣布 V1 完成”的是交付门禁与口径项：T055/T018 的全仓检查门禁需批准例外或单独立项；T007/T008 的文件落点要求需调整；T036/T048 有低风险证据缺口；T056 完成条件需在上述口径后签署。此外 T012/T025 的“独立审计行”口径需在发布前确认（非凭据泄漏）。

## 2026-11-12 19:30 本轮验收收口（T029/T034/T050/T051；已被上方最终集中收口覆盖，保留为历史记录）

本轮只做验收收口：对 T029、T034、T050 先核对原定验收要求、已有证据和真正缺失的断言，只补缺口；随后完成 T051 汇总与完整回归。**未新增功能、未扩展架构、未重构无关代码、未提交 Git、未部署。**

### 代码快照与环境

- git HEAD `d0b847f1fc5d818671261c8e3736ba67f95e91c6`；AaaS V1 仍为工作区未提交改动。定稿时 `git status --porcelain` 150 条，状态摘要 sha256 `c617b7a0c84790861eb2bb11898953c62f948e2f01b7f823e145062be20f8f31`。
- 被测源码 `runtimes/pi/packages/server/src` 244 文件，树摘要 `9134d0cd17cc9eb989365743592d70f8b264c3cfde7b7917c56e0cba7b1986eb`；关键文件 `orchestration/store.ts` `427334ad…`、`orchestration/api-key-boundary.ts` `96d0a7c9…`。
- 完整服务进程使用定稿源码离线构建产物：`packages/server/dist/web/cli.js` sha256 `ab1e12211c3c3d2852968f4e89b7188c1e4d4cdac7e7ee646266fa28d0cce9a9`，`server/dist` 全树 `cfabefee…`，含 31 个迁移。**未使用 `node --experimental-strip-types` 启动服务进程**（仅夹具脚本使用）。
- PostgreSQL `127.0.0.1:5433`；专用 Redis 容器；假模型/假 MCP；全部为临时假凭据，无真实 Provider/MCP 调用。

### 本轮发现并修复的缺陷（均限已确认范围）

1. **T029 清理/读取协调**（`store.ts` `credentials()`）：过期判断改为数据库时钟（`(c.expires_at <= now())`），与 Dispatcher 的清理扫描使用同一时钟；同时把清理 tombstone（`sealed='{}'`）识别为**凭据过期**，不再落入 `CREDENTIAL_UNAVAILABLE`/解析解密的普通缺失路径。原有“先判断 JS `Date.now()` 再解析 `sealed`”在 DB 与应用时钟偏差或清理先于读取时可能误分类。旧 Integration/旧 Run 语义不变。
2. **T034 内容类型收紧**（`api-key-boundary.ts` `checkMcpResult`）：`content` 块只接受 `type === "text"`，缺省/二进制/resource 类型一律按“无法安全检查”拒绝。此前 `type === undefined` 会被放行；官方 SDK 客户端会拒绝非法块，故这是防御纵深修复，不是已证泄露漏洞。检查顺序仍为“原始返回 → inspect（命中/不可检查即失败）→ 交付层 `clean()`”。

两处修改后重新生成 `runtimes/pi/scripts/aaas-contract-hashes.json` 对应哈希；契约门禁测试（`api-documentation.test.ts` 3/3、`vite-aaas-proxy.test.ts` 2/2）与 `check-aaas-contract.mjs` 均通过，公开 OpenAPI/旧三接口未改。

### T029 凭据有效期与清理（本轮补齐）

T029 原要求：受理固定 30 分钟截止；排队过期不执行并以固定错误原子置 failed；清理与读取/状态转换协调；执行期每次连接/注入前检查；过期中止、不重试、不回退平台凭据；迟到结果不改写终态；长队列/运行超时不延长凭据有效期。

代码事实：所有执行期凭据读取都经唯一的 `store.credentials(conversationId, turnId)`：受理事务后 `service.execute` 首次校验、`compose.taskBoundary` 的 `validateCredentials`（每个 MCP 连接前）、`compose.protectTool` 的注入回调（每个 Tool 参数注入前）、完成/恢复时的 `validateOutput`；`runtime-tools` 在每次连接（含资源读取、`authentication=none`）前调用 `checkFresh`。未发现第二条绕过该访问器的凭据读取路径。

| 新增断言（真实 PostgreSQL + loopback 假 MCP，`api-key-execution.test.ts`） | 结果 |
| --- | --- |
| 受理固定 30 分钟截止；客户端自带 `credential_expires_at` 被 400 拒绝 | 通过 |
| 清理 tombstone / 已过期行读取为固定 `CREDENTIAL_EXPIRED`，不误判为缺失 | 通过 |
| Tool 参数注入前过期（`alpha_lookup`）：Run failed `CREDENTIAL_EXPIRED`，只建立 1 次连接、无重试、无平台 secret 回退 | 通过 |
| 无参数绑定 Tool 的连接前过期（`alpha_status`）：第二次连接前失败 | 通过 |
| 资源读取前过期：资源工具在连接前失败 | 通过 |
| `authentication=none` Server 仍做连接前有效期检查 | 通过 |
| 清理扫描只清过期凭据；过期 queued Run 无模型 turn、failed `CREDENTIAL_EXPIRED`；正常 queued Run completed 且凭据保留 | 通过 |
| `PI_AAAS_LEGACY_ONLY=1` 清理不触碰保留 Key 凭据/assignment；恢复正常模式后该任务 failed `CREDENTIAL_EXPIRED` | 通过 |

边界说明：队列过期采用“领取后执行入口立即失败”，不会进入模型 turn；失败通过 `store.complete` 生命周期锁落为 failed（固定码）。长队列/运行超时不延长截止；`validateOutput` 在凭据过期时 fail-closed。未改旧入口行为。

### T034 统一 MCP 返回安全边界（本轮补齐）

独立只读审计逐通道核对后确认：Run 级 `callTool` / `readResource` 是唯一返回出口，均在解析成模型消息/资源引用/审计/持久化前 inspect；命中或不可检查即 `MCP_RESULT_BLOCKED`，交付错误为固定文案；审计只存固定元数据；`secrets` 全集只在检查器内，Server 只获本连接凭据、Tool 只获映射参数。**未发现已证泄露缺陷。**

本轮新增代表性测试（`api-key-boundary.test.ts` 单测 + `api-key-execution.test.ts` loopback 集成）：资源 text 回显、二进制/blob 资源拒绝、`structuredContent`/`_meta` 嵌套回显、超大返回拒绝、`isError` 结果先检查后分类、**initialize 握手 JSON-RPC 错误含凭据**、**tools/call 远端 JSON-RPC 错误含凭据**、无参数绑定 Tool 仍经统一边界、typeless content 块拒绝、检查器用于回显检测的秘密集合、审计行字段/`result_bytes=0` 不含原文、成功调用后 `close` 失败不交付成功结果、`onUpdate` 未被调用（见范围判定）。`api-key-boundary.test.ts` + `api-key-execution.test.ts` 合计 **56/56 通过**。

范围判定（书面明确）：
- **`onUpdate` 流式内容通道在 V1 MCP 适配器中不存在**（`runtime-tools` 的 execute 仅声明 3 参、从未调用 `onUpdate`；框架 `item_updated` 不持久化、realtime 只在 finished 转发）。若未来新增该通道，必须先 inspect 原始更新再 `clean()`，当前测试以“未被调用”固化现状。
- 平台级 MCP `listTools` 同步（管理端发现/持久化工具元数据）不读取 Run 秘密，不属于 T034 的 Run 内返回边界；属既有平台行为，未在本轮扩大范围。
- 已知残余：`McpRunGuard.mark` 以最后写入为准（认证失败与内容命中同时出现时错误码可能为 `MCP_RESULT_BLOCKED`，两者都致命）；`Error.cause/stack` 非可枚举、不参与文本扫描但也从不交付。均不构成泄露，未改语义。

### T050 迁移前后/回退的完整 HTTP 服务兼容（本轮完成）

证据见 [aaas-v1-t050-http-compat-2026-11-12.md](./aaas-v1-t050-http-compat-2026-11-12.md)：隔离库 + HEAD `d0b847f` 旧代码完整服务做迁移前基线，当前定稿构建完整服务在 0030→0031 后逐项对照，再以 `PI_AAAS_LEGACY_ONLY=1` 回退并恢复正常模式。**7 阶段 124 项 + 多实例 1 项 = 125 通过 / 0 失败 / 0 未运行**。覆盖：旧 `oi_` Token 鉴权/`prompt`+`input` 提交/查询/取消/历史 Run/旧幂等/管理投影/Usage/平台 MCP secret 解密调用；迁移只新增 0031、旧行 checksum 全程不变、`kind='legacy'`/`key_id IS NULL`；新 Key 数据与载体在旧入口不可见/不可写；回退期新 Key HTTP 401/404、保留 queued/running Key 任务不被领取、凭据/幂等不被清理、0031 与新数据保留；恢复后 queued Key 任务 completed、running 任务 fail-closed `EXECUTION_INTERRUPTED`；第二普通实例仅以租户 Dispatcher 锁拒绝（单实例互斥，**未扩展 HA**）。演练前脚本/夹具迭代的 4 处问题（含 2 项 checksum 误报）已在文档“失败与偏差记录”如实保留，均非产品缺陷，未用重跑抹去。

### T051 汇总证据与完整回归（本轮完成）

回归命令（隔离 PostgreSQL + 假模型/假 MCP；`--testTimeout=30000`）：

```bash
cd runtimes/pi/packages/server
PI_ORCHESTRATION_TEST_DATABASE_URL=... PI_TEST_DATABASE_URL=... \
node ../../node_modules/vitest/dist/cli.js --run --testTimeout=30000 \
  test/orchestration/ \
  test/publishing/mcp-runtime-tools.test.ts test/publishing/migrations.test.ts \
  test/publishing/control-conversations.test.ts test/publishing/control-usage.test.ts \
  test/publishing/control-http.test.ts \
  test/persistence/usage-aggregation.test.ts test/persistence/postgres-repositories.test.ts
```

| 检查 | 结果 |
| --- | --- |
| 定稿代码完整回归（23 文件） | **226 passed / 2 skipped / 0 failed**；默认 5s 与 30s 超时两次均通过；定稿最终重跑再次 226/2 |
| 契约门禁 | `check-aaas-contract.mjs` 匹配；`api-documentation.test.ts` 3/3；`vite-aaas-proxy.test.ts` 2/2 |
| 仓库只读检查 | pinned-deps、ts-imports、shrinkwrap --check、install-lock --check 全部通过；web `tsgo --noEmit` 通过；browser smoke 通过 |
| 本轮改动文件 Biome（不写盘） | 39 个 AaaS 相关改动/新增文件通过；2 个新改动文件仅格式问题，`biome check --write` 后复检通过 |
| 全仓 Biome（只读 `biome check .`） | 17 errors / 16 warnings / 4 infos，全部位于本轮未修改的既有文件（web 管理页、debug conversation、runtime context-restore、voice 等）；**AaaS 改动文件 0 诊断** |
| 全仓 `tsgo --noEmit` | 8 条诊断，全部在 5 个本轮未修改的既有测试文件；同 8 条在 HEAD 导出（`/tmp/aaas-type-head.log`）同位置复现 |
| 迁移专项 | `migrations.test.ts` 默认超时 6/6；本轮同范围的一次默认超时全量回归亦通过，未复现此前 advisory lock 超时 |
| 真实 Qwen 用例 | `PI_AAAS_QWEN_ACCEPTANCE !== "1"` 且无真实模型端点，2 项 **未运行**，不计入通过 |

**归因（不因无关既有问题阻止已完成项验收）**：
- **8 条 TypeScript 诊断**：`debug-conversation-service.test.ts`(2)、`persistence/debug-conversations-integration.test.ts`(1)、`runtime/conversation-runtime-hydrate.test.ts`(1)、`runtime/conversation-runtime-manager.test.ts`(1)、`runtime/pi-runtime-adapter.test.ts`(3)。5 个文件本轮均未修改（`git status` 干净），且同一 8 条在 HEAD 导出中可复现；属既有测试夹具与当前依赖类型的组合问题，非 AaaS 实施引入。HEAD 导出缺少未跟踪生成文件会产生数百额外错误，因此不能把“HEAD 全部错误”等同于本项，但对这 8 条的位置/消息可逐一对应。
- **Biome 失败**：全仓 17E/16W/4I 均在本轮改动范围外；`npm run check` 首步 `biome check --write .` 会改写全仓（包括他人未提交修改），按工作区边界要求未运行整条命令，改为逐条只读执行并单独校验本轮文件。属既有代码质量问题 + 命令写盘约束，非本轮代码新增；T055 因此不能勾选。
- **迁移锁等待**：既有失败记录是多测试文件并行各自建 schema 时排队数据库级 `pg_advisory_xact_lock`（曾观测最多 10 个等待会话）叠加默认 5s 超时；本轮同范围的一次默认超时全量回归、两次 30s 全量回归与迁移专项默认超时 6/6 均通过，未复现失败。归因为环境/并行负载下的测试时序，不是产品断言失败；不声称锁等待已被修复。
- **2 项真实 Qwen 用例**：保持“未运行”，不以假模型结果冒充真实模型验证。

### Spec 验收标准覆盖（汇总）

| 验收标准 | 证据来源 | 状态 |
| --- | --- | --- |
| SC-001 独立 Key 提交/查询/取消、无效/撤销拒绝 | T019–T022/T025/T027–T029 已勾选；T050 新 Key HTTP | 通过 |
| SC-002 仅授权可见 MCP 元数据、无凭据 | `api-key-mcp.test.ts`、T050 E 阶段；T030 未勾选 | 部分通过（T030 仍缺 HTTP/描述字段逐项核对） |
| SC-003 并发任务隔离 | `api-key-execution` T039 用例通过；T036/T039 未勾选 | 部分通过（容量/载体状态影响未闭环） |
| SC-004 跨 Key 访问拒绝 | 跨 Key 查询/取消 404 用例、T050 40.18；T037 未勾选 | 部分通过（Usage/全部旧投影组合未闭环） |
| SC-005 输入/返回命中即失败、无泄漏 | T034 本轮新增通道用例、既有 T040 用例；T040 未勾选 | 部分通过（全部日志/编码端到端未逐项核对） |
| SC-006 成功原文/失败可识别/取消竞争/终态不改写 | T029 已勾选；T041/T035 未勾选 | 部分通过（对应任务未全部勾选） |
| SC-007 旧接口/旧凭据/历史数据/幂等兼容 | T050 125 项已勾选；T042–T044 未勾选 | 部分通过（旧入口逐项回归任务未勾选） |
| SC-008 Key 生命周期与轮换归属 | `api-key-foundation`/`lifecycle`；T047 未勾选 | 部分通过（含历史 Run/Usage 的端到端复验未勾选） |
| SC-009 双层凭据、必需凭据、绝无平台回退 | T031 已勾选、T034 本轮补齐；T024/T032/T033/T035 未勾选 | 部分通过 |
| SC-010 幂等/并发/`task_id` 非去重/轮换后重投 | `api-key-lifecycle`/`runs` 用例；T026/T048 未勾选 | 部分通过 |
| SC-011 按 Key 统计、轮换归属、未知不伪装零 | `api-key-runs` Usage、T050 usage 投影；T049 未勾选 | 部分通过 |

### 本轮结束后的任务状态

| 任务 | 状态 | 依据/阻塞 |
| --- | --- | --- |
| T029 | 勾选 | 上述 8 项新增断言 + 完整回归；清理/读取协调缺陷已修复 |
| T034 | 勾选 | 通道清单 + 13 项新增边界测试；`onUpdate`/平台级 `listTools` 范围已书面判定 |
| T050 | 勾选 | 125/125；以假模型/假 MCP、非发布流程、单实例互斥为前提 |
| T051 | 勾选 | 汇总与回归完成；2 项 Qwen 未运行、既有类型/Biome/锁等待已归因 |
| T055 | 未勾选 | `npm run check` 无法整体满足：首步 `--write` 与保留他人修改冲突；全仓既有 Biome 17E 与 8 条既有 TS 诊断不在本轮范围。已用逐条只读检查替代并如实记录，不宣称通过 |
| T056 | 未勾选 | T055 及此前多项任务（T007/T008/T014/T015/T023/T024/T026/T030/T032/T033/T035/T036–T049 的部分断言）仍未按原定标准闭环；本轮不扩大范围代勾，遗留条件见下文 |

**其他未勾选任务**（不属于本轮收口范围，保持既有状态）：T007、T008、T014、T015、T023、T024、T026、T030、T032、T033、T035、T036–T049 中尚未完成的断言仍按下方较早表格“部分通过/未完成”披露，不因本轮回归通过而自动升级。

## 最新接续结果（覆盖下方较早状态）

构建与环境：将当前 `runtimes/pi` 完整复制到 `/tmp/aaas-isolated-build`，使用 `npm run build:offline`。第一次服务构建失败，原因是运行时事件类型漏掉 `citation_snapshot`；将声明改为 `PiSessionRuntimeEvent["type"]` 后，隔离离线构建通过；`conversation-runtime-hydrate` / `conversation-runtime-manager` 12/12 通过。随后代码变动同步到副本并重建 server，源码目录与工作区比较一致。工作区原有 `pi-coding-agent/dist` 确实缺少 `setRuntimeCompactionMode`，旧版本以 `node --experimental-strip-types` 启动时导致 Run `EXECUTION_FAILED`；新增启动校验后，同一过期依赖在服务受理请求前报错退出。隔离构建的 `node packages/server/dist/web/cli.js` 可成功运行假模型与假 MCP。服务入口产物 SHA-256 `ab1e12211c3c3d2852968f4e89b7188c1e4d4cdac7e7ee646266fa28d0cce9a9`；测试使用 HEAD `d0b847f1fc5d818671261c8e3736ba67f95e91c6` 加未提交工作区修改，并非已发布版本。

真实进程和隔离测试：

| 断言 | 实际结果 |
| --- | --- |
| HTTP → Dispatcher → Runtime → 假 MCP 工具和资源读取 | 202 → completed；观测到连接使用该 Run 的测试 bearer，工具收到其映射参数，模型调用资源读取并获得 `resource-ok` |
| 同 Key / 不同 Key 并发 | 各两个请求均 completed；按工具请求的标记、连接值和参数值核对匹配，未交叉 |
| 执行中到期 | 等假模型收到唯一标记后将该 Run 凭据设为过期；failed / `CREDENTIAL_EXPIRED`，假 MCP 无连接请求；排队过期及资源读取前校验另有隔离测试 |
| 认证及初始化错误 | 401 返回 failed / `MCP_AUTH_FAILED`；初始化 JSON-RPC 错误含测试凭据时 failed / `MCP_RESULT_BLOCKED`，结果、事件和模型请求无该测试值 |
| 原始回显与慢关闭 | 有会话的假 MCP 回显工具凭据并将 DELETE 关闭延迟 15 秒，Run 在关闭完成前即 failed / `MCP_RESULT_BLOCKED`；`slow-close.log` 记录 DELETE 开始，结果、事件与模型请求无测试凭据 |
| 运行中取消及迟到 | 修复前真实测试未观测到中断；根因为内部 abort 使用只允许旧任务的读取而返回 404。修复后 HTTP 返回 cancelled，假 MCP 观测到 HTTP 连接中断，16 秒后 Run 仍 cancelled。MCP SDK 回调本身未观测到 abort，不能声称远端业务已停止。真实失败后取消仍 failed、完成后取消仍 completed；该探针首次因夹具复用幂等键失败，修正夹具后通过，非产品失败 |
| 运行中切换 | 唯一标记确认假模型已接到请求后停止普通进程；修复前 Run 错误变成空结果成功，修复后以 `EXECUTION_INTERRUPTED` failed；启动兼容回退实例后保持 failed。旧接口在回退模式提交并完成，新 Key 提交 401，保留 queued Key Run 未领取；恢复普通模式后 queued Run succeeded |
| 多实例 | 普通实例持有租户 Dispatcher 锁时，回退实例启动失败 `Another orchestration dispatcher already owns this tenant`；这是单实例互斥，不证明多租户或分布式故障切换 |

上述程序和临时假凭据约定见 `specs/001-aaas-task-api-v1/evidence/process-drill/README.md`。过程包含此前失败的探针，不能以重跑通过抹去；假模型/MCP 不代表 Qwen 或生产环境。演练数据库暂留，独立 Redis 容器和测试进程已停止。

最新隔离回归：`--testTimeout=30000` 的指定 24 文件 **209 passed / 2 skipped**；两项真实 Qwen 仍未运行。默认 5 秒并行迁移超时仍是已记录失败，监测到数据库级 advisory lock 排队；30 秒通过只在该条件下成立。独立副本运行 `npm run check` 在 Biome 阶段失败（16 errors、16 warnings、4 infos；首次在副本中改写 2 文件，工作区未改），后续检查未由该命令执行。工作区非写盘 Biome 对本轮改动文件通过。全仓 `tsgo --noEmit` 现有 8 条测试诊断；原有 9 条中的服务构建阻断项已为本轮构建修复，剩余诊断在 HEAD 与当前依赖组合也可复现，但实施前未提交文件快照不完整，精确来源仍未完全确认。

任务状态：T029 的排队过期、无绑定工具/资源前复验及真实过期请求有证据，清理竞争和执行中所有注入边界仍需完整验收；T034 的回显、初始化错误及慢关闭有证据，所有受支持通道和故障分支尚未穷尽；T050 尚缺在迁移前后以同一完整 HTTP 服务验证全部旧凭据及历史入口，且多实例只证明锁拒绝；T051 依赖各阶段和未运行项，均保持未勾选。下方旧表保留当时记录。

## 实际进程回退探针

使用 Node 22 的 `node --experimental-strip-types packages/server/src/web/cli.ts --host 127.0.0.1 --port 18765 --agent-dir /tmp/aaas-process-drill/agent --session-dir /tmp/aaas-process-drill/sessions`，实际走 `web/cli.ts` → `startWebServer` → `composeOrchestration`。隔离数据库 `aaas_acceptance_20261112_1715`，隔离 Redis 容器 `aaas-acceptance-redis-1715`（测试后已停止并自动删除）；测试用密钥均临时生成，不使用生产服务。环境设置 `PI_PUBLISHING_ENABLED=true`、独立 `PI_DATABASE_URL`、独立 `PI_REDIS_URL`、独立租户和测试密钥文件；回退进程另设置 `PI_AAAS_LEGACY_ONLY=1`。测试脚本及配置留在 `/tmp/aaas-process-drill/`（临时文件可能被系统清理），数据库暂时保留供复核。

被测工作区主要文件 SHA-256：`web/start.ts` `60f1c09c21985bb21ddd5862880e3bc9147e8acc59d1e97d911911240907a64b`；`orchestration/compose.ts` `c7a231799299fb368b00e59c73bb07c89d396345d06d63638e681c4f58c80e52`；`dispatcher.ts` `8335e1f43e4d7d4d5cce6906e7f022f5edb713b34fe49ef485a0280214e1542e`；`store.ts` `50ecbca05551422ff0635b9a37c2eb0d6b1ef49221312b58ffcdce7bbdd1e9dd`。它们不能替代固定完整源码和依赖的发布版本。

| 要求 | 实际操作和结果 | 结论 |
| --- | --- | --- |
| 开关控制 HTTP | 真实回退进程中旧 Token 提交 202，新 Key 提交 401；管理列表 200 且不含载体 | 通过这些断言 |
| 开关控制 Dispatcher | 创建预存 Key Run，回退进程运行至少 2.5 秒后仍为 queued；关闭旧进程并启动未设置开关的进程，原 Run 被领取并转为 failed | 对领取开关通过；执行成功未验证 |
| 旧 Integration 执行 | 回退进程受理 202，但任务最终 `EXECUTION_FAILED`；测试配置使用 `fake/fake-model`，未配置实际模型端点 | **失败，不能视为旧执行链通过**；尚未确定具体内部失败原因 |
| 切换与退出 | 回退进程 SIGINT 正常关闭、退出码 0，随后启动普通进程；普通进程同样 SIGINT、退出码 0 | 顺序退出通过；切换时在途执行及多实例未测试 |
| 恢复新旧接口 | 普通进程新 Key 提交 202，保留的 queued 任务被领取；旧接口此前已受理 | 部分通过；新旧任务成功执行未验证 |

这是一次从回退模式启动后切换到普通模式的真实进程探针，不是“普通进程运行中切到回退，再切回”的完整演练。未观察旧进程退出时在途任务的状态，也没有可用假模型验证成功结果；T050 保持未勾选。模式切换前必须停止所有其他实例，单个进程的环境变量不能停止其他进程。

## 逐项证据

| 任务与验收要求 | 实现位置 | 测试断言与实际结果 | 整项结论 |
| --- | --- | --- | --- |
| T007 按 Key 受限读取接口 | `api-key-runs.ts`、`publishing/repositories.ts` | 查询和统计部分覆盖；任务指定的正式仓储接口未逐项核对 | 未完成 |
| T008 类型与旧契约 | `api-key-contracts.ts` | 新类型存在；任务指定的协议位置未补齐 | 未完成 |
| T014 旧入口和投影过滤 | `store.ts`、`configuration-service.ts`、`publishing/control/service.ts`、`conversation-events.ts` | `api-key-legacy-compat.test.ts` 11/11：列表、详情、写操作及多种投影；删除接口不存在，清单和所有投影仍需逐条对照 | 部分通过 |
| T015 身份分流与归属 | `api-key-http.ts`、`api-key-runs.ts` | `api-key-http.test.ts`、`api-key-runs.test.ts` 覆盖前缀分流和跨 Key；独立旧 principal 类型及全部 SQL 归属未完全核对 | 部分通过 |
| T018 阶段验证 | 同上 | 隔离功能测试通过；全量 `npm run check` 未运行，首步会写全仓 | 未完成 |
| T023 快照装配和授权 | `execution-configuration.ts`、`api-key-runs.ts`、`runtime-tools.ts` | `api-key-execution.test.ts` 的单 Server、空集合、撤权后及新增配置测试通过；哈希篡改、修订不兼容、资源引用及所有归属分支尚未逐项覆盖 | 部分通过 |
| T024 多 Server/Tool 必需凭据 | `api-key-runs.ts` | 执行测试多 Server、单工具映射通过；非法映射和全部必需工具的组合仍须完整对照 | 部分通过 |
| T026 幂等竞争 | `api-key-runs.ts`、`api-key-idempotency.ts` | `api-key-lifecycle.test.ts` 包含并发相同请求、撤权重投；唯一冲突、密钥版本和配置变更所有分支未逐项证明 | 部分通过 |
| T029 过期与清理 | `store.ts`、`dispatcher.ts`、`compose.ts` | 独立复核发现无绑定工具和资源工具使用初始化时缓存的连接凭据，后续连接未重新检查有效期；排队/运行过期及清理竞争未充分覆盖 | 实现未闭环，未完成 |
| T030 MCP 查询 | `api-key-runs.ts` | `api-key-mcp.test.ts` 8 项：默认拒绝、分 Key、公开 Schema、凭据要求；HTTP 与全部描述字段仍需核对 | 部分通过 |
| T032 凭据作用域和资源 | `credentials.ts`、`store.ts`、`runtime-tools.ts` | `api-key-execution.test.ts` 跨 Key 密文替换拒绝、不同工具/连接凭据隔离及并发通过；各 AAD 维度篡改和跨 Run 资源引用未逐项验证 | 部分通过 |
| T033 注入、原始检查顺序与归属 | `protected-tool.ts`、`compose.ts`、`store.ts` | `api-key-execution.test.ts` 交叉 turn 拒绝及脱敏前命中失败通过；Key 与载体关系篡改和所有流式更新分支未完全证明 | 部分通过 |
| T034 原始返回与异常统一检查 | `api-key-boundary.ts`、`runtime-tools.ts` | 独立复核发现 `contents` 二进制、远端异常及取消分支漏检，以及关闭异常覆盖原始异常；本轮补检查与回归。第一次修复后原有测试 47 通过、2 失败，之后修复固定错误传播并增加慢关闭用例，四文件 51/51 通过；所有传输/异常类型和服务层端到端仍需复审 | 未完成，上线阻塞 |
| T035 认证失败致命中止 | `secure-client.ts`、`service.ts`、`dispatcher.ts` | 认证 401、凭据回显、持久化前重启窗口测试通过；独立复核发现服务在终态提交前等待取消完成，慢工具关闭可能使取消等待空闲而阻塞失败提交；连接初始化异常也先等待关闭再传到检查器 | 实现时序未闭环，上线阻塞 |
| T036 隔离与容量 | `store.ts`、`dispatcher.ts` | 同/跨 Key 并发测试通过；租户容量和载体状态影响未完成 | 部分通过 |
| T037 跨 Key 权限 | `api-key-runs.ts`、旧入口过滤 | 查询/取消的 404 已测试；Usage 与全部旧投影组合未完成 | 部分通过 |
| T038 不泄漏 | `store.ts`、`conversation-executor.ts`、`redact.ts` | 凭据回显、报告、上下文部分测试通过；所有日志及 trace 通道尚未审完 | 部分通过 |
| T039 并发隔离 | `api-key-execution.test.ts` | 同 Key、不同 Key、无凭据并发测试通过；逐字段和缓存引用覆盖仍须核对 | 部分通过 |
| T040 凭据保护 | `api-key-boundary.ts`、`runtime-tools.ts` | 原文/base64、不可检查、先检查后脱敏测试通过；完整日志与全部支持编码端到端未核对 | 部分通过 |
| T041 访问隔离与终态竞争 | `api-key-runs.ts`、`store.ts` | 取消、完成及失败的受控先后与并发、迟到结果通过；两 Key 双向查询/取消及不存在 ID 的错误一致；真实 MCP 连接中断后终态不倒退。执行顺序依赖的 T036–T038 尚未闭环 | 部分通过 |
| T042–T044 旧入口兼容 | `http.ts`、`store.ts`、`api-documentation.ts` | 隔离旧入口测试 11/11，契约门禁测试通过；不能代替迁移前后全部路径的逐项对照和真实回退 | 部分通过 |
| T047–T049 轮换、重投、统计 | `api-key.ts`、`api-key-runs.ts` | 生命周期、幂等、MCP 和 usage 测试部分通过；历史记录、轮换竞争、未知量和多工具组合未全覆盖 | 部分通过 |
| T050–T051 回退与完整回归 | `web/start.ts`、`compose.ts`、`dispatcher.ts` | 上表真实进程有失败和未运行；并行回归默认超时失败，放宽超时有条件通过 | 未完成 |
| T055–T056 静态检查及完成条件 | 根脚本、规格和测试 | `tsgo --noEmit` 9 条诊断；`npm run check` 会写全仓，未运行；重大验收缺口仍在 | 未完成 |

## 超时与类型诊断

`runMigrations` 使用数据库级固定 `pg_advisory_xact_lock`，不同隔离 schema 的并行迁移仍排队。默认 5 秒场景两次失败；并行监测到最多 10 个等待该 advisory lock 的会话。首次故障没有实时采样，不能将其单独精确归因；在 `--testTimeout=30000` 条件下同一并行范围 198 passed、2 skipped。该结果不证明等待或负载问题被消除。

将 Git HEAD 导出到 `/tmp/aaas-type-head/runtimes/pi`，复用当前 node_modules 并运行 `tsgo --noEmit`，当前九条诊断在该 HEAD 导出中均可复现（`conversation-runtime.ts` 行号 86 而非当前 87，其余位置相同）。但 HEAD 导出缺少未跟踪的生成文件，产生数百额外错误；实施前 `.baseline` 仅有状态列表、无完整文件内容。因此可确认诊断在该 HEAD/当前依赖组合下存在，**不能严格证明其为实施前工作区原样错误**，也未发现本次新增的诊断。详细输出 `/tmp/aaas-type-head.log`；九项的实施前精确来源仍待确认。
