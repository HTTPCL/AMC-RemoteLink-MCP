# AMC RemoteLink MCP

给 AI agent（Claude Code、Codex、OpenCode、Qoder 等）用的「本地/远程操作审批台」：agent 通过 MCP 工具发起
ssh/scp 操作或对本机 Edge/Chrome 的浏览器动作，daemon 在 `127.0.0.1` 上提供本地网页，由人批准后才真正执行。

- **两阶段**：agent 提交请求 → 网页人工允许/拒绝 → 允许后才执行并回写结果。
- **失败即拒绝（fail-closed）**：daemon 不可用、审批超时、页面未响应时一律不执行。
- **仅本机**：HTTP/IPC 只绑定 `127.0.0.1`；长期 key 永不进 URL。
- **浏览器侧零人工点击**：只读浏览器动作（列标签、读页面、截图、等待）默认免审批；变更类动作逐条审批。接管日常
  浏览器时弹出的「允许外部应用完全控制此浏览器」由常驻 daemon 用系统 UI Automation 代点，托管模式则根本不弹。
- **可选手机审批**：通过自建中继网关 + Android App 在手机上查看并处理审批（见「手机审批」）。

## 环境要求

- Node.js ≥ 24（浏览器控制用到内置 `WebSocket`，无需额外依赖）
- OpenSSH 客户端（`ssh` / `scp` 在 `PATH` 中）
- 远程目标写在 `~/.ssh/config` 里（`Host` 别名即工具里的 `target`）
- 用浏览器工具时：本机跑着 Edge 或 Chrome，且在 `edge://inspect/#remote-debugging` 里开启了远程调试
  （运行时下限是 Node 22，因为要用内置 `WebSocket`；其余功能仍按上面的 Node 24 走）

## 安装

```powershell
git clone https://github.com/HTTPCL/AMC-RemoteLink-MCP.git amc-remotelink-mcp
cd amc-remotelink-mcp
npm install
npm run build          # 必须先构建，dist/ 才会存在
npm link               # 或 npm i -g .
```

`amc-remotelink` 命令：

```powershell
amc-remotelink open     # 启动 daemon 并用一次性 ticket 打开审批台
amc-remotelink ticket   # 只打印一次性 ticket（不开浏览器）
amc-remotelink logs     # 查看最新一份日志的末尾 100 行
amc-remotelink logs --role daemon --lines 200   # 只看 daemon，或 mcp / cli / all
amc-remotelink logs -f  # 持续跟踪；--list 列出全部日志文件
```

## 接入 agent

MCP 配置（以 Claude Code 为例）：

```json
{
  "mcpServers": {
    "amc-remotelink": {
      "command": "amc-remotelink",
      "env": {
        "AMC_REMOTELINK_AGENT": "claude"
      }
    }
  }
}
```

`AMC_REMOTELINK_AGENT` 用于在审批台和历史里标记来源（缺省取父进程名）。
也可以直接指定脚本：

```json
{
  "mcpServers": {
    "amc-remotelink": {
      "command": "node",
      "args": ["/path/to/amc-remotelink-mcp/dist/index.js"]
    }
  }
}
```

MCP 使用 **stdio**：stdout 只承载 JSON-RPC 帧，stderr 只做即时提示。真正的日志落盘到
`%LOCALAPPDATA%\AMC-RemoteLink-MCP\logs\<角色>-YYYYMMDD.log`（mcp / daemon / cli 各自一份，按天滚动），
用 `amc-remotelink logs` 查看；级别与保留份数对应设置页的 `log.level` / `log.maxFiles`。

### 多 Agent 接入

多个 agent（Claude Code、Codex、OpenCode、TRAE、CommandCode、Qoder 等）可以共用同一个 daemon 与审批台：
各 agent 的 MCP 条目都指向同一份 `dist/index.js`，只用 `AMC_REMOTELINK_AGENT` 区分来源；也可以按
`--profile` 给每个 agent 只开放需要的工具组。

接入 agent 时 daemon 由 MCP 在后台单独启动（detached），**首次登录请用**：

```powershell
amc-remotelink open     # 打开审批台（自动换取一次性 ticket）
```

或在另一终端执行 `amc-remotelink ticket` 获取一次性 ticket，再访问
`http://127.0.0.1:45917/?ticket=<ticket>`。ticket 一次性，登录后写入 `HttpOnly` cookie。
daemon 空闲 30 分钟后会自行退出；再次使用工具或用 `amc-remotelink open` 即可重新拉起。

## 工具

