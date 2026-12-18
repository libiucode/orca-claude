# AGENT_INSTALL.md — AI Agent 一键自安装协议（orca-claude v2.8）

> **Protocol Version**: `1.0` | **Target Release**: `v2.8.0`
> **适用助手**：Codex / Antigravity / Cursor / Claude Code / OpenCode / 任意具备终端能力的 AI 编程助手。

本协议规定了 AI Agent 为用户自动安装、配置并验收 `orca-claude` 时的标准步骤、停止条件与安全红线。请严格按 **Step 0 → Step 4** 顺序执行，不得跳步，不得突破安全护栏。

---

## 硬性安全与合规红线（Hard Guardrails）

1. **绝不代登个人账号 / 绝不绕过验证**：
   - 严禁替用户登录任何 Claude / Anthropic 账号；
   - 严禁绕过 OAuth、CAPTCHA、人机校验或任何风控机制；
   - 严禁向用户索要账号密码、浏览器 Cookie、Session Token 或 OAuth 回调链接；
   - 严禁在终端输出、日志或聊天回复中回显私钥内容、代理密码、API Key 或 Pairing Code。
2. **修改前必须征得明确同意（Explicit Consent Gate）**：
   - 在执行任何会修改远端 VPS、写入 `~/.ssh/authorized_keys`、生成/覆盖 `~/.config/orca-claude/config.env`（或 Windows `config.ps1`）或启动系统服务的操作前，必须先列出具体变更计划并等待用户明确回复确认；
   - 若本机已存在正常运行的 `orca-claude` 配置，**绝不静默覆盖**。
3. **仅回环监听与最小权限**：
   - Orca Server（`16768+`）与 UsageHub（`18790`）一律只绑定 `127.0.0.1`，禁止开放 `0.0.0.0` 公网端口；
   - 代理凭据只允许写入 `0600` 权限文件或通过 `stdin`（`-`）传递，绝不放在命令行 `argv` 中。

---

## Step 0 — 本地只读探测（零副作用）

在询问参数或执行安装前，先以**只读方式**探测用户当前环境：

```bash
# macOS / Linux / WSL2
command -v orca-claude && orca-claude capabilities --json
command -v orca-claude && orca-claude doctor --json || true
```

```powershell
# 原生 Windows PowerShell
if (Get-Command orca-claude -ErrorAction SilentlyContinue) {
  orca-claude capabilities --json
  orca-claude doctor --json
}
```

**停止条件（Stop Condition 0）**：
- 若 `orca-claude` 已安装且 `orca-claude doctor --json` 返回 `"ok": true`（`"fail": 0`），立即向用户汇报当前已就绪状态与关键检查项，**不要重复安装或覆盖现有配置**，除非用户明确要求升级或新增节点。

---

## Step 1 — 收集最少必需参数并获取明确授权

仅收集完成本次安装所必需的最少信息（提供清晰默认值，减少小白认知负担）：

| 参数 | 默认值（推荐） | 说明 |
|---|---|---|
| **部署模式 (`MODE`)** | `single`（免 Docker） | 1 个账号 / 2C2G+ VPS 优先选 `single`；2–5+ 账号防关联隔离选 `docker-fleet` |
| **VPS SSH 目标** | *必填*（如 `root@203.0.113.10`） | Ubuntu 22.04/24.04 或 Debian 11/12 宿主机 |
| **是否启用 UsageHub** | `0`（可选 `1`） | 纯 Node.js 原生看板（`127.0.0.1:18790`，约 45 MiB 内存） |
| **是否配置出口代理** | 视需求而定 | 如配置代理，安装前**必须通过 `--preflight`**（地区 / DoH / SNI 分流校验） |
| **中性命名参数（v2.4）** | `INSTANCE_PREFIX=dev`、`/workspace`、`/srv/relay` | 避免与公开默认容器名/路径碰撞；老集群升级时保留原配置 |

**强制确认门禁（Consent Gate）**：
在进入 Step 2 前，向用户展示以下确认清单并等待明确同意：
1. 将在目标 VPS 上安装的模式（`single` 或 `docker-fleet`）与服务清单；
2. 将生成独立 `ed25519` 密钥并向 VPS `~/.ssh/authorized_keys` 追加受限公钥行；
3. 将在本机 `~/.config/orca-claude/`（或 `%USERPROFILE%\.config\orca-claude\`）写入配置与开机自启回环隧道；
4. 明确声明：**Agent 只负责打通基建与验收，不会替你登录 Claude 账号。**

---

## Step 2 — 按平台执行标准安装与强制预检

获得用户明确同意后，根据目标平台与模式执行对应标准流程：

### 2A. 服务端初始化（在 VPS 上）

- **单账号免 Docker 模式（默认推荐）**：
  ```bash
  # 先离线 dry-run 校验清单与渲染结果
  bash server/setup-server.sh --mode single --config server/stack.env --dry-run

  # 正式开服（若配置了代理会自动执行 egress-guard --preflight，Fail-Closed）
  sudo bash server/setup-server.sh --mode single --config server/stack.env
  ```
- **多账号 Docker 隔离模式（按需进阶）**：
  ```bash
  sudo bash server/setup-server.sh --mode docker-fleet --neutral-names
  # 拉取 GHCR 预构建基础镜像（免现场编译）
  docker pull ghcr.io/libiucode/orca-claude-node:latest
  docker tag ghcr.io/libiucode/orca-claude-node:latest orca-claude-node:v2
  # 新增节点时自动执行 --preflight（通过 stdin 传入代理 URL，绝不出现在 argv）
  printf '%s\n' 'http://mihomo:10011' | /opt/orca-fleet/bin/add-instance.sh --neutral-names claude-1 16768 America/Los_Angeles -
  ```

### 2B. 客户端一键打包与本地安装

在 VPS（或管理机）生成单机专属接入包：

```bash
bash scripts/pack-client.sh \
  --name my-machine \
  --host <USER@VPS_IP> \
  --mode single \
  --neutral-names \
  --scan-host
