> **托管集群 2.9 起适用[新版手册](ISOLATION.md)。** 下文保留为早期部署资料。托管环境已停用共享中转、自动换号、自动合并和日常 SSH 管理权限。请勿在现有集群直接执行旧版安装或重置命令。

# 批量交钥匙交付 SOP（UU 远程 / 团队统一部署指南）

本指南面向需要为多台电脑（或通过 UU 远程 / 向日葵协助客户电脑）快速交付 **Orca + Claude Code** 的实施人员。整个交付流程遵循四大原则：
1. **默认轻量**：单账号客户走 `--mode single`（免 Docker，2C2G VPS 3 分钟跑起）；多账号客户走 `--mode docker-fleet` + GHCR 预构建镜像。
2. **一机一密、最小权限**：每台电脑拥有独立 `ed25519` 私钥与受限 `authorized_keys`（`permitopen="127.0.0.1:16768"`），单台电脑离职/换机只需删掉一行公钥即可瞬间吊销。
3. **目标电脑只需粘 1 条命令**：杜绝在远程桌面里一行行手敲命令或手动排错 `icacls` / `LaunchAgent`。
4. **合规红线——绝不代登个人账号**：自动化只负责把服务器、SSH 隧道、Orca 配对、出口预检和 `orca-claude doctor` 全部打通；最后一步明确交由使用者本人对照 **[SIGNIN_CHECKLIST.md](SIGNIN_CHECKLIST.md)** 在自己的实例上完成一次 Claude 授权或填写个人 API Key（如需让客户本地 AI 助手自动完成安装，直接参考 **[../AGENT_INSTALL.md](../AGENT_INSTALL.md)**）。

---

## 交付总览流程图

```mermaid
flowchart LR
    S1["1. 服务端清单非交互开服<br/>setup-server.sh --config stack.env"] --> S2["2. 生成单机专属接入包<br/>scripts/pack-client.sh"]
    S2 --> S3["3. 将受限公钥粘贴到 VPS<br/>~/.ssh/authorized_keys"]
    S3 --> S4["4. 新电脑粘贴 1 条命令<br/>install-bundle.sh / .ps1"]
    S4 --> S5["5. 自动输出 doctor 验收绿灯<br/>orca-claude doctor"]
    S5 --> S6["6. 交由使用者本人登录账号<br/>claude auth login / API Key"]
```

---

## 第 1 步：服务端非交互一键开服（约 2–3 分钟）

在目标 Linux VPS（Ubuntu 22.04/24.04 或 Debian 11/12）上，使用声明式清单 `server/stack.env` 完成非交互开服：

```bash
git clone https://github.com/libiucode/orca-claude.git
cd orca-claude

cp server/stack.example.env server/stack.env
chmod 600 server/stack.env
```

编辑 `server/stack.env`（常见单账号配置示例）：

```bash
MODE=single
NON_INTERACTIVE=1
SINGLE_USER=coder
SINGLE_PORT=16768
SINGLE_ENV_NAME=us-claude-1
SINGLE_ORCA_TARBALL=/opt/orca-fleet/cache/orca-server-linux-x64.tar.gz
# 可选：同时开启免 Docker 原生版 UsageHub 看板（~45 MiB RAM）
ENABLE_USAGE_HUB=1
USAGE_HUB_PORT=18790
ENABLE_BBR=1
ENABLE_SSHD_TUNING=1
```

上传 `orca-server-linux-x64.tar.gz` 到 `/opt/orca-fleet/cache/` 后，执行单条非交互开服命令：

```bash
sudo bash server/setup-server.sh --config server/stack.env
```

> 离线预览开服计划而不修改系统：
> ```bash
> bash server/setup-server.sh --config server/stack.example.env --dry-run
> ```

---

## 第 2 步：为每台目标电脑生成专属接入包

每交付一台新电脑，就运行一次 `scripts/pack-client.sh`（自动为该电脑生成全新独立 `ed25519` 密钥对、固定服务器指纹、生成 macOS/Linux/WSL 的 `config.env` 与 Windows 的 `config.ps1`、打包 `.tar.gz` 与 `.zip`）：

### 示例 A：单账号模式（含可选 UsageHub `18790`）

```bash
bash scripts/pack-client.sh \
  --name alice-mac \
  --host root@203.0.113.10 \
  --mode single \
  --config server/stack.env \
  --scan-host
```

### 示例 B：多账号 Docker 隔离模式（5 节点）

```bash
bash scripts/pack-client.sh \
  --name team-win-02 \
  --host root@203.0.113.10 \
  --mode docker-fleet \
  --nodes 5 \
  --extra-ports "18790" \
  --scan-host
```

脚本会在 `bundles/`（已纳入 `.gitignore`，绝不会被误提交）产出：
- `bundles/orca-client-<name>.tar.gz`（给 macOS / Linux / WSL2）
- `bundles/orca-client-<name>.zip`（给原生 Windows 10/11 直接解压）
- `bundles/orca-client-<name>.authorized_keys.snippet`（服务端最小权限公钥片段）

---

## 第 3 步：在 VPS 上写入该电脑的最小权限公钥

查看 `bundles/orca-client-<name>.authorized_keys.snippet`，它提供两档权限供按需选择：

