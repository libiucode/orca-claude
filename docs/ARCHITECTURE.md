> **托管集群 2.9 起适用[新版手册](ISOLATION.md)。** 下文保留为早期部署资料。托管环境已停用共享中转、自动换号、自动合并和日常 SSH 管理权限。请勿在现有集群直接执行旧版安装或重置命令。

# 系统架构与 V2 五维优化解析

## 1. 整体分层设计

`orca-claude` 采用「本地瘦客户端 + 远端调度层 + 物理隔离容器池 + 共享 Git 中继」四层解耦架构：

1. **客户端层（`client/`）**：
   - macOS / Linux / WSL2 使用统一的 POSIX/Bash 3.2 兼容 CLI（`client/orca-claude.sh`）+ 按端口拆分的 SSH 持久化隧道（LaunchAgent / systemd user / WSL2 supervisor）；
   - Windows 原生路线使用零依赖 PowerShell CLI（`client/windows/orca-claude.ps1`）+ 按端口独立后台重连隧道（`Start-Tunnels.ps1`）。
2. **跨洋传输层（`server/tuning/` + 拆分隧道）**：
   - **CLI 控制通道与 Orca 交互隧道分离**：CLI / `git push` 共用一条持久化 `ControlMaster` 复用连接，绝不与 Orca WebSocket 隧道共用同一 TCP 流，避免大体积 Git 传输阻塞实时终端输入；
   - **按节点拆分独立隧道**：每个节点（`16768`、`16769`……）独占一条 TCP 连接，单节点丢包或重连不再拖累其他节点。
3. **宿主机调度与执行层（`server/bin/`）**：
   - `fleet_probe.py`：统一承载 `fleet-status.sh`、`fleet-pick.sh`、`fleet-repos.sh` 的高速宿主机探测与打分逻辑；
   - `fleet-run.py` + `handoff-wip.sh`：负责原子抢锁、Git 快路径对齐、实时流式输出、限流检测与跨号 WIP 自动接力。
