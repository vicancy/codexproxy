# Codex WSL Proxy (systemd 常驻版)

这个项目在 WSL 中提供一个本地代理：
- 对外提供 OpenAI 兼容路径：`http://127.0.0.1:17777/openai/v1`
- 对上游转发到 Azure OpenAI：`https://pmagent2.openai.azure.com/openai/v1`（默认），可通过路由文件 `/etc/codexproxy/model-routes.json` 按模型转发到其他 endpoint
- 认证使用 `DefaultAzureCredential`（Entra ID），不依赖 API Key

## 1. 前提条件

- WSL 已启用 `systemd`
- 已安装 Node.js（当前机器使用 nvm）
- 你已经完成 Azure 登录（你目前已 `az login`）
- Codex 配置指向代理：`/root/.codex/config.toml`

## 2. 一次性安装 systemd 服务

在项目根目录执行：

```bash
cd /root/codexproxy
chmod +x scripts/install-systemd-service.sh
sudo ./scripts/install-systemd-service.sh
```

安装脚本会做这些事：
1. 复制 service 文件到 `/etc/systemd/system/codexproxy.service`
2. 生成（或更新）环境变量文件 `/etc/default/codexproxy`
3. 执行 `systemctl daemon-reload`
4. 执行 `systemctl enable --now codexproxy.service`

## 3. 日常运维命令

查看服务状态：

```bash
systemctl status codexproxy.service --no-pager
```

重启服务：

```bash
sudo systemctl restart codexproxy.service
```

停止服务：

```bash
sudo systemctl stop codexproxy.service
```

启动服务：

```bash
sudo systemctl start codexproxy.service
```

开机自启开关：

```bash
sudo systemctl enable codexproxy.service
sudo systemctl disable codexproxy.service
```

## 4. 如何改 Azure Endpoint

编辑环境文件：

```bash
sudo editor /etc/default/codexproxy
```

重点变量：

- `UPSTREAM_AOAI_BASE_URL`：改成新的 Azure OpenAI endpoint（必须带 `/openai/v1`）
- `AZURE_OPENAI_SCOPE`：默认保持 `https://cognitiveservices.azure.com/.default`
- `LISTEN_HOST` / `LISTEN_PORT`：本地监听地址和端口
- `UPSTREAM_HEADERS_TIMEOUT_MS`：等待上游响应头，默认 `600000`（10 分钟）
- `UPSTREAM_BODY_TIMEOUT_MS`：上游响应体两次数据之间的空闲超时，默认 `1800000`（30 分钟），不是整个生成过程的总时限

Codex 客户端在 `[model_providers.azure]` 中设置 `stream_idle_timeout_ms = 1800000`，可将流式空闲超时从默认 5 分钟调到 30 分钟。修改后在新会话中生效；已有进程如未重新加载配置，需要重启客户端。

示例：

```env
UPSTREAM_AOAI_BASE_URL=https://<your-new-resource>.openai.azure.com/openai/v1
```

修改后生效步骤：

```bash
sudo systemctl daemon-reload
sudo systemctl restart codexproxy.service
```

然后验证：

```bash
curl -sS http://127.0.0.1:17777/healthz
curl -sS -w '\nHTTP_STATUS=%{http_code}\n' http://127.0.0.1:17777/readyz
```

### 按模型转发到不同 Endpoint（路由文件）

默认所有请求都发往 `UPSTREAM_AOAI_BASE_URL`。如需让某些模型走其他 Azure 资源，编辑路由文件 `/etc/codexproxy/model-routes.json`（路径可用环境变量 `MODEL_ROUTES_FILE` 修改，示例见 `deploy/model-routes.example.json`）：

```json
{
  "routes": [
    {
      "models": ["gpt-6.2-sol", "gpt-6.2-astra"],
      "baseUrl": "https://financev2.services.ai.azure.com"
    }
  ]
}
```

规则：
- 按请求体（JSON）中的 `model` 字段匹配，不区分大小写；未列出的模型、非 JSON 请求、`GET`（如 `/models`）都走默认 endpoint
- `baseUrl` 只写资源域名时自动补 `/openai/v1`；也可以写完整的 `.../openai/v1`
- 所有 endpoint 共用同一个 `AZURE_OPENAI_SCOPE` 和 `DefaultAzureCredential` token，WSL 登录身份需要在每个目标资源上有 `Cognitive Services OpenAI User`（或更高）权限
- 模型名必须与目标资源上的 deployment 名一致
- 配置了路由或启用了下述图片上限时，相关 JSON 请求体会先完整读入内存。未触发图片裁剪时，仍原样转发原始字节（包括压缩数据）。
- 路由为空且图片上限关闭时，请求体流式透传，不做缓冲。

生效方式：
- **修改文件后自动生效，无需重启服务**。代理在每个请求前检查文件是否变化，变化时重新加载并记录日志 `Model routes reloaded`
- 运行中改出了非法内容（JSON 语法错误、重复模型名等）时，记录 `Model routes reload failed; keeping previous routes` 并继续使用上一份有效配置；修正文件后再次自动加载
- 服务启动时文件非法会直接启动失败，原因可在 `journalctl` 中看到

启动日志 `Codex proxy listening` 会打印生效的 `modelRoutes`，每条请求日志包含 `model` 和实际 `upstream`：

```bash
journalctl -u codexproxy.service -n 50 --no-pager -o cat | grep -E 'listening|Model routes|financev2'
```

验证路由：

