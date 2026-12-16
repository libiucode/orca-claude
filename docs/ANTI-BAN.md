# 账号隔离与防封红线清单（Anti-Ban Guide）

使用多账号运行官方原生 Claude Code 时，风控最敏感的信号是：**机房 IP 直连、多号共用同一出口 IP、单号多会话并发、跨容器共享凭据/指纹、以及异常代理切换**。

`orca-claude` 把以下 6 条防封红线直接做进了基础设施与代码层：

---

## 1. 严格「1 账号 = 1 容器 = 1 独立出口 IP + 匹配时区」

- 每个节点（默认中性命名 `${INSTANCE_PREFIX}-claude-N`，向后兼容既有 `orca-claude-N`）拥有完全独立的持久化目录 `/opt/orca-fleet/instances/claude-N/home:/home/coder` 与中性工作目录 `/workspace`（`CONTAINER_WORKSPACE_DIR`）、中性中继挂载点 `/srv/relay`（`RELAY_MOUNT_DIR`，自动向后兼容 `/git-relay`）；
- 容器运行时自动剥离 `ORCA_FLEET_*` / `CLAUDE_FLEET_*` 等冗余产品/号池特征环境变量，并在 `Dockerfile`、`entrypoint.sh` 与 `orca-single.service` 全链路固定 `DISABLE_AUTOUPDATER=1` 与 `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`；
- 每个容器只登录 **1 个** Claude 账号，禁止在同一容器反复切换多个账号；
- 每个容器通过只读密钥文件 `EGRESS_PROXY_URL_FILE=/run/secrets/egress_proxy_url`（宿主机 `/opt/orca-fleet/secrets/<node>.proxy`，`root:root 0600`）固定绑定 Mihomo 的 **1 个专属入站端口**（如 `10011`、`10012`……），该端口再固定映射至 **1 条干净的住宅/ISP 独立出口**；
- 容器 `TZ` 环境变量应与出口 IP 所在地区保持一致（如美西节点设 `America/Los_Angeles`，美东设 `America/New_York`）；
- 容器内核参数默认关闭 IPv6（`disable_ipv6=1`），避免 IPv6 旁路泄露宿主机 IP。

---

## 2. 内核级防直连 Kill-Switch（Fail-Closed）

单靠 `HTTP_PROXY` 环境变量并不可靠（某些子进程、DNS 请求或工具可能忽略代理环境变量直接走宿主机网卡）。

`orca-claude` 实施**双保险防直连**：
1. **内核层（`server/bin/apply-killswitch.sh`）**：在宿主机 `DOCKER-USER` 链顶部插入 `ORCA-KILLSWITCH`，仅放行回环返回流量与发往 `orca-mihomo (172.30.0.2)` 的网桥内流量，**物理 `DROP` 一切离开 `br-orca-claude` 的直连 TCP/UDP/ICMP/DNS/IPv6 数据包**；并通过 `orca-killswitch.service` 开机持久化。
2. **容器入口层（`server/entrypoint.sh`）**：如果 `EGRESS_PROXY_URL_FILE` / `EGRESS_PROXY_URL` 均为空，容器默认直接 `exit 1` 拒绝启动（Fail-Closed），除非显式声明 `ORCA_ALLOW_DIRECT_EGRESS=1`。
3. **Mihomo Fail-Closed 层（`server/mihomo/config.example.yaml`）**：全局 `ipv6: false`，非 WireGuard 入站与代理显式 `udp: false`，DNS 启用 `respect-rules: true` + 多组数字 IP DoH（`1.1.1.1` / `8.8.8.8` / `9.9.9.9`）作为 `proxy-server-nameserver` 与 `nameserver` 引导冗余，规则末尾明确 `MATCH,REJECT` 兜底。

---

## 3. 原子单并发锁 + 容器内 PID 超时强杀

同一订阅账号同时发出两条活跃对话流，是极高危的并发特征。

- **原子文件锁**：`fleet-run.py` 在执行前必须获取 `/opt/orca-fleet/state/locks/<inst>.lock` 的非阻塞排他锁（`flock LOCK_EX|LOCK_NB`）。即便 `fanout` 并行发起多个任务，也绝不会有两个任务落到同一个账号。
- **实时活跃检测（绝不缓存）**：`fleet_probe.py` 每次调度都会实时探测锁文件、容器内 `claude -p` 进程以及交互式 TUI 会话最近 20 秒内是否写入 `.jsonl` 日志。锁状态与进程状态**永不缓存**。
- **V2 容器内 PID 强杀修复**：普通 `proc.kill()` 只会杀掉宿主机侧的 `docker exec` 客户端，导致超时释放锁后容器内旧 `claude` 进程继续跑、下一个任务再启动第二个 `claude` 进程！V2 在启动容器内命令前先捕获真实 `$$` PID，中止或超时时先向容器内发送 `TERM` → `KILL` 确认进程彻底退出后再释放 `flock`，彻底堵死超时并发泄漏漏洞。

---

## 4. 凭据零共享与进程参数脱敏

