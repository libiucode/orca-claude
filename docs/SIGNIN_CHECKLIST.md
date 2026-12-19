> **托管集群 2.9 起适用[新版手册](ISOLATION.md)。** 下文保留为早期部署资料。托管环境已停用共享中转、自动换号、自动合并和日常 SSH 管理权限。请勿在现有集群直接执行旧版安装或重置命令。

# 标准隔离浏览器上号清单（Sign-In Checklist）

> **合规说明**：本清单仅用于帮助账号持有人本人以干净、一致的网络与浏览器环境完成个人合法账号授权；`orca-claude` 与 AI 助手**绝不代登账号、绝不收集凭据、绝不绕过任何 OAuth 或安全验证**。

很多人服务器和代理都配好了，却在最后一步浏览器点授权时被拒绝登录或触发风控，**90% 的原因不是账号问题，而是上号环境不一致**（出口分流、DNS 泄露、日常中文浏览器混用、或单值语言参数触发异常）。

每次给新节点或新实例上号前，请按下面 **4 步** 逐项打勾。

---

## 第 1 步：上号前必跑两道命令体检

在本地电脑终端执行（Docker 多账号模式可加 `--node claude-1`）：

```bash
# 1. 一次性出口组合预检：受限地区 Fail-Closed + DoH 加密 DNS + SNI 分流校验 + 时区建议
orca-claude egress-check --preflight --mask-ip

# 2. 端到端基建与配置体检
orca-claude doctor
```

必须全部确认以下 4 项均正常后再打开浏览器：
- [ ] **无受限地区**：`egress_geo` 为 `PASS`，出口国家/地区为官方支持地区；
- [ ] **DoH 加密 DNS 畅通**：`dohReachable=True`（至少 1 个数字 IP DoH 端点 `1.1.1.1` / `8.8.8.8` / `9.9.9.9` 可达）；
- [ ] **无 SNI / 域名暗中分流**：`splitRoutingDetected=False`（常规出口 IP、通用 Cloudflare `/cdn-cgi/trace` 与目标 AI 域名 `claude.ai` / `api.anthropic.com` / `platform.claude.com` `/cdn-cgi/trace` 出口 IP 全部一致，确保 OAuth 令牌刷新域不走分流）；
- [ ] **时区与出口一致**：容器/系统 `TZ` 与 `recommendedTz` 一致（例如美西出口设为 `America/Los_Angeles`，美东设为 `America/New_York`）。

> 若任何一项为 `FAIL`，**不要强行尝试登录**，请先按第 4 步排障表修复代理/DNS/分流规则并重跑 `--preflight` 直至通过。

---

## 首选方案：纯净原版 Firefox ESR 独立 Profile 登录（回归原生默认偏好）

> **实测背景**：近期 Chromium 156+ 在 OAuth / 第三方账号登录流程中频繁出现 **`Couldn't complete sign-in`** 或 **`We couldn't verify your browser`** 校验拦截（尤其在独立干净 Profile 或代理环境下）。优先使用**纯净原版 Firefox ESR** 独立 Profile 完成人工登录可显著提高通过率。
>
> **v2.9 / Claude-Cage v0.2.7-rc 风控修正（原生默认优于堆砌 `user.js`）**：当底层代理与防火墙（Kill-Switch + 本地 DoH Stub）已兜底网络隔离时，在 `user.js` 中人为堆砌 `intl.accept_languages`、`intl.locale.requested`、`network.trr.mode=5`、`network.http.http3.enable=false`、`media.peerconnection.enabled=false`、`browser.startup.page=0` 等覆盖项反而会形成显眼的「人工防关联模板」指纹。新版初始化脚本默认**不写任何非必要 `user.js` 覆盖项**，仅保持 `0700` 隔离目录、持久 `--profile <dir>`、`--no-remote`、零调试端口与自然环境变量继承；仅在确需浏览器侧直连 SOCKS5 代理时通过 `--socks-proxy` / `-SocksProxy` 写入最小代理配置。

### 一键初始化 / 迁移干净 Firefox ESR Profile（绝不代登）

```bash
# macOS / Linux：默认创建纯净 0700 Profile（不写多余 user.js，保持 Firefox 原生默认）
bash scripts/init-firefox-signin-profile.sh

# 如需显式指定 SOCKS5 代理（仅写入最小 SOCKS5 + socks_remote_dns=true）：
bash scripts/init-firefox-signin-profile.sh \
  --dir ~/.orca-claude/firefox-profiles/claude-1 \
  --socks-proxy 127.0.0.1:1080

# 对旧版 v2.7 已登录 Profile 执行无损迁移（按精确旧键值移除冗余覆盖，保留 Cookie 与个人设置）：
bash scripts/init-firefox-signin-profile.sh \
  --dir ~/.orca-claude/firefox-profiles/claude-1 \
  --migrate

# 若检测到 WebDriver / Marionette / BiDi 自动化残留（如 remote.prefs.recommended.applied、
# focusmanager.testmode、marionette.port、extensions.enabledScopes=5），安全清洗并触发扩展重扫：
bash scripts/init-firefox-signin-profile.sh \
  --dir ~/.orca-claude/firefox-profiles/claude-1 \
  --clean-automation
```