| 工具 | 说明 |
| --- | --- |
| `ping` | 连通性检查，返回 `pong`，不触发审批 |
| `remote_targets` | 列出 `~/.ssh/config` 中的目标与 shell 类型，不触发审批 |
| `remote_exec` | 在目标上执行命令（需审批） |
| `remote_exec_batch` | 依次执行多条命令，整批共享超时（需审批） |
| `remote_upload` | 上传本地文件到目标（需审批） |
| `remote_download` | 从目标下载文件到本地（需审批） |
| `remote_read` | 读取目标上的文本文件（需审批） |
| `remote_write` | 写入目标上的文本文件（需审批） |
| `browser_status` | 浏览器开关、连接模式/端点、托管实例与最近浏览器日志（默认免审批） |
| `browser_pages` | 列出标签页与 `page_id`（默认免审批） |
| `browser_snapshot` | 读取页面标题/URL/可交互元素清单/正文文本（默认免审批） |
| `browser_screenshot` | 截图并保存到数据目录 `screenshots\`（默认免审批） |
| `browser_wait` | 等待选择器或文本出现（默认免审批） |
| `browser_open` | 新建标签页并打开 URL（需审批） |
| `browser_navigate` | 当前页跳转 / 后退 / 前进 / 刷新（需审批） |
| `browser_click` | 点击元素，支持 CSS、`text=`、`xpath=` 三种定位（需审批） |
| `browser_type` | 向输入框填文本，兼容 Vue/React 的受控输入（需审批） |
| `browser_press` | 发送按键，如 `Enter`、`Tab`、`Ctrl+A`（需审批） |
| `browser_evaluate` | 在页面执行 JS 表达式（需审批） |
| `browser_close` | 按 `page_id` 关闭标签页（需审批） |
| `agent_models` | 列出 opencode 可用模型并标出当前默认（不触发审批）；传 `target` 列远端模型 |
| `agent_run` | 把任务交给 opencode 子代理执行（需审批），返回回答、会话 ID 与 token；传 `target` 走远端 ssh + opencode |
| `agent_job` | 查询最近的子代理任务记录（含已中断任务） |
| `bridge_status` | 文件桥状态：是否运行、根目录、反向隧道目标、访问统计与最近访问（免审批） |
| `bridge_start` | 开放本机目录并建立到目标的 `ssh -R` 反向隧道（需审批） |
| `bridge_stop` | 停止文件桥并断开反向隧道（需审批） |

`remote_exec` 需要 `command` 与 `expected_result`；`remote_exec_batch` 需要 `steps[]`，
其中每一步都包含 `command` 与 `expected_result`。**会改变浏览器状态的工具同样需要 `expected_result`**
（`browser_open`/`navigate`/`click`/`type`/`press`/`evaluate`/`close`），只读工具可省略。
`expected_result` 只用于让人在审批页判断「这个结果是否符合预期」，**不会被程序自动校验**。

`agent_run` 的 `timeout_ms` 最小 10000（低于此值直接拒绝）：opencode 冷启动要数秒、模型响应常需 1~3 分钟，
建议 ≥ `180000`。超时结果里带 `session_id`，可带同一个 `session_id` 再调一次继续。
opencode 在 stdout 以 JSONL 报错（exit 1、stderr 为空）时，工具会把 `错误名: 消息（ref ...）` 作为失败原因返回并标记 `isError`，
不会再出现「退出码 1 但没有任何原因」的空结果。任务记录在 `agent-jobs\` 下，MCP 进程中途退出留下的 `running`
记录会在下次 `agent_job` 时按超时时间标记为 `timeout`。

传 `target`（如 `agent`）时 `agent_run` 改走远端：`ssh <target> "cd <cwd> && exec opencode run --format json ..."`。
模型是**那台机器上** opencode 的模型（先用 `agent_models` 传 `target` 查），远端 opencode v2.5 没有本机 1.x 的 `--dir`，
所以工作目录靠 `cd` 切。远端 agent 要读写本机文件时先 `bridge_start`（见「远程文件桥」）。

目标默认按 PowerShell 执行。在 `~/.ssh/config` 的 Host 块里加一行 `# amc-shell: posix`（或调用时传 `shell: "posix"`），
该目标的 `remote_exec` / `remote_read` / `remote_write` 就按 POSIX/bash 处理（`cat --`、`cd --`），
`elevated` 在 POSIX 目标上直接拒绝。`remote_targets` 的第三列会标出 `posix`。

审批页支持：

- 允许 / 拒绝（可填原因）/ 再等一会儿（默认 30 秒，最多 3 次，可配置）；
- 超时自动拒绝或自动允许（默认拒绝）；
- 历史记录（含输出，按 `history.maxItems` 裁剪，可关闭输出保存）。

浏览器审批卡片显示「动作 / 目标页 / 定位或 URL / 预期结果」，`kind` 为 `browser`，
`target` 固定写「本机浏览器」，与远程主机的 `exec` 条目在同一列表里。

## 拆分 MCP 服务（--profile）

同一条 daemon、同一个审批台，但工具可以按组拆成多个 MCP 条目，按 agent 需要启停：

| profile | 条目建议名 | 工具 |
| --- | --- | --- |
| `remote` | `amc-remote` | `ping` + `remote_*`（执行、上传下载、读写） |
| `browser` | `amc-browser` | `browser_*`（12 个） |
| `agent` | `amc-agent` | `agent_models` / `agent_run` / `agent_job` |
| `bridge` | `amc-bridge` | `bridge_status` / `bridge_start` / `bridge_stop` |
| `all`（默认） | — | 全部 23 个，不传 `--profile` 时行为与以前一致 |

注册示例（Claude / Trae / Qoder 这类 `mcpServers` 结构）：

```json
"amc-browser": {
  "command": "amc-remotelink",
  "args": ["--profile", "browser"],
  "env": { "AMC_REMOTELINK_AGENT": "trae" }
}
```

- 每个条目是一个独立 MCP 进程，只注册本组工具；调用别的组会返回 `当前 MCP 服务不提供 X`。
- 免注册即可关掉不用的能力：直接删掉对应条目，或在 agent 的 MCP 面板里禁用。
- 审批台、历史、设置、浏览器与文件桥状态仍由**同一个 daemon** 管理；多开几个 profile 也不会出现第二个审批台。
- 不传 `--profile` / 传 `all` 仍是全量工具，老配置不用改。
- `--profile` 只影响 MCP 进程，`--daemon` 忽略它（一个 daemon 服务所有 profile）。

