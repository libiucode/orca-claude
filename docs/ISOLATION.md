# 托管环境操作手册

适用于 `docker-fleet` 2.9.0。适配 Linux、Docker 的 iptables 网络、systemd、OpenSSH、Python 3.9+ 和 Git 的 SHA-1 仓库。以一个组织内的可信管理员、获准设备和互相独立的节点为前提。宿主机管理员能接触所有状态。容器共享内核，已配对的 Orca 终端仍属于该节点的可信边界。对不可信租户使用单独主机。

## 日常操作

先查看 `orca-claude status --fresh --json` 和 `orca-claude doctor --json`。`ready_idle` 是此刻可接任务的节点数。`killswitch_active`、`runtime_checked`、`auth_checked`、`claude_logged_in`、`egress_baseline_locked` 和 `eligible` 必须与预期相符。额度是**已用百分比**。`stale`、`refresh_ok=false` 或空值意味着样本过期或缺失，保留采样时间。`status --fresh` 仅重新查询额度来源，无法强制上游生成新样本。若来源提示等下次正常使用再更新，继续显示旧时间，不额外发起推理。`doctor` 的 `WARN` 分别提示缓存、缺项和无样本，计入 `warn`，与准入检查分开。端口检查只验证连接，另用实际设备验证配对权限。`egress-check` 在托管客户端执行同一组状态检查，管理员负责完整网络预检。

```sh
orca-claude work . --repo demo --include src --include tests --review --prompt '只审查错误处理' --dry-run
orca-claude work . --repo demo --include src --include tests --review --prompt '只审查错误处理' --json
orca-claude runs --json
orca-claude result --run-id "$RUN_ID" --json
orca-claude pull . --repo demo --run-id "$RUN_ID" --json
```

- 使用已授权项目代号和仓库根目录的相对路径。默认仅发送当前提交的常规文件，不传 Git 历史或未追踪文件。未提交的受追踪变更要显式加 `--wip`。每次输入最多 12,000 个文件、32 MiB 原始内容，拒绝符号链接、子模块、危险路径与已知敏感内容。扫描不能发现所有秘密，应优先用 `--include` 选择最小范围。
- `run` 可提交无代码的独立提示。为避免把拼错的操作当作付费请求，单个英文单词作为提示时须显式使用 `run`。`work` 与 `dispatch --sync .` 会上传代码。`--node claude-1` 固定节点。`fanout` 只接受不同的独立任务，同一份代码会发到每个获准节点，只有明确授权时才使用。收到限制、鉴权或计费异常后禁止以其他账号续跑该任务。旧的直接 Claude Worker 和自动交接入口已停用。
- **图片与视频附件**：`run` / `dispatch` / `work` / `go` / `fanout` 均支持 `--attach PATH`（别名 `--media`，可重复）、`--attach-dir DIR`（按自然排序收集目录内合法媒体、跳过隐藏文件、拒绝符号链接）、`--video-frames N`（默认 `8`，范围 `1..24`）、`--max-image-dim PX`（默认 `1600`，单图 > 3 MiB 或整批 > 20 MiB 时自动用本机 `ffmpeg` / `sips` 缩放压缩）以及 `--dry-run`（仅校验并输出传送计划，不上传不计费）。
  - 仅允许扩展名与文件魔数一致的常规非符号链接文件：图片 `.png` / `.jpg` / `.jpeg` / `.webp` / `.gif`；视频 `.mp4` / `.m4v` / `.mov` / `.mkv` / `.webm`（客户端使用本机 `ffprobe` + `ffmpeg` 均匀抽取最长边 `<= 1280px` 的 JPEG 帧与纯 JSON 元数据，不上传原始视频或任意二进制）。
  - 硬上限：单次最多 32 张图片/视频抽帧、总上传体积不超过 24 MiB（与代码合计不超过 32 MiB）。客户端与服务端均强制校验文件名、魔数、数量、体积与敏感信息；附件仅写入当次隔离目录 `/run/fleet-work/<run_id>/_attachments/`，不进入 Git 交付回执，任务结束（含异常中断）自动随目录清理。无 `--repo` 的 `run --attach` 无需在 `access.json` 授权仓库即可运行，且保持 `--permission-mode plan` + `--tools Read,Grep,Glob` 只读约束。
