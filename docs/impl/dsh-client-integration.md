# DSH 用户端联调

## 运行配置

- 使用 `@deepseek-ai/dsh@0.2.2-rc.5` 和 Cordis `4.1.0`。Web profile 的全局文件工具默认禁用，adapter 会在设备专用 Agent 作用域内挂载该 profile 的 `standard` Native preset。自定义 profile 可用 adapter 的 `agentPreset` 选项指定另一个 Native preset。
- 中央部署提供根路径 WSS 入口，转发到 Node Manager 的 WebSocket 监听器。管理端口保留在中央内网。一次性邀请包含 `url`、`peerId`、`token`、`expiresAt`。可以额外提供设备显示用的 `label`。Host 在配对成功后只保存中央地址、Peer ID、设备 ID、标签和独立的 Ed25519 密钥。
- 中央配对角色使用 `client`、`daemon` 或 `full`，由管理员按照安装的 bundle 签发。需要聊天的设备使用该计划中的具体 `persona.*` 操作名。提供工具的设备还需 `tools.sync` 和 `tool.call`。当前中央版本可签发 `persona.turn.start`、`persona.turn.events` 和 `tool.call`，可用于已有链路的联调。

无界面配置写入 **本机** DSH profile 的 `cordis.patch.yml`。邀请 JSON 放在本机私有路径。首次启动配对后，后续启动会使用已保存的设备身份。

```yaml
- id: super-fat-fish-daemon
  config:
    invitationFile: /absolute/private/device-invitation.json
- id: super-fat-fish-adapter
  config:
    workspace: /absolute/acceptance-directory
```

设备配置和工具回执放在该 profile 的 `super-fat-fish/` 目录。Web 保存的工作区选择优先于 adapter 的启动配置。文件参数是工作区相对路径，adapter 会拒绝越界路径和解析到工作区外的链接。中央调用重复送达时，按业务 `callId` 复用已完成回执。曾开始执行但没有回执的调用会报告结果未知。

## 中央对接契约

| 操作 | 客户端使用的关键字段 |
| --- | --- |
| `persona.session.get {}` | `sessionId`、可选 `activeTurnId`、`pendingTurnIds` 和带 `turnId` 的 `approvals` |
| `persona.history.get {after,limit}` | `{items}`，每条记录含 `sequence`、`turnId`、`role`、`body` |
| `persona.turn.start {sessionId?,text}` | `{turnId,status,sessionId?}`。客户端在首次发送前保存请求 ID，重试复用原 ID 和正文 |
| `persona.turn.events {turnId}` | Node Manager 转发包含 Persona `delta`、轮次状态和终态 `answer` 的 SSE |
| `persona.turn.get {turnId}` | 轮次快照含 `turnId`、`status`、`calls`。待审批的 call 提供 `callId`、`approval` 和可选 `receipt` |
| `persona.approval.decide {callId,decision}` | `decision` 取 `approve` 或 `deny`。客户端提交后刷新原轮次 |
| `persona.turn.abort {turnId}` | 返回轮次当前状态 |
| `tools.sync {revision}` | 完整同步后返回 `{revision,count}`。工作区撤下时同步空清单 |

Node Manager 用 `tool.call` 反向调用 `{method:"tools/list",cursor:null}` 或 `{method:"tools/call",callId,name:"read_note",arguments:{path:"note.txt"}}`。中央网关完成 MCP 发现、工具登记和审批后转发业务 call ID。详细服务端要求见 [实施计划](dsh-client-plan.md)。

## 验收记录

DSH 客户端在 `codex/dsh-client-implementation` 分支验收，设备和工具链路从 `4d51142` 开始通过。中央使用 `my-superagent@f28f19826146bdecadab55c739375b785c1d915c` 的 Settings Registry、Node Manager 和 Persona，模型响应使用该仓库的确定性测试服务。

| 检查 | 结果 |
| --- | --- |
| Node.js 24.22.3、26.13.1 | `npm ci`、`npm run typecheck`、`npm run build` 和 `npm test` 通过 |
| DSH Web 配对和聊天 | 通过 `dsh plugin --profile web add` 加载三个 bundle。通过真实 WSS 配对，重试同一个请求 ID 获得同一个 Persona 轮次 |
| 所选工作区的原生读取 | 注册两个各含不同 `note.txt` 的工作区，选中其中一个。关闭浏览器后通过 Node Manager 的现有反向调用端口读取，结果来自所选目录 |
| Host 重启和撤销 | 自动重连并保留设备 ID 和工作区选择。修改 `note.txt` 后重放原调用 ID，得到保存的首次结果。中央撤销后设备离线，反向请求返回 503 |
| Persona 页面契约 | 用拟定中央接口的测试响应，在 Chromium 中验证恢复历史、按 sequence 去重、审批和停止指定轮次 |
| 中央完整闭环 | 当前中央提交仍缺节点会话、历史、快照、审批、停止路由，以及 `tools.sync` 和节点 MCP 网关。相关客户端契约通过测试，正式 Tool Manager 审批链和双设备真实模型验收待中央接入 |

要复查现有链路，可用真实 WSS 邀请从 Web 配对，发送一条消息并检查 Persona 回复。选好工作区后关闭 Web 页，再从中央内网向 Node Manager 发起反向调用。管理凭据仅在中央内网使用。

```http
POST /v1/nodes/<nodeId>/requests
Authorization: Bearer <NODE_TOOL_TOKEN>
Content-Type: application/json

{"id":"transport-1","operation":"tool.call","params":{"method":"tools/call","callId":"acceptance-1","name":"read_note","arguments":{"path":"note.txt"}}}
```

完整验收对照同一个中央会话：第一台设备批准读取 `note.txt`，第二台设备看到同一条持久化回复。再关闭提供工具设备的浏览器，通过新轮次执行一次读取。