## 浏览器控制

浏览器动作由 **daemon** 执行（不是 MCP 进程）：MCP 随会话起灭，daemon 常驻，所以 CDP 连接只建一次。

两种连接模式（`browser.mode`）：

| 模式 | 怎么连 | 浏览器会不会弹「允许外部应用完全控制此浏览器」 |
| --- | --- | --- |
| `managed`（默认） | daemon 用独立 profile 自己拉起一个 Edge/Chrome 实例 | **不弹**，全程零人工点击 |
| `attach` | 接管你日常在用的那个浏览器 | 会弹，但 **daemon 替你把「允许」按下**（`autoAcceptConsent`，仅 Windows），人不用伸手 |

为什么要做托管模式：`attach` 每次新建 CDP 连接都要过一次浏览器自己的授权闸门（daemon 重启、空闲 30 分钟自退、
换构建后都会重来一遍），等于把审批之外又加了一道。托管实例把调试端口写在独立 profile 里，连接时压根不问浏览器——
实测从冷启动到写出 `DevToolsActivePort` 约 420ms，WS 握手约 30ms；
Edge 进程在 daemon 退出后继续存活，下一次 daemon 起来直接复用同一个实例，照样免弹窗。
**唯一代价**：托管实例是独立 profile，不共享日常浏览器的登录态，需要在那个窗口里一次性登录
（登录态会留在 profile 目录里，之后一直在）。想沿用日常浏览器登录态就切 `attach`——授权气泡由 daemon 代点，
也不需要人在浏览器里点任何东西。

### attach 的授权代点（`browser.autoAcceptConsent`）

Chrome/Edge 144+ 的确认气泡是浏览器自己的 Views 控件，**不在页面里，CDP 点不到**；但它对 Windows
UI Automation 可见。daemon 在每次 attach 连接前起一个限时 20 秒的系统级监听，认出气泡后用
`InvokePattern` 按下「允许」。脚本落盘在数据目录里，可以自己手动跑一遍看现场（它按行输出 JSON 事件）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\AMC-RemoteLink-MCP\consent-watcher.ps1" -BudgetMs 60000
```

不会误批：只有「按钮名恰好等于 `允许`/`Allow`」+「同窗口文案命中
`远程调试|调试端口|控制此浏览器|外部应用|remote debug|DevTools`」+「按钮中心离该文案 ≤240 像素」三条同时成立才点，
差任何一条就只报现场不动手（`no-anchor` / `too-far`），摄像头、通知这类网页权限弹窗不会被顺手批准。

结论一律回到 `browser_status`：一行是「授权自动同意：开/关」，一行是「上次授权监听」——成功时长这样：
**已自动点掉｜已自动按下「允许」（命中文案：是否允许远程调试?，距离 146 像素）**；失败时那句话会写清原因
（非 Windows、脚本没跑完、气泡没出现、UI Automation 查询失败、按钮离文案太远）。
实测（Edge 156，日常浏览器）：开关打开时连接 1.2 秒成功并留下点击回执；关掉开关时同一端点 23.7 秒失败。

两个已踩过的坑，改动这块时注意：脚本必须以 **UTF-8 BOM** 落盘（Windows PowerShell 5.1 读无 BOM 的 UTF-8 会按
GBK 解码，中文正则直接烂掉），且要用 `-Command` 先把 `[Console]::OutputEncoding` 设成 UTF-8 再跑（否则回执里的
中文变成乱码）。另外 `cancel()` 故意不立刻杀监听进程——脚本按下按钮后的回执常晚到几百毫秒，留着才能补进日志。

托管实例的启动参数（写死在 `src/browser/managed.ts`，实测必须如此）：

```powershell
msedge.exe --user-data-dir=%LOCALAPPDATA%\AMC-RemoteLink-MCP\browser-profile `
  --remote-debugging-port=0 --no-first-run --no-default-browser-check `
  --disable-sync --no-service-autorun about:blank
```

`--remote-debugging-port` 必须是 `0`（动态端口）：实测固定端口虽然会 LISTENING，
但不写 `DevToolsActivePort`、也不回 WS 握手，连不上。程序按
Edge(x86) → Edge(x64) → Chrome(x64) → Chrome(x86) 探测，可用 `browser.managedExecutable` 指定绝对路径。

`attach` 模式的前提：在 Edge（或 Chrome）地址栏打开 `edge://inspect/#remote-debugging`，勾选
**Allow remote debugging for this browser instance**，调试端口信息写在浏览器自己的 profile 里
（自动探测顺序 Edge → Chrome）：

```powershell
%LOCALAPPDATA%\Microsoft\Edge\User Data\DevToolsActivePort
```

