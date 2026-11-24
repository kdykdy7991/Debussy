# AaaS V1 回退演练（2026-11-12）

> **安全结论更新：原演练使用的功能引入前 HEAD 不是安全回退版本，禁止作为回退目标。** 以下 51 项是历史探针结果，不代表安全回退通过。安全回退需保留 `kind` 过滤、载体不可登录及旧入口拒绝保护，关闭新 Key 接口，且 Dispatcher 不领取或恢复新 Key 任务；保留 0031 schema 与新数据。下一次演练需固定兼容版源码并通过真实 HTTP 和 Dispatcher 验证旧 Token、所有载体入口及待执行的新任务，记录环境、结果和未覆盖项。此前旧 HTTP 和 Dispatcher 均未运行；T050 保持未完成。

## 兼容模式试验（待完整演练）

当前工作区增加 `PI_AAAS_LEGACY_ONLY=1`：编排组合仅接线旧 HTTP handler，Dispatcher 的领取、恢复和过期凭据清理均排除新 Key 任务。切换前仍须停止所有其他新 Key 服务进程及在途执行；该开关不能隔离仍在运行的其他实例。`api-key-legacy-compat.test.ts` 在隔离 PostgreSQL 和 loopback HTTP 上直接运行旧 handler 与兼容模式 Dispatcher，使用假模型及保留的 Key 数据，验证旧 Token 提交、查询、取消，载体列表隐藏、已知载体操作及匹配密钥登录拒绝，queued 和 running 的 Key 任务不被处理。另有同套普通模式逐项旧入口测试。该测试直接组合 handler 和 Dispatcher，**未启动完整应用进程、未验证环境变量配置链或固定可发布回退产物**；也未模拟多进程切换，不能将它作为完整回退验收或已发布安全版本。源码随工作区变化，需在后续演练固定版本及哈希。

结论：在隔离 PostgreSQL 上完成“前向升级 → 写入新 Key 数据 → 回退旧代码 → 重跑迁移”全链路演练，51 项断言全部通过（0 失败）。**回退后的旧代码面对保留的 0031 表、0031 列和新 Key 任务行时，旧 `oi_` Integration Token 的鉴权、Run 查询、取消、凭据解密语义与迁移前逐字节一致**；回退代码无法打开新 Key 的密封凭据（失败关闭，不返回任何凭据），也未删除任何 0031 表/列、未改写任何旧行。

但演练同时证实一个必须知晓的暴露面：**回退代码不认识 `kind`/`key_id`**，回退窗口内管理员列表会看到内部载体，且旧的管理端写操作（改名/启停/轮换）仍能作用到该载体（实测轮换改写了载体的 `secret_hash`）。载体始终无法用 Integration Token 登录（401），凭据边界未破，但这是回退期间的可见性与可变性风险，详见“残余风险”。

本次只回退**应用代码**，不回退数据库：迁移目录只有 `NNNN_*.sql` 正向脚本，`runMigrations` 只做正向应用并记录 `_migrations`，没有 down 迁移；删列/改表被计划明令禁止。因此“回退兼容”在本稿中的定义就是：**保留 0031 schema 与新增数据，只把服务端代码切回升级前版本**。

## 环境

