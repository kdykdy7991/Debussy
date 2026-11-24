# Router 对外接入核查

2026-11-24（北京时间）。联调入口为 `http://10.113.114.88:8768`，Router 后端仍使用 `127.0.0.1:8768`。现有局域网代理最初只转发旧 Integration 的两个路径，Router 和公开文档返回 404。按确认的联调范围追加 Router 和公开文档路由，保留旧路由。入口未配置来源 IP 白名单。没有开放管理 API 或包含管理接口的 OpenAPI 文档。

代理规则见 [部署配置片段](../../../docs/deployment/router-lan.locations.conf)。现有 nginx 实例的主配置位于 `/tmp/aaas-lan/nginx.conf`，引用仓库中的配置片段。若主机重启或清理临时目录，应由部署方恢复原局域网服务配置和该 include。后端重启不会改写代理配置。

## 真实请求

从部署主机通过 LAN 地址请求 nginx，覆盖代理与后端完整链路。监控平台自己的调用节点尚未参与验证，需从该节点核验私网路由及 TCP 8768。使用开发环境无 MCP、无本地工具的启用 Key 运行 curl 脚本，并另行校验错误路径。仅发出合成输入，完成后取消测试 Task。

| 验证项 | 实际结果 |
| --- | --- |
| 创建与追加 | HTTP 201 / 202，返回正确 Task 和 Operation ID。两轮模型调用均完成，分别返回 OK 和 ROUTER-47 |
| Task、Operation、事件 | HTTP 200。Task 和事件均验证分页，字符串游标可原样重用，非法游标返回 400 |
| 取消 | HTTP 200。重复取消保留原取消时间。新的追加返回 409 TASK_CANCELED |
| 认证与请求校验 | 缺认证返回 401 UNAUTHORIZED，缺幂等头和空白输入返回 400 INVALID_REQUEST，多传无授权凭据返回 400 INVALID_CREDENTIAL |
| 幂等 | 完成后重放创建仍返回 201 + duplicate:true，重放追加返回 202 + duplicate:true。同键不同正文返回 409 |
| MCP 发现 | 已验证无授权 Key 的空列表和越权详情 404 NOT_FOUND。用已有授权 Key 对真实列表和两条详情执行只读查询，选中要求凭据的 Server 而缺少凭据返回 HTTP 400。未调用实际业务工具 |
| Usage | 成功 Operation 返回完整 input、output、total。分页 Task 查询同时返回两轮累计和 unknown_operations=0 |

## 文档同步

- 独立指南给出六个接口的完整响应 JSON、MCP 发现及凭据示例。示例来自实际响应投影或明确标为虚构，未写入真实 Key。
- 修正旧契约的取消清理状态、Operation 列表的 duplicate 字段、十进制游标和排队错误适用范围。明确受理响应为初始状态，以及公开 Usage 的部分统计与缓存口径。
- 在线文档增补取消的 curl、增量事件游标、Usage 和执行失败说明。纯模型示例明确要求无本地工具授权。OpenAPI 不再把追加队列已满的 429 列为创建响应。实际 API 逻辑未改动。
