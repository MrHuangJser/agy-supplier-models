# 供应商模型直连 (`agy-supplier-models` v2.0)

基于本地 **Native CCPA Hybrid Gateway（原生混合网关）** 的 Antigravity 插件：让原生 Google OAuth 模型与自定义第三方供应商模型（`openai` / `openai-responses` / `anthropic` / `gemini`）**100% 原生共存**于 Antigravity 模型选择器、Cascade 对话、原生工具调用、Subagent 与 `/swarm` 之中。

零二进制补丁 · 零 `app.asar` 修改 · 零 CDP 注入 · 零外部 npm 依赖 · 零手工脚本配置。

---

## 一、Agent 一键安装（推荐）

直接把下面这段提示词发给 **Antigravity Agent**，无需手动执行安装脚本或编辑配置文件（默认安装 `main` 分支）：

> 请帮我安装 `agy-supplier-models`：`https://github.com/MrHuangJser/agy-supplier-models`。请先阅读仓库 `README.md` 中的 `AGENT_INSTALL_INSTRUCTIONS` 并严格按步骤安装到 Antigravity 全局插件目录，不要修改 `~/.gemini/config/config.json` 或强制退出客户端，完成后给我插件管理链接和下一步操作指引。

> 如需测试特定开发分支，可在上述提示词中补充「分支 `<branch>`」（例如 `feat/native-ccpa-hybrid-gateway`）。

<!-- AGENT_INSTALL_INSTRUCTIONS:START -->
### 给 Antigravity Agent 的确定性安装指令（`AGENT_INSTALL_INSTRUCTIONS`）

当用户要求你从 `https://github.com/MrHuangJser/agy-supplier-models` 安装或更新本插件时，请严格按以下 5 步执行，不要跳过、不要猜测额外步骤：

1. **检查运行环境（Node.js >= 20）**
   - 运行 `node -v`，确认本机 `node` 版本 `>= 20.0.0`。
   - 本插件**零外部运行时依赖**，**禁止**执行 `npm install` 或 `yarn`。

2. **克隆或更新到官方全局插件目录**
   - 目标目录（install `dir` 固定为 `agy-supplier-models`，须与 `plugin.json` 中 `name` 一致）：
     - macOS / Linux / WSL：`~/.gemini/config/plugins/agy-supplier-models`
     - Windows：`%USERPROFILE%\.gemini\config\plugins\agy-supplier-models`
   - 若用户指定了分支（如 `feat/native-ccpa-hybrid-gateway`），加上 `-b <branch>`；否则使用仓库默认分支：
     ```bash
     # macOS / Linux / WSL
     TARGET="$HOME/.gemini/config/plugins/agy-supplier-models"
     BRANCH="${TARGET_BRANCH:-}" # 若用户指定分支则填入，如 feat/native-ccpa-hybrid-gateway
     mkdir -p "$(dirname "$TARGET")"
     if [ -d "$TARGET/.git" ]; then
       git -C "$TARGET" fetch origin
       if [ -n "$BRANCH" ]; then
         git -C "$TARGET" checkout "$BRANCH" && git -C "$TARGET" pull --ff-only origin "$BRANCH"
       else
         git -C "$TARGET" pull --ff-only
       fi
     else
       if [ -n "$BRANCH" ]; then
         git clone -b "$BRANCH" https://github.com/MrHuangJser/agy-supplier-models.git "$TARGET"
       else
         git clone https://github.com/MrHuangJser/agy-supplier-models.git "$TARGET"
       fi
     fi
     ```
     ```powershell
     # Windows (PowerShell)
     $target = Join-Path $env:USERPROFILE '.gemini\config\plugins\agy-supplier-models'
     $branch = '' # 若用户指定分支则填入，如 feat/native-ccpa-hybrid-gateway
     New-Item -ItemType Directory -Force -Path (Split-Path $target) | Out-Null
     if (Test-Path (Join-Path $target '.git')) {
       git -C $target fetch origin
       if ($branch) {
         git -C $target checkout $branch
         git -C $target pull --ff-only origin $branch
       } else {
         git -C $target pull --ff-only
       }
     } else {
       if ($branch) {
         git clone -b $branch https://github.com/MrHuangJser/agy-supplier-models.git $target
       } else {
         git clone https://github.com/MrHuangJser/agy-supplier-models.git $target
       }
     }
     ```

