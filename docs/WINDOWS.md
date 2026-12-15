# Windows 保姆级安装与避坑指南

`orca-claude` 为 Windows 10/11 用户提供**两条完整可用的官方路线**，请根据自己的习惯二选一：

| 对比维度 | 路线 1：WSL2 Ubuntu + Windows 桌面版 Orca（强烈推荐） | 路线 2：纯原生 Windows PowerShell + OpenSSH（零 WSL） |
|---|---|---|
| 是否需要安装 WSL2 | 需要（Windows 11 一条命令即可装好） | **不需要**，系统自带 OpenSSH 即可运行 |
| CLI 功能完整度 | **100% 与 macOS/Linux 对等**（含 `work`/`fanout`/`board`/`dispatch --sync`/`mux`） | 覆盖全部高频核心命令（`work`/`run --stream`/`dispatch`/`board`/`status`/`pick`/`push`/`pull`/`pair`/`tunnels`） |
| CLI 命令响应速度 | **极快（~1 秒）**：完整支持 SSH `ControlMaster` 热复用 | 较快（~3–4 秒）：Windows 原生 OpenSSH 暂不支持 Unix `ControlMaster`，每次 CLI 需一次握手 |
| Orca 桌面端隧道体验 | **极快无 HoL**：按端口独立隧道，自动转发至 Windows `127.0.0.1` | **极快无 HoL**：按端口独立后台隧道（Scheduled Task 开机自启） |
| 适合人群 | 长期主力开发、经常用终端 `work`/`fanout` 的开发者 | 公司电脑禁用虚拟化/WSL、只想开箱即用的用户 |

---

## 路线 1（推荐）：WSL2 Ubuntu + Windows 桌面版 Orca

WSL2 会自动将内部监听的 `127.0.0.1:<端口>` 映射到 Windows 宿主的 `127.0.0.1:<端口>`，因此你只需要在 WSL2 里启动独立隧道，**Windows 桌面版 Orca 就能直接无感连接 `127.0.0.1:16768..16772`**！

### 第 1 步：确认已启用 WSL2 Ubuntu

如果还没装过 WSL2，以管理员身份打开 PowerShell 执行（装完重启一次电脑）：

```powershell
wsl --install -d Ubuntu-24.04
```

### 第 2 步：在 WSL2 Ubuntu 终端内安装依赖并运行向导

打开 **Ubuntu** 终端（注意：代码请放在 WSL2 自己的 `~/` 目录，不要放在 `/mnt/c/`，Git 速度能快 5–10 倍）：

```bash
sudo apt update && sudo apt install -y openssh-client git python3
git clone https://github.com/libiucode/orca-claude.git ~/orca-claude
cd ~/orca-claude
bash client/windows/install-wsl.sh
```

按中文提示依次输入：
1. VPS SSH 地址（例如 `root@203.0.113.10`）；
2. 节点数量（如 `5`）与起始端口（默认 `16768`）；
3. 脚本会自动在 `~/.config/orca-claude/id_ed25519` 生成私钥并打印公钥，按提示用 `ssh-copy-id` 上传到 VPS 后回车继续；
4. 脚本会自动固定服务器指纹、安装 `~/.local/bin/orca-claude`、并启动按节点拆分的后台隧道（支持 `systemd --user` 或轻量守护进程 `orca-claude-tunnels start|stop|status`）。

### 第 3 步：验证并配对 Windows 桌面版 Orca

在 WSL2 中执行：

```bash
source ~/.bashrc
orca-claude mux warm
orca-claude status
```

确认输出显示所有节点 `READY` 且本地端口监听正常。接着在 **Windows PowerShell** 中执行配对（或从 WSL2 复制配对码到 Orca 桌面端）：

```powershell
# 查看节点 1 配对链接（也可在 WSL2 运行 orca-claude pair claude-1）
wsl orca-claude status
```

在 Windows 桌面版 Orca 中添加远程环境时，端口会自动连到 `127.0.0.1:16768`（节点 1）、`127.0.0.1:16769`（节点 2）……无需任何额外配置！

---

## 路线 2（零 WSL）：纯原生 Windows PowerShell + OpenSSH

如果你不想装 WSL2，可以直接用 Windows 10/11 原生 PowerShell 与内置 OpenSSH 完成全部部署。

### 第 1 步：确认前提条件

1. **Windows 内置 OpenSSH 客户端**（Win10 1809+ / Win11 默认已安装）。如缺失，管理员 PowerShell 运行：
   ```powershell
   Add-WindowsCapability -Online -Name OpenSSH.Client~~~~0.0.1.0
   ```
