# Codex WSL Proxy

在 Windows 或 WSL 中运行本地代理，让 Codex 使用 Azure OpenAI 或 GitHub Copilot。Copilot 直连支持 GPT、Claude 和 Gemini；WSL 部署还可通过 Usage Dashboard 查看用量。

| 用途 | 默认地址 |
| --- | --- |
| Codex API Base URL | `http://127.0.0.1:17777/openai/v1` |
| Usage Dashboard | [http://localhost:17779](http://localhost:17779) |

## Windows 安装与自启动

安装 Windows 版 Node.js 22 或更新版本（推荐 24）。在项目目录下，用日常使用 Codex 的 Windows 用户打开 PowerShell 执行，无需以管理员身份运行：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-windows-startup.ps1
```

脚本默认使用 **Copilot 直连**：安装依赖，首次使用时提示 GitHub 授权，注册 `CodexProxy` 计划任务，并立即在后台启动。以后登录该 Windows 用户时自动启动，退出登录后停止；不依赖 WSL，也不会在尚未登录时运行。代理进程退出后等待 3 秒自动重启；手动停止或卸载任务时同时停止代理。企业账户安装时按实际类型追加 `-AccountType business` 或 `-AccountType enterprise`。

Azure 用户先在 Windows 中执行 `az login`，然后安装：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-windows-startup.ps1 -Provider azure -AzureEndpoint https://YOUR_RESOURCE.openai.azure.com/openai/v1
```

配置保存在 `%LOCALAPPDATA%\codexproxy\CodexProxy\config.json`；可编辑其中的 `Environment` 设置上游、端口、超时等。重新运行安装脚本会保留这些设置，显式传入的参数会覆盖对应设置。项目移动或 Node 路径变化后，也应重新运行安装脚本。保留项目所在目录；若放在映射盘上，登录时该盘必须已连接。已有代理占用端口时先停止它，或安装时传入 `-Port 17778`，并同步修改 Codex 的 `base_url`。

```powershell
# 状态、上游连通性与日志（日志每次启动覆盖）
Get-ScheduledTask -TaskName CodexProxy
curl.exe --fail-with-body http://127.0.0.1:17777/readyz
Get-Content "$env:LOCALAPPDATA\codexproxy\CodexProxy\stdout.log" -Tail 30
Get-Content "$env:LOCALAPPDATA\codexproxy\CodexProxy\stderr.log" -Tail 30

# 修改配置后重启，或手动停止 / 启动
Stop-ScheduledTask -TaskName CodexProxy
Start-ScheduledTask -TaskName CodexProxy

# 卸载自启动并停止代理，保留配置、日志和登录凭据
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-windows-startup.ps1 -Uninstall
```

## WSL 安装代理

需要启用 systemd 的 WSL 和 Node.js 24。以下命令在 WSL 中执行，登录命令使用项目所属的普通用户运行。

```bash
git clone https://github.com/vicancy/codexproxy.git ~/codexproxy
cd ~/codexproxy
npm ci
```

首次安装时创建配置文件；已有 `/etc/default/codexproxy` 时跳过这一步，直接编辑现有文件：

```bash
sudo install -m 600 deploy/codexproxy.env.example /etc/default/codexproxy
```

选择下面一种上游，完成配置后再启动代理。

### GitHub Copilot（GPT / Claude / Gemini）

需要有对应模型权限的 Copilot 账户。执行并按提示登录：

```bash
npm run copilot:login
sudoedit /etc/default/codexproxy
```

修改以下配置：

```ini
UPSTREAM_PROVIDER=github-copilot
COPILOT_TRANSPORT=direct
COPILOT_ACCOUNT_TYPE=individual
```

企业账户按实际类型将 `COPILOT_ACCOUNT_TYPE` 改为 `business` 或 `enterprise`。Copilot 接入使用非官方接口，模型权限和用量限制以账户为准。

直连模式转发 GPT / Claude / Gemini 请求时，默认保留历史用户附图和工具截图，避免在新轮次改写已有的提示词前缀，影响模型缓存复用。若图片累积导致请求过大，可设置 `COPILOT_OMIT_PREVIOUS_TURN_IMAGES=true` 并重启代理，恢复用文字占位替换旧轮次图片的行为。当前轮次和无法确定轮次边界的图片仍会保留，本地聊天记录不变。

为减少重复上传，直连模式会对保留的内嵌 PNG（含用户附图和工具截图）按原分辨率压缩：不透明图比较 JPEG（质量 90）和 WebP（质量 85），有透明像素的图只尝试保留透明度的 WebP。按完整 data URL 长度选取更小的结果，不改磁盘原图。两种转换均有损，使用固定参数并在内存中缓存结果；增量和全量请求使用同一策略。动画、没有可用的更小编码时保留原图。不会下载外部图片。

代理默认不限制请求体大小，转发后的大小限制由上游决定。如需限制本地接收的原始请求，可显式设置 `STICKY_HIGH_MAX_BODY_BYTES`（正整数，单位为字节，适用于直连或启用 Sticky High 的推理请求）。超过该值时代理直接返回 HTTP 413。只有 Copilot 上游对 Responses 推理请求返回 413 时，代理才将其转换为 HTTP 400 和 `error.code: context_length_exceeded`。

### Azure OpenAI

需要安装 Azure CLI，且登录账户具有目标资源的推理权限：

```bash
az login
sudoedit /etc/default/codexproxy
```

填入自己的 Azure OpenAI 资源地址：

```ini
UPSTREAM_PROVIDER=azure
UPSTREAM_AOAI_BASE_URL=https://YOUR_RESOURCE.openai.azure.com/openai/v1
```

可选：按模型选择不同的 Azure 资源。编辑 `/etc/codexproxy/model-routes.json`（可用 `MODEL_ROUTES_FILE` 指定其他路径），格式见 [路由示例](deploy/model-routes.example.json)。`baseUrl` 可以是资源根地址或带 `/openai/v1` 的地址。只配置你信任且有权访问的 Azure 资源。

- 按 JSON 请求的 `model` 匹配，不区分大小写。未匹配、无法解析或没有请求体时仍用默认资源。Copilot 不使用此路由表。
- 仅在有路由规则时才为匹配模型缓冲 JSON 请求，压缩请求解码后仅用于匹配。文件缺失或 `routes` 为空表示无覆盖。
- 文件修改后自动重载。启动时配置无效会报错退出；运行中修改无效会记录错误并沿用上一次有效配置。查看 `request.completed` 的 `upstream` 可确认实际目标。

### 启动服务

```bash
sudo bash scripts/install-systemd-service.sh
curl --fail-with-body -sS http://127.0.0.1:17777/readyz
```

服务会立即启动并随 WSL 启动。以后修改 `/etc/default/codexproxy` 后，执行 `sudo systemctl restart codexproxy.service` 生效；重启会中断进行中的请求。

### 从 Windows 更新已运行的 WSL 代理

在 Windows 项目目录中双击 `scripts\apply-wsl.cmd`，或在 PowerShell 中执行：

```powershell
npm run apply:wsl -- --dry-run   # 预览差异并测试，不安装、不重启
npm run apply:wsl               # 备份、应用、重启并检查 /healthz
```

默认 WSL 发行版中需已运行 `codexproxy.service`，WSL 默认用户需为服务用户，重启时可能提示输入 sudo 密码。自定义端口可加 `-- --port=17778`。重启前请等当前请求结束。

脚本只更新 Windows 工作区的 `src/*.js`（含未提交和新增文件），不删除 WSL 文件，不改 Dashboard、配置、依赖或 Git 历史。无变化时不重启；依赖锁文件不一致或检测到 WSL 独立修改时停止。重启或健康检查失败会尝试恢复旧版，备份默认保存在 WSL 的 `~/.local/state/codexproxy/apply/`。

## 连接 Codex

编辑 **运行 Codex 的系统**中的 `~/.codex/config.toml`：Windows 桌面端通常为 `%USERPROFILE%\.codex\config.toml`，WSL CLI 为 WSL 用户目录下的配置。

将 `model_provider` 放在文件顶部、所有 `[表名]` 之前，再添加 provider 配置；已有同名配置时直接修改：

```toml
model_provider = "codexproxy"

[model_providers.codexproxy]
name = "Codex Proxy"
base_url = "http://127.0.0.1:17777/openai/v1"
wire_api = "responses"
requires_openai_auth = false
```

重新加载 Codex 并选择账户可用的模型。Azure 模式下，模型名使用对应的部署名称。切换 Azure / Copilot 后新建会话。

### WebSocket 增量传输（可选，Copilot 直连 GPT）

更新依赖并重启代理后，在 Codex **当前使用的** `[model_providers.<名称>]` 表中添加以下配置，重新打开客户端并新建会话。删除该行或改为 `false` 可恢复 HTTP。

```toml
supports_websockets = true
```

同一条连接上，Codex 可用 `previous_response_id` 只发送新增输入。首条请求、连接重建或历史改变时仍可能发送完整上下文。代理在本地应答空预热，不保存历史，不自动重放已发往上游的推理请求。Claude、Gemini、Azure、Copilot bridge 和启用 `COPILOT_OMIT_PREVIOUS_TURN_IMAGES=true` 的配置继续使用 HTTP；不支持的升级返回 426，让 Codex 回退。图片生成和编辑接口不变。

检查 `request.completed` 的 `transport: "websocket"`、`websocket.mode`（`full` 或 `delta`）和 `request.forwarded_body_bytes`。用 `websocket.connection_id` 关联两端关闭后记录的 `websocket.closed`：

- `trigger` 是代理最先观察到的关闭、错误、超时或本地拒绝事件，不一定是根因。`client` 和 `upstream` 各自记录关闭码和原因分类，不记录原始原因文本。
- `duration_ms`、`requests_sent`、`active_request_id` 为首次触发时的连接时长、上游请求数和进行中的请求 ID；`last_send_ago_ms` / `last_receive_ago_ms` 表示距上次向上游发起发送 / 收到上游消息的毫秒数，尚未收发时对应值为 `null`。

运行 `npm run copilot:verify:ws` 可通过独立的本地代理验证图片、工具续接和重连；使用合成图片，默认模型为 `gpt-6.3-astra`，可用 `COPILOT_VERIFY_MODEL` 指定支持 WebSocket 的 GPT 模型。该检查会消耗真实推理额度。

## 从 Copilot 获取模型列表

先完成上面的 **Copilot 直连**和 **连接 Codex**配置。模型列表、名称、思考等级和上下文上限从当前 Copilot 账户动态获取；Claude 和 Gemini 使用同一个 API 地址，无需另起服务。

1. 使用当前 Codex 桌面客户端附带的 `codex` 可执行文件导出目录，供 proxy 保留 Codex 所需的格式和模型指令：

   ```bash
   codex debug models > current-models.json
   ```

   如果提示不支持 `debug models`，请使用当前桌面客户端附带的可执行文件，而不是旧版独立 CLI。

2. 将导出的目录放到运行 proxy 的系统上，设置环境变量 `CODEX_MODEL_CATALOG_FILE` 为文件的绝对路径，然后重启 proxy。WSL 服务在 `/etc/default/codexproxy` 中设置，例如：

   ```ini
   CODEX_MODEL_CATALOG_FILE=/home/your-user/.local/share/codexproxy/codex-models.json
   ```

   每次请求 `http://127.0.0.1:17777/codex/models` 时，proxy 都会查询 Copilot `/models` 并转换为 Codex 目录。本地文件仅提供客户端格式和已有模型的指令，不决定模型名单。原有 `/openai/v1/models` 继续返回完整上游列表；上游查询失败会明确报错，不回退到静态名单。

3. 删除 Codex `config.toml` 顶部已有的 `model_catalog_json`，在当前 provider 配置表中添加：

   ```toml
   [model_providers.codexproxy]
   # 保留已有的 name、base_url、wire_api 等配置，不要重复创建同名表。
   model_catalog_url = "http://127.0.0.1:17777/codex/models"
   ```

   如果 provider 使用其他名称，将配置加到对应表中。本地 `model_catalog_json` 会阻止远程目录加载，必须移除。使用支持 `model_catalog_url` 的 Codex 版本。

4. 完全退出并重新打开 Codex，选择账户可用的模型。后续 Copilot 增删模型会在客户端下次获取目录时同步，无需修改代码或重启 proxy。

目录只显示账户已启用、支持流式工具调用且代理能处理的模型：Responses 模型，以及直连模式下支持 adaptive thinking 的 Claude Messages 模型和支持 Chat Completions 的 Gemini 模型。仅支持 Interactions 的模型尚不显示。思考等级以 Copilot 返回值为准。更新 Codex 后可重新导出格式模板。支持范围见 [Claude 使用说明](docs/claude.md) 和 [Gemini 使用说明](docs/gemini.md)。

## Copilot 原生生图和编辑

Copilot 直连支持 Codex 图片扩展的 `POST /openai/v1/images/generations` 和 `POST /openai/v1/images/edits`（非流式 JSON）。编辑使用 `images: [{ "image_url": "data:image/png;base64,..." }]`，不对源图或蒙版做聊天历史裁剪或 JPEG 压缩。返回的 `data[].b64_json` 由 Codex 展示和保存。

Codex 固定发送的 `gpt-image-2` 默认映射到 `gpt-image-2.5-flare`，可在代理环境中设置 `COPILOT_IMAGE_MODEL` 后重启覆盖。显式指定的其他模型原样转发。请从 `/openai/v1/models` 确认账户的图片模型和对应接口；图片模型不出现在聊天模型列表中。图片请求默认等候响应头 300 秒；显式设置的 `UPSTREAM_HEADERS_TIMEOUT_MS` 优先。调用受 Copilot 权限、配额与计费规则约束。

**启用原生工具（Codex 0.177.4）：** 以有生图权限的 ChatGPT 账户登录 Codex，选择支持图片输入的模型，在当前 `[model_providers.<名称>]` 表中将 `requires_openai_auth` 改为 `true`，保持 `features.image_generation` 开启（默认），然后重新打开 Codex 并新建会话。仅设置模型目录中的图片输入能力不能启用 `image_gen.imagegen`。

**授权范围：** 未单独配置 Provider 凭据时，开启上述选项会让 Codex 向 `base_url` 和 `model_catalog_url` 发送 ChatGPT 认证信息。仅对受信任的本机直连代理启用。直连模式独立构造 Copilot 请求，不转发客户端认证头。如果本地网关有独立密钥，可用 Provider 的 `env_key` 指向保存该密钥的环境变量，分离登录和网关认证。不要把 ChatGPT 凭据填入代理配置。

## Usage Dashboard

默认地址：**[http://localhost:17779](http://localhost:17779)**。在 Windows 浏览器中打开；需要启用 WSL localhost 转发。

在 WSL 项目目录中启动：

```bash
npm run dashboard
```

如需显示 Windows Codex 的会话名称和轮次，启动前设置自己的用户目录：

```bash
export DASHBOARD_CODEX_HOME=/mnt/c/Users/YOUR_USER/.codex
npm run dashboard
```

长期运行可安装为服务。先用 Ctrl+C 退出手动运行的 Dashboard，避免端口冲突：

```bash
sudo bash scripts/install-dashboard-service.sh
sudoedit /etc/default/codexproxy-dashboard
```

按需填入配置，再重启 Dashboard：

```ini
DASHBOARD_CODEX_HOME=/mnt/c/Users/YOUR_USER/.codex
DASHBOARD_PORT=17779
```

```bash
sudo systemctl restart codexproxy-dashboard.service
```

更改端口后，浏览器地址也要使用新端口。

页面可查看模型用量、token、估算费用、延迟、错误和会话对比。费用是估算值，不是账单；未收到的用量显示为未知。筛选、价格设置与会话标记见 [Dashboard 使用说明](docs/dashboard.md)。

## 常用命令

在 WSL 中执行；`npm run usage` 在项目目录中执行。

```bash
# 查看、重启或停止代理
systemctl status codexproxy.service --no-pager
sudo systemctl restart codexproxy.service
sudo systemctl stop codexproxy.service

# 查看代理日志
journalctl -u codexproxy.service -n 50 --no-pager
journalctl -u codexproxy.service -f

# 查看最近用量或错误
npm run usage -- --since "1 hour ago"
npm run usage -- --errors --since "1 hour ago"

# 查看 Dashboard 状态和日志
systemctl status codexproxy-dashboard.service --no-pager
journalctl -u codexproxy-dashboard.service -n 50 --no-pager
```

## 常见问题

| 问题 | 处理方式 |
| --- | --- |
| `/readyz` 返回 503 | Azure 模式下以运行服务的用户执行 `az login`；Copilot 直连模式下执行 `npm run copilot:login`，再重试。 |
| `Headers Timeout Error` | 检查 `UPSTREAM_HEADERS_TIMEOUT_MS`（等待响应头，默认 10 分钟）和 `UPSTREAM_BODY_TIMEOUT_MS`（响应体数据间的空闲超时，默认 30 分钟）。已有显式配置优先，修改后重启代理。 |
| 上游断流 | 发送正文前失败返回 502 JSON；已开始传输时代理中断连接，客户端应检查响应体是否完整。 |
| Dashboard 打不开 | 确认 Dashboard 已启动，使用 `http://localhost:17779`，检查 WSL localhost 转发是否启用。 |
| Dashboard 没有数据 | 先通过代理发起并完成一次模型请求；Dashboard 读取 `codexproxy.service` 的日志。 |
| 端口被占用（`EADDRINUSE`） | 停止同端口的手动进程，或修改代理的 `LISTEN_PORT` / Dashboard 的 `DASHBOARD_PORT`，并同步修改客户端地址。 |
| Node 升级或项目移动后服务无法启动 | 在当前项目目录重新运行相应的服务安装脚本；Dashboard 安装后另执行一次重启。 |

## 使用已有 Copilot bridge（可选）

使用直连的用户可跳过本节。需要 bridge 时，先用运行服务的用户登录并生成本机 API key：

```bash
npm exec --yes --package=copilot-proxy-api@0.10.32 -- copilot-proxy-api auth
openssl rand -hex 32
sudoedit /etc/default/codexproxy
```

填入生成的 key：

```ini
UPSTREAM_PROVIDER=github-copilot
COPILOT_TRANSPORT=bridge
COPILOT_PROXY_BASE_URL=http://127.0.0.1:4141/v1
COPILOT_PROXY_API_KEY=YOUR_GENERATED_KEY
```

```bash
sudo bash scripts/install-systemd-service.sh --copilot-transport=bridge
sudo systemctl enable --now copilot-proxy-api.service
```

Codex 的 API 地址保持 `http://127.0.0.1:17777/openai/v1`。切回直连时，将 `COPILOT_TRANSPORT` 改为 `direct` 并重启代理。
