# workbuddy-claude-proxy

把本机已登录的 **WorkBuddy（国内版）** 接入 Claude Code —— 适用于 IDEA 的 **CC GUI 插件**（它读的正是 `~/.claude/settings.json`）。

```
Claude Code / CC GUI
   │  ANTHROPIC_BASE_URL=http://127.0.0.1:8787   (Anthropic 协议 /v1/messages)
   ▼
workbuddy-claude-proxy  (本目录 proxy.mjs，无任何 npm 依赖)
   │  Anthropic ⇄ OpenAI 双向翻译 + 复用 dsh-connect-workbuddy 插件的传输层
   ▼  (凭据只读 ~/.dsh/workbuddy-vault/cn/*.json，token 自动续期，渠道校验三级救援)
copilot.tencent.com/v2/chat/completions
```

## 启动

```bash
node E:/workBuddy/2026-11-11-15-47-28/workbuddy-claude-proxy/proxy.mjs
```

或双击 `start.cmd`。监听 `127.0.0.1:8787`（可用 `WBWB_PORT` 改）。健康检查：`curl http://127.0.0.1:8787/healthz`。

## CC GUI 配置

在 CC GUI 的**供应商管理 → 新增供应商**里填：

| 字段 | 值 |
|---|---|
| 名称 | WorkBuddy 本地 |
| API Key | 任意（如 `wb-local`；除非代理设置了 `WBWB_API_KEY`） |
| Base URL | `http://127.0.0.1:8787`（**不要加 /v1**） |

等价地，直接改 `~/.claude/settings.json` 的 `env` 段（与现有 happyapi 配置二选一切换，别同时生效）：

```json
{
  "env": {
    "ANTHROPIC_AUTH_TOKEN": "wb-local",
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:8787",
    "ANTHROPIC_MODEL": "deepseek-v4-pro",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "deepseek-v4-flash",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "deepseek-v4-pro",
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "deepseek-v4-pro",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"
  }
}
```

> DeepSeek 系：`deepseek-v4-pro`（主力）/ `deepseek-v4-flash`（轻量，适合当 haiku），
> 均为 1M 上下文、50K 输出，已实测（流式+工具调用）通过。其它可选 id 见
> `curl http://127.0.0.1:8787/v1/models`（glm-5.3 / glm-5.2 / glm-5.1 / kimi-k3-1 /
> minimax-m3 / hy3 / glm-5v-turbo …）。`*haiku*` 名字会映射到 `WBWB_SMALL_MODEL`。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `WBWB_PORT` | 8787 | 监听端口（只绑 127.0.0.1） |
| `WBWB_API_KEY` | 空 | 设置后要求请求带匹配的 key |
| `WBWB_MAIN_MODEL` | deepseek-v4-pro | claude-sonnet/opus 映射目标 |
| `WBWB_SMALL_MODEL` | deepseek-v4-flash | claude-haiku 映射目标 |
| `WBWB_ACCOUNT_ID` | 自动 | 指定 vault 里某个账号 id |
| `DSH_HOME` | ~/.dsh | DSH 主目录（定位插件与凭据） |

## 已处理的上游坑（复用/对齐插件行为）

- **token 续期**：读 vault 凭据，过期前 5 分钟自动走 `/v2/plugin/auth/token/refresh`。
- **设备身份**：与插件一样从 `$DSH_HOME/.workbuddy-device.json` 的盐派生 `X-Machine-ID` / `X-Session-ID`，补齐 `X-IDE-*` / `X-Product` / 会话三连等头。
- **11128 渠道校验**：`prepareChatBody` 归一化第三方指纹；被拒时按插件同款三级救援（**forceNeutralHead 垫中性头 → 扰动 → 密集扰动**，后两级作用在中性头版本上）。真实 Claude Code 流量（"You are Claude Code…" 开头 + 15 个工具）已实测通过。
- **11150 推理档位**：部分模型（如 glm-5.1）不接受缺省档位，自动补 `reasoning_effort` 重试。
- **thinking 映射**：Anthropic `thinking.budget_tokens` → 上游档位；上游 `reasoning_content` → Anthropic thinking 块。
- **工具调用**：`tools` / `tool_calls` / `tool_result` 双向翻译，多轮往返已实测通过。

## 分发给同事（整个文件夹拷走即可）

把整个 `workbuddy-claude-proxy` 文件夹（含 `vendor/`）发给同事，每人自己的机器上：

**前提（每台机器）：**

1. 安装 **Node.js ≥ 22**（`node -v` 检查）
2. 安装 **WorkBuddy 桌面端并登录**（国内版账号）——代理凭据层会自动发现桌面端登录文件
   `%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\`，**不需要装 DeepSeek/DSH 插件**

**步骤：**

1. 双击 `start.cmd`（或 `node proxy.mjs`），看到 `listening on http://127.0.0.1:8787` 即成功
2. IDEA 里 CC GUI → 供应商管理 → 新增：Base URL `http://127.0.0.1:8787`（不加 /v1），API Key 随便填，模型填 `deepseek-v4-pro`（轻量用 `deepseek-v4-flash`）

**同事常见问题：**

| 现象 | 原因 / 处理 |
|---|---|
| 启动报 `无法加载传输层 bundle` | 文件夹不完整，确认 `vendor\host-heartbeat-WSrMdV6b.js` 存在 |
| 请求返回 `没有可用的 WorkBuddy 凭据` | WorkBuddy 桌面端未安装或未登录；登录后重启代理 |
| 401/11128 | 先确认桌面端能正常对话；仍不行把代理日志发给维护者 |
| 端口被占 | `set WBWB_PORT=8788` 后再跑 `node proxy.mjs`，CC GUI 里同步改端口 |

**注意事项（务必同步给同事）：**

- 每次调用消耗**同事自己账号**的 WorkBuddy 积分，按上游倍率扣费
- 走的是 WorkBuddy 非官方接口，上游收紧时可能失效，账号风险自担（插件 README 有相同警告）
- 代理只绑 127.0.0.1，不会把本机凭据暴露给局域网；如需加一层本地鉴权可设 `WBWB_API_KEY`
- `vendor/` 内是 dsh-connect-workbuddy（MIT）的 bundle 副本，仅作本地传输层复用


## 注意

- 每次调用消耗**你自己账号**的积分，按上游倍率扣费。
- 走的是 WorkBuddy 客户端自身的非官方接口，上游收紧时可能失效（与 dsh-connect-workbuddy 插件同风险）。
- 国际版账号（workbuddy.ai）目前未接入；本代理只挂 cn 区，需要时可在 proxy.mjs 里把 region 换成 `global`。
