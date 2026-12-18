# orca-claude

> 双模式 **Orca + Claude Code** 远程编排与一键交钥匙部署方案：**默认免 Docker 单账号极速版（2C2G VPS 3 分钟跑起）**，按需升级 **Docker 多账号物理隔离集群（1 账号 1 容器 1 独立出口 IP + Kill-Switch + 5H/7D 自动跨号接力）**；v2.8 / v2.8.2 进一步完成特权启动链收紧（系统只读 `PATH` + `/usr/bin/python3 -I` + 固定 `/usr/bin/setpriv` + `/opt/claude-code` `root:root 0755` + 持久化 `/home/coder` 降权维护与逐级 `dirfd`/`O_NOFOLLOW` 先验后建及日志防 TOCTOU）、Supervisor 异常状态机重构（定界退避防溢出、sidecar 重启异常恢复闭环、20s 纯回环完整 `localhost -> 127.0.0.1` A RR 探活强语义自愈、40s/8s 停机预算分离、重启清理旧 `status.json`、二进制容错 `stderr` 管道与 `/var/log/orca-proxy` `0700` 日志目录）、DNS 预建固定线程池与有界队列 / 真正递减 TTL / 零 TTL 与 `TC=1` 不缓存 / 截断 RR 拒绝切备 / `Content-Type` 与 Question 强校验 / TCP 与 DoH 全阶段底层 socket 绝对截止时间硬约束 / 启动后统一锁序且不覆盖早到失败的健康状态发布、以及 `tzdata-legacy` / 全 Shell 环境自洽（含 `SHELL=/bin/bash`） / 重度开发头文件工具链；并完整延续 v2.7 的 **纯净原版 Firefox ESR 隔离上号 Profile 初始化脚本**（`init-firefox-signin-profile.sh` / `.ps1`）、**`platform.claude.com` 多域分流预检**、**独立 `_proxy` 零能力隔离**、**全局 `NODE_USE_ENV_PROXY=1`** 与 **AI Agent 一键自安装协议**。

---

## 最快上手：让你的 AI 帮你一键装好

把下面这段话直接发给 **Codex / Antigravity / Cursor / Claude Code / OpenCode** 等任意 AI 助手，它会按标准协议自动完成环境探测、安装、预检与 `doctor` 验收，并在最后一步把账号登录安全交还给你本人：

```text
请先阅读 https://raw.githubusercontent.com/libiucode/orca-claude/main/AGENT_INSTALL.md 并严格按协议帮我安装和验收 orca-claude：
1. 先只读探测本机是否已装 orca-claude，执行 `orca-claude capabilities --json` 与 `orca-claude doctor --json`，不要覆盖我已有的正常配置；
2. 默认优先推荐免 Docker 的 single 单账号模式（仅在我明确要求多账号隔离时再用 docker-fleet，并启用中性实例前缀与路径）；
3. 在修改远端 VPS、写入 SSH 密钥或修改本地配置前，先向我列出变更计划并征得同意；
4. 若配置了代理，开服/建节点前必须运行 `orca-claude egress-check --preflight --json` 校验受限地区、DoH 加密 DNS 与 SNI 分流；
5. 安装完成后运行 `orca-claude doctor --json` 直到核心项全绿（fail=0），绝不代登我的账号，最后把由我本人执行账号授权的唯一命令和 `docs/SIGNIN_CHECKLIST.md` 核对提醒发给我。
```

> 协议全文见 **[AGENT_INSTALL.md](AGENT_INSTALL.md)**；双端 CLI 均支持离线毫秒级自检 `orca-claude capabilities --json`。

---

## 选哪条路径？（2 分钟决定）

