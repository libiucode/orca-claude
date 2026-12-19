> **托管集群 2.9 起适用[新版手册](ISOLATION.md)。** 下文保留为早期部署资料。托管环境已停用共享中转、自动换号、自动合并和日常 SSH 管理权限。请勿在现有集群直接执行旧版安装或重置命令。

# 小白从零搭建指南（Quickstart）

本指南提供两条完整路径（也可以直接把 **[../AGENT_INSTALL.md](../AGENT_INSTALL.md)** 交给你的 AI 助手一键自动完成安装与验收）：
- **路径 A：免 Docker 单账号极速版（推荐 80% 个人用户，2C2G VPS 约 3 分钟跑通）**
- **路径 B：Docker 多账号物理隔离版（可选进阶，2–5+ 账号防关联隔离 + 限流自动接力 + v2.5 本地代理 DoH Stub / 纵深隔离 / 中性命名与强制预检）**

---

## 路径 A：免 Docker 单账号极速版（推荐小白，约 3 分钟）

适合只有 1 个 Claude 订阅账号或 API Key 的用户：**完全不需要安装 Docker**，省掉镜像编译和容器内存开销。

### A.1 准备清单

1. **一台 Ubuntu 22.04/24.04 或 Debian 11/12 VPS**（最低 **2 vCPU / 2 GB 内存**即可）。
2. **本地电脑**（macOS / Linux / Windows 10/11 均可；如需可视化远程工作区请安装 Orca 桌面端）。
3. **Orca Headless Linux Server 包**（`orca-server-linux-x64.tar.gz`，与本地 Orca 版本匹配）。

### A.2 在 VPS 上一键开服（免 Docker）

SSH 登录你的 Linux VPS（`root` 身份）：

```bash
git clone https://github.com/libiucode/starcabin.git
cd starcabin

# 先上传 orca-server-linux-x64.tar.gz 到 /opt/orca-fleet/cache/
mkdir -p /opt/orca-fleet/cache
# （从本机上传：scp orca-server-linux-x64.tar.gz root@203.0.113.10:/opt/orca-fleet/cache/）

# 一键安装免 Docker 单账号服务（可加 --enable-usage-hub 一并开启纯 Node.js 看板）
sudo bash server/setup-server.sh --mode single
```

> 也可以复制 `server/stack.example.env` 为 `server/stack.env`（`chmod 600`），填好参数后执行非交互一键开服：
> ```bash
> sudo bash server/setup-server.sh --config server/stack.env
> ```

脚本会自动完成（**零 Docker**）：
- 安装 Node.js 22+、`git`、`ripgrep`、`jq`、官方原生 `claude` CLI 与无头 Orca Server；
- 创建受限非 root 用户 `coder`（无免密 `sudo`），全局设置 `DISABLE_AUTOUPDATER=1`、`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`、`NODE_USE_ENV_PROXY=1` 与 `umask 077`；
- 安装并启动 `orca-single.service`（严格仅监听 `127.0.0.1:16768`，绝不暴露公网，可选通过 root-only `0600` `/etc/orca-single/proxy.env` 走代理）；
- 可选安装纯 Node.js 原生版 `orca-usage-hub-native.service`（仅占 ~45 MiB 内存，仅监听 `127.0.0.1:18790`）；
- 可选应用 TCP BBR/fq 与 sshd 低延迟调优，并在结尾打印配对码与下一步命令。

### A.3 生成客户端一键接入包并在本地电脑 1 条命令接入

在 VPS（或本机）生成专属客户端接入包：

```bash
bash scripts/pack-client.sh \
  --name my-laptop \
  --host root@203.0.113.10 \
  --mode single \
  --scan-host
```

1. 按提示将 `bundles/orca-client-my-laptop.authorized_keys.snippet` 中的公钥行追加到 VPS `~/.ssh/authorized_keys`；
2. 将 `bundles/orca-client-my-laptop.tar.gz`（Windows 用户用 `.zip`）拷贝到你的电脑，执行 **1 条命令**：

```bash
# macOS / Linux / WSL2：
tar -xzf orca-client-my-laptop.tar.gz && bash orca-client-my-laptop/install-bundle.sh
```

```powershell
# 原生 Windows PowerShell（解压 .zip 后）：
powershell -ExecutionPolicy Bypass -File .\orca-client-my-laptop\install-bundle.ps1
```

安装完成后会自动运行 **`orca-claude doctor`** 输出每一项的 `[PASS]` / `[WARN]` / `[FAIL]` 验收结果！

### A.4 由本人完成一次 Claude 账号登录并跑通第一条命令

> 上号前请先核对 **[SIGNIN_CHECKLIST.md](SIGNIN_CHECKLIST.md)**（v2.7 推荐运行 `bash scripts/init-firefox-signin-profile.sh --socks-port 1080` 或 Windows `client/windows/init-firefox-signin-profile.ps1` 初始化纯净原版 Firefox ESR 独立 Profile，确保固定同出口代理与成对语言 `en-US,en`）。

