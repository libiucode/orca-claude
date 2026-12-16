# UsageHub (`claude-usage-hub`)

跨设备、多厂商（**Claude / OpenAI Codex / Google Gemini & Antigravity**）AI 用量聚合中心、原生插件与 `cusage` CLI。

## 特性
- **零外部依赖**：纯 Node.js 22+（内置 `node:sqlite` WAL + `node:http`），极低内存占用。
- **多厂商本地真实采集与全局去重**：
  - **Claude Code**（`~/.claude`、`~/.ccpool-claude` 及美国 5 号隔离容器只读挂载）：基于 `requestId + message.id` 去重，精确区分 `ephemeral_5m`（1.25x）与 `ephemeral_1h`（2.0x）缓存写入计费。
  - **OpenAI / Codex**（`~/.codex`、`~/.ccpool-codex` 等 rollout JSONL）：优先解析每请求 `token_usage_record`（基于 `response_id` 去重），兼容旧版 `event_msg:token_count`；准确拆解 `input_tokens` / `cached_input_tokens` / `output_tokens` / `reasoning_output_tokens`。
  - **Google Gemini / Antigravity**（`~/.gemini/antigravity-cli/brain/*/transcript.jsonl`、`~/Library/Application Support/orca/agy-sessions/*/brain/*/transcript.jsonl` 及标准 Gemini CLI `~/.gemini/tmp/*/chats/session-*.json`）：按 `conversation_id + step_index`（或 `sessionId + messageId`）去重，并通过 `conversation_summaries.db` 仅读取 `workspace_uris` 归并项目名。
- **隐私与防封红线**：
  - 绝不采集、存储或上传任何对话正文、提示词、代码片段、OAuth Token、API Key、Cookie 或代理凭据。
  - 保持美国 5 号容器“宿主机只读挂载采集、零容器出网”的防封架构。
- **无损自动迁移**：启动时自动检查现有 SQLite 表结构，增量补齐 `provider` / `client` 列与索引，绝不清空或破坏线上已有数据。
- **非 Claude 工具自动同步**：支持 `cusage daemon install`（macOS LaunchAgent / Linux & WSL2 `systemd --user` timer，`--cron` 兼容旧 crontab；Windows 用 `install-client.ps1 -InstallDaemon` 计划任务）定期静默增量同步 Codex 与 Gemini 用量。
- **离线韧性与自检**：离线 Spool 幂等压缩 + 按时间淘汰，`cusage spool status|compact|flush [--json]`；`cusage doctor [--json] [--strict]` 一键体检配置权限、Hub/fallback、日志目录、Spool、锁、orca 与守护进程。
- **零凭据进参数安装**：`install-client.sh` 与 Windows `install-client.ps1`（`/install.ps1`）均通过 stdin / 环境变量 / SecureString 传递 token，配置文件 0600 / 仅本人 ACL。详见 `docs/cli-resilience-report.md`。

## 本地预览启动

```bash
INGEST_TOKEN="local-dev-token-1234567890" DB_PATH="./data/local-preview.db" PORT=18790 npm start
```

前端为零构建的原生 HTML / CSS / ES Modules：`src/ui/index.html`（页面骨架）、`styles.css`（“总账条”视觉系统，深浅双主题）、`app.js`（数据加载与渲染）、`chart.js`（原生 SVG 堆叠趋势图）、`format.js`（格式化与安全 DOM 构建，动态内容一律走 `textContent`）。静态资源经 `/ui/*` 或 `/assets/*` 托管，不依赖任何外网 CDN 或字体。

## 全部可调用账号额度与「刷新额度」

看板默认显示「今天花费」（`?range=7d` 等可固定其他范围）。右侧额度面板合并：

- **美国 Claude 集群**：从 `/instances/claude-*/home/.claude.json`（只读邮箱与套餐）、`/state/quota.json`、`/state/cooldown.json` 发现全部节点；`FLEET_EXPECTED_NODES`（默认 `5`，或逗号列表 `claude-1,…`）保证节点常驻展示。
- **本机 Mac（Orca 托管账号）**：`cusage quotas --sync` 调用 `orca account list --json`，泛化解析 Antigravity 多桶、Codex（含非活跃与 system default、重置券）、Copilot 等任意 `status: ok` 账号，以及 `~/.ccpool-*` 网关（标为按量计费）。`cusage sync` 每次顺带同步（4 分钟节流，`--no-quotas` 跳过）。只上传白名单字段，从不读取或上报 token / API key / cookie。

接口：`POST /api/v1/quotas/ingest`（Bearer `INGEST_TOKEN`）、`GET /api/v1/quotas`、`POST /api/v1/quotas/refresh`（看板登录或 Bearer）。