```bash
for m in gpt-6.2-sol gpt-6.2-astra; do
  curl -sS -o /dev/null -w "$m HTTP=%{http_code}\n" http://127.0.0.1:17777/openai/v1/responses \
    -H 'content-type: application/json' \
    -d "{\"model\":\"$m\",\"input\":\"ping\",\"max_output_tokens\":32}"
done
```

### Computer use 图片数量兜底

`MAX_REQUEST_IMAGES=40` 为默认值；可在 `/etc/default/codexproxy` 中设置为 1–50，设为 `0` 关闭，修改后重启服务。

- 对 JSON `POST /openai/v1/responses` 和 `/openai/v1/responses/compact` 同时生效，包括带查询参数的请求。
- 按 `input` 顺序统计消息 `content[]` 和工具结果 `output[]` 中的 `input_image`，每次请求只保留最后 40 张。适用于当前 Codex computer-use/MCP 的截图格式。
- 超额的较早图片原位替换成 `input_text` 占位；保留文字、工具调用及其结果、ID、加密内容。用户消息中的参考图片也参与同一预算，旧图细节会丢失于该次模型输入；本地聊天文件和原图不会被改写。
- 这不是语义摘要，不会主动触发 Codex 压缩；作用是避免“压缩请求本身超过上游 50 张上限”。仍由 Codex 发起正常压缩。
- 支持 identity、gzip/x-gzip、deflate、br、zstd（zstd 要求运行时支持，当前服务 Node 22.22.0 支持）。未超限请求保持原始字节；发生裁剪时发送未压缩 JSON，重新计算长度并移除旧压缩/摘要头。
- 只记录 `before`、`removed`、`after` 数量，不记录图片、文字或凭据。检索日志：`journalctl -u codexproxy -o cat | grep 'Request image budget applied'`。
- 无法解析的 JSON 或不支持的编码沿用原样转发并记录跳过日志；不会为此重试。服务端 `previous_response_id` 引用的隐藏历史、加密内容内的图片和其他图像结构不在可见图片预算内。因此这个限制适用于当前 Codex 随请求携带历史的格式，而不是所有 API 的通用图片总量保证。

## 5. 怎么看错误日志（重点）

看最近 200 行：

```bash
journalctl -u codexproxy.service -n 200 --no-pager
```

实时跟踪：

```bash
journalctl -u codexproxy.service -f
```

只看 error 级别（systemd priority）：

```bash
journalctl -u codexproxy.service -p err --since today --no-pager
```

按时间窗口查：

```bash
journalctl -u codexproxy.service --since "10 min ago" --no-pager
```

只看本次启动后的日志（避免被历史报错干扰）：

```bash
journalctl -u codexproxy.service --since "5 min ago" --no-pager
```

### 请求失败如何传给客户端

- 响应尚未发出时，上游连接或读取失败返回完整的 HTTP `502` JSON；凭据不可用返回 HTTP `503` JSON。本地错误响应会清除上游响应的长度、压缩等响应头。
- 响应已经开始后，上游断流或读取超时会异常关闭下游连接。此时已发送的 HTTP 状态码保持原值，客户端必须读取完整响应体；Node HTTP 客户端会收到响应中断，`fetch` 的响应体读取会失败。
- 上游完整返回的 HTTP 错误状态、响应头、响应体，以及 SSE `response.failed` 等协议事件，按原样传给客户端。代理只透传协议事件，传输故障由连接异常表达。
- 代理保持现有超时配置，并由客户端决定失败后的提示或重试；代理自身每次只转发一次请求。

## 6. 常见问题

### Q1: `status` 里提示找不到 Node

原因：`NODE_BIN` 指向旧版本 nvm 路径。

处理：

```bash
command -v node
sudo editor /etc/default/codexproxy
# 更新 NODE_BIN 为 command -v node 输出
sudo systemctl restart codexproxy.service
```

### Q2: `/readyz` 返回 503，`credential_unavailable`

原因：`DefaultAzureCredential` 当前无法在 WSL 中拿到 token。

处理：
1. 在 WSL 内确认 Azure 登录状态：`az account show`
2. 必要时重新登录：`az login`
3. 重启服务：`sudo systemctl restart codexproxy.service`
4. 再看日志定位：`journalctl -u codexproxy.service -n 200 --no-pager`

### Q3: 想恢复默认配置模板

模板文件在项目内：
- `deploy/codexproxy.service`
- `deploy/codexproxy.env.example`

重新安装：

```bash
cd /root/codexproxy
sudo ./scripts/install-systemd-service.sh
```

### Q4: 日志里出现 `EADDRINUSE: 127.0.0.1:17777`

原因：端口已被其他进程占用（常见是之前手动 `node src/index.js` 没停）。

处理：

```bash
ss -ltnp | rg 17777
sudo pkill -f "node src/index.js"  # 只在确认是旧手动进程时执行
sudo systemctl restart codexproxy.service
```

## 7. 关键文件

- Service 模板：`/root/codexproxy/deploy/codexproxy.service`
- 环境变量示例：`/root/codexproxy/deploy/codexproxy.env.example`
- 安装脚本：`/root/codexproxy/scripts/install-systemd-service.sh`
- 实际生效的环境变量：`/etc/default/codexproxy`
- 模型路由文件：`/etc/codexproxy/model-routes.json`（示例：`/root/codexproxy/deploy/model-routes.example.json`）
- systemd unit：`/etc/systemd/system/codexproxy.service`
