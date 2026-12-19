> **托管集群 2.9 起适用[新版手册](ISOLATION.md)。** 下文保留为早期部署资料。托管环境已停用共享中转、自动换号、自动合并和日常 SSH 管理权限。请勿在现有集群直接执行旧版安装或重置命令。

# 独立工作站隔离与稳定性规范（Isolation & Hardening Guide）

在远端运行官方原生 Claude Code 时，影响账号与工作站稳定性的关键风险包括：**宿主机直连泄露、多工作站共用同一网络出口、单账号并发会话冲突、跨容器共享凭据/运行目录，以及非预期的网络出口漂移**。

StarCabin（底层 CLI 兼容 `orca-claude`）将以下 6 项隔离与最小权限基线直接落实到了基础设施与代码层：

---

## 1. 严格「1 账号 = 1 容器 = 1 独立出口 IP + 匹配时区」

- 每个节点（默认中性命名 `${INSTANCE_PREFIX}-claude-N`，向后兼容既有 `orca-claude-N`）拥有完全独立的持久化目录 `/opt/orca-fleet/instances/claude-N/home:/home/coder` 与中性工作目录 `/workspace`（`CONTAINER_WORKSPACE_DIR`）、中性中继挂载点 `/srv/relay`（`RELAY_MOUNT_DIR`，自动向后兼容 `/git-relay`）；
- 容器运行时自动剥离 `ORCA_FLEET_*` / `CLAUDE_FLEET_*` 等冗余产品/号池特征环境变量，并在 `Dockerfile`、`entrypoint.sh` 与 `orca-single.service` 全链路固定 `DISABLE_AUTOUPDATER=1`、`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` 与 `NODE_USE_ENV_PROXY=1`（解决 Node 22 原生 `fetch()` 忽略代理环境变量问题）；**严禁私改或伪造未公开环境变量 `CLAUDE_CODE_ENTRYPOINT`**；**且默认绝不全局导出 `NODE_OPTIONS`**（因 Claude Code CLI 会检查 `NODE_OPTIONS` 做反调试检测；如需屏蔽 Node 22 `UNDICI-EHPA` 警告，仅在非 Claude 节点显式设置 opt-in 开关 `ORCA_SUPPRESS_NODE_PROXY_WARNING=1`）；
- 容器入口首行即生效 `umask 077`，启动时自动将 `/home/coder/.claude`、`/home/coder/.codex`、`/home/coder/.orca-data`、`/home/coder/.npm` 权限收敛为 `0700`（`go-rwx`）并将 `/home/coder/.codex/installation_id` 收敛为 `0600`，并施加 `security_opt: ["no-new-privileges:true"]`、`pids_limit: 512` 与 `mem_limit: 3g`；
- 每个容器只登录 **1 个** Claude 账号，禁止在同一容器反复切换多个账号；
- 每个容器直接以只读卷挂载密钥文件到 `/run/secrets/egress_proxy_url:ro`（宿主机 `/opt/orca-fleet/secrets/<node>.proxy`，`root:root 0600`，v2.6 起 `entrypoint.sh` 自动探测该路径，无需再向 `Config.Env` 注入冗余 `EGRESS_PROXY_URL_FILE` 指纹变量，仍向后兼容显式自定义覆盖），固定绑定 Mihomo 的 **1 个专属入站端口**（如 `10011`、`10012`……），该端口再固定映射至 **1 条干净的住宅/ISP 独立出口**；
- 容器 `TZ` 环境变量应与出口 IP 所在地区保持一致（如美西节点设 `America/Los_Angeles`，美东设 `America/New_York`）；镜像内置 `tzdata-legacy` 确保 Node/Python/`date` 跨运行时对旧 IANA 别名（如 `Asia/Calcutta`）一致识别；
- 容器内核参数默认关闭 IPv6（`disable_ipv6=1`），避免 IPv6 旁路泄露宿主机 IP。

---

## 2. 内核级防直连 Kill-Switch（Fail-Closed）

单靠 `HTTP_PROXY` 环境变量并不可靠（某些子进程、DNS 请求或工具可能忽略代理环境变量直接走宿主机网卡）。