| 项 | 值 |
| --- | --- |
| 仓库 / 分支 | `/home/hello/workspace/skdy-agent-acceptance`，`feat/agent-orchestration` |
| 基线 commit（升级前代码来源） | `d0b847f1fc5d818671261c8e3736ba67f95e91c6`（`feat: add Agent task API documentation`，2026-11-06） |
| 工作区状态 | AaaS V1 实施为**未提交改动**（`runtimes/pi/packages/server/src` 及迁移 `0031_aaas_api_key_v1.sql` 均未入库）；演练期间其他会话仍在并发修改 `runtimes/pi/` |
| 数据库 | `postgresql://skdy:***@127.0.0.1:5433/skdy_agent_test`（密码已打码；PostgreSQL 15.18） |
| 演练 schema | 主演练 `aaas_rollback_1279594_mwdahmcu`；管理投影探针 `aaas_rollback_admin_1280316_mwdahpdx`；部署顺序探针 `aaas_rollback_order_1280444_mwdahqo2`。**三者均已 DROP**，演练结束后 `pg_namespace` 中 `aaas_rollback*` 命中数为 0 |
| 被测代码快照 | 升级前代码 = `git archive HEAD runtimes/pi/packages/server/src`（只读导出，207 个 `.ts`、树摘要 `107cb62e4cf7589d40e08afd78008d20c94a37b336d80c93358bf964581d82fe`）；当前代码 = 演练开始时 `packages/server/src` 的副本（213 个 `.ts`、树摘要 `de7eab872dec2235addfb5eb8432758adfa027a92241a59c70b5f9c1272a92ab`）。演练结束前 `diff -rq` 校验该副本与工作区一致；**演练结束后工作区又被其他会话改动**（`orchestration/store.ts` 的新 Key 凭据作用域映射，摘要变为 `1a428b33db7efa6f7772ba0ac2c40e946c99b510b956db1b8aae1aac742e0ea2`），故本文结论对应上述两个摘要，而非最新工作区 |
| 演练脚本 | `/tmp/aaas-rollback/`（`phase1`…`phase6`、`common.ts`、`legacy-fixtures.ts`、`run-all.sh`、完整日志 `full-run.log`），不在仓库内 |
| 固定假值 | 主密钥为 `Buffer.alloc(32, 21)`（演练专用，非生产密钥）；凭据字面量 `legacy-drill-secret-0001` / `drill-connection-secret-42` / `drill-tool-secret-43` 是脚本内写死的**演练假值**，不是任何真实凭据，下文断言输出中以 `<…>` 代替 |

固定两棵代码快照的原因：演练期间其他会话在并发修改 `runtimes/pi/`（`credentials.ts`、`store.ts` 等在 16:21–16:24 之间多次变更，凭据密封格式从单 blob 改为按维度 `version:2` 凭据集）。若直接引用工作区，演练中途代码会漂移，结论不可复现。升级前代码来自 git 对象，天然稳定。

## 执行的命令

```bash
# 0) 固定两棵被测代码（只读导出 + 副本）
cd /home/hello/workspace/skdy-agent-acceptance
git archive --format=tar HEAD runtimes/pi/packages/server/src | tar -x -C /tmp/aaas-rollback/pre-upgrade-src
cp -a runtimes/pi/packages/server/src/. /tmp/aaas-rollback/current-src/

# 1) 演练主体（新建 schema → 0030 → 旧数据 → 0031 → 新 Key 数据 → 回退代码 → 重跑迁移 → 清理）
#    run-all.sh 内部导出 PI_TEST_DATABASE_URL="postgresql://skdy:***@127.0.0.1:5433/skdy_agent_test"
#    （口令为本地测试库口令，按要求打码；执行时用任务书给出的真实口令替换）
cd /tmp/aaas-rollback && bash run-all.sh
#   内部逐个执行（均带 --import tsx，直接加载 TS 源码，不做构建）：
#   node --import tsx phase1-forward-upgrade.ts
#   node --import tsx phase2-new-key-data.ts
#   node --import tsx phase3-rollback-compat.ts
#   node --import tsx phase4-rerun-upgrade.ts
#   node --import tsx phase5-admin-projection.ts
#   node --import tsx phase6-deployment-order.ts
#   node --import tsx cleanup.ts

# 2) 迁移器回归（按任务要求）
cd /home/hello/workspace/skdy-agent-acceptance/runtimes/pi/packages/server && \
PI_TEST_DATABASE_URL="postgresql://skdy:***@127.0.0.1:5433/skdy_agent_test" \
node ../../node_modules/vitest/dist/cli.js --run test/publishing/migrations.test.ts
```

演练全程只使用隔离 schema、假模型 ID、假 MCP 端点（`https://mcp.example.invalid/v1`，不建立连接）；无真实 Provider 调用，无真实 MCP 调用，未改动仓库内任何产品代码。

## 步骤与实测结果

### 阶段 1：前向升级（0030 → 0031）与旧数据基线

先只应用 `0001`–`0030`，用**升级前代码**建立代表性旧数据：租户、Chat 发布的旧 Integration（`secret_hash` + `settings` + 工具绑定）、3 条旧 Run（`origin='aaas'`），每条 Run 带独立 principal/conversation/event/密封凭据/assignment；其中 1 条被 `claim()` 置为 running 以便观察凭据解密路径。