4. **物理隔离与标识中性化容器层（`server/Dockerfile` + `server/entrypoint.sh` + `server/bin/orca-supervisor.py` + `server/bin/local-doh-dns.py`）**：
   - 容器运行在受 `ORCA-KILLSWITCH` 保护的 `br-orca-claude` 隔离网桥中（`enable_icc: "false"` + Kill-Switch 禁止同网桥容器横向互访，仅放行至 `172.30.0.2`），出口经 `gost (127.0.0.1:18080) -> ${INSTANCE_PREFIX}-mihomo (172.30.0.2:1001N) -> 独立住宅代理`；
   - **v2.6/v2.7/v2.8 运行态最小权限、特权启动链与自愈加固**：
     - **特权启动链收紧与二进制完整性（v2.8）**：`entrypoint.sh` 首行即设 `umask 077` 并锁定纯系统只读 `PATH`（绝不在降权前将 `/home/coder/.local/bin` 放入 `PATH`），以 `/usr/bin/python3 -I /usr/local/bin/orca-supervisor.py` 裁剪非必要能力后接管运行态，并通过 `/usr/bin/setpriv` 将 `_proxy` 与 `coder` 主进程均降权至 `CapEff=0 / CapBnd=0 / NoNewPrivs=1 / Umask=0077`（仅在降权至 `coder` 后通过 `/usr/bin/env` 注入 `~/.local/bin`）；`/opt/claude-code` 及 `/opt/claude-code/claude` 固化为 `root:root 0755`（`coder` 可执行不可写）；
     - **零依赖容器 Supervisor（`orca-supervisor.py`）**：按序拉起 `gost (127.0.0.1:18080)` → `local-doh-dns.py (127.0.0.1:53)` 并校验 `on_ready()` 返回值（`switch_resolv_to_local()` 失败即拒报就绪）→ 主进程 `orcad`；采用定界状态机退避（杜绝 1,025 次连续快速崩溃 `OverflowError`）、每 20s 纯本地回环功能探活（`gost` TCP 探测 + `local-doh-dns` `localhost` A 探测，绝不触发外网请求，连续 3 次失败自动重启）、重启就绪失败自动终止并重新退避、分离主进程 `40s` 与 sidecar `8s` 停机预算且启动期收到信号立即中止不拉主进程；`gost` stderr 改用二进制块容错读取（非法 UTF-8 替代解码、单行 16 KiB 封顶切分）写入 `root:root 0600` 的 `/var/log/gost-proxy.stderr`（`5 MiB × 2`）；启动时自动将超过 `20 MiB` 的 `/home/coder/.orca-data/logs/daemon.log` 原子截断为尾部 `1 MiB`（保持 `coder:coder 0600`）；
     - **独立 `_proxy` 零能力隔离与专属日志目录**：`gost` 与 `local-doh-dns.py` 严格降权至独立非特权系统用户 `_proxy`（UID != 0 且 != 1001，绝不用 `coder` 跑代理以防通过 `/proc/<pid>/mem` 或配置读取凭据），通过固定路径 `/usr/bin/setpriv` 清零所有 Linux Capabilities（`CapEff=0`、`CapBnd=0`、`NoNewPrivs=1`、`Umask=0077`；仅当宿主机 `net.ipv4.ip_unprivileged_port_start > 53` 时自适应为 53 端口保留最小 `net_bind_service`）；`_proxy` 自轮转日志统一收口至 `_proxy:_proxy 0700` 的 `/var/log/orca-proxy/{gost-proxy.log,local-doh-dns.log}`（保留 `.1`/`.2` 轮转备份且 `coder` 拒读），`/etc/gost/gost.yaml` 为 `_proxy:_proxy 0600`；`orca-supervisor.py` 与 `local-doh-dns.py` 启动即设 `RLIMIT_CORE=0` + `prctl(PR_SET_DUMPABLE, 0)`（宿主机如启用 Apport 管道式 `core_pattern`，建议同步配置排除敏感容器或限制转储保留权限）；
     - **预建线程池与协议严格校验 DNS Stub（v2.6/v2.7/v2.8）**：`local-doh-dns.py` 在绑定端口与发布 ready 前即预建全部固定 worker 线程（默认 `--max-workers 16`）并绑定真正有界 `queue.Queue(maxsize=48)`（任一线程创建失败即拒绝启动并回收线程，超载快速返回 `SERVFAIL`，关闭时有限超时排空）；v2.7/v2.8 保持 `2.5s` 单跳超时与 `6.0s` 整体请求预算、`300s` 主节点回探、默认屏蔽 `AAAA` 与 Type 65（`HTTPS`/`SVCB`），并补齐 HTTP `Content-Type: application/dns-message` 与 RFC 1035 QR/TXID/Question/RCODE 强校验、真正按流逝时间递减 RR TTL、零 TTL 绝不入缓存、查询标志（`RD`/`CD`/`DO`）隔离缓存，以及脱敏健康状态原子输出至 `/run/orca-dns/status.json`（`_proxy:_proxy 0755` 目录、`0644` 文件，仅含状态/索引/计数，绝不含代理 URL 或 IP）；
     - **内网 `NO_PROXY` 对齐、时区与开发体验（v2.8）**：`NO_PROXY` / `no_proxy` 与 `local-doh-dns.py` 的 `INTERNAL_SUFFIXES` 同源收敛为 `127.0.0.1,localhost,::1,mihomo,.internal,.local`（移除未授权的 `.lan`/`.localdomain`/`.home.arpa`/`.docker` 分叉）；镜像内置 `tzdata-legacy`（确保 Node 22/24 返回的 `Asia/Calcutta` 等旧 IANA 别名与 Python `zoneinfo` / `date` 完全一致）及 `python3-dev`/`libssl-dev`/`zlib1g-dev`/`libsqlite3-dev`/`libffi-dev`/`cmake`/`lsof`/`strace`/`git-lfs`/`zstd` 等开发头文件与诊断工具；`/etc/profile.d/orca-env.sh` 与 `/home/coder/.profile` 保障 `bash -lc` / `bash -ic` / `docker exec -u coder` 与 Orca 进程环境自洽且 `PATH` 不重复追加；启动时自动收敛 `.claude`/`.codex`/`.orca-data`/`.npm` 与 `.codex/installation_id` 权限；跨设备从 `/git-relay` 克隆默认追加 `git clone --no-local` 防止 `EXDEV` 硬链接错误；
     - **Python 代理与 `NODE_OPTIONS` 注意事项**：容器内 Python 脚本访问外网请使用遵循代理环境变量的 `urllib.request` / `requests` / `httpx`（避免使用忽略 `HTTP_PROXY` 的底层 `http.client` 直连，否则会被 `ORCA-KILLSWITCH` 物理阻断）；因 Claude Code CLI 会检查 `NODE_OPTIONS` 做反调试检测，**默认绝不全局导出 `NODE_OPTIONS=--disable-warning=UNDICI-EHPA`**（仅提供默认关闭的 opt-in 开关 `ORCA_SUPPRESS_NODE_PROXY_WARNING=1`）；
   - v2.4/v2.5 支持可配置 `INSTANCE_PREFIX`、中性工作目录 `CONTAINER_WORKSPACE_DIR`（默认 `/workspace`）与中性中继路径 `RELAY_MOUNT_DIR`（默认 `/srv/relay`，自动向后兼容 `/git-relay`）；启动降权至 `coder` 前自动剥离冗余 `ORCA_FLEET_*` / `CLAUDE_FLEET_*` 变量并固化 `DISABLE_AUTOUPDATER=1`、`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` 与 `NODE_USE_ENV_PROXY=1`；
   - 开服与建节点支持强制 `egress-guard.py --preflight`（受限地区 Fail-Closed + 多主备数字 IP DoH 连通性 + 通用 Cloudflare 与 `claude.ai` / `api.anthropic.com` / `platform.claude.com` 多域 `/cdn-cgi/trace` SNI 分流校验 + 时区建议 + 30 天 IP 变更频次告警 + 可选 `--geoip-host-fallback`），双端 CLI 提供离线 `capabilities --json`（v2.7.0 起含 Firefox ESR 协议，当前 `v2.8.2`）以支撑 **[../AGENT_INSTALL.md](../AGENT_INSTALL.md)** 自安装协议，并配套双端纯净 Firefox ESR 隔离上号 Profile 初始化脚本（详见 **[SIGNIN_CHECKLIST.md](SIGNIN_CHECKLIST.md)**）。