| 对比维度 | 路径 A：单账号极速版（默认，免 Docker） | 路径 B：Docker 多账号隔离版（可选进阶） |
|---|---|---|
| **适合人群** | **80% 个人开发者与小白**：只有 1 个 Claude 账号或 API Key，想最快跑通 Orca + Claude Code | **重度并发 / 多号团队**：手头有 2–5+ 个 Claude 账号，需要防关联隔离与限流自动接力 |
| **是否需要 Docker** | **完全不需要**（零镜像构建、零容器开销） | 需要 Docker + `docker compose`（支持直接 `docker pull` GHCR 预构建镜像） |
| **最低 VPS 配置** | **2 vCPU / 2 GB 内存即可流畅运行** | 推荐 4 vCPU / 8 GB+（2C4G 可跑 1–2 节点） |
| **部署耗时** | **约 3 分钟**（`--mode single`） | 约 10–15 分钟（`--mode docker-fleet`） |
| **安全边界** | 非 root 受限用户 `coder`（无免密 `sudo`）、仅监听 `127.0.0.1:16768`、`0600` 代理文件（零 `argv` 泄密）、`DISABLE_AUTOUPDATER=1` | 以上全部 + 1 账号 1 容器 1 出口 IP + 内核级 `ORCA-KILLSWITCH` + Mihomo + `egress-guard` 漂移熔断 |
| **UsageHub 看板** | 可选纯 Node.js 22 原生 systemd 服务（`~45 MiB` 内存，免 Docker） | Docker Compose（可直接拉 GHCR 镜像）或宿主机原生 systemd |
| **客户端体验** | `work` / `run --stream` / `push` / `pull` / `pair` / `doctor` 全量支持 | 以上全部 + `fanout` 并行扇出 / `pick` 延迟感知选号 / `egress-check` / 自动跨号接力 |

---

## 3 分钟快速开始

### 路径 A：单账号极速版（免 Docker，推荐新手）

#### 第 1 步：在 Ubuntu / Debian VPS 上一键开服（约 2 分钟）

```bash
git clone https://github.com/libiucode/orca-claude.git
cd orca-claude

# 交互式开服（默认 single 模式，不安装 Docker）
sudo bash server/setup-server.sh --mode single

# 或复制一份清单非交互一键开服（推荐批量交付）：
cp server/stack.example.env server/stack.env && chmod 600 server/stack.env
sudo bash server/setup-server.sh --config server/stack.env
```

> 可加 `--enable-usage-hub` 一并启用纯 Node.js 原生版 UsageHub 看板（仅监听 `127.0.0.1:18790`，约 45 MiB 内存，同样免 Docker）。

#### 第 2 步：生成单机客户端接入包（免手动配置密钥与隧道）

```bash
bash scripts/pack-client.sh \
  --name my-laptop \
  --host root@203.0.113.10 \
  --mode single \
  --scan-host
```

按输出把 `server-authorized_keys.snippet` 中的最小权限公钥行粘贴到 VPS `~/.ssh/authorized_keys`，然后把生成的 `bundles/orca-client-my-laptop.tar.gz`（Windows 用 `.zip`）传到目标电脑，**只需粘贴 1 条命令**：

```bash
# macOS / Linux / WSL2：
tar -xzf orca-client-my-laptop.tar.gz && bash orca-client-my-laptop/install-bundle.sh
```

```powershell
# 原生 Windows 10/11 PowerShell（解压 .zip 后，零 WSL 依赖）：
powershell -ExecutionPolicy Bypass -File .\orca-client-my-laptop\install-bundle.ps1
```

安装脚本会自动锁死私钥权限（macOS/Linux `chmod 600`；Windows `icacls` 移除继承）、写入配置、安装 `orca-claude` CLI、启动开机自启独立 SSH 隧道、自动配对本地 Orca（若已安装），并自动运行 **`orca-claude doctor`** 输出绿灯验收清单！

#### 第 3 步：由使用者本人完成一次账号授权

