# UsageHub 跨设备用量与全账号额度看板（可选模块 `usage-hub/`）

`usage-hub/` 是 `orca-claude` 内置的可选可视化看板与跨设备用量聚合中心（零外部依赖、纯 Node.js 22+ 与内置 `node:sqlite` WAL）。

## 核心能力

- **默认今日花费 + 多周期下钻**：看板默认展示「今天花费」（支持 `today` / `7d` / `30d` / `month` / `90d` / `all` 切换），支持按账号、设备、项目、模型、客户端下钻。
- **多厂商真实采集与全局去重**：
  - **Claude Code**：宿主机只读挂载远端隔离容器 `/instances/claude-*/home/.claude/projects/**/*.jsonl` + 本地 `~/.claude` / `~/.ccpool-claude`。
  - **OpenAI / Codex**：本地 `~/.codex` / `~/.ccpool-codex` rollout JSONL（精确拆解缓存读/写与 reasoning tokens）。
  - **Google Gemini / Antigravity**：Antigravity `transcript.jsonl` 与 Gemini CLI `session-*.json`。
- **一键「刷新额度」全账号聚合**：
  - 远端集群节点：宿主机运行 `fleet-quota-bridge.mjs` 监听 `0660` Unix socket（`usage-hub` 容器**不挂载** `docker.sock`），支持恒定时间 `X-Refresh-Secret` 鉴权、并发 singleflight 合并与 15 秒短 TTL 缓存（支持 `?force=1` 显式刷新）。
  - 本地可调用账号（Antigravity 多桶、Codex、GitHub Copilot、本地网关等）：通过本机 loopback `cusage quota-bridge` + SSH 反向隧道实时刷新。
- **严格隐私与安全边界**：
  - 绝不读取、存储或上报提示词、回复正文、代码内容、OAuth Token、API Key、Cookie 或代理账密；
  - 容器只读挂载 `:ro`，文件读取均使用 `O_NOFOLLOW` 防 symlink 逃逸并限制单次读取大小；
  - 仅绑定 `127.0.0.1:18790`，通过 SSH 隧道访问，零公网暴露。

---

## 第 1 步：服务端部署（远端 Linux VPS）

```bash
# 1. 复制模块到服务端目录
sudo mkdir -p /opt/orca-usage-hub/data /opt/orca-usage-hub/run
sudo cp -R usage-hub/* /opt/orca-usage-hub/
cd /opt/orca-usage-hub

# 2. 生成随机密钥并收紧权限（0600）
cp .env.example .env
chmod 600 .env
# 编辑 .env，将 INGEST_TOKEN / DASHBOARD_TOKEN / SESSION_SECRET / QUOTA_REFRESH_SECRET
# 替换为 `openssl rand -hex 24` 生成的随机字符串

# 3. 准备 compose 并启动 UsageHub（仅监听 127.0.0.1:18790）
cp docker-compose.example.yml docker-compose.yml
sudo chown -R 1001:1001 /opt/orca-usage-hub/data
sudo chown root:1001 /opt/orca-usage-hub/run && sudo chmod 750 /opt/orca-usage-hub/run
docker compose up -d --build
```

### 安装宿主机 Unix Socket 刷新桥（推荐）

使用宿主机 systemd 服务提供 `0660` Unix socket，避免把 `docker.sock` 暴露给看板容器：

```bash
sudo cp /opt/orca-usage-hub/orca-quota-bridge.service.example /etc/systemd/system/orca-quota-bridge.service
# 如宿主机 Node 路径不是 /usr/bin/node，请先按 `which node` 调整 ExecStart
sudo systemctl daemon-reload
sudo systemctl enable --now orca-quota-bridge.service
sudo systemctl status orca-quota-bridge.service
```

---

## 第 2 步：本地访问看板与接入客户端 `cusage`

### 1. 建立本地 SSH 隧道访问看板（18790）与反向刷新隧道（18791）

```bash
# 正向隧道：在浏览器打开 http://127.0.0.1:18790
ssh -N -L 127.0.0.1:18790:127.0.0.1:18790 root@YOUR_SERVER_IP

# 可选反向隧道：让看板的「刷新额度」按钮也能实时拉取本机 Orca 账号额度
ssh -N -R 127.0.0.1:18791:127.0.0.1:18791 root@YOUR_SERVER_IP
```

> 建议为两条隧道加上 `-o IdentitiesOnly=yes -o PreferredAuthentications=publickey -o ServerAliveInterval=10 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes`，并交由 macOS LaunchAgent / Linux `systemd --user` / Windows 任务计划托管。

### 2. 一键安装本地 `cusage` CLI（macOS / Linux / WSL2）

```bash
curl -fsSL http://127.0.0.1:18790/install.sh | bash -s -- \
  --url http://127.0.0.1:18790 \
  --token "<YOUR_INGEST_TOKEN>" \
  --device "$(hostname -s)" \
  --install-daemon \
  --quota-bridge \
  --quota-refresh-secret "<YOUR_QUOTA_REFRESH_SECRET>"
```

Windows（PowerShell）用户若不使用 WSL2，也可以在安装 Node.js 22+ 后直接下载 `usage-hub/plugin/scripts/usage-reporter.mjs` 并运行：

```powershell
node usage-reporter.mjs config --url http://127.0.0.1:18790 --token "<YOUR_INGEST_TOKEN>" --device "$env:COMPUTERNAME"
node usage-reporter.mjs sync --full
node usage-reporter.mjs quotas --sync
```

### 3. 日常常用命令

```bash
cusage status                  # 检查本地配置、扫描源与 Hub 连通性
cusage sync                    # 增量同步 Claude / Codex / Gemini 用量
cusage quotas --sync           # 实时同步本机全部可调用账号额度
cusage summary --range today   # 终端查看今日分账号花费与额度
cusage providers --range 30d   # 查看 30 天多厂商费用分布
```

---

## 本地离线预览与单测

无需 Docker、无需连接服务器，直接本地运行：

```bash
cd usage-hub
npm test

# 本地预览 Web 看板
INGEST_TOKEN="local-dev-token-1234567890" DB_PATH="./data/local-preview.db" PORT=18790 npm start
```
