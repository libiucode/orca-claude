# orca-claude

> 多账号物理隔离的 **Orca + Claude Code** 远程编排集群：支持 **1 账号 1 容器 1 独立出口 IP**、内核级防直连 Kill-Switch、**5H/7D 限流自动跨号接力**、实时流式回显与 **macOS / Linux / Windows** 全平台一键部署。

---

## 解决什么问题？

当你手头有多个 Claude 订阅账号，希望用 **Orca** 或终端把真实研发任务交由官方原生 **Claude Code CLI** 执行时，通常会遇到四个痛点：

1. **封号风险高**：多个账号共用宿主机 IP、共用代理或同一账号并发跑多个任务，极易触发风控。
2. **限流中断痛**：单个 Pro/Max 账号触发 5 小时或 7 天限流后，长任务被迫中断，要手动换号并重新搬运代码上下文。
3. **跨洋卡顿慢**：每次 CLI 调用冷建 SSH、多节点共用单条 TCP 隧道互相队头阻塞（HoL）、串行 `docker exec` 探测耗时动辄 10 秒以上。
4. **手工同步烦**：每次改代码都要手动 `push` → 选号 → `run` → `pull` → 合并，极易漏推或串分支。

**`orca-claude` V2 一站式解决以上全部问题**：每个账号关在独立 Docker 容器中并锁死专属出口代理；通过本地只读共享 `/git-relay` 裸仓做代码与 WIP 接力；一条 `orca-claude work` 即可自动完成「增量推送 → 按亲和/额度/延迟智能选号 → 实时流式执行与自动跨号接力 → 安全拉回独立分支」。

---

## 系统架构

```mermaid
flowchart LR
    subgraph Local["本地电脑 (macOS / Linux / Windows)"]
        OrcaApp["Orca 桌面端"]
        CLI["orca-claude CLI<br/>(ControlMaster 热复用)"]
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

---

## V2 核心特性与实测提速

V2 版本整合了跨洋传输、宿主机并行探测、流式运行引擎、出口 RTT 感知路由与一键闭环 UX 五大维度的优化（跨洋实测基准对比）：

| 操作 | V1 基线 | V2 实测 | 提升 | 核心原理 |
|---|---:|---:|---:|---|
| 单次冷/热 SSH | 5.9s | **0.8s**（热复用） | **7.4x (-86%)** | `ControlMaster` 复用 + `BBR/fq` + 关闭 `pam_motd` |
| `orca-claude status` | 10.0s | **1.2s** | **8.2x (-88%)** | 宿主机直读 `/proc` + cgroupfs（0 `docker exec`） |
| `orca-claude pick --json` | 8.9s | **1.0s** | **8.5x (-88%)** | 批量 `inspect` + 15 分钟 TTL 出口 RTT 缓存 |
| `orca-claude repos` | 9.6s | **0.9s** | **10.2x (-90%)** | 并行读取裸仓与容器仓库列表 |
| 限流/超时接力 | 最高等待 900s | **~3s 快速接力** | **百倍级** | 实时解析 `rate_limit_event` + 容器内 PID 强杀防并发泄漏 |
| 节点选路策略 | 仅看额度与 LRU | **延迟感知加权** | **自动选快号** | `--mode interactive` 优先低 RTT 节点，`batch` 消化高 RTT 节点 |

---

## 核心防封红线

- **物理一机一号一 IP**：每个容器独立 `/home/coder`、独立时区、独立代理端口，禁用 IPv6。
- **内核级 Kill-Switch**：`DOCKER-USER -> ORCA-KILLSWITCH` 在内核层拦截隔离网桥所有直连公网流量，哪怕代理崩溃也绝不泄露宿主机机房 IP。
- **单账号严格单并发**：宿主机 `flock(LOCK_EX|LOCK_NB)` 原子锁 + 实时进程/会话活跃检测；超时或中止时强制清理容器内 `claude` PID 后再释放锁，杜绝幽灵并发。
- **零凭据共享与最小权限容器（V2.2）**：各容器 `.claude/` 凭据绝不跨容器复制或写入 Git；`orca-claude-node:v2` 默认关闭 `coder` 免密 `sudo`（`ORCA_CODER_SUDO=0`），上游代理改由宿主机 `root:root 0600` 只读挂载至 `/run/secrets/egress_proxy_url`（`EGRESS_PROXY_URL_FILE`），彻底移出 `Config.Env` 与 `.env`，`gost` 通过 `0600` 配置文件启动，凭据不在 `argv` 也不对 `coder` 可见；全链路固定 `DISABLE_AUTOUPDATER=1`。
- **出口基准锁与 Fail-Closed 漂移熔断（V2.2）**：`egress-guard` 使用 `--no-keepalive` 短连接顺序巡检各节点出口 IP/国家/ASN 并锁定至 `0600` 基准文件；遇瞬时超时自动 2s 原位复测 1 次，遇确定性漂移、国家识别失败或代理鉴权拒收自动通过 `flock` 暂停该节点派发（`egress_drift:*`），并支持 `--check-split` 低频分流检测。

完整安全清单见 [docs/ANTI-BAN.md](docs/ANTI-BAN.md)。

---

## 15 分钟快速开始

### 第 1 步：服务端部署（Linux VPS）

```bash
git clone https://github.com/libiucode/orca-claude.git
cd orca-claude
sudo bash server/setup-server.sh
```

按脚本提示完成：放入 Orca Linux Server 包 → 构建镜像 `orca-claude-node:v2` → 配置 `/opt/orca-fleet/mihomo/config.yaml` → 添加并校验第 1~N 个节点 → 容器内登录 Claude。详细步骤见 **[docs/QUICKSTART.md](docs/QUICKSTART.md)**。

### 第 2 步：客户端安装（三端任选）

| 平台 | 推荐方案 | 安装命令 | 详细文档 |
|---|---|---|---|
| **macOS** | 原生 CLI + 拆分 LaunchAgent 隧道 | `bash client/macos/install-macos.sh` | [docs/QUICKSTART.md](docs/QUICKSTART.md) |
| **Linux** | 原生 CLI + `systemd --user` 模板隧道 | `bash client/linux/install-linux.sh` | [docs/QUICKSTART.md](docs/QUICKSTART.md) |
| **Windows（推荐）** | **WSL2 Ubuntu + Windows 桌面版 Orca**（功能 100% 对等 + 7x 热复用） | 在 WSL2 运行 `bash client/windows/install-wsl.sh` | [docs/WINDOWS.md](docs/WINDOWS.md) |
| **Windows（零 WSL）** | **原生 PowerShell 5.1/7 + Windows OpenSSH**（无需 WSL） | 在 PowerShell 运行 `.\client\windows\install-windows.ps1` | [docs/WINDOWS.md](docs/WINDOWS.md) |

---

## 日常高频命令速查

```bash
# 1. 一屏总览：本地隧道 + 5 节点状态/RTT/额度 + 最近执行 + 本地日志
orca-claude board

