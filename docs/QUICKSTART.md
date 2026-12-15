# 15 分钟小白从零搭建指南（Quickstart）

本指南带你从零开始，在一台 Linux VPS 上搭起多账号隔离的 **Orca + Claude Code** 集群，并在自己的电脑（macOS / Linux / Windows）上跑通第一条 `orca-claude work` 命令。

---

## 准备清单

1. **一台 Linux VPS**（推荐 Ubuntu 22.04/24.04 或 20.04，4 vCPU / 8 GB+ 内存可稳定运行 4–5 个节点；2 vCPU / 4 GB 可先跑 1–2 个节点），已安装 Docker 与 `docker compose` 插件。
2. **干净的独立出口代理**（每增加 1 个 Claude 账号，准备 1 条独立干净的住宅/ISP 代理，支持 SOCKS5 / HTTP / Shadowsocks / VLESS 等 Mihomo 支持的任意协议）。
3. **本地电脑已安装 Orca 桌面客户端**（macOS / Linux / Windows 均可）。
4. **Orca Headless Linux Server 安装包**（`orca-server-linux-x64.tar.gz`，与你本地 Orca 版本匹配）。

---

## 第一阶段：在 Linux VPS 上初始化服务端（约 8 分钟）

### 1.1 拉取仓库并运行一键初始化

SSH 登录你的 Linux VPS（以 `root` 身份）：

```bash
git clone https://github.com/libiucode/orca-claude.git
cd orca-claude
sudo bash server/setup-server.sh
```

脚本会自动完成：
- 检查 `docker`、`docker compose`、`python3`、`git`、`iptables`；
- 创建 `/opt/orca-fleet` 目录结构并安装全部 V2 调度与流式引擎脚本；
- 配置开机自启的 `orca-killswitch.service`（内核级阻断容器直连外网）；
- 交互式询问是否启用 **TCP BBR/fq** 与 **sshd 低延迟调优**（强烈建议都选 `y`，会先执行 `sshd -t` 校验再平滑重载）。

### 1.2 构建安全加固节点镜像

将 `orca-server-linux-x64.tar.gz` 上传到 `/opt/orca-fleet/cache/`，然后构建镜像：

```bash
cd /opt/orca-fleet
docker build -t orca-claude-node:v2 .
```

> 镜像内会自动安装 Node.js 22、官方原生 Claude Code CLI、`gost v3.3.3`、Headless Orca Server 与无凭据 RTT 探针。

### 1.3 配置每个节点的独立出口代理并启动 Mihomo

编辑 `/opt/orca-fleet/mihomo/config.yaml`（权限已锁定 `600`），把示例中的 `203.0.113.x` 替换为你自己的独立住宅代理，每个监听端口（`10011`、`10012`……）绑定一条独立出口：

```bash
nano /opt/orca-fleet/mihomo/config.yaml
cd /opt/orca-fleet
docker compose up -d mihomo
```

### 1.4 添加第 1 个（及更多）隔离节点并验通出口

```bash
# 添加 claude-1（本地端口 16768，美西时区，走 mihomo 10011 出口）
/opt/orca-fleet/bin/add-instance.sh claude-1 16768 America/Los_Angeles http://mihomo:10011

# 校验出口 IP 归属与纯净度（确认 hosting=false 且不是 VPS 机房 IP！）
/opt/orca-fleet/bin/check-egress.sh claude-1
```

需要添加第 2、3 个节点时，端口与代理依次递增即可：

```bash
/opt/orca-fleet/bin/add-instance.sh claude-2 16769 America/New_York http://mihomo:10012
/opt/orca-fleet/bin/check-egress.sh claude-2
```

> **安全自检**：执行 `ss -tlnp | grep 16768`，确认只监听 `127.0.0.1:16768`（绝不能是 `0.0.0.0`）。

### 1.5 在每个容器内完成 Claude 账号登录（每个账号只需做一次）

```bash
docker exec -it -u coder orca-claude-1 bash -lc 'claude auth login'
```

按终端提示打开登录链接完成 OAuth 授权。之后运行一次状态与出口延迟体检：

```bash
/opt/orca-fleet/bin/fleet-status.sh --check-rtt
```

看到 `KillSwitch=ON | Mihomo=running | Ready=1/1` 且显示 `RTT=xxxms(LAX/ORD)` 即说明服务端 100% 就绪！

---

## 第二阶段：在本地电脑安装客户端（约 5 分钟）

在本地电脑克隆本仓库，按你的系统执行对应向导：

- **macOS**：
  ```bash
  bash client/macos/install-macos.sh
  ```
- **Linux**：
  ```bash
  bash client/linux/install-linux.sh
  ```
- **Windows**：请直接查阅 **[docs/WINDOWS.md](WINDOWS.md)**（提供 **WSL2 推荐路线** 与 **零 WSL 原生 PowerShell 路线** 完整教程）。

向导会自动帮你：
1. 生成专用 `ed25519` SSH 密钥并引导上传公钥到 VPS；
2. 用 `ssh-keyscan` 固定服务器指纹到 `known_hosts`；
3. 写入 `~/.config/orca-claude/config.env`（Windows 原生为 `config.ps1`）；
4. 安装 `orca-claude` 命令到 PATH；
5. 启动**按端口拆分的持久化独立 SSH 隧道**（每个节点独立 TCP 连接，彻底消除跨节点卡顿）。

---

## 第三阶段：配对 Orca 并跑通第一条命令（约 2 分钟）

### 3.1 验证隧道与集群状态

```bash
orca-claude mux warm     # macOS/Linux/WSL2 预热持久化复用连接
orca-claude status       # 应看到所有隧道端口与节点 READY 状态
```

### 3.2 将远端节点配对到本地 Orca 桌面端

```bash
orca-claude pair claude-1
# 如有多个节点依次执行：
orca-claude pair claude-2
```

配对完成后，打开 Orca 桌面客户端侧边栏即可看到 `us-claude-1`、`us-claude-2` 等独立远程环境。

### 3.3 跑通第一条流式命令与一键开发闭环

```bash
# 1. 轻量流式冒烟测试（实时看到选号、TTFB 与流式回显）
orca-claude run --stream "Reply only OK"

# 2. 进入任意本地 Git 项目，一键推送 -> 选号 -> 执行 -> 拉回本地独立分支
cd ~/my-project
orca-claude work . "阅读 README 并帮我补充一个环境变量说明表格"

# 3. 审阅改动并合并（默认绝不直接改写你的主分支，结果保存在 us-fleet/<时间戳> 分支）
git diff HEAD us-fleet/<时间戳>
git merge us-fleet/<时间戳>
```

恭喜！你已经拥有一套企业级隔离与自动接力的多账号 Claude 集群。
