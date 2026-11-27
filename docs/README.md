# 项目文档

- [项目总结](./project/README.md)：真实业务案例、实现链路、验收效果和术语。

- [开发指南](./DEVELOPMENT.md)：本地环境、启动与检查。
- [开发治理](../.specify/memory/constitution.md)：三级 SDD；日常开发共享入口见根目录 `AGENTS.md`。
- AaaS V1 现行需求与设计入口：[规格](../specs/001-aaas-task-api-v1/spec.md)、[契约](../specs/001-aaas-task-api-v1/contracts.md)、[方案](../specs/001-aaas-task-api-v1/plan.md)；实施及验证状态结合该目录已有 Tasks 和关联证据核对，不将计划视为已实现。
- Router V1：[对外接入指南](../runtimes/pi/docs/router-api-integration-guide.md) · [可执行 curl 示例](../runtimes/pi/docs/router-api-quickstart.sh)。开发者文档入口为 `/api/aaas-docs/`。[实施设计](../specs/002-router-v1/implementation-design.md)、[规格](../specs/002-router-v1/spec.md)、[契约](../specs/002-router-v1/contracts.md)、[方案](../specs/002-router-v1/plan.md)、[任务](../specs/002-router-v1/tasks.md)。五阶段隔离验收已完成，生产切换待授权。切换与回退步骤见方案。第二阶段的进程模型观察见 [证据目录](../specs/002-router-v1/evidence/worker-exit/README.md)。
- 管理端：[接入管理、执行记录与用量统计](../specs/002-router-v1/spec.md#管理端职责收敛)。
- [Router 受限 Bash](../specs/003-router-sandbox/spec.md) · [离线运行环境与验收](./deployment/router-sandbox.md)。
- [质量检查](./product/QUALITY.md)、[发布与回滚](./product/RELEASE-SOP.md)、[故障响应](./product/INCIDENT-SOP.md)：内部操作参考；生产部署能力与职责须按实际环境确认。
- [AaaS 接口](../runtimes/pi/docs/aaas-api-integration.md)、[编排接入](../runtimes/pi/docs/agent-orchestration-integration.md)、[受信任系统嵌入](../runtimes/pi/docs/trusted-app-embed.md)、[MCP 图片](../runtimes/pi/docs/mcp-images.md)：接入和运行行为。
- [语音服务](../services/voice/README.md)：独立语音服务的运行与接口。

具体行为以当前代码、测试和部署配置为准。Pi 上游包文档保留在 `runtimes/pi/`。
