# orca-claude

用自己的授权账号在远端运行 Claude Code。日常入口是 `orca-claude`，已配置 `us-claude` 的设备可以继续用这个名字。

**2.9.0 的托管集群改变了任务和交付方式。** 一项任务只使用一个节点。受限、鉴权拒绝或计费异常会暂停该节点，等待人工复核。开发结果按任务编号取回，主分支保持原样。已有 v2.8 部署请先读[迁移与恢复](docs/ISOLATION.md#已有环境迁移)。

| 使用场景 | 入口 | 边界 |
| --- | --- | --- |
| 个人单账号 | `single` | 原生 Linux 服务，无需 Docker。使用个人主机权限，独立维护。 |
| 受控开发与审查 | `docker-fleet` | 专用 SSH 身份、逐项目授权、单节点锁、只读根文件系统、隔离测试与可核对的回执。 |

## 从这里开始

- **已安装**可以先看下面的设备自检。**新装**请按[安装指南](AGENT_INSTALL.md)选择模式。托管环境需先完成[管理员清单](docs/ISOLATION.md)。
- 仅使用获得授权的项目、账号和服务。账号所有人亲自完成登录。使用 Firefox ESR 的用户可参考[登录检查](docs/SIGNIN_CHECKLIST.md)和 [init-firefox-signin-profile.sh](scripts/init-firefox-signin-profile.sh)，涉及授权时核对 `platform.claude.com` 等官方域名。切勿把登录链接、验证码或密钥写入工单。
- 自动化工具可以阅读[当前分支指南](AGENT_INSTALL.md)和[主分支指南](https://raw.githubusercontent.com/libiucode/orca-claude/main/AGENT_INSTALL.md)。先核对实际版本，优先用同一提交中的脚本和说明。

```sh
orca-claude capabilities --json
orca-claude doctor --json
orca-claude status --fresh --json
```

托管客户端需要 Python 3.9+、Git 和 OpenSSH。Mac、Linux 和 WSL 使用 Bash，Windows 原生客户端通过 PowerShell 调用相同的 Python 校验代码。

## 一次只交给节点需要的文件

在已授权项目的 Git 工作区运行。将 `demo` 换成已登记的项目名，路径相对仓库根目录。第一条只在本机检查输入，第二条会实际提交任务。

```sh
orca-claude work . --repo demo --include src --review --prompt '检查异常处理' --dry-run
orca-claude work . --repo demo --include src --review --prompt '检查异常处理' --json
```

- 默认使用当前提交。`--wip` 额外纳入本地已追踪的修改，不含未追踪文件。`--include` 可重复，省略后会检查整个已追踪文件树。涉及私密配置时请主动缩小范围。
- `--review` 只取回报告。开发任务可加 `--suite python` 或 `--suite node` 在一次性无网络容器中运行固定测试。账号进程无任意 Shell 工具。
- `--node claude-1` 将任务固定在指定节点。未指定时只为新任务挑选空闲节点。`dispatch` 也经过同一入口。旧的自动换号、任意交接、直接在容器中启动 Claude、强推和自动合并均已停用。
- SSH 中断后先查 `orca-claude runs --json`，根据原编号执行 `orca-claude result --run-id "$RUN_ID"` 或 `orca-claude pull . --repo demo --run-id "$RUN_ID"`。只在交付校验通过且确有变更时建立 `us-fleet/<任务编号>` 分支。保留本机原始输入引用。

## 管理与维护

[托管操作手册](docs/ISOLATION.md)说明节点状态、Docker 配置、权限、看板、恢复和验收。托管环境只允许通过授权隧道访问回环端口。UsageHub 只接收用量摘要，宿主机不向看板挂载账号目录或 Docker 套接字。

从仓库根目录运行 `bash tests/run-all.sh`。完整离线测试需要 Python 3.9+、Bash、Git、OpenSSH 工具和带 `node:sqlite` 的 Node.js 22.13+ 及 npm。装有 `pwsh` 时可运行额外的 PowerShell 校验。提交前再运行 `bash scripts/secret-scan.sh`。

容器共享宿主机内核。同一节点内的账号运行时仍需自己的认证目录。对互不信任的租户应使用独立虚拟机或主机。隔离可以缩小错误影响范围，平台账号状态和服务可用性仍由提供方决定。