| 编号 | 断言 | 实测输出 | 结果 |
| --- | --- | --- | --- |
| 1.1 | 预升级迁移集 0001–0030 全部应用 | `applied=30 expected=30 last=0030_orchestration_llm_calls.sql` | 通过 |
| 1.2 | `_migrations` 恰为预升级集合 | `rows=30 has0031=false` | 通过 |
| 1.3 | 预升级库无 0031 列 | `work_items.key_id=false integrations.kind=false` | 通过 |
| 1.4 | 预升级库无 0031 表 | `aaas_* tables=0` | 通过 |
| 1.5 | 旧 `oi_` Token 可鉴权 | `integration=c807e468-d8a4-4059-a4c5-0ccac1aa8c87` | 通过 |
| 1.6 | 旧凭据按 legacy AAD 作用域可解密 | `scope=tenant:integration:work:credentialId values={"ticketKey":"<drill-legacy-secret>"}` | 通过 |
| 1.7 | 应用升级只新增一条迁移 | `applied=["0031_aaas_api_key_v1.sql"]` | 通过 |
| 1.8 | `_migrations` 只增一行 | `before=30 after=31` | 通过 |
| 1.9 | 0031 建出 5 张新表 | `present=aaas_api_keys,aaas_key_carriers,aaas_key_mcp_grants,aaas_platform_configuration,aaas_key_idempotency missing=none` | 通过 |
| 1.10 | 0031 增加 work item 4 列 + integration `kind` | `work_item_columns=key_id,task_id,capability_snapshot,capability_snapshot_hash integrations.kind=true` | 通过 |
| 1.11 | 旧 Integration 保持 `kind='legacy'` 且 `secret_hash`/`settings` 未变 | `rows=1 kind=legacy secret_hash_unchanged=true settings_unchanged=true` | 通过 |
| 1.12 | 旧工作项无 `key_id` 回填 | `work_items with key_id not null = 0 (legacy work items = 3)` | 通过 |
| 1.13 | 旧行迁移前后逐字节一致 | `before=6dd73e18b477e2cf03728a992f027c2db2924a3b28dc11d5011443ffd012b246 after=6dd73e18b477e2cf03728a992f027c2db2924a3b28dc11d5011443ffd012b246` | 通过 |
| 1.14 | 旧密封凭据仍按 legacy 作用域 `tenant:integration:work:credentialId` 可解 | `opened={"ticketKey":"<drill-legacy-secret>"}` | 通过 |
| 1.15 | 错误作用域仍然失败关闭 | `error=Unsupported state or unable to authenticate data` | 通过 |

### 阶段 2：新 Key 数据叠加在 0031 之上

用生产代码路径建数据：`ApiKeyStore.create`（Key + 专属内部载体 + 双向映射）、`ApiKeyRunService.submit`（受理事务）、`OrchestrationStore.accept`、`IdempotencyKeyring`。平台配置绑定 1 个 MCP Server、1 个 Tool、1 个工具参数凭据映射，请求携带连接凭据 + 工具凭据。

| 编号 | 断言 | 实测输出 | 结果 |
| --- | --- | --- | --- |
| 2.1 | Key 恰好拥有一个内部载体 | `carrier=961751a0-8f08-4884-864f-99b267768222 kind=internal_key_carrier` | 通过 |
| 2.2 | 新 Key 工作项 `key_id` 非空 | `work_item=8e863183-9968-46cf-a95d-f78ca76f6c57 key_id=ae29389e-aa3d-4274-8bff-c8d85b3929e5` | 通过 |
| 2.3 | 冻结能力快照与哈希存在 | `servers=1 hash_len=64` | 通过 |
| 2.4 | 新 Key 工作项挂在载体 Integration 下 | `integration_id=961751a0-… carrier=961751a0-…` | 通过 |
| 2.5 | 密封凭据按维度独立作用域存放 | `version=2 entries=2`，作用域 `tenant:key:run:assignment:server:<serverId>:connection` 与 `…:tool:<tool>:<credentialId>` | 通过 |
| 2.6 | 每条新 Key 凭据只在自己的作用域下可解 | 2 条分别解出 `<drill-connection-secret>`、`<drill-tool-secret>` | 通过 |
| 2.7 | 新 Key 凭据**不能**用 legacy 作用域打开 | `error=[{code:invalid_type, path:[nonce], …}]`（旧格式解析失败，失败关闭） | 通过 |
| 2.8 | 幂等记录存在且指向该 Run | `rows=1 key=idem-rollback-drill-1 work_item=8e863183-… hash_len=64` | 通过 |
| 2.9 | 内部载体无法用旧 Integration Token 入口登录 | `pre-upgrade=401:接入凭据无效 current=401:接入凭据无效` | 通过 |