设置项（`settings.json` 的 `browser` 段，审批台「设置」页可改，改完即热生效）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关，关掉后所有 `browser_*` 直接失败，不影响远程命令 |
| `mode` | `managed` | `managed` = daemon 自拉起（免弹窗）；`attach` = 接管日常浏览器 |
| `managedExecutable` | `""` | 仅托管模式：浏览器程序绝对路径，留空自动探测 |
| `userDataDir` | `""` | 仅接管模式：留空自动探测 Edge→Chrome；多 profile 时手动指定其 `User Data` 目录 |
| `readRequiresApproval` | `false` | 置 `true` 后连只读动作（截图、读页面）也进审批队列 |
| `autoAcceptConsent` | `true` | 仅接管模式：daemon 用系统 UI Automation 代点浏览器授权气泡里的「允许」；关掉后需人工点一次 |
| `actionTimeoutSeconds` | `60` | 单条浏览器动作上限，含首连与拉起浏览器等待 |

切换 `mode` 后第一次动作会**重建 CDP 连接**（旧连接属于另一个浏览器实例），不需要重启 daemon。

安全边界：

- 只接受 `http/https/file/about` 协议，`javascript:` 等一律拒绝；
- 变更类动作全部走审批，审批卡片显示动作、目标页、选择器/URL 与预期结果；
- 截图写盘（`screenshots\shot-<时间>-p<页号>.png`），**不通过 IPC 传大图**，工具只返回路径与字节数；
- `browser_close` 必须显式给 `page_id`，不存在「关掉最后一个」这种隐式行为；
- 页面编号按**标签页首次出现的顺序**稳定分配（CDP 返回顺序会随焦点变化，不稳定的话同一个标签页两次调用编号会不同），
  但关掉中间的标签仍会让后面的编号前移；不确定就先 `browser_pages` 复核。

## 远程文件桥

把一个本机目录临时「借」给远端 agent 读写。服务器上已配好的 `agent-files` MCP 指向 `127.0.0.1:8765`，
桥把本机目录映射到那个端口，远端 opencode 就能直接读源码、写补丁。

- 组成：只绑 `127.0.0.1:8765` 的本机文件服务 + `ssh -o ExitOnForwardFailure=yes -N -R 127.0.0.1:8765:127.0.0.1:8765 <target>` 反向隧道；
- 基础 HTTP 契约：`GET /health`、`GET /list?path=`、`GET /file/<rel>`、`PUT /file/<rel>`（写入走临时文件 + rename）；
- **文件传输增强（分块 / 断点续传 / 二进制 / SHA-256）**：
  - `HEAD /file/<rel>`：返回 `Content-Length`、`Accept-Ranges: bytes`、`ETag`；
  - `GET /file/<rel>` + `Range: bytes=start-end`：`206` 流式分块下载（支持 `start-` 与 `-suffix`，越界返回 `416` + `Content-Range: bytes */size`），可边下边写盘、支持断点续传与任意二进制；带 Range 时单文件上限 4 GiB，不带 Range 的旧接口保持 16 MiB 上限；
  - `POST /upload/init`（`{path,size,sha256?,overwrite?}`）：创建或复用分块上传会话，按「目标路径 + 大小 + sha256」自动返回已接收偏移 `received`（会话元数据持久化，**桥重启后仍可续传**）；
  - `PUT /upload/<id>?offset=N`：顺序追加原始字节块，返回 `{received,size,complete}`；`offset` 不匹配返回 `409` 且 JSON 带当前 `received` 供客户端重同步；全部到达且 SHA-256 校验通过后原子替换目标文件，校验失败返回 `422`、不落盘并清理临时分片；
  - `GET /upload/<id>` 查询进度、`DELETE /upload/<id>` 中止并清理；`GET /hash?path=` 流式返回文件大小与 SHA-256（供下载/上传前后校验）；
  - 若你使用自定义的远端桥接端，可沿用同一套传输协议与 MCP 工具名（`download_local_file` / `upload_local_file` / `hash_local_file`），传输结束后经 `POST /approval/report` 回写结果；
- 桥由 **daemon** 持有：MCP 会话断开不影响隧道；有桥在跑时 daemon 不因空闲退出；
- `bridge_start` 走审批卡（动作 / 根目录 / 远端目标 / 隧道 / 风险 / 预期结果），同一根目录 + 同一目标重复调用不重复审批；
- 同时只开放**一个**根目录，换目录要先 `bridge_stop`；解析后的路径必须在根目录内（符号链接也会复核）；
- 每次访问写 daemon 日志（`文件桥访问`），`bridge_status` 保留最近 12 条与读/写/列目录计数；
- 隧道意外断开（网络抖动、远端重启）时状态变为未运行，并带 `ssh 退出码` 与 stderr 摘要，需要重新 `bridge_start`。

## 手机审批（中继网关 + Android）

除本机浏览器审批台外，仓库还包含一套可自托管的手机中继：手机 App 通过 HTTPS 中继网关访问本机 daemon 的白名单审批接口，电脑离线时请求排队，配对与吊销由设备凭据控制。

组成：

- 中继网关：`src/relay/gateway.ts`，独立入口 `dist/relay/gateway-server.js`
- 本机连接器：daemon 自动读取数据目录下的 `relay.json` 连接网关
- Android 客户端：`android/`（原生 Java，见 `android/README.md`）

启动网关（环境变量均可选）：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `AMC_RELAY_HOST` | `127.0.0.1` | 监听地址；公网部署请放在 HTTPS 反向代理之后 |
| `AMC_RELAY_PORT` | `45930` | 监听端口 |
| `AMC_RELAY_DATA` | `./data` | 状态文件与管理令牌的持久化目录 |
| `AMC_RELAY_PUBLIC_URL` | `https://relay.example.com` | 告诉手机 App 的对外网关地址，部署时务必改成自己的 HTTPS 域名 |
| `AMC_RELAY_ADMIN_TOKEN` | 空 | 管理接口令牌；留空则首次启动生成到 `data/admin.token` |

