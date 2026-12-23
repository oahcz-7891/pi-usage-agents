# pi-usage-agents

pi 扩展：`/usage-agents` — 统计本机 **pi / opencode / qoder / codex** 的 token 消耗，按 agent 分组。

## 用法

```
/usage-agents                        今天（首屏 all 所有供应商汇总）
/usage-agents today|yesterday|week|month|all|session
/usage-agents 2026-12-18             指定本地日期
/usage-agents today agent=pi,qoder   只看指定 agent
/usage-agents all provider=moma      初始供应商
/usage-agents all verbose            附口径说明
/usage-agents session                当前 pi 会话 + 其子代理会话
```

TUI 面板底部：`Provider: [all ...] moma ...` 供应商选项，第一个固定是 **all（所有供应商汇总）**；
按 `p` 或 `← →` 切换供应商，按 `r` 重新扫描刷新，`Enter/Esc` 关闭。
all 汇总里同一模型来自多个供应商时，模型名后标 `[provider]`。

不装 pi 也能看：`node tools/report.ts all verbose`

## 数据来源与供应商归一

| Agent | 位置 | 供应商判定 |
|---|---|---|
| pi | `~/.pi/agent/sessions/**/*.jsonl`（含子代理会话；`subagent-artifacts` 副本跳过，按 `message.id` 去重） | 消息自带 `provider` 字段归一 |
| opencode | `~/.local/share/opencode/opencode.db` 的 `session_message`（复制 db+wal+shm 后只读打开） | `model.providerID` 对照 `~/.config/opencode/opencode.jsonc` 的 baseURL 归一 |
| qoder | `~/.qoder{,-cn}/projects/**/*.jsonl`（按 `message.id` 合并多行） | `customProviderId` 对照 `<home>/settings.json` 的 `providers[].baseUrl` 归一 |
| codex | `~/.codex/sessions/**/*.jsonl`（含子代理会话；`token_usage_record` 逐次响应，旧文件退回 `token_count` 的 `last_token_usage`） | `model_provider` 对照 `~/.codex/config.toml` 的 `[model_providers.*]` base_url 归一 |

供应商名按 baseUrl 归一：`moma.cmecloud.cn` → `moma`，`opencode.ai/zen/go` → `opencode-go`，`api.deepseek.com` → `deepseek`，其余取 host 或原 provider id。

session 范围只扫当前 pi 会话文件及其子代理会话目录 `<sessionFile 所在目录>/<sessionId>/`（不含 opencode/qoder/codex）。

统计口径：`input / output / cacheRead / cacheWrite / total`；opencode 的 reasoning 并入 output，pi / codex 的 reasoning 已含在 output 中；codex 的 `input_tokens` 含缓存，记为 `input = input_tokens − cached_input_tokens` 与其余 agent 一致。

金额：按官网人民币单价估算（元/百万 tokens），只计 3 个主模型——`deepseek-flash`（含后缀变体，按高峰价 2/8/0.04）、`glm-5.3`（8/28/2）、`kimi-k3.1-pro`（13/68/1.3，缓存写入不计），未计价模型显示 `—`；见 `lib/pricing.ts`。
