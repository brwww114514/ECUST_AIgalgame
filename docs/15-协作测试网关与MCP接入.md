# 协作测试网关与只读 MCP 接入

> 可选、仅限测试协作。**默认配置不变**：不设置这些变量时仍使用 `.env.example`/代码默认端点。
> 本文件只放业务入口地址和占位符，**不包含任何真实令牌、密钥、认证头值或个人路径**。
> 禁止把默认配置指向本网关；是否启用由每位协作者在自己的本地 `.env` 或 shell 中显式决定。

## 端点

| 用途 | 可复制地址 | 说明 |
|---|---|---|
| DeepSeek 兼容底座 | `http://49.235.185.136:8788/deepseek/v1` | 设给 `GALGAME_LLM_BASE_URL`；项目会再拼 `/chat/completions`，不要填成完整 chat 路径 |
| Jev 判定 | `http://49.235.185.136:8788/openrouter/alpha/decisions` | 设给 `GALGAME_JEV_ENDPOINT`；必须是完整端点，路径含 `/alpha/decisions` |
| 只读 MCP | `http://49.235.185.136:8788/mcp` | 填入 MCP 客户端配置；按本机客户端的配置位置/格式保存，不要提交真实配置 |

三个地址共用同一主机端口；均为**不带凭据的 URL**（无 userinfo、query 或私有鉴权参数）。凭据在各自的
请求头/配置字段中单独提供，模板只用占位符。

## 项目实际如何加载配置

- `npm run dev:server` 会先执行 shell 的 `. ./.env`（`set -a` 后 source），所以只有项目根目录的
  `.env` 会被自动加载；`.env.gateway.example` **不会**自动生效。
- 主模型：`GALGAME_LLM_BASE_URL`、`GALGAME_LLM_MODEL`、`GALGAME_LLM_API_KEY`、
  `GALGAME_LLM_TIMEOUT_MS` 由服务端配置读取；OpenAI 兼容客户端使用 `{baseUrl}/chat/completions`。
- Jev：`GALGAME_JEV_ENDPOINT`（完整端点）和 `GALGAME_JEV_TIMEOUT_MS` 由服务端启动时读取；
  `OpenRouterDecisionsClient` 优先从环境变量 `OPENROUTER_API_KEY` 取 key（没有时按客户端默认
  key 文件回退）。
- 审核器/世界层审核使用独立的 `GALGAME_AUDIT_*` / `GALGAME_CANONIZE_*` 配置；本网关模板**不**
  改写它们，也不要让审核器复用主模型凭据。
- MCP 配置是 MCP 客户端自己的文件，不是本项目运行时配置；项目代码不读取它。

## 可直接复制启用的配置

### 可选业务环境模板

仓库提供 `.env.gateway.example`，保留 `.env.example` 原默认不动。协作者可复制为本地 `.env`
（`.env` 已在 `.gitignore`），把占位符替换为自己的专用测试凭据后启动；或仅显式导出需要的变量：

```bash
# 只在自己的终端/本地 .env 中执行；不要把替换后的文件提交或贴到聊天里。
set -a
. ./.env.gateway.example
set +a
# 启动前必须替换模板中的 REPLACE_WITH_*，否则不要启动真实请求。
```

只需按下表配置，模板中的值都要替换为**专用测试凭据**：

| 变量 | 含义 | 模板值 |
|---|---|---|
| `GALGAME_LLM_BASE_URL` | DeepSeek 兼容底座 | 上表地址 |
| `GALGAME_LLM_MODEL` | 测试模型名 | `deepseek-flash` |
| `GALGAME_LLM_API_KEY` | DeepSeek 兼容凭据 | `REPLACE_WITH_DEDICATED_TEST_DEEPSEEK_KEY` |
| `GALGAME_JEV_ENDPOINT` | Jev 完整端点 | 上表地址 |
| `OPENROUTER_API_KEY` | Jev 独立凭据 | `REPLACE_WITH_DEDICATED_TEST_JEV_KEY` |

### MCP 连接示例

