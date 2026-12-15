---
name: usage-hub
description: 查询并同步跨设备、多厂商（Claude / OpenAI Codex / Google Gemini & Antigravity）用量统计（Token 消耗、折算费用、按厂商/日/周/月/账号/设备/项目/模型汇总）。当用户说“看用量”、“统计所有设备/账号/厂商消耗”、“同步用量”、“usage summary”时使用。
---

# UsageHub 跨设备多厂商用量统计插件

本插件自动增量采集本机 **Claude Code**、**OpenAI Codex** 与 **Google Gemini / Antigravity** 的脱敏 Token 明细并汇总至统一 UsageHub（绝不上传对话文本、代码或任何凭据）。

- Claude Code：通过原生 `Stop` / `SessionEnd` Hook 静默增量上报。
- Codex / Gemini：可通过 `cusage sync` 手动同步，或运行 `cusage daemon install` 启用轻量后台定时增量同步（默认每 5 分钟）。

## 常用终端命令（`cusage`）

- 立即同步本机最新用量：`cusage sync`（全量重扫历史：`cusage sync --full`；本地干跑预览：`cusage sync --dry-run`）
- 按厂商对比汇总：`cusage providers --range 30d`（加 `--cny` 切人民币，`--json` 输出 JSON）
- 查看总览与各维度明细（均支持 `--provider <all|claude|openai|gemini>` 和 `--client <name>` 过滤）：
  - `cusage summary --range 30d`（支持 `today` / `7d` / `30d` / `month` / `90d` / `all`）
  - `cusage accounts --range 30d`（各账号消耗 + 美国集群实时 5H/7D 额度）
  - `cusage devices --range 30d`（Mac / 美国 5 容器 / 其他电脑各设备汇总）
  - `cusage projects --range 30d`（跨设备同名项目合并统计）
  - `cusage models --range 30d --provider gemini`（各模型消耗分布）
  - `cusage clients --range 30d`（按客户端 `claude-code` / `codex` / `antigravity` / `gemini-cli` 汇总）
- 后台定时同步管理：`cusage daemon status` / `cusage daemon install --interval 5` / `cusage daemon uninstall`
- 查看插件、数据源与连接状态：`cusage status`
- 本机全部可调用账号实时额度（Antigravity 多桶 / Codex / Copilot / 网关）：`cusage quotas`（`--sync` 推送到 Hub，`--json` 输出 JSON）
- 让看板「刷新额度」按钮实时刷新本机：`cusage quota-bridge --port 18791`（仅绑定 127.0.0.1；macOS 常驻：`cusage daemon install-bridge`）