```

将 `server-authorized_keys.snippet` 追加至 VPS `~/.ssh/authorized_keys` 后，按客户端平台执行标准安装脚本：

- **macOS / Linux / WSL2**：
  ```bash
  tar -xzf orca-client-my-machine.tar.gz && bash orca-client-my-machine/install-bundle.sh
  ```
- **原生 Windows PowerShell（零 WSL）**：
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\orca-client-my-machine\install-bundle.ps1
  ```

### 2C. 出口与 DoH 分流预检（配置了代理或上号前必跑）

```bash
orca-claude egress-check --preflight --json --mask-ip
```

**停止条件（Stop Condition 2）**：
- 若 `--preflight --json` 返回 `"ok": false`（例如受限地区、DoH 全部不可达、`splitRoutingDetected: true` 命中 SNI 分流），**立即停止并向用户报告具体失败项与修复建议**，切勿跳过预检直接引导用户上号。

---

## Step 3 — `doctor --json` 全绿验收闭环

安装完成后，运行双端统一的验收命令并解析 JSON：

```bash
orca-claude capabilities --json
orca-claude doctor --json
```

逐项确认：
- `config_key`：`PASS`（私钥权限已锁定为 `600` / Windows `icacls` 仅当前用户可读）
- `ssh_mux`：`PASS`（SSH 连通正常）
- `tunnels`：`PASS`（全部所需回环端口 `127.0.0.1:<port>` 处于监听状态）
- `remote_runtime`：`PASS`（或用户尚未登录时的预期 `WARN: auth=not_logged_in`）
- `orca_pairing`：`PASS`（若未安装 Orca 桌面端则为预期 `WARN`）
- `usage_hub`：`PASS`（未启用时自动跳过）
- `egress_preflight`：`PASS`（若未配置代理或尚未执行预检，给出清晰 `WARN`/`SKIP` 与建议命令）

若存在任何 `FAIL` 项，根据对应 `hint` 自动修复并重跑 `orca-claude doctor --json`，直至 `"fail": 0`（或遇到需用户手动处理的阻塞项时立即说明原因并停止）。

---

## Step 4 — 交回用户本人完成账号授权（最终停止条件）

当 `orca-claude doctor --json` 达到 `"fail": 0` 且基建全部就绪后，**停止所有自动化操作**，只向用户输出以下两项清晰指引：

1. **由用户本人执行账号授权的唯一命令**（二选一）：
   - 单账号免 Docker 模式（`single`）：
     ```bash
     ssh <USER@VPS_IP> "su - coder -c 'claude auth login'"
     ```
   - Docker 多账号隔离模式（`docker-fleet`）：
     ```bash
     ssh <USER@VPS_IP> "docker exec -it -u coder <INSTANCE_PREFIX>-claude-1 bash -lc 'claude auth login'"
     ```
2. **上号前核对清单提醒**：
   - 请务必先阅读并对照 **[docs/SIGNIN_CHECKLIST.md](docs/SIGNIN_CHECKLIST.md)**：推荐优先使用 `bash scripts/init-firefox-signin-profile.sh`（macOS/Linux）或 `client/windows/init-firefox-signin-profile.ps1`（Windows）初始化**纯净原版 Firefox ESR 独立 Profile**（零调试端口、无自动化扩展、不改 UA），完成固定同出口代理及成对语言环境（`intl.accept_languages` / `intl.locale.requested` 设为 `en-US,en` / `en-US`）核对后再由本人点击授权；
   - 授权完成后，运行 `orca-claude doctor` 与 `orca-claude run --stream "Reply only OK"` 完成最终冒烟验收。

---

## 协议自检摘要（Machine-Readable Contract Hints）

| 能力 | 命令 | 期望返回 |
|---|---|---|
| 能力探测 | `orca-claude capabilities --json` | `protocolVersion == "1.0"`, `version == "2.8.0"`, 零 SSH/外网耗时 |
| 出口预检 | `orca-claude egress-check --preflight --json` | `ok == true`, `dohReachable == true`, `splitRoutingDetected == false`（含 `claude.ai` / `api.anthropic.com` / `platform.claude.com`） |
| DoH 单检 | `orca-claude egress-check --check-doh --json` | `ok == true`, `dohReachable == true` |
| 端到端验收 | `orca-claude doctor --json` | `ok == true`, `fail == 0` |
