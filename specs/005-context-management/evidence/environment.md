# 节点 8 实测环境

采集日期为 2026-11-23（北京时间）。使用本机既有 vLLM 进程及其回环地址 `127.0.0.1:8000/v1`。Router HTTP、Pi Session、只读 MCP 和采集代理在隔离测试进程中运行，使用 PostgreSQL 16.14 临时库和迁移至 0038 的事件结构。测试使用隔离租户、API Key、Task 和临时会话配置。

| 项目 | 本轮核实值 | 来源 |
|---|---|---|
| vLLM | 0.27.1 | 实际服务 `/version` |
| 模型 | 服务 ID `Qwen`，挂载目录为 `unsloth/Qwen3.8-27B-NVFP4`。文件配置为 `Qwen3_5ForConditionalGeneration`，量化字段为 `compressed-tensors` | `/v1/models`、当前模型目录的 `config.json` |
| 窗口 | 服务、模型和主 A/B 的 Pi 模型元数据均为 262144。Router policy 上限为 256000 | `/v1/models`、模型文件、预算诊断及测试模型注册 |
| 输出上限 | 主 A/B 逐次请求为 2048 | 隔离模型注册、wire 记录 |
| 原生工具与推理 | `enable-auto-tool-choice`、`qwen3_xml`、`qwen3`，MTP 投机 Token 数为 2 | 运行进程参数 |
| Prefix Cache | 启用。FP8 KV cache、最大并发序列 4、批 Token 上限 8192，启用 chunked prefill | 运行进程参数 |
| GPU | NVIDIA RTX PRO 5000 Blackwell，驱动 595.84。采样时显存 42,783 / 48,935 MiB | `nvidia-smi` |
| 工具 | 两组授权相同的 fixture MCP `lookup`。管理组额外提供平台内部 `restore_history`。业务对照 Key 未授权 Bash | 冻结快照与模型请求工具名 |

主 A/B wire 请求没有发送 `temperature`、`top_p`、`top_k` 或 `enable_thinking`。冻结快照中的 `temperature: 0` 未经当前共享参数解析器传到 wire，实测出现 reasoning 内容。运行进程未覆盖 generation config。当前模型文件给出 `temperature=1.0`、`top_p=0.95`、`top_k=20`。主 A/B 使用相同服务默认值，模型选择和工具轮数可能波动。单独的异常与证据回读补测使用现有 Qwen 兼容模板，wire 实际发送 `enable_thinking: true`。

| 本地模型文件 | SHA-256 |
|---|---|
| `config.json` | `1b3c71868d1299e52df6fc907deb202d5132b1ef0f72aae0ef6d15185dd53a5c` |
| `generation_config.json` | `d0d0ed2e37cdfafef4a5067d5ea2407b05f4fb50526e47c008a5b235d50240fb` |
| `model.safetensors.index.json` | `429430e1b9e65b2cb98eff8cd10a06e70a09cee89c48487a3914684aeb6df57f` |

命中比例采用 vLLM SSE 每请求返回的 `prompt_tokens_details.cached_tokens / prompt_tokens`。已缓存 Token 属于 prompt Token。共享服务 `/metrics` 可读全局累计量，本报告的 Operation 结果只使用可归因的请求级统计。

首次实验由测试的既有 AI 构建产物连接 vLLM。Usage 修正后的验收经 opt-in Vitest 路径直接加载工作区 AI/Agent 源码，再执行配对、压力、异常和 Sandbox 真模型用例。各轮用同一部署模型，证据按运行批次标注。