刷新桥环境变量（Hub 侧，全部可选，未配置或离线时返回缓存并标明来源状态）：

| 变量 | 作用 |
| --- | --- |
| `FLEET_QUOTA_REFRESH_SOCK` | 美服宿主机桥接的 Unix socket，例如 `/state/quota-refresh.sock`（优先） |
| `FLEET_QUOTA_REFRESH_URL` | 或宿主机桥接的 HTTP 地址 |
| `LOCAL_QUOTA_REFRESH_URLS` | 逗号分隔的本机桥接地址，例如 `http://127.0.0.1:18791/refresh`（经 SSH 反向隧道） |
| `QUOTA_REFRESH_SECRET` | 共享密钥，以 `X-Refresh-Secret` 请求头发给各桥接 |
| `QUOTA_REFRESH_TIMEOUT_MS` | 单个刷新源超时，默认 `12000` |
| `QUOTA_REFRESH_MIN_INTERVAL_MS` | 连点防抖，默认 `5000` |

安全与部署相关环境变量（Hub 侧）：

| 变量 | 作用 |
| --- | --- |
| `TRUST_PROXY` | 默认关闭（忽略 `X-Forwarded-*`，防伪造绕过限流）。`1`/`loopback` 仅信任本机反代；`10.0.0.0/8,::1` 等 CIDR/IP 列表；或数字 `n` 表示固定信任 n 跳 |
| `COOKIE_SECURE` | `auto`（默认：TLS 直连或可信代理 `X-Forwarded-Proto: https` 时加 `Secure`，明文 `127.0.0.1` 照常可用）/ `1` 总是 / `0` 从不 |
| `SHUTDOWN_GRACE_MS` | SIGTERM 优雅排空时限，默认 `5000` |
| `DB_READ_WORKERS` | 只读 SQLite 工作线程数，默认 `min(4, CPU-1)`；`0` 表示在主线程内联执行 |
| `DB_READ_QUEUE_MAX` | 读任务排队上限，超出返回 `503 server_busy` + `Retry-After`，默认 `128` |
| `DB_READ_TIMEOUT_MS` | 单个读计划超时（超时终止并重启该 worker），默认 `30000` |
| `CACHE_DISABLED` | `1` 关闭响应缓存（ETag/304 仍然有效） |
| `CACHE_MAX_ENTRIES` / `CACHE_MAX_BYTES` | 响应缓存 LRU 上限，默认 `256` 条 / `64 MiB` |
| `CACHE_TIME_BUCKET_MS` | 含额度状态的读接口按时间滚动失效的粒度，默认 `10000` |
| `INGEST_CHUNK_SIZE` | 大批量写入按该事件数分块提交，块间让出事件循环，默认 `64` |
| `INGEST_TOKEN_ROLE` | 旧版 `INGEST_TOKEN` 的角色：`admin`（默认，完全兼容）或 `ingest`（最小权限，仅可上报） |
| `AUDIT_HMAC_KEY` | 审计日志哈希链的 HMAC 密钥，默认取 `SESSION_SECRET`；更换后旧记录计为 `foreign_key_rows` |
| `AUDIT_AUTH_BURST_THRESHOLD` | 同一 IP 每分钟鉴权失败达到该次数时写入一条 `auth.failure_burst` 审计，默认 `5` |
| `EVENT_LOOP_RESOLUTION_MS` / `EVENT_LOOP_WINDOW_MS` | 事件循环延迟采样精度与统计窗口（`/metrics`、`/api/v1/diagnostics`），默认 `10` / `60000` |
| `SSE_MAX_CLIENTS` / `SSE_MAX_PER_IP` / `SSE_HEARTBEAT_MS` | `/api/v1/events/stream` 连接上限与心跳，默认 `64` / `8` / `15000` |

接口契约：`docs/openapi.json`（OpenAPI 3.1），运行时亦可 `GET /api/v1/openapi.json`。

- 美服宿主机：`FLEET_BRIDGE_SOCK=/opt/orca-fleet/state/quota-refresh.sock FLEET_STATE_DIR=/opt/orca-fleet/state node scripts/fleet-quota-bridge.mjs`（并发执行 `docker exec -u coder claude-N orca-ide account list --json`，可用 `FLEET_EXEC_TEMPLATE` 覆盖；Hub 容器无需 `docker.sock`）。
- Mac：`install-client.sh … --quota-bridge [--quota-refresh-secret <s>]` 或 `cusage daemon install-bridge`，常驻 `cusage quota-bridge --host 127.0.0.1 --port 18791`；再用 `ssh -N -R 127.0.0.1:18791:127.0.0.1:18791 <hub-host>` 暴露给 Hub。
