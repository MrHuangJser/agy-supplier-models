# 供应商模型直连 (v2.0 Native Hybrid Gateway)

通过本地 **Native CCPA Hybrid Gateway（原生混合网关）**，让 Antigravity 原生 Google OAuth 模型与自定义第三方供应商模型（OpenAI、OpenAI Responses、Anthropic、Gemini 兼容网关）**100% 原生共存**于 Antigravity 模型选择器、Cascade 对话、原生工具调用、Subagent 与 Swarm 之中，零 CDP 注入、零脚本配置。

## 零配置安装

直接克隆本仓库到 Antigravity 插件目录：

```sh
# macOS / Linux / WSL
git clone https://github.com/MrHuangJser/agy-supplier-models.git "$HOME/.gemini/config/plugins/agy-supplier-models"
```

```powershell
# Windows
$plugins = Join-Path $HOME '.gemini\config\plugins'
git clone https://github.com/MrHuangJser/agy-supplier-models.git (Join-Path $plugins 'agy-supplier-models')
```

在 Antigravity 插件管理中启用 `agy-supplier-models` 后即可自动生效：
- sidecar 启动时自动托管后台混合网关（macOS `LaunchAgent` / Linux `systemd` / 跨平台后台守护，异常时自动回退进程内运行）；
- 自动检测上游链路（优先透明衔接 `agarmor:50100`，否则直连 Google），并通过原生 `SetCloudCodeURL` + `GetUserStatus` 热联动 Antigravity，无需手动执行脚本或重开调试端口。

## 控制台内完成供应商与模型管理

打开右侧 **「供应商模型控制台」** 即可完成全部配置，无需手写 JSON：

1. **原生混合网关**：查看自动托管状态、网关端口、上游链路、`M1500+` 活跃槽位数与公共元信息库缓存条数；一键 **热刷新原生模型**，或在「高级与手动管理」中控制 Subagent 分层路由（`flashLite` / `flash` / `pro`）、后台守护启停与公共元信息库刷新。
2. **供应商与模型管理**：点击 **「+ 添加供应商」**，选择协议（`openai-responses` / `openai` / `anthropic` / `gemini`）、填写 Base URL 与 API Key、一键 **拉取模型** 并展开单模型 **配置** 面板调整上下文窗口、最大输出 Token、视觉/思考开关及思考深度档位（`off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`），支持 **测试连接** 与 **保存并刷新 AGY**。
3. **模型状态**：支持 **全部测速**、单模型 **测速** 与 **重置状态**，实时展示 EWMA 延迟与 429/503 冷却状态。

> 兼容已有配置合并：本地配置 `~/.gemini/antigravity/plugin_data/agy-supplier-models/config.json` 与 Powertools 共享配置 `~/.gemini/antigravity/plugin_data/agy-powertools/ai-providers.json` 自动合并（同 `id` 本地覆写共享，可在控制台一键覆写、还原或隐藏共享供应商）。

## 原生能力共存与元信息自动同步

- **原生模型选择器与思考深度**：第三方模型自动映射到 `M1500+` 槽位，直接出现在原生选择器中，原生支持思考深度档位切换、工具调用、多模态图片输入与流式输出，选用第三方模型时不消耗 Google 原生额度。
- **原生 Subagent & Swarm**：开启「开放给子代理 (`MODEL_PROVIDER_GOOGLE`)」后，Subagent 与 `/swarm` 可原生调度第三方模型，并支持按 `flashLite` / `flash` / `pro` 档位指定默认路由。
- **公共模型元信息自动同步**：内置聚合 `models.dev`、OpenRouter 与 LiteLLM 三大公共模型元信息源（自动 24h 缓存），自动补全上下文窗口、最大输出 Token、视觉能力与默认思考深度，也可在单模型配置中点击 **自动填充元信息** 或手动覆盖。

## 多语言（简体中文 / English / Tiếng Việt）

默认跟随界面/系统语言自动切换（支持 `zh-CN`、`en`、`vi`，其他语言回退简体中文），也可在 `~/.gemini/antigravity/plugin_data/agy-supplier-models/config.json` 中手动指定：

```json
{
  "locale": "en"
}
```

## 运行测试

在 `sidecars/supplier_models` 目录执行：

```bash
npm test
```