仓库提供 `docs/examples/llm-context-checker.mcp.example.json`。把它作为连接配置复制到本机 MCP
客户端支持的位置，并替换两处令牌占位符：

```json
{
  "name": "llm-context-checker",
  "transport": "http",
  "mcpUrl": "http://49.235.185.136:8788/mcp",
  "mcpToken": "<REPLACE_WITH_DEDICATED_TEST_MCP_TOKEN>",
  "authorization": "Bearer <REPLACE_WITH_DEDICATED_TEST_MCP_TOKEN>"
}
```

`mcpToken` 与 `authorization` 必须使用**同一把专用测试令牌**（`Bearer` 后只放替换值）。
该服务的注意事项：必须使用公网 IP 地址，域名入口可能返回 404。

## 凭据、项目过滤与只读查询

- **独立凭据**：DeepSeek 主模型、Jev、MCP 是三套独立凭据；不要拿本人生产 key、共享公共 key 或
  已有个人配置直接填进模板。每个协作者使用自己的专用测试凭据，不跨人转借。
- **项目过滤**：只查询当前项目/仓库对应的抓取记录；调用 MCP 的只读查询工具时传入该项目的过滤
  标识（项目/仓库范围以服务端实际工具 schema 为准）。不要把其他项目或他人的抓取结果混进当前
  调查；不要用项目过滤之外的宽泛查询。
- **只读查询**：MCP 仅用于列出/检索抓取内容。不要调用写入、删除、重放、管理或配置修改类工具。
  需要改变网关状态时先找维护者；本轮接入说明不包含任何改变服务端状态的建议。
- **不虚构工具名**：具体只读工具名/参数由 MCP 服务实际暴露的 schema 决定；本仓库不复制服务端
  工具契约，也不要求协作者猜测工具名。

## 抓取数据范围

通过上述 DeepSeek 兼容地址和 Jev 地址发出的请求会经过测试网关；请求中的消息/提示词、
Jev 的 `state`/`questions`、模型返回与用量等会进入该网关的抓取记录。MCP 只读查询返回这些
已抓取记录（以服务端实际返回和项目过滤为准）。不经过这些地址的流量不在本配置的抓取范围内；
本仓库本身的默认配置和运行时仍然不指向该网关，也不改变审核、存储或玩家数据。

只发送**虚构测试数据**；不要向测试网关发送真实姓名、真实账号、生产提示词、生产存档、未脱敏
对话或个人密钥。抓取记录可能被协作者查看，发送前请自行脱敏并遵守项目内容边界。

## 公网 HTTP 明文风险

以上地址是 `http://`（公网 IP），不是 TLS：

- Bearer 凭据、提示词、Jev 判定上下文、模型响应和 MCP 查询/响应在链路上是**明文**，可能被路径
  上的观察者、代理或日志记录。
- 因此只能使用**专用测试凭据**和**虚构/脱敏数据**；不要把生产 key、个人 key、真实玩家数据或
  正式环境令牌发往该网关。发现误用后立即轮换该测试凭据。
- 尽量在可信网络内使用；需要更强保护时，用自己控制的 VPN/SSH 隧道或 TLS 反向代理接入，
  不要把共享测试 token 当成生产安全边界。

## 离线验证建议（不发起真实请求）

1. 只解析文件，不请求网络：确认 `.env.gateway.example` 可被 shell 安全读取、MCP 示例是合法 JSON。
2. 对三个 URL 做解析校验：无 userinfo、无 query（或任何私有鉴权参数），主机/端口与表格一致。
3. 对模板、文档、示例做凭据扫描：不得出现真实令牌/密钥/认证头值、个人绝对路径或原始抓包。
4. 运行 `npm run check:contract` 与 `git diff --check`；纯文档改动不需要把测试数/版本号写进文档。

## 非目标

本接入说明不修改项目默认端点、运行时代码、本机配置、G4 自动剧情，也不要求真实请求、推送、
开 PR 或部署。若发现某个 URL 实际嵌入了密钥或私有鉴权参数，应停止使用该项并回报，而不是把它
写进本仓库。