2. **Git for Windows**：从 [git-scm.com/download/win](https://git-scm.com/download/win) 安装。

### 第 2 步：克隆仓库并运行一键安装脚本

打开普通 **PowerShell**（不需要管理员权限）：

```powershell
git clone https://github.com/libiucode/orca-claude.git $HOME\orca-claude
cd $HOME\orca-claude
powershell -ExecutionPolicy Bypass -File .\client\windows\install-windows.ps1
```

安装向导会自动帮你完成全部脏活累活：
1. 检查 `ssh.exe`、`ssh-keygen.exe`、`ssh-keyscan.exe`、`git.exe`；
2. 在 `%USERPROFILE%\.config\orca-claude\id_ed25519` 生成独立私钥，并**自动执行 `icacls` 修复 NTFS 权限**（彻底避开 Windows OpenSSH 最常见的 `UNPROTECTED PRIVATE KEY FILE` 报错）；
3. 固定服务器主机指纹至 `known_hosts`；
4. 写入 `%USERPROFILE%\.config\orca-claude\config.ps1`；
5. 将 `orca-claude.cmd`、`orca-claude.ps1`、`Start-Tunnels.ps1`、`Stop-Tunnels.ps1` 安装到 `%USERPROFILE%\.local\bin\orca-claude` 并写入用户 `PATH`；
6. 可选注册 **登录自启计划任务（Scheduled Task：`OrcaClaudeFleetTunnels`）** 并立即拉起按端口独立的后台重连隧道。

### 第 3 步：新开一个 PowerShell 窗口验证

```powershell
orca-claude tunnels status
orca-claude status
orca-claude pair claude-1
orca-claude run --stream "Reply only OK"
```

需要手动启停后台隧道时：

```powershell
orca-claude tunnels start
orca-claude tunnels stop
```

---

## Windows 常见踩坑与排障手册

### 1. SSH 报错 `Permissions for '...id_ed25519' are too open` / `UNPROTECTED PRIVATE KEY FILE`

- **原生 Windows 路线**：Windows 不认 `chmod 600`，必须用 `icacls` 清除继承权限并只保留当前用户读权限（`install-windows.ps1` 已自动执行，如手动换过密钥请补跑）：
  ```powershell
  icacls "$env:USERPROFILE\.config\orca-claude\id_ed25519" /inheritance:r /grant:r "$($env:USERNAME):(R)"
  ```
- **WSL2 路线**：**绝对不要**把私钥放在 `/mnt/c/...` 下面（NTFS 挂载点默认权限是 777），请放在 WSL2 原生 Linux 目录 `~/.config/orca-claude/` 下并 `chmod 600`。

### 2. Shell 脚本报 `\r: command not found`（CRLF 行尾坑）

如果你用 Windows Git 克隆仓库到 `/mnt/c/` 后在 WSL2 中运行脚本，Git 默认 `core.autocrlf=true` 会把 `.sh` 改成 Windows CRLF 换行导致 bash 报错。
- **最佳实践**：路线 1 请直接在 WSL2 内 `git clone`；
- **修复命令**：
  ```bash
  git config --global core.autocrlf input
  sed -i 's/\r$//' client/windows/install-wsl.sh client/orca-claude.sh
  ```

### 3. PowerShell 中文输出乱码

`orca-claude.ps1` 内部已强制设置 UTF-8 输出编码；如果老版本 Windows 控制台（`cmd.exe`）仍乱码，推荐改用 **Windows Terminal**，或在 `cmd` 中先执行：

```cmd
chcp 65001
```

### 4. WSL2 中隧道已监听但 Windows 桌面端 Orca 连不上 `127.0.0.1:16768`

- 检查 `%USERPROFILE%\.wslconfig`，确保没有把 `localhostForwarding` 设为 `false`（默认是 `true`）。
- 确认 Windows 侧没有其他程序占用了 `16768–16772` 端口：`netstat -ano | findstr 16768`。

### 5. 杀毒软件或防火墙拦截后台 `ssh.exe`

`Start-Tunnels.ps1` 只绑定 `127.0.0.1` 回环地址（不监听局域网或公网）并主动出站连接你自己的 VPS 22 端口。如第三方安全软件误报计划任务或隐藏 PowerShell 窗口，请将 `%USERPROFILE%\.local\bin\orca-claude\` 加入信任目录，或改用 WSL2 路线。