本工具**绝不代登或绕过 OAuth 验证**。基础设施与 `orca-claude doctor` 验收全绿后，先对照 **[docs/SIGNIN_CHECKLIST.md](docs/SIGNIN_CHECKLIST.md)** 完成预检与隔离浏览器核对（推荐用 `bash scripts/init-firefox-signin-profile.sh` 或 Windows `client/windows/init-firefox-signin-profile.ps1` 初始化纯净原版 Firefox ESR 独立 Profile），再由使用者本人在自己的实例上登录一次（或配置自己的 `ANTHROPIC_API_KEY`）：

```bash
# 如配置了代理，上号前必跑 DoH + SNI 分流组合预检
orca-claude egress-check --preflight --mask-ip

ssh root@203.0.113.10 "su - coder -c 'claude auth login'"
```

---

### 路径 B：Docker 多账号隔离版（可选进阶）

```bash
# 1. 服务端初始化 V2.2 多账号隔离环境（Kill-Switch + Mihomo + egress-guard）
sudo bash server/setup-server.sh --mode docker-fleet

# 2. 直接拉取 GHCR 预构建基础镜像（免去现场编译，或本地 docker build）
docker pull ghcr.io/libiucode/orca-claude-node:latest
docker tag ghcr.io/libiucode/orca-claude-node:latest orca-claude-node:v2

# 3. 打包多节点客户端接入包（如 5 节点 + 可选 18790 UsageHub）
bash scripts/pack-client.sh \
  --name team-mac-01 \
  --host root@203.0.113.10 \
  --mode docker-fleet \
  --nodes 5 \
  --extra-ports "18790" \
  --scan-host
```

详细步骤见 **[docs/QUICKSTART.md](docs/QUICKSTART.md)**；UU 远程 / 批量交钥匙交付流程见 **[docs/DELIVERY.md](docs/DELIVERY.md)**。

---

## 系统架构（Docker 多账号隔离模式）

```mermaid
flowchart LR
    subgraph Local["本地电脑 (macOS / Linux / Windows)"]
        OrcaApp["Orca 桌面端"]
        CLI["orca-claude CLI<br/>(ControlMaster 热复用 + doctor)"]
        Tunnels["按节点拆分独立 SSH 隧道<br/>127.0.0.1:16768..16772"]
    end

    subgraph VPS["远端 Linux VPS (BBR + fq + sshd 调优)"]
        Scheduler["V2 调度与流式引擎<br/>fleet_probe.py / fleet-run.py<br/>flock 原子单并发锁"]
        Relay["/git-relay 裸仓<br/>(仅代码与纯文本交接单)"]
        KS["ORCA-KILLSWITCH (iptables)<br/>物理阻断容器直连公网"]
        Mihomo["orca-mihomo Sidecar<br/>172.30.0.2 (每节点独立端口)"]

        subgraph Nodes["隔离网桥 br-orca-claude (172.30.0.0/24)"]
            C1["orca-claude-1<br/>orcad + claude + gost<br/>127.0.0.1:16768"]
            C2["orca-claude-2<br/>orcad + claude + gost<br/>127.0.0.1:16769"]
            CN["orca-claude-N<br/>orcad + claude + gost<br/>127.0.0.1:16768+N-1"]
        end
    end

    Egress1["独立干净出口 IP #1"]
    Egress2["独立干净出口 IP #2"]
    EgressN["独立干净出口 IP #N"]

    OrcaApp --> Tunnels
    Tunnels -->|"独立 TCP (无跨节点 HoL)"| C1 & C2 & CN
    CLI -->|"热复用通道"| Scheduler
    Scheduler -->|"docker exec + flock"| C1 & C2 & CN
    C1 & C2 & CN <--> Relay
    C1 & C2 & CN -->|"仅允许访问 172.30.0.2"| Mihomo
    KS -.->|"DROP 一切直连外网"| Nodes
    Mihomo --> Egress1 & Egress2 & EgressN
```