```powershell
# Windows PowerShell 5.1 / 7+（自动通过 icacls 收紧为当前用户专属权限，默认不写多余 user.js）
powershell -ExecutionPolicy Bypass -File .\client\windows\init-firefox-signin-profile.ps1

# 可选指定 SOCKS5 代理或清洗 WebDriver 自动化残留：
powershell -ExecutionPolicy Bypass -File .\client\windows\init-firefox-signin-profile.ps1 -Dir "$env:USERPROFILE\.orca-claude\firefox-profiles\claude-1" -SocksProxy 127.0.0.1:1080
powershell -ExecutionPolicy Bypass -File .\client\windows\init-firefox-signin-profile.ps1 -Dir "$env:USERPROFILE\.orca-claude\firefox-profiles\claude-1" -CleanAutomation
```

随后只打印一条纯净原版启动命令（语言与时区通过自然环境变量继承）：

```bash
firefox --no-remote --profile "<profile_dir>"
```

### 纯净原版 Firefox ESR 上号核对项

- [ ] **保持原生默认偏好**：避免人为在 `user.js` 强行叠加语言/HTTP3/WebRTC/TRR/启动页覆盖项；已有 v2.7 Profile 请直接运行 `--migrate` 无损清理旧模板项；
- [ ] **无 WebDriver 自动化残留**：脚本会自动检测 `prefs.js` / `user.js` 中的 Marionette/WebDriver 污染标记；若出现 `WARN`，请用 `--clean-automation` / `-CleanAutomation` 清洗（不会清空已登录 Cookie）；
- [ ] **无控制端口**：启动命令绝不附加 `--remote-debugging-port`、Marionette、BiDi 或任何远程调试端口；
- [ ] **无自动化扩展**：Profile 内不安装任何自动化插件、Header 篡改扩展或脚本注入器；
- [ ] **不改 UA**：保持原版 Firefox ESR 自然 User-Agent，绝不伪造浏览器指纹；
- [ ] **由本人完成操作**：在弹出的原版浏览器窗口中直接粘贴官方登录链接，由账号持有人本人完成验证与授权。

### 跨浏览器迁移红线（严禁零成本搬运 Cookie）

- [ ] **零 Cookie / 存储搬运**：从 Chrome / Chromium 迁移到 Firefox ESR 时，**严禁**导出、导入或复制 `claude.ai`、`anthropic.com` 或 Google 账号的 Cookie、IndexedDB 与 `localStorage`。跨浏览器内核移植既有 Session 会导致 TLS/HTTP2/JS 引擎指纹突变，极易触发账号风控或强制登出。**必须在独立干净的 Firefox ESR Profile 内由本人原生完成一次完整登录**。

### Debian / Ubuntu 远程桌面或容器锁定 Firefox ESR 主版本（防意外大版本升级/降级）

在 Debian/Ubuntu 环境中，建议通过 APT Pinning 锁定当前已安装的 Firefox ESR 主版本系列（仅接收同系列安全补丁，**严禁跨大版本降级**，否则 Firefox 会判定既有 Profile 不兼容或损坏）：

```text
# /etc/apt/preferences.d/00-firefox-esr
# 将 153.*esr 替换为当前实际安装的 ESR 主版本号（通过 `dpkg-query -W firefox-esr` 查询）
Package: firefox-esr
Pin: version 153.*esr*
Pin-Priority: 990

Package: firefox-esr
Pin: version *
Pin-Priority: -1
```

---

## 第 2 步：使用干净独立浏览器 Profile + 同一固定出口代理（通用 / Chromium 备选核对）

