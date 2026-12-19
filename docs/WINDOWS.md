> **托管集群 2.9 起适用[新版手册](ISOLATION.md)。** 下文保留为早期部署资料。托管环境已停用共享中转、自动换号、自动合并和日常 SSH 管理权限。请勿在现有集群直接执行旧版安装或重置命令。

# Windows 保姆级安装与避坑指南

`orca-claude` 为 Windows 10/11 用户同时支持 **单账号免 Docker 模式（`single`）** 与 **多账号 Docker 隔离模式（`docker-fleet`）**，并提供**两种接入方式**与**两条运行路线**：

- **最快方式（推荐小白 / 远程交付）**：直接解压服务端生成的 `orca-client-<名称>.zip`（或 `.tar.gz`），粘贴 **1 条命令**全自动完成私钥权限加固、隧道开机自启、Orca 配对与 `orca-claude doctor` 验收！
- **手动克隆仓库方式**：适合自己折腾与定制。

| 对比维度 | 路线 1：WSL2 Ubuntu + Windows 桌面版 Orca（推荐开发者） | 路线 2：纯原生 Windows PowerShell + OpenSSH（零 WSL，最适合小白/交付） |
|---|---|---|
| 是否需要安装 WSL2 | 需要（Win11 `wsl --install`） | **不需要**，Windows 10/11 系统自带 OpenSSH 即可 |
| 单账号 / 多账号模式 | 完整支持 `single` 与 `docker-fleet` | 完整支持 `single` 与 `docker-fleet` |
| 一键接入包支持 | `bash install-bundle.sh` | `powershell -ExecutionPolicy Bypass -File .\install-bundle.ps1` |
| 能力探测与一键验收 | `orca-claude capabilities --json` / `doctor --json` / `egress-check --preflight` | `orca-claude capabilities --json` / `doctor --json` / `egress-check --preflight` |
| CLI 响应速度 | **极快（~1 秒）**：支持 SSH `ControlMaster` 热复用 | 较快（~3–4 秒）：Windows 原生 OpenSSH 暂不支持 Unix `ControlMaster` |
| Orca 桌面端隧道 | 按端口独立隧道，自动转发到 Windows `127.0.0.1` | 按端口独立后台隧道（Scheduled Task 开机自启） |

---

## 最快方式：1 条命令使用客户端接入包（免手动配置）

如果你收到了通过 `scripts/pack-client.sh` 生成的客户端接入包（`orca-client-<name>.zip` 或 `.tar.gz`）：

### 原生 Windows PowerShell（零 WSL）

1. 右键解压 `orca-client-<name>.zip` 到任意文件夹（例如桌面或 `D:\orca-bundle`）；
2. 打开普通 **PowerShell**（不需要管理员权限），粘贴这 1 条命令：

```powershell
powershell -ExecutionPolicy Bypass -File .\orca-client-<name>\install-bundle.ps1
```

脚本会全自动完成：
1. 复制私钥至 `%USERPROFILE%\.config\orca-claude\id_ed25519` 并用 **`icacls` 移除继承、锁死只读权限**（彻底杜绝 `UNPROTECTED PRIVATE KEY` 报错）；
2. 写入 `config.ps1`（自动识别 `single` 或 `docker-fleet` 端口）并将 `orca-claude` 安装到用户 `PATH`；
3. 注册登录自启计划任务 `OrcaClaudeFleetTunnels` 并立即启动后台 SSH 隧道；
4. 若本机已安装 `orca` CLI，自动完成配对（未安装时友好跳过不报错）；
5. 若启用了 UsageHub，顺带配置用量同步；
6. 自动运行 **`orca-claude doctor`** 输出绿灯/红灯验收报告！

### WSL2 Ubuntu 终端

```bash
tar -xzf orca-client-<name>.tar.gz && bash orca-client-<name>/install-bundle.sh
```

> 安装完成后，由使用者本人在自己的远端实例上完成一次 Claude 账号登录（`claude auth login` 或配置个人 API Key），再跑一次 `orca-claude doctor` 确认全绿即可开始使用。

---

## 路线 1（推荐开发者）：手动安装 WSL2 Ubuntu + Windows 桌面版 Orca

WSL2 会自动将内部监听的 `127.0.0.1:<端口>` 映射到 Windows 宿主的 `127.0.0.1:<端口>`，因此只需在 WSL2 里启动独立隧道，**Windows 桌面版 Orca 就能直接无感连接 `127.0.0.1:16768`**！

### 第 1 步：确认已启用 WSL2 Ubuntu

```powershell
wsl --install -d Ubuntu-24.04
```

### 第 2 步：在 WSL2 Ubuntu 终端内安装依赖并运行向导

打开 **Ubuntu** 终端（代码请放在 WSL2 自己的 `~/` 目录，不要放在 `/mnt/c/`）：

