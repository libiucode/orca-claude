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
- [ ] **无 SNI / 域名暗中分流**：`splitRoutingDetected=False`（常规出口 IP、通用 Cloudflare `/cdn-cgi/trace` 与目标 AI 域名 `/cdn-cgi/trace` 出口 IP 三者完全一致）；
- [ ] **时区与出口一致**：容器/系统 `TZ` 与 `recommendedTz` 一致（例如美西出口设为 `America/Los_Angeles`，美东设为 `America/New_York`）。

> 若任何一项为 `FAIL`，**不要强行尝试登录**，请先按第 4 步排障表修复代理/DNS/分流规则并重跑 `--preflight` 直至通过。

---

## 第 2 步：使用干净独立浏览器 Profile + 同一固定出口代理

- [ ] **新建独立浏览器 Profile**（或独立无痕/隔离 Profile 目录，1 个账号固定对应 1 个干净 Profile）；
- [ ] **绝不混用日常浏览器**：不要在已登录大量国内站点、装满无关插件、或登录过其他 Claude 账号的日常浏览器里完成授权；
- [ ] **绑定同一条固定出口代理**：上号浏览器必须走与该 VPS 节点**完全一致**的固定出口 IP，上号期间不要来回切换代理节点或直连/代理反复横跳；
- [ ] **关闭多余冲突插件**：暂时停用会篡改 Header、User-Agent、WebRTC 或拦截脚本的浏览器扩展；
- [ ] **关闭浏览器系统直连回退**：确保浏览器代理设置走远端解析（SOCKS5h / HTTP 代理），不在本地暴露真实 ISP DNS。

---

## 第 3 步：浏览器语言环境成对对齐（避坑关键）

浏览器发起登录请求时，服务端会同时检查 HTTP `Accept-Language` 请求头与浏览器 `navigator.languages` 列表。

- [ ] **推荐语言设置**：使用标准英文双值/多值语言偏好，例如 **`en-US,en`**（与目标英文区出口一致）；
- [ ] **务必成对对齐**：在 Chromium / Chrome 独立 Profile 的 `Preferences` 中，确保以下两项**同时成对一致**：
  - `intl.accept_languages`: `"en-US,en"`
  - `intl.selected_languages`: `"en-US,en"`
- [ ] **禁止单独传入单值启动参数**：**不要**在命令行单独传 `--accept-lang=en-US`！单值语言标签（缺少回退语言 `en`，且与 `intl.selected_languages` 不一致）是极易触发登录页拒绝或风控拦截的常见配置坑；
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
| 点击登录/回调后直接提示拒绝或无法完成授权 | 单独传了 `--accept-lang=en-US` 或 `intl.accept_languages` 与 `intl.selected_languages` 不一致 | 删除 `--accept-lang=...` 参数，在干净 Profile 中成对设置 `en-US,en` |
| 刚登录就报地区不可用 / `unsupported region` | 代理上游按 SNI/域名把 AI 流量分流到了受限地区，或代理出口本身在受限地区 | 运行 `orca-claude egress-check --preflight`，检查 `splitRoutingDetected` 与 `egress_geo`，更换纯净支持地区固定出口 |
| 页面一直转圈或登录回调超时 | DoH 不可达、DNS 泄露或代理不稳定 | 运行 `orca-claude egress-check --check-doh`，确认 `1.1.1.1` / `8.8.8.8` / `9.9.9.9` DoH 至少有一个可达，并在 Mihomo 中启用 `respect-rules: true` |
| 浏览器授权成功，但终端 `claude` 提示未登录或立即掉线 | 浏览器走的出口与 VPS 节点出口不同，或时间/时区偏差过大 | 核对浏览器出口 IP 与节点 `exitIp` 一致；对齐容器 `TZ` 为 `recommendedTz` |
| Docker 多账号模式下某节点被跳过无法调度 | 出口发生漂移触发了 `egress_drift` 熔断锁 | 运行 `orca-claude egress-check` 查看漂移详情，确认代理恢复后执行 `--clear-drift <node>` 或 `--lock-baseline` |

---

## 相关文档

- **[../AGENT_INSTALL.md](../AGENT_INSTALL.md)** — AI Agent 一键自安装协议
- **[ANTI-BAN.md](ANTI-BAN.md)** — 账号隔离、Kill-Switch、DoH 与防封红线清单
- **[QUICKSTART.md](QUICKSTART.md)** — 小白从零搭建指南（免 Docker 单账号 + Docker 多账号）
- **[DELIVERY.md](DELIVERY.md)** — 批量交钥匙交付 SOP