3. **核对清单文件（严禁手改 `config.json`）**
   - 验证 `$TARGET/plugin.json`（`name: "agy-supplier-models"`, `displayName: "供应商模型直连"`, `version: "2.0.0"`）与 `$TARGET/sidecars/supplier_models/sidecar.json` 存在且可解析。
   - **严禁**手动编辑 `~/.gemini/config/config.json`，也**不要**在终端里调用受限的 `JetboxWriteState` / `DeletePlugin` / `InstallCustomization` RPC。
   - **不要**手动执行任何 daemon 安装脚本，也**不要**手动修改 `~/.zshrc` / `~/.bashrc`：插件启用后，sidecar `main.mjs` 会自动执行 `autoBootstrap`——拉起本地 `127.0.0.1:50110` 后台混合网关（macOS `LaunchAgent` / Linux `systemd --user` / 跨平台后台进程，异常自动回退进程内运行）、幂等写入 `CLOUD_CODE_URL` 供冷启复用，并自动调用 `SetCloudCodeURL` + `GetUserStatus` 完成实时热激活。

4. **引导用户在 UI 中启用与配置**
   - 向用户提供官方插件管理链接：`[供应商模型直连](customization://agy-supplier-models)`（注意：使用 `customization://agy-supplier-models`，不要用 `plugin://`）。
   - 说明如下：
     - 因为本插件包含 sidecar，首次安装后请点击上方链接打开插件详情页并启用（若页面提示暂未发现新目录，刷新界面或重启一次 Antigravity 即可加载；不要由 Agent 强制退出当前客户端）。
     - 启用后打开 **概览 → 插件 → 供应商模型直连**（右侧 **供应商模型控制台**），点击 **「+ 添加供应商」**，使用 **拉取模型**、**自动填充元信息**、**测试连接** 与 **保存并刷新 AGY**。
     - 最后在原生模型选择器点击刷新按钮（`↻`），即可直接选择第三方模型并展开切换思考深度档位。
<!-- AGENT_INSTALL_INSTRUCTIONS:END -->

---

## 二、v2.0 核心特性

### 1. 原生 Google OAuth 与第三方模型 100% 共存
- **零侵入架构**：不修改任何客户端二进制文件，不解包 `app.asar`，不开启调试端口，不注入 CDP DOM 脚本。
- **开箱独立运行**：不依赖任何第三方代理或扩展；启动后自动监听本地混合网关 `127.0.0.1:50110`，透明放行原生 Google OAuth 请求，仅将 `M1500+` 自定义槽位流量路由到对应第三方供应商。
- **自动检测上游链路**：若本机已运行 `agarmor:50100`，自动透明串联上游；否则直连 Google，无需手工配置。
- **零手工自动托管（`autoBootstrap`）**：插件 sidecar（`main.mjs`）启动即自动托管后台网关（macOS `LaunchAgent` / Linux `systemd --user` / 跨平台后台进程，失败时自动回退进程内运行），幂等维护 `CLOUD_CODE_URL`，并通过原生 `SetCloudCodeURL` + `GetUserStatus` 实时热联动当前 Antigravity 实例。
- **独立 Node.js 守护与重启零中断**：后台守护安装时优先从 `PATH` 选取独立 `node >= 20` 运行（规避 Electron / Antigravity 重启竞态）；仅当回退到 Electron Helper 时才自动注入 `ELECTRON_RUN_AS_NODE=1`，避免 LaunchAgent 退出状态 13。点击 **热刷新原生模型** 也会重新应用 `SetCloudCodeURL`，无需重启客户端即可生效。
- **4 层 `v1internal` Proto 契约防御与 Fail-Safe 原样透传熔断**：
  - 通过 `ccpa_proto_guard.mjs` 与 `test/fixtures/ccpa_v1internal_schema.json` 对 `/v1internal:fetchAvailableModels`、`/v1internal:listExperiments`、`/v1internal:getQuotaSummary` 注入前的 protojson 结构进行严格校验与规范化。
  - **`tieredModelIds` 数组规范化**：将历史字符串或列表配置统一归一化为非空去重字符串数组（`flashLite` / `flash` / `pro`），匹配 `repeated string` protojson 契约。
  - **`ListExperimentsResponse` `oneof` 安全**：改写 `enable-subagent-dropdown-models` 等 Flag 前自动清理其它 `oneof` 变体字段（`floatValue` / `intValue` / `stringValue` / `int32ListValue` / `stringListValue`），确保单个 Flag 仅存在一个合法 `oneof` 值。
  - **Fail-Safe 原样透传熔断**：若任一响应改写校验失败或抛出异常，网关自动回退返回未修改的 Google 上游原始响应字节，并在 `/__supplier_hybrid_status` 中记录 `stats.mutationErrors` 与 `lastMutationError`（端点、时间、错误列表），保证原生 Google OAuth 模型永不被第三方注入故障拖垮。