首次使用：

```bash
npm run build
AMC_RELAY_PUBLIC_URL=https://your-gateway.example.com node dist/relay/gateway-server.js
```

另开一个终端，用管理令牌创建设备，返回的 `credential`（形如 `dev_<设备id>.<密钥>`）用于本机连接器：

```bash
curl -X POST http://127.0.0.1:45930/admin/devices \
  -H "Authorization: Bearer <admin token>" \
  -H "Content-Type: application/json" \
  -d '{"name":"我的电脑"}'

amc-remotelink relay config --url https://your-gateway.example.com --credential dev_...
amc-remotelink relay pair     # 生成 5 分钟有效的一次性配对码
amc-remotelink relay status   # 查看配置、daemon 与网关连通性
```

中继配置变更需重启 daemon 后生效。在 Android App 填入网关地址与配对码即可完成配对；`relay phones` 可查看已配对手机，`relay revoke <手机ID>` 吊销，`relay disable` 停用本机连接器。

## 限制

- 声音 / 桌面通知 / 标题闪烁只在审批台页面**打开时**生效；页面关闭后不会提醒。
- 不会把窗口强制置顶或抢占焦点；「聚焦审批台」只是尽力调用 `window.focus()`，失败时静默。
- `remote_exec_batch` 的审批记录只保存整批汇总，每步 `exitCode` 明细只出现在该次工具返回里。
- 历史被裁剪（`history.maxItems`）后，旧条目详情不可用；`history.dropOutput=true` 时不保存输出。
- 自定义音频只存在**当前浏览器**的 IndexedDB，不跨浏览器或设备同步。
- 单条审批请求（命令 / 文件内容 / 批量步骤）约 1 MiB 上限；超过时工具直接报错，不会让 IPC 会话失效。
- daemon 无法启动时，MCP server 会在启动阶段失败（工具调用收到连接错误），不会执行任何命令。
- 浏览器控制只支持**单个**调试实例：`DevToolsActivePort` 指向哪个 profile 就控哪个，多浏览器同时开不区分。
- 托管模式下，接管模式的 `browser.userDataDir` 不参与；两个模式各自读自己的 `DevToolsActivePort`，
  同时存在时以 `browser.mode` 为准。
- 托管实例被手动关掉窗口（或进程被结束）后，下一次动作会重新拉起一个新的，登录态仍在
  `browser-profile` 目录里；`browser_status` 里的「托管进程」行会显示当前是谁在跑。
- 接管模式下浏览器调试端口没开（或浏览器没在跑）时，`browser_*` 报「未找到 DevToolsActivePort」并给出开启步骤；远程命令不受影响。
- daemon 退出（空闲 30 分钟）后 CDP 连接随之断开：**托管模式**下一次动作直接复用还在跑的实例（免弹窗）；
  **接管模式**会重新弹一次浏览器授权确认，由 daemon 代点「允许」，人不用管（代点失败时才需要补一次）。
- 授权代点只在 **Windows** 上有效（靠系统 UI Automation）；其他平台的接管模式仍需人工按一次「允许」，
  `browser_status` 会写明「当前系统不是 Windows，无法代为点击授权气泡」。
- 无论哪种模式，MCP 进程与 daemon 之间的 IPC 是长连接：daemon 被停掉或重启后，**已经在跑的** MCP 会话
  会在下一次工具调用时自动重新拉起/连接 daemon（日志里是 `IPC 连接已断开` 紧跟 `IPC 已连接 mode:reconnect`），
  不需要重启该 agent 的 MCP 连接。请求执行中途断线仍会直接报错，重试一次即可。