---

## 2. V2 五维优化详解

### 维度 1：跨洋传输层提速（Transport）
- **SSH `ControlMaster` 复用**：首个命令建立认证会话并保活 10 分钟（`ControlPersist=600`），后续命令直接复用通道（约 1 RTT），CLI 单命令传输开销从 ~5.9s 降至 ~0.8s；自动适配 macOS 104 字节 Unix Socket 路径限制（含 OpenSSH 17 字节临时后缀）。
- **宿主机 TCP BBR + `fq` + `notsent_lowat`**：启用 `bbr` + `fq`、`tcp_slow_start_after_idle=0`（消除交互空闲后拥塞窗口重置）、`tcp_notsent_lowat=131072`（限制单 socket 未发送队列在 128 KiB 以内，大幅降低排队延迟）。
- **`sshd` 调优**：`MaxSessions 32` 支撑并行 `fanout` / Git 复用通道，`IPQoS af21 af21` 改善 Wi-Fi 队列优先级，关闭 `pam_motd` 消除每次 `ssh exec` 额外触发的 `update-motd.d` 延迟。

### 维度 2：宿主机零 `docker exec` 并行探测（Scheduler）
- 旧版对 5 个容器串行 `docker exec` + 冷启动 5 次 `claude auth status` + `docker stats`（固定阻塞 2s），远端耗时约 5–15s。
- V2 `fleet_probe.py` 改为 **1 次 `docker ps` + 1 次批量 `docker inspect`**，其余状态直接从宿主机 `/proc/<pid>/root`、`/proc/<pid>/net/tcp`、cgroupfs 与 `/proc` 进程树只读采集（严格禁止跟随容器内符号链接防逃逸），遇到无法证明的边界情况自动单容器并行回退到 `docker exec`。远端耗时从 ~5.4s 降至 **0.2–0.36s**。