### 2. 完整原生交互与多 Agent 能力
- **原生模型下拉菜单与家族图标**：第三方模型自动分配稳定 `M1500+` 槽位（带家族 SVG 图标），原生显示在模型选择器中，选用时不消耗 Google 原生额度。
- **原生可展开思考深度档位**：支持 `off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max` 多档位分组折叠展示，**默认自动选中当前模型支持的最高思考档位**（优先级：`max > xhigh > high > medium > low > minimal > off`，也可按单模型覆盖）。
- **原生 Subagent 与 `/swarm` 调度**：开启 **开放给子代理 (`MODEL_PROVIDER_GOOGLE`)** 后，子代理与 `/swarm` 可原生调用第三方模型，并支持按 `flashLite` / `flash` / `pro` 档位指定默认路由。
- **智能分角色模型路由（4 级流水线 + LLM 语义评估 + 可选显式拦截）**：通过原生 `PreToolUse` Hook（`hooks.json` 超时 10 秒）按角色（`worker` / `verifier` / `researcher` / `monitor` / `narrator`）为 `/swarm` 成员自动路由至第三方全档位或原生模型（`gemini-4-*`、`gemini-helium-*`、`claude-opus-5-5-*`、`claude-sonnet-5-5-*`）：
  - **4 级分类流水线**：`Stage 0` 精确匹配 `monitor` / `narrator` 角色名，且当各角色目标未分化时直接 `uniform-skip` 跳过 → `Stage 1` 查询 5 分钟本地 `sha256` 缓存 → `Stage 2` 调用第三方 LLM 语义分类（`reasoning: 'off'`，默认 `4500ms` 超时并钳位在 `1000–8000ms`，未指定模型时自动选取最快健康第三方模型） → `Stage 3` 中英文加权启发式规则兜底。任何异常均以 `exit 0` 安全放行（allow），不阻塞 `/swarm`。
  - **路由控制**：支持 `__follow_main__`（跟随主会话，不覆写模型）哨兵值；默认保留显式指定的 `args.model`，开启 **拦截并覆写已指定的模型**（`overrideExplicitModel`）后连显式模型也可按角色覆写。
  - **可观测与预览**：提供 `GET /api/hybrid/routing-log`、`POST /api/hybrid/test-role-classify` 接口，控制台支持折叠查看 **最近路由记录**（`workerName → role → resolvedModel · method · latencyMs` + `reason` 提示）。
  - **实测验证**：自定义语义命名的 worker 无需改 code，即可由第三方 LLM 语义评估准确归类并路由（如 `diff-gatekeeper` → `verifier`、`arch-cartographer` → `researcher`、`feature-smith` → `worker`，单次评估约 `1.0–1.5s`）。
- **完整原生工作流兼容**：100% 保留原生 Cascade SQLite 轨迹存储、原生工具调用、MCP、Skills、Diff Review、审批流与多模态图片输入。

### 3. 1M 上下文窗口解锁与精准计量
- **突破 256k / 655.4k 限制，解锁 ~800k–838.9k 有效上下文**：通过 `modelExperiments` 自动注入 `CASCADE_USE_EXPERIMENT_CHECKPOINTER` 检查点配置，并对 `ModelDetails.maxOutputTokens` 做防过度截断对齐，使 1M / 1048k 上下文模型自动解锁约 `800k–838.9k` 有效上下文窗口（按 `min(floor(maxTokens * 0.8), maxTokens - reserve)` 动态计算），避免长上下文过早压缩。
- **精准 Token 统计**：完整对齐 OpenAI、OpenAI Responses 与 Anthropic 上游响应的 prompt / completion / cached / reasoning token 计量，准确反馈给 Antigravity 上下文指示器。