# 2. 一键闭环开发：自动识别 Git 仓库 -> 增量推送 -> 智能选号 -> 流式执行 -> 拉回独立分支
orca-claude work . "给登录接口补上单元测试并修复边界问题"
orca-claude work . --wip --auto-merge "把当前未提交的草稿补完并自测"

# 3. 多任务并行扇出：N 个独立子任务派给 N 个不同空闲账号（严格 1 号 1 任务，--no-latest 防互盖）
orca-claude fanout . -t "重构模块 A" -t "补齐模块 B 单测" -t "更新文档 C"

# 4. 实时流式单次调用（支持 5H/7D 自动跨号接力）
orca-claude run --stream --repo my-app "分析最近 3 次提交的潜在风险"

# 5. 派发可视化 Orca Worker（同步代码后直接在目标仓库 worktree 启动，便于人工旁观与插话）
orca-claude dispatch --sync . "重构支付状态机，每步汇报进度"

# 6. 查看状态 / 实测出口延迟 / 出口基准锁与防漂移巡检 / 预览路由选号
orca-claude status --check-rtt
orca-claude egress-check --lock-baseline
orca-claude egress-check --check-split --node claude-1
orca-claude pick --repo my-app --mode interactive --json
orca-claude pick --repo my-app --mode batch --json

# 7. 手动拉回指定 run 分支或合并
orca-claude pull . --ref runs/<run_id> --merge
```

---

## 可选模块：UsageHub 跨设备用量与全账号额度看板（`usage-hub/`）

仓库内置零依赖的 **UsageHub** 可选看板（Node.js 22+ / 内置 SQLite WAL，仅绑定 `127.0.0.1:18790`）：
- **默认今日花费 + 多厂商聚合**：自动汇总远端隔离集群（宿主机只读挂载，零容器出网）与本地 Claude / OpenAI Codex / Google Gemini & Antigravity 真实 Token 消耗与成本；
- **全账号「刷新额度」**：远端节点经宿主机 `0660` Unix Socket 刷新桥（`timingSafeEqual` + singleflight + 15s TTL，容器无需挂载 `docker.sock`），本机账号经 `cusage quota-bridge` + SSH 反向隧道实时刷新。

详细部署与客户端接入教程见 **[docs/DASHBOARD.md](docs/DASHBOARD.md)**。

---

## 文档导航

- **[docs/QUICKSTART.md](docs/QUICKSTART.md)** — 小白 15 分钟从零搭建到跑通第一条命令
- **[docs/DASHBOARD.md](docs/DASHBOARD.md)** — UsageHub 跨设备用量与全账号额度看板部署指南（服务端 + 三端客户端）
- **[docs/WINDOWS.md](docs/WINDOWS.md)** — Windows 专属保姆教程（WSL2 路线 vs 原生 PowerShell 路线 + 避坑手册）
- **[docs/ANTI-BAN.md](docs/ANTI-BAN.md)** — 账号隔离、Kill-Switch 与防封红线说明
- **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** — 架构设计、V2/V2.1 优化原理解析与排障 FAQ

---

## 离线测试与零泄密自检

本仓库内置离线测试套件与敏感信息扫描脚本（均无需 Docker 或外网）：

```bash
bash tests/run-all.sh
bash scripts/secret-scan.sh
```

---

## 免责声明与许可

- 本项目仅提供容器隔离、SSH 隧道与多环境调度工程工具，不包含任何账号、代理节点、API Key 或破解逻辑。
- 请遵守 Anthropic 与 Orca 的服务条款及当地法律法规，使用你本人合法持有的订阅账号与合规网络环境。
- 本项目基于 [MIT License](LICENSE) 开源。