### 阶段 3（关键项）：回退代码面对保留的新表、新列与新 Key 行

回退代码 = 升级前的已提交源码（见“回退版本代码的含义”）。在同一 schema（已含 0031 表/列 + 新 Key 数据）上执行旧代码的读写路径，并与阶段 1 在 0030 上的基线逐项比对。

| 编号 | 断言 | 实测输出 | 结果 |
| --- | --- | --- | --- |
| 3.1 | 旧 `oi_` Token 仍可鉴权 | `integration=c807e468-… error=none` | 通过 |
| 3.2 | 旧接口可观察面与 0030 基线完全一致 | `compared=[authenticate,listWorkItemsScoped,workItem,run,credentials] differing=[none]` | 通过 |
| 3.3 | 旧 Run 仍可查询 | `run_id=6cc35228-674b-4b7c-af62-d1ca0abeea6b status=queued` | 通过 |
| 3.4 | 旧 Run 仍可取消 | `run=941c086b-1bc5-48fe-977e-29ec9b120d89 state=cancelled` | 通过 |
| 3.5 | 回退代码仍能提交旧任务，新行 `key_id` 为 NULL | `run=fa73b0be-1a7a-4d8a-be91-ab78b0247b26 key_id=null state=queued` | 通过 |
| 3.6 | 回退代码写下的凭据仍按 legacy 作用域可解 | `values={"ticketKey":"<drill-legacy-secret>"}` | 通过 |
| 3.7 | 回退代码打不开保留的新 Key 凭据（失败关闭，无凭据返回） | `error=[{code:invalid_type,…}] returned=nothing` | 通过 |
| 3.8 | 升级前 orchestration 模块不含任何 0031 表/列引用 | 扫描 16 个文件，9 个模式命中数全为 0 | 通过 |
| 3.9 | 升级前整棵源码树不含 0031 表/列引用 | 扫描 236 个文件：`aaas_*=0`、`task_id=0`、`capability_snapshot=0`、`internal_key_carrier=0`；`key_id=13` 全部落在既有 `embed_launch_keys` 功能（迁移 0001），未解释命中 0 | 通过 |
| 3.10 | 回退演练未改写任何旧行 | `before_0031=90c0394c72f30e8c54eef4fbb9d3daa2d7c9663d0b90987159a6fd154f9bf6a5 after_rollback=90c0394c…`（相同） | 通过 |
| 3.11 | 保留的新 Key 行未被回退演练改动 | `before=9a95f67da1b7f52324b90fac1dd0dd239ad50b1c593d3e182e13a112af792fe0 after=9a95f67d…`（相同） | 通过 |
| 3.12 | 未删除 0031 表、未删 0031 列 | `aaas_tables=5/5 key_id=true task_id=true capability_snapshot=true` | 通过 |
| 3.13 | **当前代码**的旧列表不暴露载体与新 Key 工作项 | `carrier_visible=false new_key_run_visible=false integrations=1 work_items=4` | 通过 |
| 3.14 | **当前代码**的旧读取接口访问不到新 Key Run | `workItem=404:接入或工作项不存在 run=404:接入或工作项不存在` | 通过 |
| 3.15 | **当前代码**仍能按各自作用域打开保留的新 Key 凭据 | `key_id=ae29389e-… values={"srv:mcp_…:connection":"<drill-connection-secret>","task_credential_0":"<drill-tool-secret>"}` | 通过 |

旧代码与当前代码在管理投影上的差异（本次演练的关键发现，非断言失败）：