### 维度 3：流式引擎与快速限流接力（Runtime & Streaming）
- **零黑盒体感**：`stderr` 实时输出带时间戳的阶段进度（`start` / `pick` / `lock` / `git_align` / `spawn` / `cli_init` / `first_token(ttfb_ms)` / `tool` / `quota` / `waiting` 心跳），`--stream` 逐 token 实时流式输出正文；`stdout` 仍严格保持纯净最终结果或合法 JSON。
- **Git 单 exec 快路径**：执行前对齐从 3 次 `docker exec` 合并为 1 次（HEAD 已对齐时零 fetch 直接返回）；执行后回推从 2 次 exec + 2 次 push 合并为 1 次 exec + 1 次多 refspec push；新增 `--no-latest` 参数供 `fanout` 并行互不覆盖 `fleet/latest`。
- **3 秒快速限流接力 + 容器内 PID 强杀**：实时解析 `rate_limit_event` / `api_retry` / 90s 首包看门狗，命中后 3s 宽限期结束即向容器内真实 PID 发送 `TERM`→`KILL`，确认进程完全终止后再释放 `flock` 并并行写入精准 `set-until` 冷却 + 预选下个接力节点。

### 维度 4：容器安全加固与出口 RTT 感知路由（Container & Egress）
- **容器加固**：`gost` 改用 `0600` YAML 配置文件隐藏凭据、日志改为 `warn` + 轮转、开启 TCP keepalive、`EGRESS_PROXY_URL` 缺失默认 fail-closed 退出、限制最大 PTY 数为 32、`echo -n` 探活消除无效错误日志、推荐 `init: true`（tini 回收孤儿进程）。
- **模式感知 RTT 路由**：`egress-probe.sh` 每 15 分钟最多一次并发采集各空闲节点到 `api.anthropic.com` 的 Warm RTT 与冷 TLS 耗时（EWMA 平滑，1 小时过期后 fail-open 不扣分）：
  - `--mode interactive`（默认，交互式对话与 Orca Worker）：高 RTT 节点最多扣 40 分（仍低于仓库亲和 +100 分），自动优先派给低延迟节点；
  - `--mode batch`（批处理任务）：权重降为 0.25x（最多扣 10 分），让高延迟节点也能充分消化后台批处理额度而不闲置。

### 维度 5：一键闭环开发体验（UX）
- **`work` / `go`**：自动探测当前 Git 顶层目录与仓库名 → 防呆增量推送（用临时 index `commit-tree` 生成干净单父 `--wip` 快照，且记住 `refs/us-fleet/last-push/<repo>` 避免无改动或 `--wip` 误拦）→ 流式执行 → 拉回专属 `runs/<run_id>` 到独立分支 `us-fleet/<ts>` → 展示提交与 diff 摘要（`--auto-merge` 支持冲突自动 `merge --abort`）。
- **`fanout`**：一次推送后把 N 个子任务带不同 `--prefer` + `--no-latest` 并发派给 N 个空闲账号，最后汇总成一张结果分支表。
- **`board`**：隧道、mux、5 节点额度/RTT、远端最近 runs 与本地执行日志一屏尽览。
- **`dispatch --sync`**：先同步代码并对目标容器对齐仓库，直接在项目 worktree 中启动可视 Orca Worker，并在 spec 末尾附加回传指令。