- `browser_screenshot` 不落 IPC，图片写进数据目录 `screenshots\` 并在结果里给绝对路径；默认只截可视区，整页要显式传 `full_page`。
- 走审批的浏览器动作会把结果（`browser_snapshot` 正文、`browser_evaluate` 返回值等）写进历史，受输出上限裁剪；页面里若含敏感文本会一并留下。默认免审批的只读动作不进历史。
- 文件桥只绑 loopback 并通过 SSH 隧道暴露，但**目标机上的任何进程**都能访问 `127.0.0.1:8765`，用完记得 `bridge_stop`。
- 回程带宽有限（实测服务器 → 本机约 220 KB/s），大文件（如视频）传输耗时按带宽换算；旧的整文件读取/写入接口单文件上限 16 MiB，超过直接 413，大文件请使用带 Range 的下载或 `/upload/*` 分块上传（默认单文件上限 4 GiB、单块上限 64 MiB）。

## 审批台搜索

审批台顶部提供搜索框，用于快速在「待审批」与「历史」中检索条目（前端即时过滤 + 服务端全文搜索）：

- 可搜字段：标题、条目 ID、Agent、目标、来源、审批状态（含中文标签）、审批明细（命令 / 路径 / 内容预览 / 预期结果）、**执行输出与错误信息**、AI 审核结论。
- 语法：空格分隔多个关键词按 AND 匹配；`"带空格的短语"` 精确匹配；`-关键词` 排除。大小写不敏感，最多 12 个词、查询长度上限 200 字符。
- 命中词会高亮显示；当命中不在标题（例如只在命令或执行输出里）时，条目下方显示一行命中上下文。
- 搜索时两个分组的计数变为 `匹配数 / 总数`，并在顶部显示总匹配数；清空后恢复原样。
- 快捷键：`/` 或 `Ctrl+K`（macOS `⌘K`）聚焦搜索框，`Esc` 清空或退出；搜索框右侧有清空按钮。

### 详情内查找与定位

浏览器自带的 `Ctrl+F` 对长输出不高亮、也难定位，所以审批详情自带查找条：

- 从顶部搜索结果点进条目时，自动把关键词带入详情查找条，高亮标题、审批明细、执行输出与错误，并滚到第一处命中。
- 选中条目后按 `Ctrl+F`（macOS `⌘F`）或点开详情查找条，输入关键词实时高亮，显示 `第 N / 总数` 命中计数；
  `Enter` / `↓` 下一处、`Shift+Enter` / `↑` 上一处，自动滚动并把当前命中高亮；`Esc` 关闭。
- 当前命中以实心高亮标出，其余命中以浅色标出，便于在大段输出里快速跳转。

### agent 条目与文件桥的发起方显示

- `agent_run` 的审批标题直接写明「本机 / 远端 <目标> opencode · <模型>」，详情顶部还展示「执行位置 / 模型 / 子代理角色」标签，
  一眼可辨是本机还是某台远端服务器、用的是哪个模型；列表里 agent 条目也带一行位置与模型摘要（兼容旧历史条目的字段名）。
- 文件桥（`bridge_start` / `bridge_stop`）与浏览器等审批条目的发起方使用当前进程的 `AMC_REMOTELINK_AGENT`（缺省取父进程名）。
- 每条审批还带结构化 `context`（`location` / `host` / `agent` / `model` / `subagentModel`），在审批台列表与详情顶部以「位置 / 主机 / Agent / 模型」标签展示，
  并可被顶部搜索命中：
  - 本机 MCP 的审批默认标 `location=本机`、本机主机名与 `AMC_REMOTELINK_AGENT`；`agent_run` 另带 `subagentModel`（opencode 子代理模型）。
  - 外部桥接端提交的请求可通过 `context` 上报 `location` / `host` / `agent` / `model`，在「来源」行补上主机与模型；旧历史条目会从「来源」行文本回退解析。

`/api/state` 下发的列表摘要不含 `execution.output`（避免实时推送撑爆体积），因此搜索框在有关键词时会额外请求
`GET /api/search?q=...`（需与审批台相同的登录态），由 daemon 扫描内存中的完整条目（含输出）返回 `{ ids, snippets }`，
前端把它与本地过滤结果合并。若该请求失败，自动降级为仅按列表摘要过滤；`history.dropOutput=true` 时输出已被清理，
自然搜不到输出内容。

> 升级后如审批台没有出现搜索框或搜索报错，请停止并重启 daemon（`npm run build` 后重启），旧 daemon 不提供 `/api/search` 与 `/search.js`。

## 设置与提醒

审批页右上角进入「设置」：

- 声音：开关、音色（内置或上传自定义音频）、音量、重复次数/间隔、循环播放；
- 桌面通知、标题闪烁、尽力聚焦窗口、在新标签打开审批台；
- 审批等待超时与超时行为、预警秒数；
- agent 等待时间（最小 60 秒）、延长步长/次数；
- 命令超时、输出上限、批量失败后是否继续；
- 浏览器：总开关、连接模式（托管 / 接管）、接管授权气泡是否由 daemon 代点、托管浏览器程序、接管模式的 `User Data` 目录、只读动作是否也要审批、单条动作超时；
- 主题、历史条数、端口、开机自启；
- 预设：保存当前策略、应用、设为默认、删除；
- 重新生成访问 key、停止 daemon。

自定义音频保存在**当前浏览器**的 IndexedDB 中（`settings.json` 只记 `{id,name}`），
换浏览器或清理站点数据后需要重新上传；取不到时自动回退内置音并提示。

## 安全模型

- HTTP 与 IPC 只监听 `127.0.0.1`，不做端口转发。
- 长期 key 只存在于 `%LOCALAPPDATA%\AMC-RemoteLink-MCP\settings.json`，**永不放进 URL**。
- 首次登录使用一次性 ticket（`first-run.ticket` / `ticket` 命令），换取 `HttpOnly; SameSite=Strict` cookie。
- 校验 `Origin` / `Host`，拒绝跨站请求；SSE 另需一次性 token。
- 所有响应带 `X-Frame-Options: DENY` 与 `CSP frame-ancestors 'none'`，防止同站页面通过 iframe 点击劫持审批按钮；另带 `nosniff` 与 `Referrer-Policy: no-referrer`。
- 重新生成 key 时立即断开所有 SSE 连接，并轮换 `first-run.ticket`。
- 审批超时、agent 离开、daemon 异常均按拒绝处理（fail-closed）。
  **例外**：`timeout.timeoutAction` 设为 `auto-allow` 时，无人应答的审批会放行（工具结果里状态是
  `timeout_auto_allow`）。配上很短的 `timeout.timeoutSeconds`，审批就退化成「N 秒否决窗口」——
  需要真正人工把关时请改回 `auto-deny` 或把超时拉长。
- `first-run.ticket` 的安全性依赖 `%LOCALAPPDATA%` 目录权限（默认仅当前用户可读）。
- 提权执行同样受「命令超时」约束：超时会结束并删除临时计划任务，返回退出码 124。
- 浏览器动作只走 CDP 的 `http/https/file/about` 协议白名单，`javascript:` / `data:` 导航直接拒绝。
- 会改变页面状态的动作（开页、跳转、点击、输入、按键、执行 JS、关标签）必须人工审批；只读动作可用 `browser.readRequiresApproval` 一并纳入审批。
- `browser_evaluate` 等于把页面完全交出去（能读登录态、能发请求），审批时请把它当 `remote_exec` 一样对待。
- CDP 端点只从本机 `DevToolsActivePort` 解析，固定连 `127.0.0.1`；不读取、也不接受外部传入的调试地址。
- 截图写盘不落 IPC，`IPC` 帧仍受 1 MiB 限制，避免大图把会话撑爆。

## 数据目录

`%LOCALAPPDATA%\AMC-RemoteLink-MCP\`：

| 文件 / 目录 | 内容 |
| --- | --- |
| `settings.json` | 设置、访问 key、预设 |
| `history.json` | 审批历史 |
| `daemon.lock` | daemon 选主锁（含 pid/端口） |
| `ipc.token` | MCP ↔ daemon 的 IPC token |
| `first-run.ticket` | 首次登录用的一次性 ticket（登录后失效） |
| `logs\` | 每日滚动日志：`mcp-` / `daemon-` / `cli-<YYYYMMDD>.log`，默认每个角色保留 20 份，`log.level` 可在设置页热改 |
| `screenshots\` | `browser_screenshot` 的图片（`shot-<时间戳>-p<页号>.<格式>`），**不自动清理** |
| `browser-profile\` | 托管模式浏览器实例的 profile（登录态、Cookie、缓存都在这里），可整个删掉重来 |

daemon 是 `settings.json` / `history.json` 的唯一写者，写盘使用临时文件 + `rename` 原子替换。

端口默认 `45917`（HTTP），IPC 固定为 `45918`（HTTP 端口 + 1）；HTTP 端口可在设置页修改（需重启 daemon），
IPC 端口不可单独配置。

### 故障排查

- **`daemon 选主失败` / 页面打不开**：确认没有残留 `daemon.lock` 指向已退出的进程；直接删除该文件后重启。
- **端口被占用**：`Get-NetTCPConnection -LocalPort 45917` 找到占用进程；或在设置页改端口。
- **MCP 工具一直等待**：打开审批台处理待审批条目；agent 最多等待 `agent.agentWaitSeconds` 秒。
- **要复盘失败原因**：`amc-remotelink logs --lines 200`；审批提交/超时、执行开始/完成/失败、子代理启动/结束（含 opencode 的 `ref` 与退出码）、IPC 连接与重连都有记录，daemon 侧用 `--role daemon` 单独看。
- **提醒没声音**：浏览器要求页面已打开且有过交互；首次播放可能被自动播放策略拦截，点一下页面即可。
- **桌面通知不弹**：在浏览器站点设置里允许 `127.0.0.1` 的通知权限。
- **接管（attach）模式动作长时间卡住**：先看 `browser_status` 的「上次授权监听」——正常情况下气泡由 daemon 代点，
  人不该动手。显示「未点掉」时那句话就是原因（开关关了 / 非 Windows / 气泡没出现 / `no-anchor` / `too-far` /
  脚本没跑完），确认过确实点不到才人工补按一次，别反复重连。连上之后 daemon 复用同一条 CDP 连接，不再重复弹；
  **托管（managed）模式根本不会有这个框**，卡在托管模式请先看下面几条。
- **托管窗口被人关掉 / 自己崩了**：下一条 `browser_*` 会自动重新拉起并换一个新的调试端口（`browser_status` 的「调试入口」会变），
  代价是当时开着的标签页和没提交的表单都没了——profile 里的登录态还在，但会话级 cookie 可能丢。
- **托管模式想换浏览器程序**：设置里的 `browser.managedExecutable` 填 `msedge.exe` / `chrome.exe` 的完整路径；留空按 Edge(x86) → Edge(x64) → Chrome(x64) → Chrome(x86) 探测。
- **托管模式的登录态是空的**：那是设计如此（独立 profile），在那个窗口里登录一次即可长期保留；想复用日常浏览器登录态就切 `attach`，授权气泡由 daemon 代点，不需要人动手。
- **`browser_*` 报读不到 `DevToolsActivePort`**：这是 attach 模式的提示，说明没在 `edge://inspect/#remote-debugging` 勾选
  **Allow remote debugging for this browser instance**（勾选后 `User Data` 目录里才会出现该文件）；改用托管模式则完全不需要这一步。
- **有多个 profile / 同时装 Edge 和 Chrome**：attach 模式自动顺序是 Edge → Chrome，控错了就在设置里把 `browser.userDataDir` 指到目标 `User Data` 目录；托管模式只用自己的 `browser-profile`，不会碰日常 profile。
- **attach 模式 daemon 重启后又要授权**：连接随 daemon 退出而断开，浏览器会重新弹一次气泡，这是浏览器侧的按连接授权、
  不是本项目的开关；`autoAcceptConsent=true` 时由 daemon 自己按掉，人工不需要管。想彻底不见气泡就切托管模式。
- **授权气泡一闪而过、`browser_status` 说「未点掉」**：手动跑一遍 `%LOCALAPPDATA%\AMC-RemoteLink-MCP\consent-watcher.ps1`
  （`-BudgetMs 60000`，见上面「attach 的授权代点」）复现现场，确认是文案没匹配上还是按钮离文案太远；浏览器换语言/主题后可能要补匹配词条。
- **浏览器动作结论看着不对（读到空白页、地址没换）**：先调 `browser_status`，末尾「最近浏览器日志」会列出最近动作日志；
  更早的记录用 `amc-remotelink logs --role daemon` 查，常见的是「默认标签页 xxx 已经不在了（可能被关掉或浏览器重启），改用 [1]」。
- **`browser_*` 全部提示未启用**：`browser.enabled=false`，或 daemon 是旧构建（旧 daemon 不认 `browserCall`）；`npm run build` 后停止 daemon 重启。

## 项目结构

```text
src/
  index.ts              MCP server / daemon 入口
  cli.ts                CLI（open / ticket / logs / relay）
  daemon/               HTTP+SSE、IPC、审批队列、AI 审核、生命周期
  mcp/                  MCP 工具注册、profile 拆分、daemon 客户端
  remote/               SSH 执行、文件读写、提权
  browser/              CDP 浏览器控制、托管实例、授权代点
  bridge/               文件桥 HTTP 服务与反向隧道管理
  relay/                手机中继网关、协议与本机连接器
  settings/             设置模型、校验与持久化
  model/                审批条目与来源元数据
web/                    审批台与设置页静态资源（零构建）
android/                原生 Android 审批客户端
scripts/                e2e 与调试脚本
test/                   node:test 测试（经 tsx 运行）
```

## 开发

```powershell
npm run typecheck
npm test
npm run build
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/e2e.ps1
```

`scripts/e2e.ps1` 使用隔离的 `LOCALAPPDATA`、临时用户目录（含测试用 `~/.ssh/config`）与随机高位端口，覆盖：构建、daemon 启动、ticket 换 cookie 与一次性失效、
无 key 401、无 CORS 通配头、MCP `remote_targets`、daemon 无法启动时 `remote_exec` fail-closed。脚本不需要真实 SSH 目标。

浏览器部分在 `test/browser.test.ts`（34 个用例，用 `FakeCdp` 顶替 WebSocket，不碰真浏览器），覆盖：
`DevToolsActivePort` 解析、缺文件时的授权提示、Edge→Chrome 探测顺序、出站信封只含
`id/method/params/sessionId`、握手阶段就断开不踩 TDZ、断开后清理 pending 并重连、参数与协议白名单校验、
只读动作不进审批队列 / 变更动作必须审批、审批行摊平、`browser_pages` 忽略 devtools 内部页并标默认页、
点击命中与未命中的结论、快照渲染、截图落盘不走 IPC、导航历史后退、开关标签的默认页清理、
`parseKey` 的命名键/单字符/组合键与修饰位、`browser_press` 把 `modifiers` 送进 CDP 且 Ctrl 组合不带 `text`、
`evaluate` 抛错的包装、gate 的 running→succeeded/failed 记账与输出预算、缺 `expected_result` 的入参拒绝、
以及 `browserCall` 的 IPC 往返。

托管模式在 `test/managed.test.ts`（10 个用例，注入假的 `spawn`/时钟，不真的拉浏览器），覆盖：启动参数逐条对齐
（含 `--remote-debugging-port=0` 与独立 profile）、`DevToolsActivePort` 陈旧时重新拉起、实例还活着就不新起进程、
并发 `ensure()` 只拉起一次、子进程秒退时给出「profile 被占用」的可读错误、等不到端口文件的超时文案、
`browser.managedExecutable` 缺失/非法的拒绝、Windows 下的探测顺序、`portReachable` 判定。
`test/browser.test.ts` 里另有一组托管断言：调试入口只来自托管实例（不读日常浏览器目录）、`CdpClient` 会等待异步
`resolveEndpoint`、attach ↔ managed 切换会重建连接、`browser_open` 会先轮询页面自己的 `location.href` 再报结论、
标签页编号按首次出现顺序稳定分配、导航读回只看发起导航的那个 target、读回地址与目标不一致时在结论里明说、
默认标签页消失会进日志并由 `browser_status` 的「最近浏览器日志」吐出。

授权代点在 `test/consent.test.ts`（24 个用例，注入假的 PowerShell 子进程，不真的按按钮），覆盖：非 Windows 不尝试、
命中气泡按下「允许」后立即结束监听、看到气泡但没点到要人补一次、预算内没发现气泡的提示、UI Automation 查询失败如实上报、
JSON 被拆成多个 chunk 也能拼回、已有结论不被人工关闭覆盖、预算夹在 1~60 秒、脚本落盘带 UTF-8 BOM 且缺 BOM 要重写、
`-Command` 先强制 `[Console]::OutputEncoding` 为 UTF-8、GBK 回执解码不乱码、`too-far`/`no-anchor` 不点、
成功结论带像素距离、`cancel()` 不杀进程以便迟到回执补记并升级状态、无换行符的最后一行也解析、无法解析的行留日志，
以及按钮/文案两条匹配规则对 Edge 156 真气泡与网页权限弹窗的正反例。

## 依赖与协议

- [`@modelcontextprotocol/sdk`](https://github.com/modelcontextprotocol/typescript-sdk)（MIT）
- 传递依赖 `zod`（MIT）

本项目以 MIT 协议发布，见 `LICENSE`。