- 各容器的 `~/.claude/.credentials.json` 与 `~/.claude.json` 严格留在各自容器目录中，**绝不跨容器复制、挂载或推送至 `/git-relay`**；
- 容器间交接任务（`handoff-wip.sh`）**仅通过 `/git-relay` 传递代码快照和纯文本交接摘要**；
- V2.2 最小权限容器（`orca-claude-node:v2`）：
  - 默认 `ARG ORCA_CODER_SUDO=0`，彻底移除 `coder` 的 `NOPASSWD sudo`；
  - 宿主机 `/opt/orca-fleet/secrets/<node>.proxy`（`0700` 目录、`root:root 0600` 文件）以只读卷挂载到容器 `/run/secrets/egress_proxy_url:ro`，配合 `EGRESS_PROXY_URL_FILE=/run/secrets/egress_proxy_url`，彻底从 `docker-compose.yml` 与 `.env` 中移除明文 `EGRESS_PROXY_URL`，`docker inspect` 的 `Config.Env` 零代理凭据且 `coder` 无法读取；
  - `entrypoint.sh` 渲染 `root:root 0600` 的 `/etc/gost/gost.yaml` 并以 `gost -C /etc/gost/gost.yaml` 启动，进程 `argv` 零凭据；
  - `Dockerfile`、`entrypoint.sh` 与 `fleet-run.py` 全链路固化 `DISABLE_AUTOUPDATER=1`，防止慢网后台自动更新中断损坏 `/opt/claude-code/claude` 二进制；
- `fleet_probe.py` 批量 `docker inspect` 时仅提取环境变量**键名**，从不读取环境变量值，避免任何代理密码或密钥出现在内存/日志中。

---

## 5. 无侵入出口体检与延迟感知选路

- **出口基准锁与 Fail-Closed 漂移熔断（`egress-guard` / `orca-claude egress-check`）**：
  - 全部出口探活强制 `curl --no-keepalive --max-time 10` 独立短连接，多节点顺序错峰执行（绝不齐发突刺）；
  - `--lock-baseline` 将各节点验证后的 `ip / country / asn / org` 原子写入 `0600` 的 `egress_baseline.json`（`flock` + `os.replace`）；
  - 首次采样超时自动间隔 2s 原位复测 1 次，仅瞬时超时记为 `transient_timeout` 告警而不误删基准；
  - 遇确定性 IP/国家/ASN 漂移、国家识别失败（Fail-Closed）或代理鉴权拒收（HTTP 407 等），自动通过 `flock` 写入 `cooldowns.json`（`reason=egress_drift:<detail>`），立即阻断 `fleet-pick` 继续派发任务，直至人工 `--clear-drift <node>` 或重新 `--lock-baseline`；
  - `--check-split`（仅低频人工/上号时触发）比对常规出口与 Cloudflare `/cdn-cgi/trace`（零凭据，不碰业务接口），检出分流立即标出 `split_routing_detected` 告警；
  - **v2.4 `--check-doh` 加密 DNS 预检**：经代理/节点依次探活多主备数字 IP DoH 端点（`1.1.1.1` / `8.8.8.8` / `9.9.9.9` `/dns-query`，禁 Keep-Alive 短连接），全部不可达时 Fail-Closed 返回非零退出码；
  - **v2.4 `--preflight` 建节点/上号前一站式强制预检**：串联执行「出口 IP + 受限地区 Fail-Closed 校验 → DoH 加密 DNS 连通性检查 → 通用 Cloudflare 与目标 AI 域名 `/cdn-cgi/trace` SNI 分流一致性校验 → 出口时区对齐建议」；`setup-server.sh`、`setup-single.sh`、`add-instance.sh` 在配置代理时默认自动触发（支持 `--skip-preflight` 供离线演练）。
- **标准隔离浏览器上号核对清单**：每次新节点/新实例上号前，请务必对照 **[SIGNIN_CHECKLIST.md](SIGNIN_CHECKLIST.md)** 完成预检、干净独立浏览器 Profile、固定同出口代理及成对语言环境（`intl.accept_languages` / `intl.selected_languages` 设为 `en-US,en`）对齐。
- **RTT 延迟探针（`egress-probe.sh`）**：仅通过容器本地 `gost -> mihomo` 向 `https://api.anthropic.com/` 发送 4 次**无认证、无 Cookie、无账号标识的 `HEAD` 请求**，且严格遵守：
  - 每节点每 15 分钟最多探测一次（`ORCA_RTT_TTL_SEC=900`）；
  - **节点处于 `busy` 状态时绝不探测**，不与正在运行的 Claude 对话抢占出口连接。

---

## 6. 运维操作自查清单

每次新增节点、更换代理或重启服务器后，建议执行以下 4 项检查：

```bash
# 1. 确认 Kill-Switch 生效且全部节点 READY
orca-claude status

# 2. 确认宿主端口仅绑定 127.0.0.1（严禁公网暴露 16768+）
ssh <your-vps> "ss -tlnp | grep -E ':(16768|16769|16770|16771|16772)'"

# 3. 确认容器内无法直连公网（绕过代理必须超时/失败）
ssh <your-vps> "docker exec -u coder orca-claude-1 bash -lc 'curl --noproxy \"*\" --max-time 4 -sI https://1.1.1.1 && echo LEAK_WARNING || echo KILLSWITCH_OK'"

# 4. 确认新节点走的是目标干净出口 IP、DoH 畅通且无 SNI 分流
orca-claude egress-check --preflight --node claude-1 --mask-ip
ssh <your-vps> "/opt/orca-fleet/bin/check-egress.sh claude-1"
```

> 上号前完整核对清单见 **[SIGNIN_CHECKLIST.md](SIGNIN_CHECKLIST.md)**；AI 助手自安装安全协议见 **[../AGENT_INSTALL.md](../AGENT_INSTALL.md)**。
