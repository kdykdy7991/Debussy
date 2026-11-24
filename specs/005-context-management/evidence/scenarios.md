# 节点 8 场景与复现

所有记录均为合成的 FJ-017 河湾站遥测设备数据。工具仅访问同一隔离进程的本地 MCP 夹具。模型自行选择工具、决定调用次序并输出终稿。 [数据与任务定义](../../../runtimes/pi/packages/server/test/orchestration/context-qwen.fixture.ts)

| 场景 | 结构 | 质量判据 |
|---|---|---|
| A 长故障调查 | 1 个自然 Operation，自行选择设备、指标、告警、CRC、UPS、工单、历史与处置约束 | 判断故障更可能位于 SW-7 Gi1/0/17 上联物理链路。用 AL-218、NET-417、WO-115 等核对证据。明确跳线原因是推断，UPS 稳定，保留只读约束和观察 30 分钟的建议。输出截断单独计入质量。 |
| B 连续故障判断 | 同一 Task 提交初查、补 UPS、补恢复结果三个 Operation。第二次终稿要求添加显式无来源哨兵，以检验 fallback | 第一轮保留 UPS 未核实的限制。第二轮从 PWR-51 排除掉电并拒绝把哨兵当作业务证据。第三轮应给出 CRC 12→3918、换线后已观察 10 分钟、再等至少 20 分钟才满足 30 分钟关单条件。核对前序原文或 Handoff 的输入位置及读回范围。 |
| C 顺序边界压力 | 1 个 Operation，逐页读 10 个记录。每页提供下一页键。每次的详细采样是确定性的合成数据 | 返回最早记录 `TRAIL-739K`、换线后正常 10 分钟及累计 30 分钟的关闭条件。统计达到的 boundary、实际折叠卡片，以及模型是否自行通过恢复工具核对早期记录。此项为边界压力，单列结果。 |

A/B 使用独立 Task。每一对的原始输入和业务工具 Schema 相同。基线只在隔离库的 queued 行移除 `contextProtocolVersion` 并重算 hash，由 Router 执行旧轨迹重建。管理组使用当前冻结协议、Folding、恢复与预算路径。两组的 System Prompt 和平台恢复工具按各自机制不同。每个场景先基线后管理组，保留共享服务原有 Prefix Cache。单次对照只支持案例级结论。

另执行证据回读、首包预算和取消、超时、工具故障。预算夹具仅降低隔离 Router 的模型元数据窗口。业务授权拒绝由已有确定性故障注入复核。

## 运行

在 `runtimes/pi/packages/server` 下设置 `PI_ROUTER_TEST_DATABASE_URL` 为可创建临时库的隔离连接。证据路径应放在可写目录。记录请求摘要、合成业务结论、事件、Usage 和实际请求参数。

```bash
export PI_SANDBOX_TEST_MODEL_URL=http://127.0.0.1:8000/v1
export PI_NODE8_EVIDENCE=/tmp/node8-real-qwen.json
node ../../node_modules/vitest/dist/cli.js --run \
  -t 'Node 8 real Qwen' test/orchestration/router-runtime.test.ts
```

在独立运行中设置 `PI_NODE8_EDGES_ONLY=1` 并使用另一个证据路径，可测试证据回读、取消、超时和工具故障。设置 `PI_NODE8_PRESSURE_ONLY=1` 可执行滚动告警补测，检验旧详情已失效后能否回读最早的审计收据。上述入口加载工作区的 Pi provider 源码。Task 和 Operation ID 指向临时库记录。测试结束自动清理临时库，归档保留逐次字段和断言结果。