### 4. 内置自包含控制台与公共元信息自动同步
- **全图形化管理，免手写 JSON**：内置于 **概览 → 插件 → 供应商模型直连**，覆盖四协议（`openai-responses` / `openai` / `anthropic` / `gemini`）供应商的增删改查、模型拉取、单模型参数定制与连通性测试。
- **公共模型元信息库自动补全**：内置聚合 `models.dev` → OpenRouter → LiteLLM 三级公共模型元信息源（自动 24h 本地缓存），自动填充上下文窗口、最大输出 Token、视觉能力与思考档位，也支持单模型点击 **自动填充元信息** 或手动覆盖。
- **可选兼容共享配置**：默认独立读取 `~/.gemini/antigravity/plugin_data/agy-supplier-models/config.json`；若本机同时存在 Powertools 共享配置 `~/.gemini/antigravity/plugin_data/agy-powertools/ai-providers.json`，会自动合并并在控制台支持一键本地覆写、还原或隐藏共享项。

---

## 三、控制台使用指南

启用插件后，在 Antigravity 打开 **概览 → 插件 → 供应商模型直连**（右侧 **供应商模型控制台**）：

1. **原生混合网关**
   - 查看自动托管状态、网关端口（默认 `50110`）、上游链路（`agarmor:50100` 或 `直连 Google`）、`M1500+` 活跃槽位数与公共元信息库缓存条数。
   - **UI 端口编辑与绑定错误诊断**：点击网关端口右侧的 **修改端口** 按钮可直接内联编辑端口（合法范围 `1024–65535`，`Enter` 保存 / `Escape` 取消）。应用后自动保存配置并重启后台守护进程（或进程内网关）、重写 shell `CLOUD_CODE_URL` 并重新触发 `SetCloudCodeURL` 热激活；若端口被占用或无权绑定，控制台会直接展示 `EACCES` / `EADDRINUSE` 等原始启动错误，便于快速改选空闲端口。
   - 直接在 **蜂群分角色模型路由** 中为 `worker` / `verifier` / `researcher` / `monitor` / `narrator` 指定默认路由模型（支持第三方全档位、原生模型与 `__follow_main__` 跟随主会话），并在 **智能角色语义评估** 子面板中配置语义评估开关、**拦截并覆写已指定的模型** 开关、**评估用模型**（默认自动选择最快健康第三方模型）以及展开查看 **最近路由记录**。
   - 点击 **热刷新原生模型** 立即同步最新目录并重新应用 `SetCloudCodeURL`；展开 **高级与手动管理** 可配置 Subagent 分层路由（`flashLite` / `flash` / `pro`）、切换自动托管模式、管理后台守护与刷新公共元信息库。
2. **供应商与模型管理**
   - 点击 **「+ 添加供应商」**，选择协议（`openai-responses` / `openai` / `anthropic` / `gemini`），填写名称、Base URL 与 API Key。
   - 点击 **拉取模型** 一键勾选上游模型，或手动输入模型 ID。
   - 展开单模型 **配置** 面板，点击 **自动填充元信息** 自动补全上下文窗口、最大输出 Token、支持图片、支持思考及思考深度档位。
   - 点击 **测试连接** 验证可用性，再点击 **保存并刷新 AGY**。
   - 回到对话窗口，在原生模型选择器点击刷新（`↻`）即可立即使用。
3. **模型状态**
   - 支持 **全部测速**、单模型 **测速** 与 **重置状态**，实时显示 EWMA 延迟与 429/503 冷却状态。

---

## 四、手动命令行安装、更新与卸载

### 手动安装

环境要求：本机已安装 Node.js `>= 20`（零外部依赖，无需运行 `npm install`）。

```bash
# macOS / Linux / WSL（默认 main 分支）
git clone https://github.com/MrHuangJser/agy-supplier-models.git \
  "$HOME/.gemini/config/plugins/agy-supplier-models"
```

```powershell
# Windows (PowerShell)（默认 main 分支）
$plugins = Join-Path $env:USERPROFILE '.gemini\config\plugins'
New-Item -ItemType Directory -Force -Path $plugins | Out-Null
git clone https://github.com/MrHuangJser/agy-supplier-models.git `
  (Join-Path $plugins 'agy-supplier-models')