`orca-claude` 实施**双保险防直连**：
1. **内核层（`server/bin/apply-killswitch.sh`）**：在宿主机 `DOCKER-USER` 链顶部插入 `ORCA-KILLSWITCH`，仅放行已建立回包流量与发往 `orca-mihomo (172.30.0.2)` 的定向网桥流量，**同时阻断同网桥容器间横向互访（配合 `com.docker.network.bridge.enable_icc: "false"` 消除跨容器探测 `orcad` 端口的暴露面）并物理 `DROP` 一切离开 `br-orca-claude` 的直连 TCP/UDP/ICMP/DNS/IPv6 数据包**；并通过 `orca-killswitch.service` 开机持久化。
2. **容器入口层、轻量级 Supervisor 与有界 DoH Stub（`server/entrypoint.sh` + `server/bin/orca-supervisor.py` + `server/bin/local-doh-dns.py`）**：如果 `/run/secrets/egress_proxy_url`、`EGRESS_PROXY_URL_FILE` 与 `EGRESS_PROXY_URL` 均为空，容器默认直接 `exit 1` 拒绝启动（Fail-Closed），除非显式声明 `ORCA_ALLOW_DIRECT_EGRESS=1`。v2.8 在特权阶段锁定系统只读 `PATH` 并以 `/usr/bin/python3 -I /usr/local/bin/orca-supervisor.py` 裁剪非必要能力后按序拉起并守护 `gost (127.0.0.1:18080)` 与 `local-doh-dns.py (127.0.0.1:53)`：
   - 两者均以独立非特权系统用户 **`_proxy`**（UID != 0 且 != 1001）+ 固定路径 `/usr/bin/setpriv` 清零 Capabilities（`CapEff=0`、`CapBnd=0`、`NoNewPrivs=1`、`Umask=0077`）运行，`coder` 主进程亦通过 `/usr/bin/setpriv` 降权并清零 `CapBnd`；`/etc/gost/gost.yaml` 为 `_proxy:_proxy 0600`，`_proxy` 自轮转日志收口在 `_proxy:_proxy 0700` 的 `/var/log/orca-proxy/{gost-proxy.log,local-doh-dns.log}`（保留轮转备份），`gost-proxy.stderr` 为 `root:root 0600`，`coder` 全部拒读；`orca-supervisor.py` 与 `local-doh-dns.py` 默认关闭核心转储（`RLIMIT_CORE=0` + `prctl(PR_SET_DUMPABLE, 0)`，宿主机如启用 Apport 管道式 `core_pattern`，建议同步配置排除敏感容器或限制转储保留权限）；
   - `local-doh-dns.py` 在绑定端口前预建固定大小 worker 线程池（默认 `max_workers=16`）与真正有界队列（`queue.Queue(maxsize=48)`，超载快速返回 `SERVFAIL`、任一线程启动失败即拒绝启动）及 `RotatingFileHandler`（`5 MiB × 2`，`0600`）：`localhost` A 本地直答 `127.0.0.1`，单标签主机名（如 `mihomo`）与和 `NO_PROXY` 同源的 `.internal`/`.local` 转发回原 Docker 内置解析器（`/etc/resolv.conf.docker` → `127.0.0.11:53`），公网 FQDN 经 `127.0.0.1:18080` 以 RFC 8484 DoH POST 到数字 IP 上游池（`1.1.1.1` / `8.8.8.8` / `9.9.9.9`）；**v2.7/v2.8 韧性与协议加固**：单跳超时 `2.5s`、总请求预算 `6.0s`、校验 HTTP `Content-Type: application/dns-message` 与 RFC 1035 QR/TXID/Question/RCODE（遇错包或 `SERVFAIL`/`REFUSED`/`FORMERR` 立即切备不缓存）、真正递减 RR TTL 且零 TTL 绝不入缓存、查询标志（`RD`/`CD`/`DO`）隔离缓存、切备后每 `300s` 自动回探主节点（`--primary-retry-sec`）、同时对 `AAAA` 与 Type 65（`HTTPS`/`SVCB`）快速返回空 `NOERROR` 防止 QUIC/IPv6/ECH 冲突，并原子输出脱敏健康态至 `/run/orca-dns/status.json`（`_proxy:_proxy 0755/0644`，零代理 URL/凭据/IP），**绝不向外网直发任何 53 端口数据包**（可通过 `ORCA_LOCAL_DNS_STUB=0` 关闭）；
   - `NO_PROXY`/`no_proxy` 与 DNS `INTERNAL_SUFFIXES` 同源统一为 `127.0.0.1,localhost,::1,mihomo,.internal,.local`，避免内部服务名分叉；任一辅助进程崩溃或连续 3 次 20s 纯回环功能探活失败后 supervisor 自动以定界退避自愈拉起；容器内 Python 代码请用 `urllib.request`/`requests`（遵循代理变量）而非裸 `http.client` 直连。
