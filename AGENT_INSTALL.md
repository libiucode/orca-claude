# 安装与交接指南

当前版本 **2.9.0**，能力查询协议 **1.0**，托管请求协议 **isolated/1**。先判断机器角色和模式。确认已有节点、使用中的任务、数据归属、授权范围和恢复入口。涉及改动主机、安装服务、替换密钥或中断会话时征得明确同意。设备与部署文件必须来自可信来源，设备包内配置会由 Shell 加载。

## 个人单账号 single

适用于独占 Linux 服务器。先复制 `server/stack.example.env` 到受保护的位置，指定端口、时区及已核实来源的 Orca 安装包。配置文件是 Shell 输入，只能由管理员维护。先在临时目录查看生成内容。

```sh
bash server/setup-server.sh --mode single --config server/stack.example.env --dry-run --out-dir "$(mktemp -d)"
```

在目标主机确认配置后，使用 `sudo bash server/setup-server.sh --mode single --config /path/to/stack.env`。个人模式的远程操作需要本人授权的普通用户 Shell。纯隧道账号无法代替该用户。不要给个人模式设备发放宿主机管理员密钥。该模式没有托管网关的项目权限、仓库回执和一次性测试保证。

## 托管 docker-fleet

1. **管理员先读[托管操作手册](docs/ISOLATION.md)**。已有环境先进入维护流程，禁止运行全新初始化。新主机先执行 `bash server/setup-server.sh --mode docker-fleet --dry-run`。安装基础组件只完成准备工作，未开放派发。
2. 验证镜像、网络、账号和独立恢复入口。首次登录前由管理员做 `--preflight` 检查。用户亲自登录，代理与安装助手**绝不代登**。按[登录检查](docs/SIGNIN_CHECKLIST.md)核实官方页面。Firefox ESR 为可选工具，凭据不得复制到其他节点、设备包或聊天记录。
3. 根据已核实的 SSH 主机公钥、实际节点数量和端口生成独立设备包。以下例子仅适用于两个连续的节点端口。没有看板时去掉 `--extra-ports`。将 `--out-dir` 指向当前用户私有目录。

```sh
bash scripts/pack-client.sh --mode docker-fleet --name dev-laptop \
  --host orcatunnel@example.invalid --known-hosts /path/to/verified_hosts \
  --base-port 16768 --nodes 2 --extra-ports 18790 --out-dir /path/to/private-output
```

4. 管理员只接收隧道公钥片段和单独的 `.ops.pub`。分别绑定 `orcatunnel` 和 `orcaops`，核对 `PermitOpen` 和项目授权。设备包包含私钥，采用保密传输并让接收方核对摘要。每台设备单独生成，不将两把钥匙复用于其他用户。托管模式拒绝自动扫描后直接信任主机。
5. 在目标设备解压。macOS、Linux 或 WSL 使用 `bash install-bundle.sh --dry-run` 预览，然后执行 `bash install-bundle.sh`。Windows 在用户私有 NTFS 目录使用 `.\install-bundle.ps1 -DryRun` 和 `.\install-bundle.ps1`，需要 OpenSSH、Git、Python 3.9+ 与 `icacls.exe`。WSL 私钥留在 Linux 文件系统。安装器会安装本地隧道组件。托管模式保留独立的设备配对与看板授权流程。
6. 对照以下检查。托管设备必须返回 `docker-fleet` 和 `isolated/1`，确认 `cross_account_handoff` 为 `false`。检查 `doctor` 的每一项以及各节点的限制原因，避免以有一个可用节点推断全部健康。

```sh
orca-claude capabilities --json
orca-claude doctor --json
orca-claude status --fresh --json
```

## 交接

只记录节点别名、采样时间、5H/7D 已用比例、复核状态和任务编号。首次验证使用获准的无敏感内容样例，先 `--dry-run` 再提交。设备撤销时删除对应的公钥授权并结束该设备现有连接，复查其余设备及应急登录。任何验证失败都保持停派，按[手册](docs/ISOLATION.md)恢复。
