<div align="center">

<p><img src="docs/assets/starcabin-logo.jpg" width="96" alt="StarCabin Logo" /></p>

# StarCabin · 星舱

**开箱即用的独立隔离远端 AI 编程工作站**

独立工作站隔离 · 固定网络出口 · 加密 DNS · 最小权限收口 · 全平台多入口接入

<p>
  <a href="#3-步快速开始">快速开始</a> ·
  <a href="#常用命令速查">常用命令</a> ·
  <a href="https://tongjiai.icu/">星舱商城</a> ·
  <a href="#交流群与联系">加入 QQ 群</a>
</p>

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-0f766e?style=flat-square" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-1e293b?style=flat-square" alt="Platforms: macOS, Linux, Windows" />
  <a href="https://tongjiai.icu/"><img src="https://img.shields.io/badge/%E6%98%9F%E8%88%B1%E5%95%86%E5%9F%8E-tongjiai.icu-2563eb?style=flat-square" alt="星舱商城 tongjiai.icu" /></a>
  <a href="#交流群与联系"><img src="https://img.shields.io/badge/QQ%20%E7%BE%A4-1109051183-0ea5e9?style=flat-square" alt="QQ 群 1109051183" /></a>
</p>

</div>

---

## 两条路径任选

| 路径 | 适合人群 | 上手方式 |
| --- | --- | --- |
| **开源自部署（免费）** | 有 Linux 服务器、希望完全自主掌控环境与隔离策略的个人与团队 | 按下方 [3 步快速开始](#3-步快速开始) 搭建，支持单舱免 Docker 与多舱隔离 Docker 两种模式 |
| **省心成品版（独享星舱）** | 不想折腾服务器、网络出口与运维配置，希望到手即用 | 直接访问 **[星舱商城 https://tongjiai.icu/](https://tongjiai.icu/)** 获取开箱即用的独享星舱 |

> 已有旧版 `orca-claude` / `us-claude` 客户端的设备无需更换命令，底层 CLI 与脚本保持完全向后兼容；已有 v2.8 及更早托管集群升级至 v2.9 时，请先阅读 [迁移与恢复](docs/ISOLATION.md#已有环境迁移)。

---

## 核心特性

- **单舱强隔离与最小权限收口**
  - 单舱单并发原子锁与只读根文件系统，隔离工作区与运行时目录，杜绝跨舱凭据混用。
  - 独立固定网络出口、内核级 Kill-Switch 防直连、容器内零能力 `_proxy` 桥接与本地加密 DNS（DoH Stub）。
  - 内置 `egress-guard` 多域一致性预检、出口基准锁、90 秒瞬断软租约与 `mihomo_config_check.py` 静态配置校验。
- **macOS / Linux / Windows 全平台客户端**
  - 原生支持 macOS（Bash / LaunchAgent）、Linux（Bash / systemd）、WSL2 以及纯原生 Windows PowerShell + OpenSSH（免 WSL）。
  - 一键生成设备专属接入包（`pack-client.sh`），一机一密、目标电脑粘贴 1 条命令自动配好私钥权限与后台隧道。
- **四入口无缝兼容**
  - **Web 工作台**：内置轻量零依赖 UsageHub + Web Agent Workspace，浏览器直连即可对话、看用量与查看配额。
  - **Orca 桌面端**：通过本地回环 SSH 隧道无感配对远端无头工作站。
  - **Cursor / VS Code Remote-SSH**：复用受限 SSH 隧道与工作区目录，即插即用。
  - **SSH 终端与 CLI**：`orca-claude` 命令行支持流式运行、代码审查、图片/视频安全附件与按任务编号取回结果。
- **内置 `doctor` 自检与配额看板**
  - `orca-claude doctor` 一键输出连通性、隧道、出口与配额采样状态；UsageHub 实时展示 5H/7D 窗口与节点健康度。

---

## 3 步快速开始

> 也可以直接把 **[安装与交接指南](AGENT_INSTALL.md)**（或主分支原文 [AGENT_INSTALL.md](https://raw.githubusercontent.com/libiucode/starcabin/main/AGENT_INSTALL.md)）交给你的 AI 助手按步骤协助完成部署与验收。

### 第 1 步：环境准备

- **服务端**：一台 Ubuntu 22.04/24.04 或 Debian 11/12 Linux 服务器（单舱免 Docker 模式最低 `2C2G` 即可；多舱隔离 Docker 模式推荐 `4C8G+`）。
- **本机电脑**：macOS、Linux、WSL2 或 Windows 10/11（需安装 OpenSSH、Git 与 Python 3.9+）。
- **合规登录**：仅使用本人合法授权的账号与服务，所有登录授权均由账号持有人亲自完成；登录前建议核对 [登录检查清单](docs/SIGNIN_CHECKLIST.md) 与 `platform.claude.com` 等官方域名（可选用 `scripts/init-firefox-signin-profile.sh` 或 Windows `client/windows/init-firefox-signin-profile.ps1` 创建纯净 Firefox ESR 独立配置）。

### 第 2 步：服务端部署（单舱免 Docker / 多舱 Docker 二选一）

SSH 登录你的服务器（示例占位符请替换为真实 `YOUR_SERVER_IP` 与 `your-user`）：

```bash
git clone https://github.com/libiucode/starcabin.git
cd starcabin
```

**方式 A：单舱免 Docker 模式（推荐个人快速上手）**

```bash
# 可先加 --dry-run 预览；加 --enable-usage-hub 同时开启纯 Node.js Web 看板（仅监听 127.0.0.1:18790）
sudo bash server/setup-server.sh --mode single --enable-usage-hub
```

**方式 B：多舱隔离 Docker 模式（团队 / 多工作站物理隔离）**

```bash
# 初始化宿主机网络、Kill-Switch 与隔离组件（完整上线步骤见 docs/ISOLATION.md）
sudo bash server/setup-server.sh --mode docker-fleet

# 直接拉取 GHCR 预构建基础镜像（零现场编译）
docker pull ghcr.io/libiucode/starcabin-node:latest
```

详细配置项、声明式清单 `server/stack.example.env` 与分步说明请见 **[快速上手文档](docs/QUICKSTART.md)** 与 **[托管操作手册](docs/ISOLATION.md)**。

### 第 3 步：本机接入与 `doctor` 自检

在服务端为目标电脑生成一键接入包（支持 macOS / Linux / WSL2 `.tar.gz` 与 Windows `.zip`）：

```bash
bash scripts/pack-client.sh \
  --name my-laptop \
  --host your-user@YOUR_SERVER_IP \
  --mode single \
  --scan-host
```

将公钥片段加入服务端 `~/.ssh/authorized_keys` 后，把接入包拷贝到本机执行 1 条命令：

```bash
# macOS / Linux / WSL2
tar -xzf orca-client-my-laptop.tar.gz && bash orca-client-my-laptop/install-bundle.sh
```

```powershell
# 原生 Windows PowerShell（无需 WSL）
powershell -ExecutionPolicy Bypass -File .\orca-client-my-laptop\install-bundle.ps1
```

安装完成后运行自检与状态验收：

```bash
orca-claude capabilities --json
orca-claude doctor --json
orca-claude status --fresh --json
```

更多平台细节见 **[Windows 保姆级指南](docs/WINDOWS.md)**、**[UsageHub 看板文档](docs/DASHBOARD.md)**、**[批量交付 SOP](docs/DELIVERY.md)** 与 **[架构说明](docs/ARCHITECTURE.md)**。

---

## 常用命令速查

| 命令 | 作用 |
| --- | --- |
| `orca-claude capabilities --json` | 查询当前客户端模式、协议版本与启用能力 |
| `orca-claude doctor` / `orca-claude doctor --json` | 一键自检 SSH 隧道、远端服务、出口与环境健康度 |
| `orca-claude status --fresh --json` | 实时刷新并查看各工作站节点状态、配额与采样时间 |
| `orca-claude egress-check --preflight --mask-ip` | 执行出口 IP、加密 DoH DNS 与多域一致性预检 |
| `orca-claude work . --repo demo --include src --review --prompt '检查异常处理' --dry-run` | 仅在本地预演受控任务打包范围，不提交远端 |
| `orca-claude work . --repo demo --include src --review --prompt '检查异常处理' --json` | 向隔离工作站提交只读审查或隔离开发任务 |
| `orca-claude runs --json` | 列出近期任务编号与状态，断线后可据此恢复取回 |
| `orca-claude result --run-id "$RUN_ID"` | 获取指定任务的执行报告与校验回执 |
| `orca-claude pull . --repo demo --run-id "$RUN_ID"` | 交付校验通过后拉取变更到独立 `us-fleet/<任务编号>` 分支 |
| `orca-claude tunnels status` | 检查本机回环 SSH 隧道运行状态（全平台通用） |

---

## 常见问题（FAQ）

<details>
<summary><strong>1. 单舱免 Docker 模式和多舱 Docker 模式该怎么选？</strong></summary>

- **1 个账号 / 轻量个人服务器（2C2G 起）**：优先选 `--mode single`，无需 Docker、内存占用低，同样具备独立非 root 用户、`_proxy` 代理隔离、用户级 Kill-Switch 与原生 UsageHub。
- **多工作站 / 团队受控开发与审查**：选 `--mode docker-fleet`，提供独立容器与出口、只读根文件系统、按项目授权网关、无网络一次性测试容器与可核对的交付回执。

</details>

<details>
<summary><strong>2. 为什么仓库改名为 StarCabin（星舱），但 CLI 命令还是 <code>orca-claude</code>？</strong></summary>

为了确保所有既有脚本、LaunchAgent、systemd 服务、Windows 计划任务以及自动化工具无缝升级不中断，底层 CLI 入口（`orca-claude` / `us-claude`）和既有 GHCR 镜像名均保持向后兼容，同时新增 `starcabin-node` 与 `starcabin-usage-hub` 镜像标签。

</details>

<details>
<summary><strong>3. Windows 电脑一定要装 WSL2 吗？</strong></summary>

不需要。纯原生 Windows 10/11 使用系统自带 OpenSSH + PowerShell 即可通过 `install-bundle.ps1` 一键完成密钥权限加固（`icacls`）、后台隧道计划任务与 `orca-claude doctor` 验收；如果偏好极速 SSH 复用体验，也可以使用 WSL2 路线。详情见 [Windows 指南](docs/WINDOWS.md)。

</details>

<details>
<summary><strong>4. 为什么默认不暴露 16768 / 18790 端口到公网？</strong></summary>

最小权限与零公网暴露面是星舱的核心安全基线。所有工作站端口和 UsageHub Web 看板都只绑定在服务端回环地址 `127.0.0.1`，仅通过每台设备独立的受限 SSH 隧道转发到本机访问，单台设备吊销只需移除一行 `authorized_keys`。

</details>

<details>
<summary><strong>5. 如何运行离线测试与提交前隐私扫描？</strong></summary>

在仓库根目录执行：

```bash
bash tests/run-all.sh
bash scripts/secret-scan.sh
```

完整离线测试需要 Python 3.9+、Bash、Git、OpenSSH 工具以及支持 `node:sqlite` 的 Node.js 22.13+。

</details>

---

## 交流群与联系

欢迎加入交流群分享自部署经验、反馈问题，或访问星舱商城了解省心成品方案：

- **QQ 交流群**：`1109051183`
- **星舱商城**：[https://tongjiai.icu/](https://tongjiai.icu/)

---

<sub>安全与合规边界：请仅在获得合法授权的项目、账号与服务器环境中使用本项目。容器共享宿主机内核，跨不信任主体请使用独立虚拟机或物理主机。</sub>
