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
4. **物理隔离与标识中性化容器层（`server/Dockerfile` + `server/entrypoint.sh` + `server/bin/local-doh-dns.py`）**：
   - 容器运行在受 `ORCA-KILLSWITCH` 保护的 `br-orca-claude` 隔离网桥中（`enable_icc: "false"` + Kill-Switch 禁止同网桥容器横向互访，仅放行至 `172.30.0.2`），出口经 `gost (127.0.0.1:18080) -> ${INSTANCE_PREFIX}-mihomo (172.30.0.2:1001N) -> 独立住宅代理`；
   - v2.5 强化容器内网络与纵深边界：全局导出 `NODE_USE_ENV_PROXY=1`（确保 Node 22 原生 `fetch()` 遵循代理环境变量）；内置零依赖本地代理感知 DoH/DNS Stub（`local-doh-dns.py`，监听 `127.0.0.1:53` UDP+TCP，单标签/内网域名交还 Docker DNS `127.0.0.11`，公网 FQDN 走 `127.0.0.1:18080` RFC 8484 DoH + 有界 TTL 缓存，禁 IPv6 下 `AAAA` 即时返回 `NOERROR` 空答复）；统一 `umask 077` 与敏感目录（`.claude`/`.codex`/`.orca-data`）`0700` 权限收敛，模板默认 `security_opt: ["no-new-privileges:true"]`、`pids_limit: 512`、`mem_limit: 3g`（支持可选最小 `cap_drop: ["ALL"]` + 最小能力集说明）；预装 `gh`、`fd`、`sqlite3` 与中性默认 Git 身份（`Developer <dev@localhost.localdomain>`）；`fleet-run.py` 与 `handoff-wip.sh` 写入前检测只读 relay 并返回清晰 `read_only_relay` 诊断；
   - v2.4/v2.5 支持可配置 `INSTANCE_PREFIX`、中性工作目录 `CONTAINER_WORKSPACE_DIR`（默认 `/workspace`）与中性中继路径 `RELAY_MOUNT_DIR`（默认 `/srv/relay`，自动向后兼容 `/git-relay`）；启动降权至 `coder` 前自动剥离冗余 `ORCA_FLEET_*` / `CLAUDE_FLEET_*` 变量并固化 `DISABLE_AUTOUPDATER=1`、`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` 与 `NODE_USE_ENV_PROXY=1`；
   - 开服与建节点支持强制 `egress-guard.py --preflight`（受限地区 Fail-Closed + 多主备数字 IP DoH 连通性 + 通用/目标 AI 域名 `/cdn-cgi/trace` SNI 分流校验 + 时区建议 + 30 天 IP 变更频次告警 + 可选 `--geoip-host-fallback`），双端 CLI 提供离线 `capabilities --json`（`v2.5.0`）以支撑 **[../AGENT_INSTALL.md](../AGENT_INSTALL.md)** 自安装协议。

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
