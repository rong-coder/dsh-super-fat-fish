# DSH 用户端实施计划

目标是在 DSH Web 中打开中央 Persona，继续同一个主会话，并让 Persona 在用户选定的设备上调用已注册的 DSH 工具。第一条验收用例是：用户问“看看这台设备验收目录里的 note.txt 写了什么”，在聊天里批准读取，看到文件内容出现在 Persona 的回答里。随后关闭浏览器，验证同一台设备仍能接收工具调用。

基线为插件仓库 `784bf44` 和 [my-superagent `c40b88b`](https://github.com/rong-coder/my-superagent/tree/c40b88b)。三个 bundle 均能加载，三个 Host 入口目前都是空的 `apply()`。下文标为“新增”的接口需要随实施提交；里程碑按实际联通的两端验收。

## DSH 版本

首版固定使用 `@deepseek-ai/dsh@0.2.2-rc.5` 和 `@deepseek-ai/cordis@4.1.0`。开发和验收均使用这版 CLI，运行 `dsh --version` 应输出 `0.2.2-rc.5`。三个 bundle 的 `engines.dsh` 都声明这个精确版本。本文引用的 DSH 接口以 [上游提交 `9c2670d`](https://github.com/deepseek-ai/deepseek-harness/tree/9c2670d3bce5275e0d1610272958121af87787bb) 为准。

M1 在固定版本的真实 Web profile 验证两项功能：从 Persona 页调用 Host 的 `getStatus()`，以及在两个目录各放一个内容不同的 `note.txt`，选定一个工作区后关闭网页，通过设备连接调用 DSH 的 `read` 并核对正文。以后升级 DSH 时，先用候选版本复跑这两项验收，通过后再同步更新三个包、锁文件和这里的源码链接。

## 三个包各做什么

| 包 | 在哪里运行 | 实现内容 |
| --- | --- | --- |
| `packages/daemon` | 用户设备的 DSH Host | 管理设备身份、配对、长连接和心跳，提供一个 Cordis 服务给另两个包。向中央发 RPC、接收中央反向请求，并在插件卸载时关闭连接。浏览器刷新复用同一个 Host 连接。 |
| `packages/adapter` | 同一 Host 中能访问 DSH 工具的作用域 | 读取当前 profile 中用户选定的工具和工作区，生成 MCP 工具清单，把中央调用交给 DSH 原有工具执行流程。通过 daemon 绑定本地处理器。 |
| `packages/frontend` | Host 插件及 DSH Web 浏览器插件 | 提供「Persona」页面，显示配对与工具状态、主会话历史、流式回答和待审批请求。浏览器通过 DSH 自带的浏览器与 Host 通道调用有类型的页面操作，Host 再调用 daemon。 |

同一 Host 可以同时聊天和提供工具。仅聊天安装 daemon + frontend，配对时选 `client`；只提供工具安装 daemon + adapter，选 `daemon`；三包同装选 `full`。这里的配对角色与 DSH 启动 profile 分别配置。关闭网页后要继续提供工具，DSH Host 进程须保持运行。所有对话轮次由中央 Persona 管理，本地无需另开模型对话。中央本地任务仍由 Execute Manager 启动；设备上执行一次工具调用和在远端调度整个 Codex 任务是两个独立能力，前者可先交付。

## 1. 把设备接入 Node Manager

1. 使用上述固定版本的 Web profile 开发。从本仓库根目录执行 `npm ci`、`npm run build`；再依次执行 `dsh plugin --profile <已有Web配置名> add ./packages/daemon`、`add ./packages/adapter`、`add ./packages/frontend`（后三次均使用相同的 `dsh plugin --profile …` 前缀）。启动该 profile，确认三个 bundle 按依赖加载。开发和验收可直接使用本地包。[DSH 本地安装说明](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/docs/user/develop/basic/publish.md)
2. 部署方将设备入口的 WSS 根路径转发到 Node Manager 的 8081/WS。管理接口留在 Compose 内网。中央管理员调用 `POST /v1/admin/node-pairings`，携带管理 Bearer 和 JSON。**按当前实现**，三包联调用的请求示例为 `{"label":"我的电脑","ownerRef":"personal","profile":"full","scopes":["persona.turn.start","persona.turn.events","tool.call"]}`。中央返回 `{url,peerId,token,expiresAt}`；邀请一次有效，当前有效期为十分钟。下节新增的操作需先加入 Registry 允许列表，再签发包含相应 scopes 的邀请或更新已配对节点。
3. 用户在「Persona → 连接设备」导入邀请；无界面模式从本机邀请文件导入。daemon 在 Host 的持久数据目录生成或载入 Ed25519 私钥，固定邀请中的中央 Peer ID，通过 WSS、Noise、Yamux 建联。按现有 DeviceClient 的次序先 heartbeat，未配对时通过 `/my-superagent/node/pair/1` 提交 token，再用 heartbeat 取得真实 `nodeId` 和本次 `generation`。成功后保留私钥、中央地址、Peer ID、nodeId，丢弃一次性 token。浏览器只显示设备标签、节点 ID 和状态。
4. 在 daemon 包中移植中央当前的设备客户端、身份与帧编解码所需的最小源码，记录上游提交和许可，并锁定兼容的 libp2p 依赖；两个仓库独立安装。设备每 15 秒心跳，重连复用设备身份，以新 generation 为准。启动失败或卸载后新建 DeviceClient 实例；同一身份只保留一个活动连接。恢复连接后挂好反向处理器，再同步工具。
5. 验收记录首次配对、重启免邀请重连、过期邀请、中央撤销和同一身份重连后的旧响应。已有 Node Manager 用 4 字节大端长度前缀传 JSON，单帧上限 1 MiB；正向 RPC 为 `{id,operation,params}`，反向响应回显 `id,nodeId,generation`。沿用已有编解码和响应迭代器。[设备客户端](https://github.com/rong-coder/my-superagent/blob/c40b88b/packages/node-manager/src/client.ts) · [管理接口](https://github.com/rong-coder/my-superagent/blob/c40b88b/packages/node-manager/src/http.ts) · [配对和 scopes](https://github.com/rong-coder/my-superagent/blob/c40b88b/packages/settings-registry/src/nodes.ts)

## 2. 用户怎样和 Persona 交互

用户打开 DSH 的「Persona」页，看到中央主会话最近的消息，直接输入并发送。发送后立即显示用户消息和排队状态，收到正文增量时逐段显示。用户可继续发消息，由 Persona 自己排队。工具需要手动批准时，在对应轮次下显示设备、工具、参数摘要和「允许一次 / 拒绝」；决定提交后继续显示原轮次的结果。「停止回复」只操作选中的 Persona 轮次。若要取消已委派的后台任务，用户在对话里让 Persona 调用执行器的任务控制工具。

**先补服务端契约。** 现有 Node Manager 已放行 `persona.turn.start` 和 `persona.turn.events`，分别转发到 `POST /v1/node/turns` 和 `GET /v1/node/turns/{turnId}/events`。正式 Persona 当前提供的是 `/v1/messages` 和 `/v1/turns/{turnId}/events`；已有 Node Manager 联调用了模拟 Persona。新增节点入口应复用正式 Persona 的 store、生成队列、事件和审批逻辑。Node Manager 已添加服务 Bearer、`x-node-id`、`x-owner-ref`、`x-request-id`。在 Compose 中给 Persona 接收端挂载对应服务凭据，由它校验 Node Manager 身份和设备所属用户，再操作这个用户的唯一主会话。[转发代码](https://github.com/rong-coder/my-superagent/blob/c40b88b/packages/node-manager/src/manager.ts) · [正式 Persona](https://github.com/rong-coder/my-superagent/blob/c40b88b/packages/persona/src/server.ts)

| 用户操作 | 设备 → Node Manager | 中央实现与返回 |
| --- | --- | --- |
| 打开页面或换一台已配对的设备 | 新增 `persona.session.get {}` | 新增 `GET /v1/node/session`，从 Persona 自身读取 `sessionId` 并返回当前待处理/运行中的 turnId 和待审批摘要。以此初始化页面，浏览器和 DSH 会话 ID 都不作为中央会话 ID。 |
| 加载历史、刷新后补齐文字 | 新增 `persona.history.get {after,limit}` | 新增 `GET /v1/node/history`，复用 Persona 的 sequence 分页和历史投影。按 sequence 合并，同一条记录只显示一次。 |
| 发送文字 | 已有 `persona.turn.start {sessionId,text}` | 实现已约定的 `POST /v1/node/turns`。核对 sessionId，映射为 `submit(requestId,text)` 并启动生成；返回含 `turnId,status` 的轮次。Host 在发送前保存同一个 RPC id；回执丢失时用原 id 和原文重试，命中 Persona 现有幂等处理。 |
| 看回复与工具审批 | 已有 `persona.turn.events {turnId}` | 实现节点 SSE 路由，复用现有增量和轮次终态。Node Manager 发出的 event 帧中 `data` 是 SSE 文本块，Host 解析其中的 `data:` JSON 再传给页面。新增待审批状态通知，或在等待时轮询下述快照，确保手动审批出现时能操作。 |
| 查看轮次或恢复断流 | 新增 `persona.turn.get {turnId}` | 新增 `GET /v1/node/turns/{turnId}`，复用 `store.turn()` 的 status、calls、approval。重连后先查快照和持久历史；仍在运行时重新订阅。现有 SSE 没有逐 token 重放，最终以持久历史校准。传输终止帧与业务轮次完成分别判断。 |
| 允许一次 / 拒绝 | 新增 `persona.approval.decide {callId,decision}` | 新增节点审批入口，识别获授权用户的有效决定，复用 Persona 对当前 call、turn、session 的检查和向 Tool Manager 转发决定的逻辑。记录并回显结果；服务端保管 Persona 控制凭据。 |
| 停止回复 | 新增 `persona.turn.abort {turnId}` | 新增节点中止入口，复用 Persona 当前 abort 行为，取轮次实际状态刷新 UI。 |

新增正向操作要同时更新 Settings Registry 的 scope 枚举、Node Manager 的定向映射和 Persona 路由；聊天节点授予所需的 `persona.*` **具体操作名**，现有 scopes 不支持通配符。DSH Web 的 Host 入口只向具有该 profile 操作权限的用户开放配对、审批和停止动作。浏览器恢复以中央状态为准；若执行器需要把后台结果主动送回对话，另行依赖中央 Execute Manager Outbox 接入正式 Persona，此依赖不阻塞本计划中的聊天和同步工具调用。

## 3. 设备如何注册远程工具

采用**每台设备一个中央 MCP 服务条目**。设备始终主动连中央；Tool Manager 通过 Node Manager 的这条连接发现和调用设备工具。首版只增加 Node Manager 内的 MCP 接口，复用 Tool Manager 现成的 Streamable HTTP 客户端、目录同步和审批。下列 MCP 路由、设备目录同步操作及其业务参数均为本计划新增；现有反向 `tool.call` 只提供传输。

1. **在设备上选择。** adapter 在安装版本的 DSH 工具作用域中列出可用工具。用户在「设备工具」页勾选要提供的工具及本地工作区；无界面的 Host 从同一份 profile 配置读取。首次可只导出一个读取验收目录文本的工具。adapter 为每项保存稳定名称、说明、JSON Schema 与本地调用绑定；只导出能在该 Host 构造完整执行上下文的工具。实际执行走 DSH 已有工具运行流程，保留其工作区、取消信号和权限行为。在此版本的 Native 配置中，adapter 用 `ctx.tools.schemas(agent)` 列出工具，并用 `ctx.tools.executable(name, agent)` 筛出可以执行的项。调用时向 `ctx.tools.execute({ agent, calls, signal })` 传入同一工作区的本地 Agent。内置 `read` 的文件参数名为 `file_path`。[DSH 工具接口](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/docs/subsystems/tools.md)
2. **通知中央。** 设备处理器就绪后，daemon 发送新增 RPC `tools.sync {revision}`。revision 取稳定清单的内容摘要。此 scope 只授予提供工具的 daemon/full 节点，同一节点应同时有 `tool.call`。Node Manager 从已认证连接取得 nodeId；首次上线、清单变更和重连时同步。用户最后取消全部工具也要同步空清单。页面显示中央实际确认的数量、版本或失败原因。
3. **登记服务并发现工具。** Node Manager 为该节点构造 `serverKey=dsh-<nodeId>`；在 Compose 内调用 Tool Manager 的 `PUT /v1/mcp-servers/{serverKey}`，配置为 `{"transport":"streamable-http","url":"http://node-manager:8080/v1/nodes/<nodeId>/mcp","credentialRef":"env:NODE_TOOL_TOKEN"}`，再调用 `POST /v1/mcp-servers/{serverKey}/sync`。相同配置复用当前 revision。中央为该保留前缀及 token 引用绑定固定路径和服务身份，给 Tool Manager 接入相应凭据。设备不能指定登记 URL。Tool Manager 经过 MCP 初始化和 `tools/list`，将发现的条目写入 Settings Registry；整次同步成功才向设备确认。
4. **发现与调用共用设备连接。** 在 Node Manager 的管理监听器新增上述 MCP HTTP 路由，校验 Tool Manager 身份。网关在中央回应 MCP 初始化、通知及 ping；读取目录和执行工具分别转为 `reverse(nodeId,{id,operation:"tool.call",params})`。这与现有 `POST /v1/nodes/{nodeId}/requests` 使用同一个 reverse 实现。浏览器和设备均无需访问此内网 HTTP 端口。adapter 的两个请求契约如下。

| 反向 RPC 的 params（新增） | adapter 返回的 result |
| --- | --- |
| `{"method":"tools/list","cursor":null}` | `{"tools":[{"name":"read_note","description":"读取所选工作区的文本","inputSchema":{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}}]}`；分页时增加 nextCursor。名称在本节点内唯一。 |
| `{"method":"tools/call","callId":"<中央调用ID>","name":"read_note","arguments":{"path":"note.txt"}}` | MCP 结果，例如 `{"content":[{"type":"text","text":"文件正文"}]}`。工具已运行且报告失败时返回 `isError:true`；中途断线、结果未知单独报告。网关从反向响应的 result 取出 MCP 结果。 |

5. **权限与调用。** Tool Manager 已按 `identify(serverKey,name)` 生成 toolId。首次同步默认 `manual`；现有 `PUT /v1/tools/{toolId}/permission` 接受 `{"mode":"manual|auto|allow|disabled"}`（取其中一个值）。Persona 通过现有 `GET /v1/tools` 发现工具，经 `PUT /v1/tool-calls/{callId}` 提交。由 Tool Manager 完成审批后，给该类 MCP 调用写入来自中央调用记录的 callId 元数据，网关转给设备；设备按业务 callId 去重，不把一次传输的 RPC id 当作一次新执行。Persona 每轮固定工具快照，新登记的工具从下一轮可见。[MCP 客户端](https://github.com/rong-coder/my-superagent/blob/c40b88b/packages/tool-manager/src/mcp.ts) · [同步、权限与调用](https://github.com/rong-coder/my-superagent/blob/c40b88b/packages/tool-manager/src/manager.ts)
6. **变更、离线与重试。** 同一设备重连保留 serverKey、toolId 和原权限；同名工具在不同设备上各有自己的 toolId。成功同步后，从清单撤下的工具变为 unavailable。同步失败按现有语义保留上一次完整清单，页面另列设备在线状态。离线调用返回不可用；执行过程中断线或超过现有反向 RPC 的 30 秒等待窗口，显示“结果未知”，不自动重新执行有副作用的动作。首版先验收能在该窗口内完成的工具。设备重启时，已落盘的完成回执可复用；已开始但未确认完成的调用保留未知状态。

## 4. 实施顺序与交付

| 里程碑 | 提交位置与工作 | 完成条件 |
| --- | --- | --- |
| M1 插件安装与配对 | 插件仓库 daemon；frontend 做配对入口。基于锁定 DSH 版本验证 Cordis 服务注入、Host 到浏览器通道、卸载清理和本地安装。 | 在真实 DSH profile 加载，连真实 Node Manager，重启后 nodeId 相同；关闭网页后 Host 仍在线。 |
| M2 与 Persona 对话 | 中央仓库补聊天、历史及轮次读取的节点入口；插件仓库 frontend 实现消息列表、发送和流式显示。两边按表中契约并行。 | 通过 WSS 向正式 Persona 发送两轮；重试一次只产生一个 turn；刷新和另一台同 owner 设备能读到同一段历史。模型可先用确定性测试服务。 |
| M3 注册并发现工具 | 插件仓库 adapter/daemon 实现选择、枚举、反向处理与同步；中央仓库补 tools.sync、节点 MCP 路由和 Tool Manager 登记接线。依赖 M1，可与 M2 并行。 | 从空目录开始，勾选一个工具后中央显示 manual；重连保留 ID 和权限，撤下后 unavailable；双设备同名工具分别落在正确设备。 |
| M4 审批和调用闭环 | 中央仓库接节点审批、停止和中央 callId，插件仓库补审批卡、结果和重连恢复。 | 通过正式 Persona 发起一次读取，批准后仅执行一次，拒绝时设备零次执行；刷新时审批仍可处理；断线与超时可区分。停止回复后显示实际轮次状态。 |
| M5 用户验收 | 两仓固定提交；在现有 Node 24/26 CI 加协议测试，保留 bundle smoke。真实 Web profile + Compose 做跨仓联调。 | 用真实模型完成开头的 note.txt 用例，在第二台 client 设备上看到同一次结果；关闭提供工具设备的浏览器后再调用成功。记录两仓 SHA、DSH 版本、配置、测试命令及结果。 |

首轮开发从 M1 开始；M2、M3 各用一组固定请求和响应做契约测试，M4 合起来验收。整体完成以真实 DSH 页面、正式 Persona、正式 Tool Manager 和真实设备工具共同跑通为准。