| 视角 | 升级前（回退）代码 | 当前代码 |
| --- | --- | --- |
| `listIntegrations()` | **包含**内部载体 `961751a0-…`（`AaaS Key carrier ae29389e-…`） | 不含载体 |
| `listWorkItems()`（管理视角） | **包含**新 Key 工作项 `8e863183-…` | 不含新 Key 工作项 |
| `workItem(新KeyRunId)` | **返回该工作项**：`{"id":"8e863183-…","origin":"aaas","integrationId":"961751a0-…"(载体),"alarmId":"TASK-DRILL-1","state":"running",…}` | 404 |
| 旧 `oi_` 业务路径（按 Integration 过滤） | 只返回自己的旧数据 | 同左 |

### 阶段 4：新数据存在后重跑迁移

| 编号 | 断言 | 实测输出 | 结果 |
| --- | --- | --- | --- |
| 4.1 | 重跑迁移集为空操作 | `applied=[]` | 通过 |
| 4.2 | 迁移台账仍是 31 条且含 0031 | `rows=31 has0031=true` | 通过 |
| 4.3 | 保留的新 Key 行未变 | `before=9a95f67d… after=9a95f67d…` | 通过 |
| 4.4 | 旧行未变 | `before=90c0394c… after=90c0394c…` | 通过 |
| 4.5 | 重跑后回退代码仍能服务旧 API | `integration=c807e468-… run=6cc35228-… status=queued` | 通过 |
| 4.6 | 新 Key Run 数量不变 | `work items with key_id=ae29389e-… = 1` | 通过 |

### 阶段 5 / 6：两个补充探针

| 编号 | 断言 | 实测输出 | 结果 |
| --- | --- | --- | --- |
| 5.1 | 回退代码的管理列表暴露内部载体 | `carrier_in_list=true listed=1` | 通过（即证实暴露面） |
| 5.2 | 当前代码的管理列表隐藏载体 | `carrier_in_list=false listed=0` | 通过 |
| 5.3 | 回退代码的轮换路径仍会改写载体行（无 `kind` 过滤） | `error=none placeholder_hash_replaced=true` | 通过（即证实可写风险） |
| 5.4 | 当前代码的轮换路径拒绝载体 | `error=404:接入或工作项不存在` | 通过 |
| 5.5 | 轮换后载体仍不能用 Integration Token 登录 | `error=401:接入凭据无效` | 通过 |
| 6.1 | 当前代码**不能**运行在 0031 之前的库上（迁移必须先于新代码） | `error=column i.kind does not exist` | 通过 |

### 迁移器回归

```bash
cd /home/hello/workspace/skdy-agent-acceptance/runtimes/pi/packages/server && \
PI_TEST_DATABASE_URL="postgresql://skdy:***@127.0.0.1:5433/skdy_agent_test" \
node ../../node_modules/vitest/dist/cli.js --run test/publishing/migrations.test.ts
```

结果：`Test Files 1 passed (1)`、`Tests 6 passed (6)`，耗时 6.27s（并发迁移只应用一次、重跑空操作、失败迁移原子回滚、控制面表与列基线、版本号唯一约束）。测试自建的 `pub_test_*` schema 已由测试自身删除。

## “回退版本代码”的确切含义

本演练中的“回退版本代码”是 **git HEAD（`d0b847f`）上已提交的 `runtimes/pi/packages/server/src` 整棵源码树**，用 `git archive` 只读导出到 `/tmp/aaas-rollback/pre-upgrade-src`；演练脚本用 `tsx` 直接加载这些 `.ts` 源文件执行，没有构建产物，也没有修改工作区任何文件。

- 它包含旧版 `orchestration/store.ts`、`orchestration/aaas.ts`、`orchestration/credentials.ts`（旧单 blob 密封 + 旧 `seal/open` API）、`orchestration/contracts.ts`、`orchestration/configuration-domain.ts` 及其全部传递依赖（207 个 `.ts`），即旧版服务端会用的同一套依赖，不是“新代码 + 旧 store”的混合体。
- 旧代码的依赖中唯一不是 HEAD 版本的是工作区 workspace 包 `@earendil-works/pi-protocol`（从 `node_modules` 解析）；升级前代码只以**类型**方式引用它，不产生运行时依赖。
- 迁移由**当前** `runMigrations`（`persistence/postgres/migrate.ts`）执行：0031 必须由能认识它的运行器应用，这与“先部署代码 + 迁移，再启用新入口”的发布顺序一致。
- 因此“回退演练”＝ 保留 0031 schema 与新增数据 + 把服务端代码切回 HEAD 版本。数据库层面没有回退动作，也不应存在回退动作（迁移器只有正向脚本，无 down 迁移）。