- [ ] **新建独立浏览器 Profile**（或独立无痕/隔离 Profile 目录，1 个账号固定对应 1 个干净 Profile）；
- [ ] **绝不混用日常浏览器**：不要在已登录大量国内站点、装满无关插件、或登录过其他 Claude 账号的日常浏览器里完成授权；
- [ ] **绑定同一条固定出口代理**：上号浏览器必须走与该 VPS 节点**完全一致**的固定出口 IP，上号期间不要来回切换代理节点或直连/代理反复横跳；
- [ ] **关闭多余冲突插件**：暂时停用会篡改 Header、User-Agent、WebRTC 或拦截脚本的浏览器扩展；
- [ ] **关闭浏览器系统直连回退**：确保浏览器代理设置走远端解析（SOCKS5h / HTTP 代理），不在本地暴露真实 ISP DNS；
- [ ] **避免画蛇添足的反自动化启动参数（v2.5 实证避坑）**：根据 `Claude-Cage` PR #1799 实证，**不要**在登录浏览器强行叠加 `--disable-blink-features=AutomationControlled`、`--no-first-run`、`--no-default-browser-check`，也**不要**在已是 `en_US` 环境的系统上过度预写/覆写 `Preferences` 或强传 `--lang=en-US`——这些多余的伪装参数反而可能被登录网关直接识别为异常并触发 **`HTTP 403 sign_in_not_permitted`**；
- [ ] **避开单出口机房/VPS IP 与支付风控（v2.5 实证避坑）**：不要用被高密共享的数据中心/VPS IP 登录或绑定付款卡——单出口 VPS/企业 IP 不仅容易直接触发 `sign_in_not_permitted`（`anthropics/claude-code#103625` / `#103056`），在绑卡或升级订阅时还会触发 Stripe 支付风控预拒（`Claude-Cage` Issue #1812）。请始终使用干净、稳定的住宅/ISP 独立固定出口。

---

## 第 3 步：浏览器语言环境成对对齐（避坑关键）

浏览器发起登录请求时，服务端会同时检查 HTTP `Accept-Language` 请求头与浏览器 `navigator.languages` 列表。

- [ ] **推荐语言设置**：使用标准英文双值/多值语言偏好，例如 **`en-US,en`**（与目标英文区出口一致）；
- [ ] **务必成对对齐（仅在需要切换非英文系统语言时）**：若宿主机系统本身不是英文环境而需要配置独立 Chromium/Chrome Profile，在 `Preferences` 中确保以下两项**成对一致**（若系统本身已是干净 `en_US` 环境，保持浏览器自然默认即可，勿过度覆写 `Preferences` 或强塞 `--lang=en-US`）：
  - `intl.accept_languages`: `"en-US,en"`
  - `intl.selected_languages`: `"en-US,en"`
- [ ] **禁止单独传入单值启动参数**：**不要**在命令行单独传 `--accept-lang=en-US`，也**不要**强加 `--disable-blink-features=AutomationControlled` / `--no-first-run` / `--no-default-browser-check`；单值语言标签或异常反自动化启动旗标均可能直接触发 `HTTP 403 sign_in_not_permitted`；
- [ ] **系统/浏览器时区对齐**：如使用独立隔离环境，确保浏览器呈现时区与第 1 步输出的 `recommendedTz` 一致。

---

## 第 4 步：授权后验收与常见登录拒绝排障表

### 4.1 由本人执行登录命令

确认第 1–3 步全部打勾后，由使用者本人执行：

```bash
# 路径 A：免 Docker 单账号模式
ssh <USER@VPS_IP> "su - coder -c 'claude auth login'"

# 路径 B：Docker 多账号隔离模式（把 <prefix> 替换为你的 INSTANCE_PREFIX，默认 dev 或 orca）
ssh <USER@VPS_IP> "docker exec -it -u coder <prefix>-claude-1 bash -lc 'claude auth login'"
```

将终端打印的官方登录链接复制到第 2 步准备好的**干净独立浏览器 Profile** 中，由本人完成登录与授权。

### 4.2 授权完成后的 3 项验收

```bash
# 1. 确认 doctor 全绿（remote_runtime 由 WARN 变为 PASS，auth=logged_in）
orca-claude doctor

# 2. Docker 多账号模式：锁定该节点出口基准，开启后续漂移 Fail-Closed 熔断保护
orca-claude egress-check --lock-baseline --node claude-1

# 3. 流式对话冒烟测试
orca-claude run --stream "Reply only OK"
```

### 4.3 常见登录拒绝排障对照表

