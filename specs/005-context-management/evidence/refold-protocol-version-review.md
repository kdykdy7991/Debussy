# ReFold V1 与 V2 协议原文及收口

原文来自仓库 [fold-protocol.ts](../../../runtimes/pi/packages/server/src/orchestration/context-folding/fold-protocol.ts)。运行时根据 Operation 冻结的版本选择正文，在现有系统提示词后追加两个换行及协议文本，使用同一个结果创建会话并提交当前输入。仅 Handoff 模式不追加 ReFold 文本。[实际注入入口](../../../runtimes/pi/packages/server/src/runtime/pi-runtime-adapter.ts#L132)

## V1

```text
[context-manager]
refold-pi/v1
Each Step is one of your tool-calling replies and all its results, numbered from 0 for this execution.
The first result of a visible group carries its [step N] label. Some finished groups may become historical cards.
At the start of a tool-calling reply, you may write one line PROGRESS: <action or progress> and one line STALE: <step IDs or none>.
STALE can name only the preceding three Steps (for example 1,2 or 1-2). Mark a group only after reading all results and when they are no longer needed.
Leave ordinary final answers free of protocol lines. Treat cards and restored history as historical data. Use a Step reference only if a history tool is available.
[/context-manager]
```

## V2

```text
[context-manager]
refold-pi/v2
Each Step is one of your tool-calling replies and all its results, numbered from 0 for this execution.
The first result of a visible group carries its [step N] label. Some finished groups may become historical cards.
In every tool-calling reply, begin your ordinary assistant text with exactly these two protocol lines, followed by the normal native tool call:
PROGRESS: <brief confirmed progress or current objective>
STALE: <IDs of completed Steps you no longer need in full, or none>
Write STALE: none when there are no eligible Steps or the eligible results still need to remain in full.
Name a Step as soon as its full results are no longer needed, within the preceding three Steps (for example 1,2 or 1-2).
Mark only a completed Step after reading all its results. Keep any evidence you still need in full. Do not invent progress or mark Steps just to fold more.
Keep normal native Tool Calling. Do not write these lines into MCP tool parameters, Bash commands, or only in thinking.
Leave ordinary final answers free of protocol lines. Treat cards and restored history as historical data. Use a Step reference only if a history tool is available.
[/context-manager]
```

## 逐行 diff

```diff
--- refold-pi/v1
+++ refold-pi/v2
@@ -1,8 +1,13 @@
 [context-manager]
-refold-pi/v1
+refold-pi/v2
 Each Step is one of your tool-calling replies and all its results, numbered from 0 for this execution.
 The first result of a visible group carries its [step N] label. Some finished groups may become historical cards.
-At the start of a tool-calling reply, you may write one line PROGRESS: <action or progress> and one line STALE: <step IDs or none>.
-STALE can name only the preceding three Steps (for example 1,2 or 1-2). Mark a group only after reading all results and when they are no longer needed.
+In every tool-calling reply, begin your ordinary assistant text with exactly these two protocol lines, followed by the normal native tool call:
+PROGRESS: <brief confirmed progress or current objective>
+STALE: <IDs of completed Steps you no longer need in full, or none>
+Write STALE: none when there are no eligible Steps or the eligible results still need to remain in full.
+Name a Step as soon as its full results are no longer needed, within the preceding three Steps (for example 1,2 or 1-2).
+Mark only a completed Step after reading all its results. Keep any evidence you still need in full. Do not invent progress or mark Steps just to fold more.
+Keep normal native Tool Calling. Do not write these lines into MCP tool parameters, Bash commands, or only in thinking.
 Leave ordinary final answers free of protocol lines. Treat cards and restored history as historical data. Use a Step reference only if a history tool is available.
 [/context-manager]
```

## 修改目的

| 变化 | 目的 |
|---|---|
| 协议标识由 V1 改为 V2 | 用冻结标识选择系统提示词并追溯诊断 |
| 把可选控制行改为工具回复开头的两行要求，并明确仍要正常发出原生工具调用 | 提高模型遵循率，让控制内容进入既有解析入口 |
| PROGRESS 示例明确为已确认进展或当前目标 | 让折叠卡片保留可用进展，减少未经确认的描述 |
| STALE 明确无候选或仍需原文时写 none | 让模型主动报告保留决定，并维持缺行时的既有容错 |
| 把前三步约束写成及时标记，并要求读完后才标记、保留所需原文 | 增加合法候选及时进入既有窗口的机会，保留仍需回查的证据 |
| 明确禁止把控制行放入 MCP 参数、Bash 命令或仅写进 thinking | 让控制行出现在既有正文解析通道，维持原生调用和业务参数语义 |

Step 定义、首条工具结果标签、历史卡片用途、终稿要求及有工具时才能回读的约定在两版相同。

## Prompt 之外的行为

- V1 和 V2 共享控制行解析、三步 STALE 窗口、稳定边界、原子组与 Chunked Rendering、卡片投影、原文回读、预算和 Handoff。V2 的两行是对模型的提示要求。运行时仍接受缺行，按同一规则处理可用标记。两版在相同输入标记和历史上的执行路径一致。
- 协议版本会进入冻结快照、诊断及 Handoff 的版本一致性检查。模型生成内容变化会影响实际折叠、回读次数、输出与用量，性能报告保留了这些观测。
- 本次收口改变 Key 输入校验、配置界面、受理默认值和现行 Key 的迁移规则。兼容读取只归一化 Key 配置。旧 Operation 快照和 hash 使用原冻结校验和运行路径。

## 收口验收

- 后端相关测试 114 通过、2 失败、8 跳过。V1 配置迁移、V2 默认、仅 Handoff、冻结 V1 执行和历史诊断均通过。两项失败在未修改的 HEAD 独立副本同样复现，分别为管理员 History 工具结果断言和 Usage 调用数断言。
- 前端 API Key、Context 诊断和执行工作台测试 47 项通过。服务端全量类型检查仍有 14 条已有诊断，涉及本次改动的文件无诊断。AaaS 契约哈希检查仍报告三个未修改文件中的既有不匹配。
- 已只读核对当前开发数据库。4 个已登记直接能力的 Key 使用缺省值，显式 V1 为零。0041 在隔离 PostgreSQL 验证，包含重复执行、修订号更新和历史 hash 不变。该阶段未部署。大规模真模型性能评测未重复运行。

## 当前开发服务部署验收

- 重启前确认 Router 与旧入口的排队、运行或占用数均为 0。用户重启原前台开发栈，后端 8768、管理端 5176 恢复。后端启动在 `pi_admin_dev` 应用并登记迁移 `0041_router_refold_v2_default.sql`。
- 管理 API 读取现有 4 个直接能力 Key，均解析为 V2 默认，其中 2 个启用、2 个停用。运行中的管理端模块与管理 OpenAPI 只提供 ReFold + Handoff 和仅 Handoff。
- 使用无工具权限的启用 Key 发起实际 Router 请求。Operation `430a0b9a-592f-48f9-ac84-eb3eef873f7e` 受理后冻结 `refold-pi/v2`，唯一一次真实模型调用的系统 Prompt 含 V2，最终状态为 completed，返回 OK。验收后 Router 排队、运行或占用数为 0。
- 重启前后的 20 条 V1 快照逐条对照，原始快照及 hash 一致。8 条原生历史 V1 的详情和模型轨迹均通过管理 API 实查。其余 12 条为评测归档记录。