```bash
# 0. 若配置了代理，先执行一次性出口 + DoH + SNI 分流预检
orca-claude egress-check --preflight --mask-ip

# 1. 使用者本人在自己的 VPS 实例上完成一次 OAuth 登录（或填个人 API Key）
ssh root@203.0.113.10 "su - coder -c 'claude auth login'"

# 2. 复查全绿验收报告
orca-claude doctor

# 3. 流式冒烟测试 & 本地 Git 项目一键闭环开发
orca-claude run --stream "Reply only OK"
cd ~/my-project
orca-claude work . "阅读 README 并补充环境变量说明表格"
```

---

## 路径 B：Docker 多账号物理隔离版（可选进阶，约 10–15 分钟）

当你有 2–5+ 个 Claude 账号，希望 **1 账号 1 容器 1 独立出口 IP + 内核级 Kill-Switch + 5H/7D 限流自动接力** 时，使用 `--mode docker-fleet`。

### B.1 准备清单

1. **一台 Linux VPS**（推荐 4 vCPU / 8 GB+ 内存运行 4–5 个节点；2C4G 可先跑 1–2 个节点），已安装 Docker 与 `docker compose` 插件。
2. **每账号 1 条独立干净出口代理**（住宅/ISP 代理，支持 SOCKS5 / HTTP / Shadowsocks / VLESS 等 Mihomo 协议）。
3. **Orca Headless Linux Server 包**（`orca-server-linux-x64.tar.gz`）。

### B.2 初始化多账号隔离服务端

```bash
git clone https://github.com/libiucode/starcabin.git
cd starcabin
sudo bash server/setup-server.sh --mode docker-fleet
```

### B.3 拉取 GHCR 预构建镜像（推荐，省去现场编译）或本地构建

将 `orca-server-linux-x64.tar.gz` 放到 `/opt/orca-fleet/cache/`：

```bash
# 方式 1（推荐）：直接拉取 GHCR 预构建基础镜像（零现场编译；兼容旧标签 ghcr.io/libiucode/orca-claude-node:latest）
docker pull ghcr.io/libiucode/starcabin-node:latest
docker tag ghcr.io/libiucode/starcabin-node:latest orca-claude-node:v2

# 方式 2：在 VPS 现场构建镜像
cd /opt/orca-fleet && docker build -t orca-claude-node:v2 .
```

### B.4 配置每节点独立出口并添加节点

```bash
# 1. 编辑每节点独立住宅代理（权限已锁定 0600）并启动 Mihomo
nano /opt/orca-fleet/mihomo/config.yaml
cd /opt/orca-fleet && docker compose up -d mihomo

# 2. 添加节点（v2.5 默认在创建前自动执行 --preflight 校验 DoH/地区/SNI 分流，容器自带 local-doh-dns.py + NODE_USE_ENV_PROXY=1 + no-new-privileges + pids_limit=512 + gh/fd/sqlite3）
printf '%s\n' 'http://mihomo:10011' | /opt/orca-fleet/bin/add-instance.sh --neutral-names claude-1 16768 America/Los_Angeles -
/opt/orca-fleet/bin/egress-guard.sh --preflight --node claude-1 --mask-ip

printf '%s\n' 'http://mihomo:10012' | /opt/orca-fleet/bin/add-instance.sh --neutral-names claude-2 16769 America/New_York -
/opt/orca-fleet/bin/egress-guard.sh --preflight --node claude-2 --mask-ip

# 3. 锁定出口基准（防代理漂移熔断）
/opt/orca-fleet/bin/egress-guard.sh --lock-baseline

# 4. 对照 docs/SIGNIN_CHECKLIST.md（推荐用 scripts/init-firefox-signin-profile.sh 准备纯净 Firefox ESR Profile），在每个容器内由账号持有人本人登录一次 Claude
docker exec -it -u coder dev-claude-1 bash -lc 'claude auth login'

# 5. 检查服务端总览
/opt/orca-fleet/bin/fleet-status.sh --check-rtt
```

### B.5 客户端一键接入与 `doctor` 验收

推荐使用统一打包器（也可使用交互向导 `client/macos/install-macos.sh`、`client/linux/install-linux.sh`、`client/windows/install-windows.ps1`）：

```bash
bash scripts/pack-client.sh \
  --name my-dev-pc \
  --host root@203.0.113.10 \
  --mode docker-fleet \
  --nodes 5 \
  --scan-host
```

在客户端解压执行 `install-bundle.sh`（或 Windows `install-bundle.ps1`）后运行：

```bash
orca-claude doctor
orca-claude board
orca-claude fanout . -t "子任务 1" -t "子任务 2"
```
