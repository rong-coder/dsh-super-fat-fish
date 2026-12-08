# dsh-super-fat-fish

在 DeepSeek Harness 的 Web 页面里使用中央 Persona，并把选定设备上的 DSH 工具提供给中央调用。关闭浏览器后，仍可通过常驻的 DSH Host 调用工具。

| Bundle | 用途 |
| --- | --- |
| `dsh-super-fat-fish-daemon` | 管理设备身份、配对、长连接和心跳 |
| `dsh-super-fat-fish-adapter` | 将选定工作区的原生 DSH `read` 导出为 `read_note` |
| `dsh-super-fat-fish-frontend` | 在 DSH Web 中提供 Persona 页面、设备配对和工具选择 |

## 本地安装

使用 Node.js 24.22.3+ 或 26.13.1+，以及 DeepSeek Harness `0.2.2-rc.5`。从仓库根目录运行以下命令。这里的 `web` 是目标 DSH profile 的名称。

```sh
npm ci
npm run build
dsh --version
dsh plugin --profile web add ./packages/daemon
dsh plugin --profile web add ./packages/adapter
dsh plugin --profile web add ./packages/frontend
dsh --profile web
```

1. 从中央管理员取得当前有效的 WSS 邀请。在 DSH Web 的 **Persona** 页面粘贴邀请并连接。
2. 使用 DSH 的 **Workspaces** 注册一个本地目录。在 **Persona → 设备工具** 勾选 `read_note`，选择该工作区并保存。
3. 中央确认工具目录后，向 Persona 发送读取 `note.txt` 的消息，在原轮次中处理审批。只提供工具的设备可以关闭浏览器，保持 Host 运行。

只聊天的设备安装 daemon 和 frontend。只提供工具的设备安装 daemon 和 adapter，可用本机 profile 配置导入邀请和指定工作区。中央部署要求和当前验收结果见 [联调说明](docs/impl/dsh-client-integration.md)。

## 开发验证

```sh
npm ci
npm run typecheck
npm run build
npm test
```

实施计划和里程碑见 [DSH 用户端实施计划](docs/impl/dsh-client-plan.md)。
