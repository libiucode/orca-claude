> **托管集群 2.9 起适用[新版手册](ISOLATION.md)。** 下文保留为早期部署资料。托管环境已停用共享中转、自动换号、自动合并和日常 SSH 管理权限。请勿在现有集群直接执行旧版安装或重置命令。

# UsageHub 跨设备用量与全账号额度看板（可选模块 `usage-hub/`）

`usage-hub/` 是 `orca-claude` 内置的可选可视化看板与跨设备用量聚合中心（零外部依赖、纯 Node.js 22+ 与内置 `node:sqlite` WAL）。支持**免 Docker 原生 systemd 运行（约 45 MiB 内存）**与 **Docker Compose / GHCR 预构建镜像运行**两种方式。

## 核心能力

- **默认今日花费 + 多周期下钻**：看板默认展示「今天花费」（支持 `today` / `7d` / `30d` / `month` / `90d` / `all` 切换），支持按账号、设备、项目、模型、客户端下钻。
- **多厂商真实采集与全局去重**：
  - **Claude Code**：宿主机只读采集远端实例 + 本地 `~/.claude` / `~/.ccpool-claude`。
  - **OpenAI / Codex**：本地 `~/.codex` / `~/.ccpool-codex` rollout JSONL（精确拆解缓存读/写与 reasoning tokens）。
  - **Google Gemini / Antigravity**：Antigravity `transcript.jsonl` 与 Gemini CLI `session-*.json`。
- **一键「刷新额度」全账号聚合**：
  - 远端集群节点：宿主机运行 `fleet-quota-bridge.mjs` 监听 `0660` Unix socket（`usage-hub` 容器**不挂载** `docker.sock`），支持恒定时间 `X-Refresh-Secret` 鉴权、并发 singleflight 合并与 15 秒短 TTL 缓存。
  - 本地可调用账号（Antigravity 多桶、Codex、GitHub Copilot 等）：通过本机 loopback `cusage quota-bridge` + SSH 反向隧道实时刷新。
- **严格隐私与安全边界**：
  - 绝不读取、存储或上报提示词、回复正文、代码内容、OAuth Token、API Key、Cookie 或代理账密；
  - 仅绑定 `127.0.0.1:18790`，通过 SSH 隧道访问，零公网暴露；提供 `/health` 与 `/healthz` 健康检查端点（`orca-claude doctor` 自动探测）。

---

## 第 1 步：服务端部署（二选一）

### 方式 A：免 Docker 纯 Node.js 原生 systemd（推荐单账号模式，约 45 MiB 内存）

在单账号开服时直接附加 `--enable-usage-hub`（或在 `server/stack.env` 中设置 `ENABLE_USAGE_HUB=1`）：

```bash
sudo bash server/setup-server.sh --mode single --enable-usage-hub
```

脚本会自动将 `usage-hub/` 安装到 `/opt/orca-usage-hub`，生成 `0600` 随机密钥 `/opt/orca-usage-hub/.env`，并启动 **`orca-usage-hub-native.service`**（由非 root `coder` 用户运行，严格绑定 `127.0.0.1:18790`）。

验证运行状态：

```bash
systemctl status orca-usage-hub-native.service
curl -fsS http://127.0.0.1:18790/health
```

### 方式 B：Docker Compose 部署（支持直接拉取 GHCR 预构建镜像）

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

# 选项 1：直接拉取 GHCR 预构建镜像（推荐，零编译）
docker compose pull && docker compose up -d

# 选项 2：本地构建镜像
docker compose up -d --build
```

#### 安装宿主机 Unix Socket 刷新桥（Docker 多账号模式推荐）

```bash
sudo cp /opt/orca-usage-hub/orca-quota-bridge.service.example /etc/systemd/system/orca-quota-bridge.service
sudo systemctl daemon-reload
sudo systemctl enable --now orca-quota-bridge.service
```

---

## 第 2 步：本地访问看板与接入客户端 `cusage`

### 1. 通过接入包自动打通（推荐）

使用 `scripts/pack-client.sh` 打包时加上 `--extra-ports "18790"`（以及可选 `--usage-hub-url http://127.0.0.1:18790 --usage-hub-token "<YOUR_INGEST_TOKEN>"`），客户端执行 `install-bundle.sh` / `install-bundle.ps1` 时会自动建立 `18790` 隧道、安装 `cusage` 并在 `orca-claude doctor` 中验证 `/health`！

### 2. 手动建立 SSH 隧道与安装 `cusage`

```bash
# 正向隧道：在浏览器打开 http://127.0.0.1:18790
ssh -N -L 127.0.0.1:18790:127.0.0.1:18790 root@203.0.113.10

# 一键安装本地 cusage CLI（macOS / Linux / WSL2）
curl -fsSL http://127.0.0.1:18790/install.sh | bash -s -- \
  --url http://127.0.0.1:18790 \
  --token "<YOUR_INGEST_TOKEN>" \
  --device "$(hostname -s)" \
  --install-daemon
```

原生 Windows（PowerShell）用户安装 Node.js 22+ 后运行：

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
orca-claude doctor             # 一并检查 UsageHub /health 与 cusage 状态
```

---

## 本地离线预览与单测

```bash
cd usage-hub
npm test

# 本地预览 Web 看板
INGEST_TOKEN="local-dev-token-1234567890" DB_PATH="./data/local-preview.db" PORT=18790 npm start
```