## 证据的边界（未覆盖 / 不成立的部分）

- **未运行**：旧代码的 HTTP 层。本演练直接调用旧 `OrchestrationStore` 的 `authenticate / listIntegrations / listWorkItems / workItem / run / credentials / cancel / accept`，即旧 HTTP 处理器（`orchestration/http.ts`）所委托的同一批方法；但没有启动旧服务进程、走真实路由与鉴权中间件。
- **未运行**：旧代码下的 Dispatcher 与执行链。保留的新 Key Run 在回退代码下“凭据打不开”是失败关闭的**推断性结论**——只验证了 `credentials()` 抛错、没有返回凭据，没有启动 Dispatcher 观察该 Run 的终态（预计为 failed）。
- **未运行**：真实发布形态的回退（打包、部署旧镜像、停流量、切流）。演练在进程内模拟。
- **未运行**：备份与实际发布安排（任务明确不授权）；也未运行 `npm run check` / `npm run build` / `npm test`（本次演练明令禁止）。
- **未覆盖**：规模效应。演练只有 3 条旧 Run + 1 条新 Key Run + 1 个载体；没有并发回退、没有大表、没有多租户交叉。
- **未覆盖**：凭据有效期过期路径在回退窗口内的表现、真实 MCP 连接失败、真实模型执行。
- 代码边界：升级前代码来自 git 对象（稳定），当前代码取自演练开始时的工作区副本；演练期间其他会话继续修改 `runtimes/pi/`（演练结束后 `orchestration/store.ts` 又有一次改动，集中在新 Key 凭据的作用域映射，不触及旧 Run 的密封与解密路径），因此本文结论描述的是上表两个摘要所对应的代码状态，而不是“最新工作区”。
- 演练固定主密钥为 `Buffer.alloc(32, 21)`，不覆盖生产密钥轮换场景。

## 残余风险

1. **回退窗口内的管理端暴露（已实测）**：回退代码的 `listIntegrations()` / `listWorkItems()` / `workItem()` 不认识 `kind` 与 `key_id`，会向管理员暴露内部载体与新 Key 任务；旧的管理写操作（`updateAccess` 的启停/轮换、`renameIntegration`）同样能作用到载体，实测轮换改写了载体的 `secret_hash`。载体无法用 Token 登录（401），因此不构成凭据泄露，但会改变保留数据并可能误导运维。回退期间应冻结旧管理入口对未知 Integration 的写操作，或接受该暴露并记录。
2. **回退后新 Key Run 无法执行**：旧代码打不开按维度作用域密封的新 Key 凭据（失败关闭）。若回退时仍有新 Key 任务在队列中，它们不会以正确的凭据执行；需在回退前排空新 Key 队列并停止新 Key 受理（对应 T050 的“回退前停止新 Key 请求”）。
3. **数据库不可回退**：迁移器只有正向脚本，回退必须保留 0031 schema；一旦误删 0031 列或表，旧行与新行都会受损，且本演练未覆盖“删列”场景（计划明令禁止删列）。
4. **发布顺序强约束**：当前代码在 0031 之前的库上直接报错（`column i.kind does not exist`）。任何“先上代码后跑迁移”的窗口都会让旧接口不可用，必须保持“迁移与代码同批、迁移先行”。
5. **凭据格式分叉**：当前实现对旧 Run 保留单 blob + legacy 作用域、对新 Key Run 使用按维度 `version:2` 凭据集，两种格式并存于同一张表。回退代码只认识前者；若继续演进凭据格式，旧格式的兼容读取需持续保证（当前 `credentials()` 对两种格式都做了处理，本演练两侧各验证了一次）。
6. **演练规模与真实性**：见上节“证据的边界”；结论只覆盖数据层与旧存储 API，不构成对真实部署回退的验收。

## 复现

```bash
cd /tmp/aaas-rollback && bash run-all.sh        # 51 项断言，日志写入 full-run.log
```

脚本会自建并删除隔离 schema（`aaas_rollback*` 前缀），不触碰其他 schema；`cleanup.ts` 会删除所有 `aaas_rollback_%` 前缀的遗留 schema。演练日志保存在 `/tmp/aaas-rollback/full-run.log`。
