# ReFold V1.2 模型参数透传核查

核查日期为 2026-11-23（北京时间）。使用隔离 Router、真实 Pi Session、临时 PostgreSQL 和同一本机 vLLM 0.27.1 模型 `Qwen`。观测代理只记录脱敏的实际 HTTP 字段和 SSE 统计，原请求 body 未写入证据。生产 vLLM 配置、Router 公共 API 和思考强度规则沿用原实现。 [结构化证据](./refold-v12-runs.json)

## 参数链与缺陷

1. 管理员设置 Router Key 的 `provider`、`model_id` 与 `parameters`。原有参数键为 `temperature`、`maxTokens`/`max_tokens`、`topP`/`top_p`、`presencePenalty` 和 `frequencyPenalty`。Router 受理时原样冻结模型配置和 Key revision，并随整个 capability snapshot 校验 hash。 [配置契约](../../../runtimes/pi/packages/server/src/orchestration/router-capability-contracts.ts#L15) · [冻结快照](../../../runtimes/pi/packages/server/src/orchestration/router-capability.ts#L414)
2. Router 从冻结快照构造 RuntimeSpec，`model.parameters` 进入 `agent.model.params`。修复前，Pi Runtime Adapter 将它仅交给共享 `resolveEffectiveModelOptions()`。共享解析为 Agent 思考配置设计，读取 reasoning 等字段并返回空 `streamOptions`。因此 `temperature: 0`、非零温度、显式 top-p 和显式输出上限都在此处丢失。零值本身在 OpenAI 兼容适配器里可用，适配器用 `!== undefined` 判断是否写温度。 [快照转执行规格](../../../runtimes/pi/packages/server/src/orchestration/router-runtime.ts#L218) · [共享解析](../../../runtimes/pi/packages/server/src/model-parameters.ts) · [HTTP 转换](../../../runtimes/pi/packages/ai/src/api/openai-completions.ts#L728)
3. 修复后，Router 会话使用独立的冻结参数解析。数值 0、有限数值字符串、相同别名都能正确解析。空字符串、布尔值、越界、非整数输出上限和冲突别名会被拒绝。缺省、`null`、无显式参数的旧快照沿用模型默认值。共享 reasoning 解析和 Chat/AaaS 路径保持原语义。 [Router 解析和注册绑定](../../../runtimes/pi/packages/server/src/model-parameters.ts#L12) · [Router 接线](../../../runtimes/pi/packages/server/src/runtime/pi-runtime-adapter.ts#L78)
4. Pi Backend 用冻结的 provider/model ID 解析实际注册模型。注册项提供真实 API、上下文窗口、默认输出上限和可选 `samplingParams`。Router 对显式输出值取冻结值与注册上限的较小值，作为会话配置和预算预留；Pi 仍可按每次请求估算的剩余 Context 进一步夹紧，包含 4,096 安全余量。显式温度和输出上限生效时，Router 会话副本清除对应的注册 sampling 同名字段，避免默认值在 provider 组成 body 时反盖。其他注册默认值仍沿用。 [会话绑定](../../../runtimes/pi/packages/server/src/coding-agent/backend.ts#L264) · [请求级夹紧](../../../runtimes/pi/packages/ai/src/api/simple-options.ts#L8)
5. OpenAI Chat Completions 用兼容配置选择输出字段 `max_completion_tokens` 或 `max_tokens`，本次实测为前者。OpenAI Responses 和 Azure OpenAI Responses 使用 `max_output_tokens`，Router Key 继续使用原有参数名。Responses 适配器会将低于 16 的请求上限抬到 16，因此显式配置低于该最小值会在执行前报错。两个 penalty 只在 Chat Completions 开放。显式 Router 参数支持这三种 transport。其他 transport 保留缺省执行，收到显式覆盖则在调用前报错。这样可避免 Codex Responses 等路径丢弃输出字段，或把原生思考预算的增量误解为同一个总输出上限。真实 HTTP 验收覆盖 Chat Completions，其他适配器按源码和单测核查。 [Responses 请求构造](../../../runtimes/pi/packages/ai/src/api/openai-responses.ts#L267) · [原生思考预算](../../../runtimes/pi/packages/ai/src/api/anthropic-messages.ts#L806)

## 修复前后实际 HTTP 对照

Router → Pi → 观测代理 → 本机 vLLM。表中“Runtime 值”来自会话绑定和初次预算报告，输出上限可对照首请求复核的 `outputReserve`。未配置温度或 top-p 的 Runtime 不生成覆盖。修复后四个发包用例均返回 HTTP 200，SSE response ID 与 PostgreSQL Trace 一致。修复前保留了代理抓取的实际响应标识。

| 参数与用例 | 冻结值 | Runtime 值 | HTTP 实际值 | vLLM 采用值或来源 | 结果 |
|---|---|---|---|---|---|
| 温度，修复前 | 0 | 无覆盖 | 字段缺省 | 当前服务默认 temperature 1.0 | 复现丢失 |
| top-p，修复前 | 0.9 | 无覆盖 | 字段缺省 | 当前服务默认 top_p 0.95 | 复现丢失 |
| 输出上限，修复前 | 2,048 | 16,384 | `max_completion_tokens: 16384` | 注册模型默认值 | 复现丢失 |
| 温度、top-p，修复后 | 0、0.9 | 0、0.9 | `temperature: 0`、`top_p: 0.9` | 已确认发送。安装版本采样源码对 greedy 会归一化 top-p/top-k，服务端实际采样对象未逐请求读取 | 通过 |
| 非零温度、top-p | `"0.25"`、0.8 | 0.25、0.8 | `temperature: 0.25`、`top_p: 0.8` | HTTP 200。最终采样对象未独立验证 | 通过 |
| presence、frequency | 0.1、0.2 | 0.1、0.2 | `presence_penalty: 0.1`、`frequency_penalty: 0.2` | HTTP 200。最终采样对象未独立验证 | 通过 |
| 温度、top-p 缺省 | 未设置 | 无覆盖 | 两字段都缺省 | 服务默认 1.0、0.95，见启动日志 | 通过 |
| top-k | Key 未设置，隔离注册设 20 | 注册默认 `top_k: 20` | `top_k: 20` | vLLM 接受扩展字段。温度为 0 时源码归一化为 greedy，非零案例的最终采样对象未独立验证 | 通过 |
| 显式上限 | 2,048 或 512 | 2,048 或 512 | 相应的 `max_completion_tokens` | HTTP 200。这是最大允许量，实际生成量见 SSE | 通过 |
| 未设置上限 | 未设置 | 16,384 | `max_completion_tokens: 16384` | 注册模型输出上限 | 通过 |
| 显式高于注册上限 | 20,000 | 16,384 | `max_completion_tokens: 16384` | 注册上限夹紧 | 通过 |
| 模型、Context Window、thinking | provider 与 model ID 冻结，实验未配置 reasoning | `Qwen`，注册窗 262,144，Router 策略上限 256,000 | `model: "Qwen"`。Context Window 和显式 thinking 参数均未进 body | 上下文容量由服务配置和 Pi 预算共同约束。SSE 可有 reasoning，不能据缺省字段推断 thinking 关闭 | 通过 |
| Key 传入 `top_k` 或 `max_output_tokens` | 受理前拒绝 | 无 | 无 Provider 请求 | 原有 Key 参数白名单，HTTP 400 `INVALID_REQUEST` | 通过 |
| 非数值 top-p | 字符串 `"invalid"` | 拒绝执行 | 无 Provider 请求 | Operation failed，`INVALID_CAPABILITY_SNAPSHOT` | 通过 |

零温度用例在受理后将当前 Key 改为 temperature 0.8 与输出上限 256。已受理 Operation 的冻结快照和 HTTP 仍为 0 与 2,048，验证的是执行读取冻结配置而非当前 Key。未上报的 cache write 保留未知。

**2,048 与 16,384 的历史差异。** 节点 8 的隔离模型注册本身把 `maxTokens` 设为 2,048。即使冻结配置未透传，Pi 仍从注册表取到 2,048。LAN 曾用的注册模型上限为 16,384，冻结 2,048 丢掉后，重放用的也是注册值。此次用固定 16,384 注册项运行相同冻结 2,048 配置，修复前实际发送 16,384，修复后发送 2,048。两种来源已用真实 HTTP 区分。 [节点 8 模型注册](../../../runtimes/pi/packages/server/test/orchestration/router-runtime.test.ts) · [旧重放](./refold-behavior-analysis.md)

## 兼容与服务端边界

- `top_k` 和 `max_output_tokens` 继续由 Router Key 管理接口按未知字段拒绝。实验的 top-k 通过模型的 Provider 扩展参数注册，双方所有请求核对该字段确实出站。无效的已冻结数值在执行时使用现有 `INVALID_CAPABILITY_SNAPSHOT` 终态，无 Provider 调用或成功提交。
- 模型和 Context Window 来自所选 provider 的注册项。采用实验配置的请求还受 Router Context Policy 与 Pi 单次请求估算约束。输出截断以本次的 `stopReason` 和 SSE finish reason 核实。
- 启动日志明确记录当前 vLLM 将模型 `generation_config.json` 当作缺省采样源，值为 temperature 1.0、top_p 0.95、top_k 20。安装源码中 greedy 归一化为 top-p 1.0、top-k 0、min-p 0。表中发送值和缺省来源可复核；没有打开服务端逐请求采样调试日志。 [vLLM OpenAI 兼容服务](https://docs.vllm.ai/en/latest/serving/openai_compatible_server/)
- 调用方授权、工具 Schema、ReFold k、窗口、边界、恢复及 Handoff 逻辑没有因本修复而扩大或改变。现有已部署进程的代码版本由独立发布决定。本轮只运行隔离验收。

## 回归结果

- 隔离真实 vLLM 的透传核验与六对协议实验分别通过各自的集成用例。
- Server 定点回归 128 通过、6 跳过、1 失败。失败为已知的管理端 Usage 断言，`accurateLlmCallCount` 预期 `null`、实际 `2`。Web 的 Context 诊断和 Usage 共 19 通过。
- Server 完整类型检查仍报告原有 `Usage.cacheReadReported`、语音字段和其他类型问题。结果与节点 8 的类型检查基线一致，未见本轮修改引入的诊断。

## 复现

从 `runtimes/pi/packages/server` 运行。需要已有本机 vLLM 和可创建临时库的测试 PostgreSQL。真实用例默认跳过。

```bash
PI_REFOLD_V12_STAGE=wire \
PI_REFOLD_V12_EVIDENCE=/tmp/refold-v12-wire.json \
PI_SANDBOX_TEST_MODEL_URL=http://127.0.0.1:8000/v1 \
node ../../node_modules/vitest/dist/cli.js --run \
  -t 'V1.2 frozen model parameters' test/orchestration/router-runtime.test.ts
```

修复前行来自应用参数修复之前同一隔离夹具的 `before` 阶段。A/B 复用同一个本机 vLLM，另见[协议对照报告](./refold-protocol-ab.md)。