| 现象 / 报错 | 最常见根因 | 排查与修复动作 |
|---|---|---|
| Chromium 156+ 报 `Couldn't complete sign-in` / `We couldn't verify your browser` | Chromium 近期对独立/代理环境的 OAuth 浏览器完整性校验收紧 | 优先改用上方 **纯净原版 Firefox ESR 独立 Profile**（运行 `scripts/init-firefox-signin-profile.sh` 或 `client/windows/init-firefox-signin-profile.ps1` 初始化原生默认 Profile，必要时仅按需加 `--socks-proxy`，并以无调试端口的 `firefox --no-remote --profile "<dir>"` 由本人手动登录；严禁从 Chrome 搬运 Cookie） |
| Mihomo 代理节点 TLS 握手失败、CDN 403/522 或报 Fake-IP 目标异常 | 节点 `server` 填了字面量 IP 却缺 `sni`/`servername` 或 `ws-opts.headers.Host`；或 `hosts:` 映射落入 Clash Fake-IP 段 `198.18.0.0/15` / 回环 / 链路本地地址；或对启用 `tls` 的 `socks5` 改写了字面量 IP | 运行 `python3 server/bin/mihomo_config_check.py <config.yaml>`（或 `egress-guard.py --check-mihomo`）静态预检：确保字面量 IP 的 TLS 节点显式填写 `sni`/`servername`（WS 节点填写 `ws-opts.headers.Host`），清理 `198.18.0.0/15` Fake-IP 与循环 `hosts:` 映射 |
| 邮箱验证或回调直接报 `HTTP 403 sign_in_not_permitted` | (1) 浏览器叠加了 `--disable-blink-features=AutomationControlled` / `--no-first-run` / `--no-default-browser-check` 或在 `en_US` 环境过度覆写 `Preferences`/`--lang=en-US`；(2) 使用了单出口 VPS/机房 IP 或高风险共享出口 | 移除上述启动旗标、改用自然默认干净 Profile；确认出口为纯净住宅/ISP IP 后重跑 `orca-claude egress-check --preflight` |
| 绑卡/升级订阅被 Stripe 直接拒付 | 出口 IP 属于机房/VPS 段、代理地区与发卡行风控不匹配、或短时间内频繁切换多个出口 IP | 切换至长期稳定的住宅/ISP 固定出口并避免 30 天内高频换 IP（观察 `egress-guard` 的 30 天 `ip_churn_30d` 告警） |
| 提示 `account is on hold` / `claude.ai/restricted` | 账号已被上游人工/风控受限（非重试类错误） | 切勿反复重试；`fleet-run.py` 会自动熔断隔离该节点（24h 冷却），请账号持有人亲自通过官方支持渠道申诉核查 |
| 点击登录/回调后直接提示拒绝或无法完成授权 | 单独传了 `--accept-lang=en-US` 或 `intl.accept_languages` 与 `intl.selected_languages` 不一致 | 删除 `--accept-lang=...` 参数，在干净 Profile 中成对设置 `en-US,en`（若本机已为 `en_US` 则保持自然默认） |
| 刚登录就报地区不可用 / `unsupported region` | 代理上游按 SNI/域名把 AI 流量分流到了受限地区，或代理出口本身在受限地区 | 运行 `orca-claude egress-check --preflight`，检查 `splitRoutingDetected` 与 `egress_geo`，更换纯净支持地区固定出口 |
| 代理屏蔽了第三方 GeoIP（`tls_eof`）导致 `--preflight` 误判 | 上游代理阻断了 `ip-api.com` / `ipinfo.io` 的 TLS 握手 | 可显式追加 `--geoip-host-fallback`（默认关闭）：宿主机仅对**已通过代理测得的出口 IPv4** 直连查归属地，并强校验返回 IP 与实测出口 IP 完全一致（失配即 Fail-Closed） |
| 页面一直转圈或登录回调超时 | DoH 不可达、DNS 泄露或代理不稳定 | 运行 `orca-claude egress-check --check-doh`，确认 `1.1.1.1` / `8.8.8.8` / `9.9.9.9` DoH 至少有一个可达，并在 Mihomo 中启用 `respect-rules: true` |
| 浏览器授权成功，但终端 `claude` 提示未登录或立即掉线 | 浏览器走的出口与 VPS 节点出口不同，或时间/时区偏差过大 | 核对浏览器出口 IP 与节点 `exitIp` 一致；对齐容器 `TZ` 为 `recommendedTz` |
| Docker 多账号模式下某节点被跳过无法调度 | 出口发生漂移触发了 `egress_drift` 熔断锁 | 运行 `orca-claude egress-check` 查看漂移详情，确认代理恢复后执行 `--clear-drift <node>` 或 `--lock-baseline` |

---

## 相关文档

- **[../AGENT_INSTALL.md](../AGENT_INSTALL.md)** — AI Agent 一键自安装协议
- **[ANTI-BAN.md](ANTI-BAN.md)** — 独立工作站隔离、Kill-Switch、加密 DoH DNS 与最小权限规范
- **[QUICKSTART.md](QUICKSTART.md)** — 小白从零搭建指南（免 Docker 单账号 + Docker 多账号）
- **[DELIVERY.md](DELIVERY.md)** — 批量交钥匙交付 SOP
