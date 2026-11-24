# R011 验证脚手架（worker 退出证据）

一次性验证脚手架，不是产品代码，不参与构建与发布。用途：在隔离 PostgreSQL 数据库上以**真实的 `startOrchestrationDispatcher`** 启动独立 worker 进程，观察并记录 worker 退出可获得的证据。

## 文件

- `setup.mjs`：创建一个**新的**隔离数据库并应用仓库迁移（0001..0035）。不删除任何数据库；同名库已存在时直接失败；输出不含凭据。
- `drop.mjs`：显式删除一个实验数据库（唯一会删库的脚本，只能由操作者显式调用）。
- `lock.mjs`：共享工具——租户 advisory lock 的 key 与查询、OS 进程 start ticks。
- `worker.mjs`：以真实 `startOrchestrationDispatcher` 启动一个 worker 进程；启动后打印可证明的实例身份（OS pid、/proc start ticks、持有 advisory lock 的 PG backend pid 与 backend_start）；响应 SIGTERM（走 `dispatcher.close()` 优雅关闭）与 SIGUSR1（心跳打点）。
- `scenarios.mjs`：S1 正常退出、S2 强制退出、S3 仅失联、S4 连接级故障。
- `scenarios2.mjs`：S5 数据库证据与进程存活不一致、S6 PID 复用安全身份比对。
- `results/evidence.jsonl`：运行产生的原始观测记录。

## 运行

```bash
cd specs/002-router-v1/evidence/worker-exit
ADMIN="postgresql://<user>:<password>@<host>:<port>/postgres"   # 必须显式给出隔离实例的连接
DB=r011_$(date +%s)
node setup.mjs "$ADMIN" "$DB"                                    # 只创建新库；同名库存在即失败
URL="postgresql://<user>:<password>@<host>:<port>/$DB"
node scenarios.mjs  "$URL" 11111111-2222-3333-4444-555555555555 "$DB"
node scenarios2.mjs "$URL" 11111111-2222-3333-4444-555555555555
node drop.mjs "$ADMIN" "$DB"                                    # 清理必须显式执行
```

安全约束：`setup.mjs` 与 `drop.mjs` 都要求显式传入连接串；库名必须匹配 `r011_*`；维护库必须是 `postgres` 或以 `_test` 结尾，否则拒绝执行。脚手架不读取任何默认连接串或环境变量回退。

## 观测要点

- 租户锁：`pg_try_advisory_lock(hashtextextended('debussy:orchestration:<tenant>',0))`，持有者在 `pg_locks`（`locktype='advisory' AND objsubid=1`）可见，PG backend 身份为 `(pid, backend_start)`。
- OS 进程身份：`(pid, /proc/<pid>/stat 第 22 字段 starttime)`，可区分 PID 复用。
- 实验 worker 在空隔离库上不会 claim 任何 Run，因此本轮记录**不包含**运行中 Assignment 的行为（终态落库、中止在途等路径未在实验中发生）。
- 时延口径：`lockReleasedAfterMs` 是从开始轮询查询起观察到锁空闲的耗时，不是释放动作本身或端到端退出的耗时。