3. **Mihomo Fail-Closed 层与配置静态预检（`server/mihomo/config.example.yaml` + `server/bin/mihomo_config_check.py`）**：全局 `ipv6: false`，非 WireGuard 入站与代理显式 `udp: false`，DNS 启用 `respect-rules: true` + 多组数字 IP DoH（`1.1.1.1` / `8.8.8.8` / `9.9.9.9`）作为 `proxy-server-nameserver` 与 `nameserver` 引导冗余，规则末尾明确 `MATCH,REJECT` 兜底。修改 Mihomo 配置前/后可通过 `python3 server/bin/mihomo_config_check.py <config.yaml>`（或 `egress-guard.py --check-mihomo`）静态校验：拦截 `198.18.0.0/15`（Clash Fake-IP 段）、未授权回环/链路本地/空目标，解析 Clash `hosts:` 映射（精确、`+.domain`、`.domain`、`*.domain`，32 层上限与循环检测，IPv4 优先），检查字面量 IP + TLS 节点的 `sni`/`servername` 与 WebSocket `ws-opts.headers.Host` 完整性，并对 `socks5+tls` 改写字面量 IP 无法保留证书域名的情况发出告警。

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
- V2.2 / V2.6 / V2.8 最小权限容器（`orca-claude-node:v5` / `orca-gpt-node:v4`）：
  - 默认 `ARG ORCA_CODER_SUDO=0`，彻底移除 `coder` 的 `NOPASSWD sudo`；`/opt/claude-code` 及 `/opt/claude-code/claude` 固化为 `root:root 0755`（`coder` 可执行不可写）；
  - 宿主机 `/opt/orca-fleet/secrets/<node>.proxy`（`0700` 目录、`root:root 0600` 文件）以只读卷挂载到容器 `/run/secrets/egress_proxy_url:ro`，v2.6 自动探测该默认挂载路径（无需向 `Config.Env` 注入冗余 `EGRESS_PROXY_URL_FILE`），`docker inspect` 的 `Config.Env` 零代理凭据且 `coder` 无法读取；
  - `entrypoint.sh` 首行 `umask 077` 渲染 `_proxy:_proxy 0600` 的 `/etc/gost/gost.yaml` 并交由 `orca-supervisor.py` 通过 `setpriv` 以 `_proxy` 零能力运行 `gost -C /etc/gost/gost.yaml` 与 `local-doh-dns.py`，进程 `argv` 零凭据、`coder` 无法访问配置或 `/proc/<pid>/mem`；
  - `Dockerfile`、`entrypoint.sh` 与 `fleet-run.py` 全链路固化 `DISABLE_AUTOUPDATER=1`，防止慢网后台自动更新中断损坏 `/opt/claude-code/claude` 二进制；
  - 跨挂载点克隆 `/git-relay` 仓库默认使用 `git clone --no-local` 防止 `EXDEV` 硬链接报错。
- `fleet_probe.py` 批量 `docker inspect` 时仅提取环境变量**键名**，从不读取环境变量值，避免任何代理密码或密钥出现在内存/日志中。

---

## 5. 无侵入出口体检与延迟感知选路