```bash
sudo apt update && sudo apt install -y openssh-client git python3
git clone https://github.com/libiucode/orca-claude.git ~/orca-claude
cd ~/orca-claude
bash client/windows/install-wsl.sh
```

### 第 3 步：验收与使用

```bash
source ~/.bashrc
orca-claude doctor
orca-claude status
```

---

## 路线 2（零 WSL）：手动安装纯原生 Windows PowerShell + OpenSSH

### 第 1 步：确认前提条件

1. **Windows 内置 OpenSSH 客户端**（Win10 1809+ / Win11 默认已安装）。如缺失，管理员 PowerShell 运行：
   ```powershell
   Add-WindowsCapability -Online -Name OpenSSH.Client~~~~0.0.1.0
   ```
2. **Git for Windows**：从 [git-scm.com/download/win](https://git-scm.com/download/win) 安装。

### 第 2 步：克隆仓库并运行交互安装脚本

```powershell
git clone https://github.com/libiucode/orca-claude.git $HOME\orca-claude
cd $HOME\orca-claude
powershell -ExecutionPolicy Bypass -File .\client\windows\install-windows.ps1
```

### 第 3 步：新开一个 PowerShell 窗口验收

```powershell
orca-claude capabilities --json
orca-claude doctor
orca-claude doctor --json
orca-claude egress-check --preflight --mask-ip
orca-claude tunnels status
orca-claude status
orca-claude pair            # single 模式自动配对单节点；多节点传 claude-1
orca-claude run --stream "Reply only OK"
```

> 也可直接把 **[../AGENT_INSTALL.md](../AGENT_INSTALL.md)** 交给你的 AI 助手自动完成 Windows 安装与验收；上号前请对照 **[SIGNIN_CHECKLIST.md](SIGNIN_CHECKLIST.md)** 核对出口，推荐运行 `powershell -ExecutionPolicy Bypass -File .\client\windows\init-firefox-signin-profile.ps1 -SocksPort 1080` 初始化纯净原版 Firefox ESR 独立 Profile（自动 `icacls` 锁定当前用户权限、无调试端口）后再由本人完成登录。

手动启停后台隧道：

```powershell
orca-claude tunnels start
orca-claude tunnels stop
```

---

## Windows 常见踩坑与排障手册

### 1. SSH 报错 `Permissions for '...id_ed25519' are too open` / `UNPROTECTED PRIVATE KEY FILE`

- **原生 Windows**：Windows 不认 `chmod 600`，必须用 `icacls` 清除继承并只保留当前用户读权限（`install-bundle.ps1` / `install-windows.ps1` 已自动执行；`orca-claude doctor` 也会自动检查该项）：
  ```powershell
  icacls "$env:USERPROFILE\.config\orca-claude\id_ed25519" /inheritance:r /grant:r "$($env:USERNAME):(R)"
  ```
- **WSL2**：**绝对不要**把私钥放在 `/mnt/c/...` 下面，请放在 WSL2 原生 Linux 目录 `~/.config/orca-claude/` 下并 `chmod 600`。

### 2. Shell 脚本报 `\r: command not found`（CRLF 行尾坑）

如果你用 Windows Git 克隆仓库到 `/mnt/c/` 后在 WSL2 中运行脚本，Git 默认 `core.autocrlf=true` 会把 `.sh` 改成 CRLF。
- **最佳实践**：WSL2 路线请直接在 WSL2 内 `git clone` 或使用 `.tar.gz` 接入包；
- **修复命令**：
  ```bash
  git config --global core.autocrlf input
  sed -i 's/\r$//' client/windows/install-wsl.sh client/orca-claude.sh client/install-bundle.sh
  ```

### 3. PowerShell 中文输出乱码

`orca-claude.ps1` 与 `install-bundle.ps1` 内部已强制设置 UTF-8 输出编码；老版本 `cmd.exe` 推荐改用 **Windows Terminal** 或执行 `chcp 65001`。

### 4. WSL2 中隧道已监听但 Windows 桌面端 Orca 连不上 `127.0.0.1:16768`

- 检查 `%USERPROFILE%\.wslconfig`，确保没有把 `localhostForwarding` 设为 `false`。
- 确认 Windows 侧没有其他程序占用端口：`netstat -ano | findstr 16768`。

### 5. 杀毒软件或防火墙拦截后台 `ssh.exe`

`Start-Tunnels.ps1` 仅绑定 `127.0.0.1` 回环地址（不监听局域网或公网）并主动出站连接你自己的 VPS 22 端口。如安全软件误报计划任务或隐藏 PowerShell 窗口，请将 `%USERPROFILE%\.local\bin\orca-claude\` 加入信任目录，或改用 WSL2 路线。