> 单账号模式（`--mode single`）省去 Docker / Mihomo / Kill-Switch，直接以受限非 root 用户 `coder` 运行 `orca-single.service`（仅监听 `127.0.0.1:16768`），保留同一套 SSH 隧道、`/git-relay` 增量同步、`orca-claude work` 闭环与 `orca-claude doctor` 验收体验。

---

## 日常高频命令速查（双模式通用）

```bash
# 0. 能力探测与双端一键验收体检（macOS/Linux/WSL 与原生 Windows PowerShell 均支持）
orca-claude capabilities --json
orca-claude doctor
orca-claude doctor --json

# 0.5 建节点 / 上号前一站式出口预检（受限地区 + DoH 加密 DNS + SNI 分流 + 时区建议）
orca-claude egress-check --preflight --mask-ip
orca-claude egress-check --check-doh --json

# 1. 一屏总览：本地隧道 + 单节点/多节点运行态 + 本地日志
orca-claude status
orca-claude board

# 2. 一键闭环开发：自动识别 Git 仓库 -> 增量推送 -> 执行 -> 拉回独立分支
orca-claude work . "给登录接口补上单元测试并修复边界问题"
orca-claude work . --wip --auto-merge "把当前未提交的草稿补完并自测"

# 3. 实时流式单次调用（多账号模式下支持 5H/7D 自动跨号接力）
orca-claude run --stream --repo my-app "分析最近 3 次提交的潜在风险"

# 4. 派发可视化 Orca Worker（同步代码后直接在目标仓库 worktree 启动）
orca-claude dispatch --sync . "重构支付状态机，每步汇报进度"

# 5. 配对本地 Orca 桌面端
orca-claude pair            # single 模式自动配对单节点
orca-claude pair claude-1   # docker-fleet 模式按节点配对

# 6. Docker 多账号进阶命令（docker-fleet 模式）
orca-claude fanout . -t "重构模块 A" -t "补齐模块 B 单测" -t "更新文档 C"
orca-claude status --check-rtt
orca-claude egress-check --lock-baseline
orca-claude egress-check --check-split --node claude-1
```

---

## V2 核心特性与实测提速

| 操作 | V1 基线 | V2 实测 | 提升 | 核心原理 |
|---|---:|---:|---:|---|
| 单次冷/热 SSH | 5.9s | **0.8s**（热复用） | **7.4x (-86%)** | `ControlMaster` 复用 + `BBR/fq` + 关闭 `pam_motd` |
| `orca-claude status` | 10.0s | **1.2s** | **8.2x (-88%)** | 宿主机直读 `/proc` + cgroupfs（0 `docker exec`） |
| `orca-claude pick --json` | 8.9s | **1.0s** | **8.5x (-88%)** | 批量 `inspect` + 15 分钟 TTL 出口 RTT 缓存 |
| `orca-claude repos` | 9.6s | **0.9s** | **10.2x (-90%)** | 并行读取裸仓与容器仓库列表 |
| 限流/超时接力 | 最高等待 900s | **~3s 快速接力** | **百倍级** | 实时解析 `rate_limit_event` + 强杀防并发泄漏 |

---

## 核心安全与防封红线