- **A 档（最严格——仅隧道，禁止 shell/pty）**：适合只用 Orca 桌面端与 UsageHub 看板的用户：
  ```text
  no-pty,no-agent-forwarding,no-X11-forwarding,permitopen="127.0.0.1:16768" ssh-ed25519 AAAA... orca-client-alice-mac
  ```
- **B 档（完整 CLI + 隧道）**：支持用户在终端执行 `orca-claude doctor` / `status` / `work` / `push` / `pull` 与隧道：
  ```text
  no-agent-forwarding,no-X11-forwarding,permitopen="127.0.0.1:16768" ssh-ed25519 AAAA... orca-client-alice-mac
  ```

将选定的一行追加到 VPS 的 `~/.ssh/authorized_keys`（确保文件权限 `600`）。

---

## 第 4 步：在目标电脑粘贴 1 条命令全自动安装 + 验收

将对应压缩包传给目标电脑（UU 远程文件传输 / 局域网 / 内网盘），打开终端粘贴 **1 条命令**：

### macOS / Linux / WSL2

```bash
tar -xzf orca-client-alice-mac.tar.gz && bash orca-client-alice-mac/install-bundle.sh
```

### 原生 Windows 10/11 PowerShell（零 WSL 依赖）

解压 `orca-client-team-win-02.zip` 后打开 PowerShell：

```powershell
powershell -ExecutionPolicy Bypass -File .\orca-client-team-win-02\install-bundle.ps1
```

安装脚本会全自动完成 6 步，**全程零交互**：
1. 安装独立私钥并锁死权限（macOS/Linux `chmod 600`；Windows `icacls /inheritance:r /grant:r "$env:USERNAME:(R)"`）；
2. 写入 `config.env` / `config.ps1` 并将 `orca-claude` 安装到 `PATH`；
3. 创建并立即启动开机自启独立 SSH 隧道（macOS LaunchAgent / Linux `systemd --user` / WSL2 / Windows Scheduled Task）；
4. 若检测到本机已装 `orca` CLI，自动完成远程环境配对（未安装时友好提示并继续，不中断）；
5. 若启用了 UsageHub，顺带安装配置 `cusage`；
6. 自动运行 **`orca-claude doctor`** 输出绿灯/红灯验收报告！

---

## 第 5 步：对照 `orca-claude doctor` 与 `--preflight` 完成验收

正常交付完成后，`orca-claude doctor` 会输出清晰的 7 项体检报告（含 v2.4 出口预检摘要，也可加 `--json` 接入自动化交付看板，另支持毫秒级离线能力探测 `orca-claude capabilities --json`）：

```text
=== orca-claude doctor (mode=single) ===
[PASS] Config & SSH key permissions — mode=single, host=root@203.0.113.10, key_perm=600
[PASS] SSH connectivity & ControlMaster — connected to root@203.0.113.10 (mux=warm)
[PASS] Local SSH tunnel ports — all 1/1 loopback ports listening (16768)
[WARN] Remote runtime (single mode) — orca-single.service=active, loopback=127.0.0.1:16768(up), claude=..., auth=not_logged_in
       hint: End-user action required: run `su - coder -c 'claude auth login'` (or configure personal ANTHROPIC_API_KEY)
[PASS] Local Orca pairing — orca CLI installed and 'us-claude-1' environment paired
[PASS] UsageHub (optional) — http://127.0.0.1:18790/health OK (cusage: ok)
[PASS] Egress & Preflight status — preflight PASS (country=US, doh=True, split=False, tz=America/Los_Angeles, at=...)
---
Summary: 6 PASS, 1 WARN, 0 SKIP, 0 FAIL  ->  READY
```

---

## 第 6 步：交由使用者本人完成最后一步账号授权

交付收尾时，请让**使用者本人**先核对 **[SIGNIN_CHECKLIST.md](SIGNIN_CHECKLIST.md)**（先跑 `orca-claude egress-check --preflight`、独立干净浏览器 Profile、同出口代理、成对 `en-US,en` 语言设置），再在自己的实例上完成账号授权（**切勿替他人代登或共享订阅凭据**）：

- **单账号模式（`single`）**：
  - 使用个人订阅 OAuth：在 VPS 上执行 `su - coder -c 'claude auth login'`，按提示在本人浏览器点一次授权；
  - 或使用个人 API Key：将 `ANTHROPIC_API_KEY=<个人 Key>` 写入 root-only `0600` 的 `/etc/orca-single/proxy.env` 后重启 `systemctl restart orca-single.service`。
- **多账号模式（`docker-fleet`）**：
  - 使用者本人在对应容器内执行 `docker exec -it -u coder orca-claude-1 bash -lc 'claude auth login'`。

完成后让使用者执行一次：

```bash
orca-claude doctor
orca-claude run --stream "Reply only OK"
```

看到 6/6 `[PASS]` 且正常流式返回 `OK`，即交付圆满完成！

---

## 吊销单台电脑访问权限（离职 / 换机）

因为每台电脑都使用独立 `ed25519` 密钥且带有 `orca-client-<name>` 注释：
1. 在 VPS 上编辑 `~/.ssh/authorized_keys`，删除包含 `orca-client-<name>` 的那一行；
2. 无需重启 sshd、无需更换其他电脑的密钥，被删机器的连接会在下一次握手或 `kill` 对应 sshd 会话后立即失效；
3. 交付完成后及时清理本地 `bundles/` 中的临时压缩包。