```

克隆完成后，在 Antigravity 插件页启用 **供应商模型直连**（若未立即显示，重启一次 Antigravity 即可）。启用后后台网关与热联动全部自动完成。

### 手动更新

```bash
# macOS / Linux / WSL
git -C "$HOME/.gemini/config/plugins/agy-supplier-models" pull --ff-only
```

```powershell
# Windows (PowerShell)
git -C (Join-Path $env:USERPROFILE '.gemini\config\plugins\agy-supplier-models') pull --ff-only
```

### 干净卸载

可先在控制台 **高级与手动管理** 中卸载后台守护，或执行以下命令清理后台服务与插件目录：

```bash
# macOS（卸载 LaunchAgent 并停止后台进程）
node "$HOME/.gemini/config/plugins/agy-supplier-models/sidecars/supplier_models/hybrid_daemon.mjs" uninstall-launchd
node "$HOME/.gemini/config/plugins/agy-supplier-models/sidecars/supplier_models/hybrid_daemon.mjs" uninstall-daemon

# Linux / WSL（卸载 systemd --user 服务并停止后台进程）
# node "$HOME/.gemini/config/plugins/agy-supplier-models/sidecars/supplier_models/hybrid_daemon.mjs" uninstall-daemon

# 移除插件目录
rm -rf "$HOME/.gemini/config/plugins/agy-supplier-models"

# （可选）移除本地配置、槽位映射与日志数据
# rm -rf "$HOME/.gemini/antigravity/plugin_data/agy-supplier-models"
```

```powershell
# Windows (PowerShell)
$pluginDir = Join-Path $env:USERPROFILE '.gemini\config\plugins\agy-supplier-models'
node (Join-Path $pluginDir 'sidecars\supplier_models\hybrid_daemon.mjs') uninstall-daemon
Remove-Item -Recurse -Force $pluginDir

# （可选）移除本地配置与日志数据
# Remove-Item -Recurse -Force (Join-Path $env:USERPROFILE '.gemini\antigravity\plugin_data\agy-supplier-models')
```

> 若 macOS / Linux 希望一并移除 `~/.zshrc` 或 `~/.bashrc` 中自动写入的 `CLOUD_CODE_URL` 配置块，删除文件中 `# agy-supplier-models-hybrid-start` 与 `# agy-supplier-models-hybrid-end` 之间的三行即可（保留原文件其他内容）。

---

## 五、多语言、数据路径与故障排查

### 多语言支持

控制台支持 **简体中文 (`zh-CN`)**、**English (`en`)**、**Tiếng Việt (`vi`)**，默认跟随客户端/系统语言自动切换（其他语言回退简体中文）。也可在 `~/.gemini/antigravity/plugin_data/agy-supplier-models/config.json` 中手动固定：

```json
{
  "locale": "en"
}
```

### 本地文件路径

| 路径 | 说明 |
| --- | --- |
| `~/.gemini/config/plugins/agy-supplier-models/` | 插件安装目录（Windows 为 `%USERPROFILE%\.gemini\config\plugins\agy-supplier-models\`） |
| `~/.gemini/antigravity/plugin_data/agy-supplier-models/config.json` | 本地供应商、模型元信息与语言配置 |
| `~/.gemini/antigravity/plugin_data/agy-supplier-models/hybrid-config.json` | 混合网关端口、上游链路、蜂群分角色模型路由与智能角色语义评估、子代理分层路由与自动托管配置 |
| `~/.gemini/antigravity/plugin_data/agy-supplier-models/model-slots.json` | 持久化 `M1500+` 模型槽位映射 |
| `~/.gemini/antigravity/plugin_data/agy-supplier-models/swarm-routing-log.json` | 最近 `/swarm` 分角色路由记录（滚动保留最近 20 条） |
| `~/.gemini/antigravity/plugin_data/agy-supplier-models/swarm-role-classifier-cache.json` | LLM 角色语义分类缓存（`sha256` 键，TTL 5 分钟，上限 64 条） |
| `~/.gemini/antigravity/plugin_data/agy-supplier-models/public-model-catalog-cache.json` | 公共模型元信息本地缓存（`models.dev` → OpenRouter → LiteLLM，TTL 24 小时） |
| `~/.gemini/antigravity/plugin_data/agy-supplier-models/model-health.json` | 模型健康状态（EWMA 延迟与 429/503 冷却状态；可通过 `AGY_SUPPLIER_HEALTH_STORE` 覆盖路径） |
| `~/.gemini/antigravity/plugin_data/agy-supplier-models/hybrid-daemon.log` | 后台混合网关运行日志 |
| `~/Library/LaunchAgents/com.agy.supplier-hybrid-proxy.plist` | macOS 自动托管 LaunchAgent 配置 |
| `~/.config/systemd/user/agy-supplier-hybrid-proxy.service` | Linux 自动托管 `systemd --user` 服务配置 |

### 常见故障排查

- **刚克隆完在插件页找不到，或点击 `customization://agy-supplier-models` 提示找不到插件**：Antigravity 桌面端 UI 缓存尚未扫描新目录，刷新界面或重启一次 Antigravity 即可。
- **保存供应商后原生模型选择器未显示新模型**：
  1. 在原生模型选择器右上角点击刷新按钮（`↻`）；
  2. 在控制台点击 **热刷新原生模型**（会重新应用 `SetCloudCodeURL`），确认「原生混合网关」状态为 **运行中** 且活跃槽位数大于 0。