---

## 3. 常见问题排障（FAQ）

1. **`orca-claude status` 显示 `Local SSH Tunnel ports: DOWN!`**
   - macOS：重新加载隧道 `bash client/macos/gen-tunnels.sh --mode split --install`，查看日志 `~/.config/orca-claude/logs/tunnel-*.log`。
   - Linux：`systemctl --user status orca-claude-tunnel@16768.service`。
   - Windows 原生：`orca-claude tunnels start`，日志在 `%USERPROFILE%\.config\orca-claude\logs\`。
2. **CLI 复用连接偶发卡住（例如切换 Wi-Fi 后）**
   - 执行 `orca-claude mux exit && orca-claude mux warm` 即可秒级重置 ControlMaster；或临时加 `ORCA_SSH_MUX=0` 绕过复用。
3. **`push` / `work` 返回退出码 2（提示远端有未拉回提交）**
   - 这是防呆保护，说明远端 `fleet/latest` 有你本地尚未合并的成果。先执行 `orca-claude pull .` 审阅合并，或确认放弃旧改动后追加 `--force`（旧结果仍保留在远端 `runs/*` 分支不会丢失）。
4. **节点长期显示 `cooldown` 或需要手动清冷却**
   - 查看：`orca-claude cooldown list`；
   - 清除：`orca-claude cooldown clear claude-1`。
5. **如何回滚宿主机 BBR 或 `sshd` 调优？**
   - `sudo /opt/orca-fleet/tuning/sysctl-bbr-tuning.sh rollback`
   - `sudo /opt/orca-fleet/tuning/sshd-latency-tuning.sh rollback`
6. **Ubuntu 24.04+/25.x AppArmor userns 或 npm 更新中断恢复**
   - Ubuntu 24.04+/25.x 启用了非特权 userns AppArmor 限制（可能影响嵌套沙盒 `fusermount3`/`apply-seccomp`），容器默认以 `no-new-privileges:true` 运行不受影响，宿主机 `single` 模式如需嵌套沙盒请按发行版 AppArmor profile 授权。
   - 若历史 npm 安装更新中断导致 `claude` 丢失或报 `ENOTEMPTY`，删除残留的 `@anthropic-ai/.claude-code-*` 目录并改用原生二进制安装（`/opt/claude-code/claude` + `DISABLE_AUTOUPDATER=1`）即可根治。
7. **容器内跨挂载点 `git clone` 报 `EXDEV` 或 Python `http.client` 直连超时**
   - 容器内 `/git-relay`（或 `/srv/relay`）与 `/home/coder/workspaces` 位于不同 bind mount 时，直接 `git clone /git-relay/<repo>.git` 可能因跨设备硬链接失败触发 `EXDEV`；`fleet-run.py` 与 `handoff-wip.sh` 已默认使用 `git clone --no-local`，手工克隆时亦请追加 `--no-local`。
   - 容器内 Python 脚本请求外网时，请使用自动遵循 `HTTP_PROXY`/`HTTPS_PROXY` 的 `urllib.request` / `requests` / `httpx`，勿使用不读代理环境变量的裸 `http.client.HTTPSConnection` 直连公网（会被 `ORCA-KILLSWITCH` 阻断）。
   - Node 22 在启用 `NODE_USE_ENV_PROXY=1` 时可能打印 `UNDICI-EHPA` 实验提示；因 Claude Code CLI 会检查 `NODE_OPTIONS` 做反调试检测，**切勿在 Claude 节点全局设置 `NODE_OPTIONS=--disable-warning=UNDICI-EHPA`**（仅可在非 Claude 节点按需设置 `ORCA_SUPPRESS_NODE_PROXY_WARNING=1`）。