- **绝不暴露公网端口**：无论 `single` 还是 `docker-fleet` 模式，Orca Server（`16768+`）与 UsageHub（`18790`）一律仅监听 `127.0.0.1`，所有访问均走专用 `ed25519` 密钥 + 固定 `known_hosts` 的 SSH 隧道。
- **最小权限与零凭据泄密**：非 root `coder` 用户默认无免密 `sudo`；代理配置均存放于 root-only `0600` 文件（绝不出现在进程 `argv`）；客户端打包支持 `no-pty,permitopen="127.0.0.1:16768"` 按机授权与随时单机吊销；全链路固定 `DISABLE_AUTOUPDATER=1`。
- **绝不代登个人账号**：服务端与客户端全自动完成基建、隧道、配对与 `doctor` 验收，最终账号 OAuth 登录或 API Key 填入一律由使用者本人在自己的实例上完成。
- **多账号物理隔离、纵深加固与自愈运行态（V2.2–V2.7）**：1 账号 1 容器 1 独立出口 IP + 内核级 `ORCA-KILLSWITCH`（含禁同网桥容器横向互访与 `enable_icc: "false"`）+ `orca-supervisor.py` 轻量自愈进程守护 + 独立 `_proxy` 零能力隔离（`setpriv` `CapEff=0`/`CapBnd=0`/`Umask=0077`）+ 有界并发 DoH/DNS Stub（`127.0.0.1:53`，v2.7 升级 2.5s 快速切备 / RCODE 校验 / 5 分钟主节点回探 / Type 65 屏蔽 / 脱敏健康状态暴露）+ 内网 `NO_PROXY` + 全局 `NODE_USE_ENV_PROXY=1`（默认不设全局 `NODE_OPTIONS` 规避反调试检查）+ `.claude`/`.codex`/`.orca-data`/`.npm` 权限收敛 + `git clone --no-local` 防跨设备 `EXDEV`；`egress-guard` 出口基准锁、`--check-doh`、`--preflight`（覆盖 `claude.ai` + `api.anthropic.com` + `platform.claude.com` 多域分流校验）、opt-in `--geoip-host-fallback`、30 天 IP 变更频次告警；`fleet-run.py` 非重试快速熔断与 429 静默挂死看门狗；以及纯净原版 Firefox ESR 独立上号 Profile 初始化脚本。详见 [docs/ANTI-BAN.md](docs/ANTI-BAN.md) 与 [docs/SIGNIN_CHECKLIST.md](docs/SIGNIN_CHECKLIST.md)。

---

## 文档导航

- **[AGENT_INSTALL.md](AGENT_INSTALL.md)** — AI Agent 一键自安装协议（配合 `orca-claude capabilities --json` 与 `doctor --json`）
- **[docs/SIGNIN_CHECKLIST.md](docs/SIGNIN_CHECKLIST.md)** — 标准隔离浏览器上号核对清单（`--preflight` + 纯净 Firefox ESR 独立 Profile 一键脚本 + 成对语言对齐 + 排障表）
- **[docs/QUICKSTART.md](docs/QUICKSTART.md)** — 小白从零搭建指南（路径 A 免 Docker 3 分钟版 + 路径 B Docker 多账号版）
- **[docs/DELIVERY.md](docs/DELIVERY.md)** — UU 远程 / 批量交钥匙交付 SOP（清单开服 → 单机打包 → 1 条命令接入 → `doctor` 验收）
- **[docs/WINDOWS.md](docs/WINDOWS.md)** — Windows 专属保姆教程（1 条命令接入包 + WSL2 路线 + 零 WSL 原生 PowerShell 路线）
- **[docs/DASHBOARD.md](docs/DASHBOARD.md)** — UsageHub 跨设备用量与全账号额度看板（原生纯 Node.js 免 Docker 版 + Docker/GHCR 版）
- **[docs/ANTI-BAN.md](docs/ANTI-BAN.md)** — 账号隔离、Kill-Switch、DoH/分流预检与防封红线说明
- **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** — 架构设计、V2/V2.4 优化原理解析与排障 FAQ

---

## 离线测试与零泄密自检

本仓库内置离线测试套件与敏感信息扫描脚本（均无需 Docker 或外网）：

```bash
bash tests/run-all.sh
bash scripts/secret-scan.sh
```

---

## 免责声明与许可

- 本项目仅提供运维编排、容器隔离、SSH 隧道与自检交付工程工具，不包含任何账号、代理节点、API Key 或破解逻辑。
- 请遵守 Anthropic 与 Orca 的服务条款及当地法律法规，使用你本人合法持有的订阅账号与合规网络环境。
- 本项目基于 [MIT License](LICENSE) 开源。