- **网关端口启动失败（`EACCES` / `EADDRINUSE`）**：
  - 在控制台「原生混合网关」中点击 **修改端口**（`1024–65535`）切换到空闲端口；保存后会自动重启后台网关/进程内服务并同步 `CLOUD_CODE_URL` 与 `SetCloudCodeURL`。
  - Windows 上若遇到 `EACCES`（常见于系统 WinNAT / HNS 动态保留端口段，如 `50060–50159`），可执行 `netsh interface ipv4 show excludedportrange protocol=tcp` 确认保留区间，并避开这些端口。
  - macOS 若修改端口时后台守护未及时生效，可检查 `hybrid_daemon.log` 并确认 LaunchAgent 已优先使用独立 `node >= 20`（回退 Electron Helper 时应带有 `ELECTRON_RUN_AS_NODE=1`）。
- **原生 Google OAuth 模型异常或第三方注入被熔断**：
  - 请求 `/__supplier_hybrid_status` 检查 `stats.mutationErrors` 与 `lastMutationError`（包含失败端点、时间与校验错误明细）：
    ```bash
    curl -s http://127.0.0.1:50110/__supplier_hybrid_status
    ```
  - 若 `mutationErrors > 0` 且日志出现 `[ccpa-hybrid] fail-safe passthrough`，说明 protojson 契约校验已触发 Fail-Safe 原样透传熔断来保护原生 Google 模型；可对照 `lastMutationError` 与 `hybrid-daemon.log` 排查配置或协议变更。
- **检查网关运行状态与日志**：
  ```bash
  # 查看网关状态 JSON（端口 50110）
  curl -s http://127.0.0.1:50110/__supplier_hybrid_status
  # 或通过 CLI 检查守护进程、端口与环境变量状态
  node "$HOME/.gemini/config/plugins/agy-supplier-models/sidecars/supplier_models/hybrid_daemon.mjs" status
  ```
- **侧栏控制台未启动**：检查 `node -v` 是否 `>= 20`，并查看 `~/.gemini/antigravity/plugin_data/agy-supplier-models/hybrid-daemon.log`。

---

## 六、开发测试与致谢

### 运行单元测试

在 `sidecars/supplier_models` 目录执行（使用 Node.js 内置 `node:test`，无需安装依赖）：

```bash
cd sidecars/supplier_models
npm test
```

当前测试套件共 **110/110** 个用例、覆盖 **15** 个测试套件，包括 `ccpa_proto_contract.test.mjs`（`v1internal` schema fixture、防呆校验与 Fail-Safe 熔断）、`swarm_default_worker.test.mjs`（`/swarm` 分角色路由、LLM 语义分类与兜底）、`model_metadata_catalog.test.mjs`、`i18n.test.mjs`、`health_and_console.test.mjs`、`ccpa_codec.test.mjs`、`ccpa_hybrid_server.test.mjs` 及 `provider.test.mjs`。

### 致谢

本项目基于开源上游 [holoiallo/agy-supplier-models](https://github.com/holoiallo/agy-supplier-models) 演进，在 v2.0 中全面重构为 **Native CCPA Hybrid Gateway** 原生混合网关架构。感谢上游作者及社区贡献者的开创性工作。