- **出口基准锁与 Fail-Closed 漂移熔断（`egress-guard` / `orca-claude egress-check`）**：
  - 全部出口探活强制 `curl --no-keepalive --max-time 10` 独立短连接，多节点顺序错峰执行（绝不齐发突刺）；
  - `--lock-baseline` 将各节点验证后的 `ip / country / asn / org` 原子写入 `0600` 的 `egress_baseline.json`（`flock` + `os.replace`）；
  - 首次采样超时自动间隔 2s 原位复测 1 次，默认无宽限（`--recheck-grace-seconds 0`）及 `--preflight` / `--lock-baseline` 保持 100% 严格 Fail-Closed；运行期周期巡检可显式传入 `--recheck-grace-seconds 90` 启用「瞬时探测超时 90 秒不续期软租约」（仅在已有锁定基准 IP 且上次真实核验成功未超时且无时钟回拨、且本次仅发生网络超时/瞬断时以 `grace_active: true` 宽限放行，**绝不续期时间戳**；一旦实测 IP 漂移、落入受限地区或超过宽限窗口则 0 容忍立即硬熔断）；
  - 遇确定性 IP/国家/ASN 漂移、国家识别失败（Fail-Closed）或代理鉴权拒收（HTTP 407 等），自动通过 `flock` 写入 `cooldowns.json`（`reason=egress_drift:<detail>`），立即阻断 `fleet-pick` 继续派发任务，直至人工 `--clear-drift <node>` 或重新 `--lock-baseline`；
  - `--check-split`（仅低频人工/上号时触发）与 `--preflight` 比对常规出口、通用 Cloudflare `/cdn-cgi/trace` 与多目标 AI 域（v2.7 覆盖 **`claude.ai`、`api.anthropic.com`、`platform.claude.com`**，拦截 OAuth 令牌刷新域按子域分流风险；零凭据，支持 `--split-urls` 自定义覆盖），检出分流立即标出 `split_routing_detected`；
  - **v2.4 `--check-doh` 加密 DNS 预检**：经代理/节点依次探活多主备数字 IP DoH 端点（`1.1.1.1` / `8.8.8.8` / `9.9.9.9` `/dns-query`，禁 Keep-Alive 短连接），全部不可达时 Fail-Closed 返回非零退出码；
  - **v2.4 `--preflight` 建节点/上号前一站式强制预检**：串联执行「出口 IP + 受限地区 Fail-Closed 校验 → DoH 加密 DNS 连通性检查 → 通用 Cloudflare 与目标 AI 域名 `/cdn-cgi/trace` SNI 分流一致性校验 → 出口时区对齐建议」；`setup-server.sh`、`setup-single.sh`、`add-instance.sh` 在配置代理时默认自动触发（支持 `--skip-preflight` 供离线演练）。
  - **v2.5 出口风控与回退加固**：
    - 显式 opt-in 开关 `--geoip-host-fallback`（默认关闭）：仅当上游代理屏蔽第三方 GeoIP（如返回 TLS EOF）时允许启用，由宿主机直连查询**已通过代理测得的出口 IPv4** 并强校验返回 IP 完全一致（失配即 Fail-Closed）；
    - 多探测点同因错误自动去重合并，并区分代理核心中断（`proxy_bridge_down`）与节点代理配置解析错误（`proxy_config_error`）；
    - 滚动 **30 天出口 IP 变更频次记录**（`state/egress_ip_history.json`，0600），达阈值触发分级警告（`ip_churn_warn` / `ip_churn_high`），提醒避免高频换 IP 触发账号/支付风控。
- **v2.5 非重试快速熔断与 429 防挂死看门狗（`fleet-run.py`）**：
  - 识别 `account is on hold` / `claude.ai/restricted`（`account_restricted`，24h 隔离）、`sign_in_not_permitted`（`auth_sign_in_not_permitted`，12h 隔离）与计费/余额耗尽 429（`credit balance` / `billing` / `insufficient_quota` → `billing_exhausted`，6h 隔离），在首条事件即快速熔断隔离，绝不盲目空转重试；
  - 内置流式静默与 429 响应体挂起看门狗（`--retry-stall-timeout-sec` 默认 45s、`--stream-stall-timeout-sec` 默认 120s，工具执行期豁免），防止代理挂起 429 响应体导致 CLI 僵死 ~200s。
- **v2.5 宿主机环境与更新恢复注意**：
  - **Ubuntu 24.04+/25.x AppArmor userns 限制**：Ubuntu 24.04+/25.x 默认通过 AppArmor 限制非特权用户命名空间（`kernel.apparmor_restrict_unprivileged_userns=1`），可能影响容器/宿主内 `fusermount3` 或嵌套沙盒 `apply-seccomp`；Docker 容器本身使用常规非嵌套运行态（`no-new-privileges:true` + `gosu coder`）不受影响，如在宿主机 single 模式使用嵌套沙盒工具，请按发行版官方 AppArmor profile 授权而勿全局禁用 AppArmor。
  - **npm 更新中断致 `claude` 丢失 / `ENOTEMPTY` 恢复**：若使用 npm 全局安装曾在慢网更新中断，可能留下残留临时目录（如 `node_modules/@anthropic-ai/.claude-code-*`）导致 `ENOTEMPTY` 或 `claude` 命令丢失；本仓库优先使用官方原生二进制（`/opt/claude-code/claude`）并全链路锁定 `DISABLE_AUTOUPDATER=1`。若在历史 npm 节点遇到 `ENOTEMPTY`，清理残留 `.claude-code-*` 临时目录后重装原生二进制即可恢复。
- **标准隔离浏览器上号核对清单（推荐原生默认 Firefox ESR）**：每次新节点/新实例上号前，请务必对照 **[SIGNIN_CHECKLIST.md](SIGNIN_CHECKLIST.md)** 完成预检，优先运行 `scripts/init-firefox-signin-profile.sh`（macOS/Linux）或 `client/windows/init-firefox-signin-profile.ps1`（Windows）初始化纯净原版 Firefox ESR 独立 Profile（保持原生默认偏好、不堆砌 `user.js` 覆盖、无调试端口、不伪造 UA、支持旧版 `--migrate` 无损清理与 `--clean-automation` 清洗、严禁跨浏览器搬运 Cookie），再由账号持有人本人经同一固定出口完成授权。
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