- **本地项目放行（`own_projects`）与共享单并发锁**：受信任设备在 `access.json` 中显式启用 `"own_projects": true` 时，可提交本机任意合法项目代号而无需逐一 `grant-project`，仍严格保留合法项目名正则、路径安全、符号链接拒收、敏感信息扫描与 32 MiB / 12,000 文件上限。节点内 `/usr/local/bin/claude`（`fleet_session.py`）与宿主机探测共享同一把单并发排他锁 `/run/fleet-control/session.lock`：托管任务（GID `62001`）继续验证 `0640 root:orcamodel` 的单次 `permit.json`、`argv` 与工作目录；Orca 原生远程会话（`coder` UID `1001`）与托管任务互斥争抢同一把 `session.lock`，任一方占用时另一方立即拒入且自动选号跳过该节点，确保单账号绝不并发撞车。
- 普通任务由受控 Claude 进程读写交付目录。模型可使用读取和受限文件编辑工具，审查任务只读。测试套件 `--suite python`、`node`、`npm` 或 `offline` 由无网络、无账号挂载、只读根文件系统的一次性容器执行。需联网或缺少依赖的测试可能失败。测试失败的交付可按编号取回供检查，不能视为通过。
- 本机保留 `refs/orca-inputs/<source_id>` 和可选的 `refs/orca-scopes/<source_id>`。取件要回到保存这些引用的仓库。服务端记录项目、节点、基线、输入和完整回执。客户端校验对象及范围后只创建 `refs/heads/us-fleet/<run_id>`。重复取件验证原分支，已移动的分支不会被覆盖。只读审查和无修改任务不建空分支。范围任务的 `delivery_sha` 标识子树交付，`local_sha` 标识叠加在完整基线上的提交，两者可以不同。
- 用 `git diff "$BASE" "$BRANCH"` 复核实际变更，确认目标分支仍在预期基线上。合并由项目维护者另行执行。无回执、哈希不符或断线时先查原任务，禁止猜测最新分支或重复提交。参见 [Git 引用条件更新](https://git-scm.com/docs/git-update-ref)。

## 已有环境迁移

1. 核对管理员备用入口，保留已登录的管理会话，核实备用登录与回滚权限。记录每个节点的实际镜像 ID、内存上限、端口、固定地址、数据挂载、接入方式和自定义代码差异。不要打印 `docker inspect` 全量环境、原始日志或用户文件。
2. 逐项目冻结共享写入。清点旧分支、提交、未推送工作区和未取回任务，记录完整哈希，私下备份仓库、历史记录、Home 和临时目录。对备份做恢复校验。没有独立历史引用的任务只保留原始证据，不补造回执。
3. 先部署受限调度网关和受控代码服务，禁用未经网关的写入及旧入口。既有环境用人工审查的合并结果，保留站点定制。`setup-server.sh`、`add-instance.sh` 和 `bootstrap.py` 仅面向全新环境。迁移完成后运行它们不能重置现场状态。
4. 选一个空闲节点停派，核实没有进行中的工具调用、待提交工作和交互会话。需要关闭现有终端时先确认空闲，保存数据。重建会中断连接。将完整服务定义替换为[受控配置](../server/bin/fleet_profile.py)的输出，保留其独立 Home 和实际资源限制。移除旧的共享挂载及持久工作区，不能通过 Compose 叠加保留旧卷。先核对 `docker compose config` 的目标服务，再逐一重建，禁止整栈 down。
5. 只把已纳入的节点写入授权和网络清单。用合成仓库核验审查、编辑、重复取件、无修改、失败恢复，再加入第二个空闲节点验证双向拒绝。每次扩容都复核防火墙、精确挂载、资源、登录状态及原任务保全。已有全桥通行规则的站点需要额外核对专用链是否在首位，禁止对共用网络直接套用全新环境的基础策略。
6. 核对新旧用量与时间后撤掉看板的宽范围挂载。旧授权清理前验证新入口、单设备撤销和应急入口。留存受限备份，设定项目适用的保存期限。

## 全新环境

仅在管理员控制的空 Linux 主机操作。以下是分阶段步骤。使用固定安装根目录 `/opt/orca-fleet`，以 `F` 表示该目录，`R` 表示其下 `isolation-v29`。工作区与部署目录分开，所有脚本和镜像需来自已核验来源。以管理员身份执行前检查脚本，不在项目实际目录下运行不可信的安装脚本。

### 基础组件与镜像

- 先保留独立应急管理员。准备 `orcagit` 和 `orcameter` 两个互不相同的无登录系统用户，使用各自的私有组。其 UID/GID 均避开 0 和容器账号 1001。`orcaops`、`orcatunnel` 和可选的 `orcaback` 使用独立普通系统身份，只准公钥认证，禁用密码、用户 RC 和非授权转发。各角色均不得进入 Docker 管理组。
- 从可信检出目录执行 `bash server/setup-server.sh --mode docker-fleet --dry-run`。确认后以管理员运行实际安装。脚本在空目录中安装工具和网络基础服务，默认关闭 BBR 和全局 SSH 调优。配置站点允许的网络依赖，`ORCA_SERVICE_IMAGE` 使用受信的镜像摘要。默认网桥为 `br-orca-claude`。仅启动 `mihomo`，检查 IP、端口、IPv6 禁用和 `bridge-nf-call-iptables=1`。示例网段仅适用于不与已有地址冲突的专用主机。
- 使用已核验的本地基础镜像，须已内置 `/opt/orca-server/bin/orca-ide`、`/opt/claude-code/claude`、代理连通性探针、监督进程、非特权用户与 DNS 服务。若自行构建基础镜像，在干净的 `server` 构建目录使用校验过的 Orca 分发包，保持 `ORCA_CODER_SUDO=0`。不要将运行目录用作构建上下文。核实供应链和本地镜像 ID。未内置 Orca 的通用镜像无法作为只读运行镜像。
- `bash server/isolated/build-image.sh "$BASE_TAG" "$REVIEWED_BASE_ID"` 只复制五个构建输入，禁用构建阶段的网络。记录输出的工作镜像 ID，再通过可信方式复核镜像。运行镜像的本地标签是 `orca-claude-node:isolation-v29`。镜像不放账号或设备配置，测试容器使用相同 ID，不挂载账号目录。
- 每个节点执行一次 `"$F/bin/add-instance.sh" claude-1 16768 UTC -`，通过受保护的标准输入提供该节点专属的服务地址。`UTC` 和端口是示例，使用实际获准的配置。该步骤完成预检，只建立空 Home、仅含 `ORCA_PORT` 与 `TZ` 的文件和独立的只读凭据来源。重复或跳过预检将终止。禁止将敏感值写入命令行。

### 配置与停派初始化

```sh
umask 077
F=/opt/orca-fleet
R="$F/isolation-v29"
review="$(mktemp -d)"
install -m 600 server/isolated/site.example.json "$review/site.json"
iptables -w 5 -S > "$review/filter.txt"
```

填写 `site.json`，确认每个节点的地址、宿主回环端口、专属服务端口、内存上限和已核实的镜像 ID。默认项目清单为空，授权用精确项目名。检查基础过滤表与本地标签，确保没有任何同名容器在运行或停止后待恢复。`prepare.py` 在新私有目录中写出三份配置，拒绝既有专用链、非标准基础规则和未识别字段。

```sh
python3 -I -B server/isolated/prepare.py "$review/site.json" "$review/filter.txt" "$review/out"
cd /opt/orca-fleet
docker compose -p orca-fleet -f docker-compose.yml -f "$review/out/worker-services.json" config --quiet
```

回到可信检出目录，人工核对输出后执行 `python3 -I -B server/isolated/bootstrap.py "$review/site.json" "$review/out"`。它会重新读取实时基础规则和镜像，核实空 Home、空状态及文件所有者，写入 `drained` 状态。中途失败应核对部分创建的私有目录，保留已有记录。它不会启动容器、修改 SSH 或登录账号。

基础 Compose 文件只含网络与服务依赖。在空主机把已审核的 `worker-services.json` 保存到 `$F` 下，权限 0600。以后从 `$F` 运行 Compose 时固定使用 `-p orca-fleet -f docker-compose.yml -f worker-services.json`。也可将其服务合并成唯一的规范 Compose 文件，确保每个节点只有一个完整定义。现有站点不能用这种方式合并旧的 worker 卷。

### 权限与上线顺序

1. 安装 [SSH 账户规则](../server/isolated/roles.conf)前逐端口裁剪白名单。将 `orca-daily`、`orca-daily-ssh`、`orca-quota-read` 作为 root 所有的 0755 文件安装到 `/usr/local/sbin`。检查[最小 sudoers](../server/isolated/sudoers)，以 0440 安装到 `/etc/sudoers.d/orca-fleet-v29`。执行 `visudo -cf /etc/sudoers`。管理员管理的公钥文件和上级目录禁止服务用户改写。使用受信 Shell 和系统路径。
2. 将专用规则文件放在 `/etc/ssh` 并在 `sshd_config` 末尾加入独立 Include。已有全局和 Match 块可能影响结果。先用 `sshd -t` 和各用户的 `sshd -T -C` 核对实际限制。保留旧应急会话，在第二条独立连接验证管理员和受限身份后才撤销旧授权。`orcaops` 只能使用固定指令 `fleet-v1`。`orcatunnel` 只能转发授权本地端口。可选 `orcaback` 仅用于一个指定的反向端口。参见 [OpenSSH 配置](https://man.openbsd.org/sshd_config.5)。
3. 示例网关固定使用 `--device owner`，同一角色下各公钥共享这一份项目范围。每台机器有独立的密钥，撤销时分别移除公钥并断开已有连接。需要不同项目范围的人员必须使用独立的受限系统身份、固定入口和对应 ACL。设备不能自行提交身份或提升权限。
4. 安装 [防火墙启动配置](../server/isolated/95-managed-workers.conf)到 `/etc/systemd/system/orca-killswitch.service.d/`。重新加载 unit，核对 `$R/network.json` 中审核过的基础链摘要，执行 `python3 -I -B "$F/bin/fleet_firewall.py" apply`。它只更新专用链。核实 `DOCKER-USER` 和 `INPUT` 的跳转顺序，再逐台启动受管 worker。所有登记节点均已启动后执行 `python3 -I -B "$F/bin/fleet_firewall.py" check`，预期 `active`。规则缺失、顺序不符或网桥地址改变时禁止新派发。Docker 重启后必须重验。参见 [Docker 规则顺序](https://docs.docker.com/engine/network/firewall-iptables/)。
5. 核对 `$F/bin/egress-guard.sh --preflight --node claude-1 --mask-ip`。获准的初次登录需要管理员为账号所有人提供该节点隔离的维护会话。保持停派并确认无任务，账号所有人通过原生登录流程完成验证，关闭维护会话，核验授权状态。绝不导入其他节点身份。核对出口后才执行 `$F/bin/egress-guard.sh --node claude-1 --lock-baseline --mask-ip`，出口漂移时保留告警并排查原因。集群日常设备不能进行维护登录。
6. 逐节点执行下面的启用流程。先用合成数据复验，再启用真实项目。共享桥上其他服务应单独管理。进行主机级维护或回滚前先停派，禁止恢复原有共享写入授权。

## 授权与恢复

以下示例仅限应急管理员。在主机上使用 `ADMIN=/opt/orca-fleet/bin/fleet_admin.py`。`$TICKET` 为本次真实复核记录的非敏感编号，6 至 72 个字母、数字、点、下划线或连字符。`$EPOCH` 取自最近一次状态读取，状态改变会更新该值。

```sh
python3 -I -B "$ADMIN" status claude-1
python3 -I -B "$ADMIN" enable claude-1 --epoch "$EPOCH"
python3 -I -B "$ADMIN" grant-project demo --owner owner --ticket "$TICKET" --verified
python3 -I -B "$ADMIN" revoke-project demo --owner owner --ticket "$TICKET" --verified
```

上面两条授权操作相互独立，按需要选一条。撤权前先核对在途任务和原有交付。授权范围用于选择可访问的项目代号、节点与产物。代号不能证明本机文件归属，发送方仍须对源代码有授权。

| 状态或现象 | 处置 |
| --- | --- |
| `ready` | 仍须通过实时检测和节点独占锁。`drain` 只在空闲时停派。`hold` 可将空闲节点送人工复核。 |
| `running` | 核对宿主锁、进程、任务编号与工作区。断线后先查原任务。切勿删锁、删任务目录或盲目重发。 |
| `review` | 查证原因，处理未交付数据。执行 `release claude-1 --epoch "$EPOCH" --ticket "$TICKET" --verified` 只转到 `drained`，重新读取状态后另行 `enable`。过期版本拒绝执行。 |
| `drained` | 保持停派。`enable` 需要账号、网络、执行环境和空工作目录等检查通过。缺失或损坏的状态需要从可信备份恢复。 |
| `delivery_failed` | 先保存私有备份。核对原项目、节点和任务，`recover claude-1 --owner owner --rid "$RUN_ID"` 只重试交付，不再次调用模型或解除复核。 |
| 未完成任务有残留 | 确认进程已经退出，封存现场。若有可验证的私有恢复副本且决定不交付，使用 `archive claude-1 --owner owner --rid "$RUN_ID" --epoch "$EPOCH" --ticket "$TICKET" --verified`。归档仍需单独复核。 |

恢复前备份 `$F/state` 及 `$R` 内的配置、`store`、`jobs`、`results`、`recovery`、`work`、`permits`、审查记录与每个账号独立的数据。镜像或程序故障时仅回退到仍执行同等隔离的版本，保留复核状态、回执和访问限制。恢复后做完整性校验。旧版不满足边界时维持停派并人工只读取件。

## 可选的 UsageHub

- 使用[看板配置](../usage-hub/docker-compose.example.yml)及其同目录的 `.env.example`，私有配置和数据库目录单独保管。生成独立的 `INGEST_TOKEN`、`DASHBOARD_TOKEN`、`SESSION_SECRET` 和 `QUOTA_REFRESH_SECRET`。前两项不能相同。`FLEET_EXPECTED_NODES` 与已登记节点一致，`FLEET_METER_GID` 为 `orcameter` 的实际组编号。数据目录须允许容器 UID 1001 写入。旧库应先备份，授权变更后核查旧会话、历史数据和写入身份。
- 按[服务模板](../server/isolated/orca-quota-bridge.service)在 `$R/meter` 放入管理员维护的 Node 可执行文件、`scripts/fleet-quota-bridge.mjs` 和所依赖的 `src` 模块。私有 `$R/meter.env` 为 root 所有、0600，仅含相同的刷新授权。先验证 unit 和已授权的固定命令，再启用服务。桥以 `orcameter` 运行，无 Docker 组权限。刷新读取结构化额度，不发送推理请求。
- 看板可写 `/data`，只读 `/summary`、`/run/quota-bridge`，只发布宿主机回环地址。不要挂载实例上级目录、账号 Home、完整 state 或 Docker 套接字。通过隧道访问。外部读者使用独立只读凭据，设备写入身份不能管理看板。授权轮换后重新登录。参见 [Docker 绑定挂载](https://docs.docker.com/engine/storage/bind-mounts/)。
- 用量事件只有节点、时间和五个数字。通过一次性事件摘要去重。已有历史记录不会因迁移自动删除，按组织策略单独审计。采集延迟时查看最后成功时间，排查桥和额度源。

## 每批验收

从可信检出目录运行 `bash tests/run-all.sh` 和 `bash scripts/secret-scan.sh`。实机逐一核实授权进出、未授权互访、看板挂载、受限 SSH 和独立应急访问。对隔离副本做规则删除、鉴权失败、并发竞争、乱序回传、传输中断、重复取件和重启恢复测试。在副本内注入故障，不修改线上访问控制做故障模拟。每项记录范围、工具版本、时间和结果。验收失败时停止扩大范围。
