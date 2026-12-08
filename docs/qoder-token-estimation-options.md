# Qoder 桌面版 token 还原方案清单与评估计划

本文记录 Qoder Desktop 0.6.1 的 token 上报缺口、已验证的本地证据，以及可用来还原真实 token 数的候选方案与评估顺序。2026-12-05 已在 **0.6.2** 上复核：核心结论不变，版本相关的混淆符号名与偏移有变（见下文注记）。

状态：**P0 已实测通过并持久化**（2026-12-05）。步骤 0 / 0b / 1 已完成；P2 / P6 作废，P4 / P5 降级为"用户未开启开关时"的兜底。**同日追加：ratio 回捞已落地**（见文末「Q1 落地实现」），别名映射已自动化（`scripts/sync-qoder-model-names.cjs`）。

## 关键发现：token 是被客户端主动清零的，且有官方开关

2026-12-02 静态分析 SDK worker runtime（35 MB，未压缩，位于 asar.unpacked）命中清零点；2026-12-05 在 0.6.2 上复核，语义一致。

`@qoder-ai/qoder-agent-sdk` v1.0.62-alpha.14 / runtime 1.1.96-hotfix.10，offset ≈ 7205627：

```js
function lj(A,e){
  let t=JBA(A);
  if(e?.exposeTokenCounts || _Z()){          // ← 未清零分支
    let A={...t,iterations:[...t.iterations]};
    void 0!==e?.contextUsageRatio&&(A.context_usage_ratio=e.contextUsageRatio);
    return A;
  }
  let i={...t,input_tokens:0,output_tokens:0,   // ← 实际落盘走的分支
          cache_creation_input_tokens:0,cache_read_input_tokens:0,…};
  for(let A of ["total_tokens","prompt_tokens","completion_tokens"]) A in i&&(i[A]=0);
  void 0!==e?.contextUsageRatio&&(i.context_usage_ratio=e.contextUsageRatio);
  return i;
}
```

> **0.6.2 复核（2026-12-05）**：`lj()` 语义不变；混淆符号名有变 —— `wqt` → `Cqt`，`kMa` → `vMa`，清零器 `lLr` → `uLr`（0.6.2 的 `lLr` 是无关的路径校验函数）；清零点偏移约 7,200,027。运行版本 `1.0.62-alpha.19` / `1.1.96-hotfix.11`。

判定链完整可追：

```js
Vu="QODER_";  wqt=Do("EXPOSE_TOKEN_USAGE")            // → "QODER_EXPOSE_TOKEN_USAGE"
_Z()  = kMa(Oh(wqt))                                   // Oh = A => process.env[A]
kMa(A)= ["1","true","yes"].includes(A?.trim().toLowerCase())
lLr(A)= _Z()?A:0                                       // 通用清零器
```

即：**上游确实返回真实 token**（同一文件里存在 `{inputTokens:A.prompt_tokens, outputTokens:A.completion_tokens, cacheReadInputTokens:A.prompt_tokens_details.cached_tokens}` 的映射，offset ≈ 7205227 之前），只是在写转录前按开关清零；`context_usage_ratio` 是清零路径里唯一被刻意保留的量。

三条附带结论：

1. **BYOK / 自定义模型本来就不清零**。0.6.1 时 offset ≈ 7217094：`o = (A.modelSource===V4A) || _Z() || uEl(i)` —— `modelSource` 命中时 `exposeTokenCounts` 为真；0.6.2 复核为 `r = A.modelSource===V4A; o = r || _Z() || fEl(i)`，语义不变。这解释了 `rollout.js:7035` 注释里"app 0.1.8 / agent 1.1.44 有 Anthropic 风格精确字段"的历史形态。
2. **P0 无需改动 TokenTracker**（2026-12-05 端到端验证）：开关打开后落盘的就是 `normalizeQoderNewTokens()` 已在读的字段名，`parseQoderNewIncremental()` 直接产出非零 bucket。
3. **OpenAI 语义确认**：`prompt_tokens` 含 cached（`prompt_tokens_details.cached_tokens` 是其子集），与 `rollout.js:7293` 的 cache-inclusive 假设及 `isQoderCacheInclusiveUsage()` 的 ratio 判据一致 —— 现有减法语义正确，不需要改。

### P0 · 设置 `QODER_EXPOSE_TOKEN_USAGE=1`（新，推荐首选）

**性质**：官方内置诊断开关，非 hack、非抓包、不改二进制。

**已验证的现状**（2026-12-05，Qoder 0.6.2 复核）：本机 sidecar 进程（`Qoder … qoder-worker-runtime.obf.mjs --sdk`）env 含 **28 个** `QODER_*` 变量（`QODER_CLIENT_VERSION=0.6.2`、`QODER_AGENT_SDK_VERSION=1.0.62-alpha.19`、`QODER_FORCE_ENCRYPTED_FILE_STORAGE=true` 等），**其中没有 `QODER_EXPOSE_TOKEN_USAGE`** —— 即开关未开，与观察到的全零结果一致。

**没有人类可读的 UI 开关**（2026-12-05 核查）：

| 检查位置 | 结果 |
|---|---|
| `app.asar`（主进程 + UI bundle） | `EXPOSE_TOKEN_USAGE` / `exposeTokenUsage` / `showTokenUsage` / `tokenUsage` / `usageDisplay` 均 **0 命中**，设置页与 IPC 无接线 |
| `~/.qoder/settings.json` | 只有 `enabledPlugins`，无相关键 |
| `~/.qoder/.auth/dynamic-texts.json`（UI 文案） | 无 token 用量相关文案 |
| worker runtime | 只有 `Cqt=Do("EXPOSE_TOKEN_USAGE")` 与导出表 `ENV_EXPOSE_TOKEN_USAGE`；消费方 `_Z()` 只读 `process.env` |

同族诊断开关 `ENV_EXPOSE_REQUEST_ID`、`ENV_SESSION_STATE_PLAINTEXT` 在 `app.asar` 同样 0 命中，可确认这一族都是"仅 env"的内部开发者开关，不存在设置页勾选项。

**env 传递路径已确认可穿透**（决定 `launchctl setenv` 是否可行）：本地 sidecar 由 `createSdkDaemonLaunch()` 以 `process.env` 为起点构造，只经 `$We()` 删除 `QODERCLI_PATH` / `QODER_WORKER_RUNTIME_PATH` / `QODER_AGENT_SDK_DEBUG` 三个名字；另一处白名单过滤器 `ZWe()`（`dJi` 集合，约 30 个变量）只用于**远端 SSH daemon**（`resolveRemoteSdkDaemonProcess` / `agent.daemon.spawn`），不参与本地启动。因此 `QODER_EXPOSE_TOKEN_USAGE` 会原样进入本地 sidecar。

**执行方式**（二选一，均需先完全退出 Qoder；`open -a Qoder` 不继承 shell env，所以 A 必须配 `launchctl setenv`）：

```bash
# 0. 完全退出后确认没有残留进程
pgrep -fl "Qoder" || echo "all quit"

# A. 本次登录有效（长期保留见下「长期保留」）
launchctl setenv QODER_EXPOSE_TOKEN_USAGE 1
open -a Qoder

# B. 直接执行主二进制，仅本次（终端需保持存活）
QODER_EXPOSE_TOKEN_USAGE=1 /Applications/Qoder.app/Contents/MacOS/Qoder

# 回滚
launchctl unsetenv QODER_EXPOSE_TOKEN_USAGE
```

启动后先确认开关已进入 sidecar：

```bash
ps eww -p "$(pgrep -f 'qoder-worker-runtime' | head -1)" | tr ' ' '\n' | grep EXPOSE_TOKEN
# 期望 QODER_EXPOSE_TOKEN_USAGE=1
```

**判据**：跑一轮对话后，`~/.qoder/projects/**/*.jsonl` 的 `message.usage.input_tokens` / `output_tokens` 非零（脚本见「复现命令」）。**TokenTracker 侧无需任何代码改动。**

> 补充判据修正（2026-12-05）：`qodercli.log` 的 `turn.finished` 只在 **error / refusal** 路径携带 `input_tokens=0 …` 字段，成功的 turn 不写这些字段，因此它不能作为通用判据，仅用于排查失败请求。P0 以 JSONL 为准。

**2026-12-05 实测结果：通过**（Qoder 0.6.2，sidecar pid 80219）：

- sidecar env 确认 `QODER_EXPOSE_TOKEN_USAGE=1`（`launchctl getenv` 也是 `1`）；
- `~/.qoder/projects/-Users-acfufu-Codehub-TokenTracker/3029fd7a-….jsonl` 出现非零行：

  ```json
  {"model":"auto","input_tokens":112248,"cache_read_input_tokens":111616,
   "output_tokens":1441,"billable":true,"context_usage_ratio":0.56124}
  ```

- `parseQoderNewIncremental()` 端到端：392 条消息 → `auto` 小时桶 `total_tokens=625109`（`input=21936 / cached=593920 / output=9253`）；历史桶仍为 0，符合"只对开启后的新 turn 生效"。

**待验风险**：

- macOS 从 Dock/Finder 启动不继承 shell env，必须用上面两种方式之一；
- ~~该变量是否在 app 主进程 → sidecar 的清洗名单内~~ —— 已静态确认并经 2026-12-05 实测穿透：本地清洗函数 `$We()` 只删除 `QODERCLI_PATH` / `QODER_WORKER_RUNTIME_PATH` / `QODER_AGENT_SDK_DEBUG`，白名单 `ZWe()` 仅用于远端 daemon，**不含** `QODER_EXPOSE_TOKEN_USAGE`；
- 这是**逐用户本地设置**，TokenTracker 不能替用户改 Qoder 的启动环境，只能在文档 / `status` 提示里引导 —— 因此 P4（估算）作为"用户未开启时"的降级路径仍有价值。

**长期保留（方案 A：用户级 LaunchAgent，2026-12-05 已启用）**

`launchctl setenv` 只对本次登录有效。要跨重启保留且不影响 Qoder 升级，用用户级 LaunchAgent 在每次登录时重放一次：

| 方案 | 机制 | 结论 |
|---|---|---|
| **A. 用户级 LaunchAgent（已启用）** | 登录时执行 `launchctl setenv` | ✅ 推荐：跨重启、Dock/Finder 启动均生效、不动 App 本体 |
| B. 包装启动器 | wrapper 里 export 后 exec Qoder | 可行，但必须始终从包装器启动，点 Dock 原图标会绕过 |
| C. `~/.zshrc` | shell export | ❌ 无效：Dock/Finder 与 `open -a` 不继承 shell env |
| D. 改 App 包内 `Info.plist` 的 `LSEnvironment` | 按 app 注入 | ❌ 破坏签名、更新即被覆盖、Gatekeeper 风险 |

已安装 `~/Library/LaunchAgents/com.acfufu.qoder.expose-token-usage.plist`：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.acfufu.qoder.expose-token-usage</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string><string>-c</string>
    <string>/bin/launchctl setenv QODER_EXPOSE_TOKEN_USAGE 1</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
</dict>
</plist>
```

验证（2026-12-05）：`launchctl bootstrap gui/501` 成功；手动 `unsetenv` 后 `launchctl kickstart -k`，`launchctl getenv` 立即恢复为 `1`，job `last exit code = 0`。

```bash
# 重新加载
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.acfufu.qoder.expose-token-usage.plist 2>/dev/null
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.acfufu.qoder.expose-token-usage.plist

# 立即验证（应输出 1）
launchctl unsetenv QODER_EXPOSE_TOKEN_USAGE
launchctl kickstart -k gui/$(id -u)/com.acfufu.qoder.expose-token-usage
launchctl getenv QODER_EXPOSE_TOKEN_USAGE

# 卸载
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.acfufu.qoder.expose-token-usage.plist
rm ~/Library/LaunchAgents/com.acfufu.qoder.expose-token-usage.plist
```

注意：若以后把 Qoder 加进登录项，需要保证"先注入再启动"；最稳的是让该 agent 在 `setenv` 后直接 `open -a Qoder`（当前未启用自动启动，无此问题）。

## 背景

Qoder Desktop 0.6.1（`com.qoder.app.stable`，2026-08+ 架构）在本地写出的 `usage` 对象里，四个 token 字段全部为 `0`，只有 `credits` 非零。TokenTracker 的 JSONL 分支因此只能记录会话数，token 列恒为 0。

这**不是解析漏读**：字段名与 `normalizeQoderNewTokens()` 的读取键完全对得上，是上游数值本身为零。

准入链路本身工作正常 —— `src/lib/rollout.js:7038` 起的三路准入判断（`base` / `isBillable` / `nominalCredits`）会让 `billable:false` 但 `credits>0` 的行以"零 token + 一次会话"的形式进入 bucket，这是 #549 之后修复"Qoder 整源消失"的预期行为。

## 实测证据

2026-12-02 在 macOS（Qoder Desktop 0.6.1，模型档位 `efficient`）实测。

### 数据位置

| 位置 | 状态 |
|---|---|
| `~/.qoder/projects/<slug>/<sessionId>.jsonl` | 存在，`resolveQoderProjectsDir()` 命中 |
| `~/Library/Application Support/Qoder/SharedClientCache/cache/db/local.db` | **不存在**（Electron profile 已迁到 bundle id 目录），legacy DB 分支不触发 |
| `~/Library/Application Support/com.qoder.app.stable/logs/<session>/main.log` | 存在，含 `[AccountUsage]` 摘要（单位 credits） |
| `~/.qoder/projects/<slug>/<sessionId>/state.json` | 存在但已加密（`p`/`t` 字段 + `~/.qoder/.keychain-salt`），898 字节 |

### usage 载荷形态

`type:"assistant"` 行的 `message.usage`：

```json
{"input_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0,
 "service_tier":"standard","speed":"standard","iterations":[],
 "server_tool_use":{"web_search_requests":0,"web_fetch_requests":0},
 "request_id":"0734a2d3-…","credits":0.2502875,"original_credits":0.2502875,
 "billable":false,"context_usage_ratio":0.139945}
```

两个指向"上游本来有真值"的结构特征：

- `message.id` 是 `chatcmpl-*`（Chat Completions 路由），与 `rollout.js:7293` 注释描述的 `prompt_tokens → input_tokens` 直通契约一致；
- usage 本身是 Anthropic 形状（`cache_creation.ephemeral_1h_input_tokens`、`server_tool_use.web_search_requests`、`service_tier`、`iterations`）。

即：链路两端都是 token 语义，本地落盘时被清零。

### 零值覆盖面

| 检查 | 结果 |
|---|---|
| `~/.qoder/projects/**/*.jsonl` 全部 usage 行（14 行） | 非零 token 行数 **0** |
| `~/.qoder/logs/sessions/**/segments/*.jsonl` 的 `turn.finished` / `fork.agent.completed` | 四字段全零 |
| `~/.qoder/logs/runs/<run>/qodercli.log`（3.2 MB）grep `prompt_tokens\|input_tokens\|…` | **零命中** |
| `com.qoder.app.stable/logs/<session>/` 全量 grep token 字段 | **零命中** |
| `credits` 合计 | 1.4585（14 行） |
| `context_usage_ratio` | 非零，单调上升 0.1399 → 0.4322 |

### 解析器实跑

对真实目录调用 `parseQoderNewIncremental()`（空 cursor）：

```
messagesProcessed: 12, eventsAggregated: 12, bucketsQueued: 1
{"source":"qoder","model":"efficient","total_tokens":0,"input_tokens":0,"output_tokens":0,
 "total_cost_usd":0,"conversation_count":12}
```

### 仓库内已有先例

"从内容估算 + 标注精度"是既有约定，不是破例：

- `estimateAntigravityTokens()`（`src/lib/rollout.js:24035`）：CJK 感知，`cjk + ceil(other/4)`；
- `usage_precision: "estimated"` 通道已贯通 bucket、cursor 与对账（`src/lib/rollout.js:22266`、`24089`、`24216`）。

`rollout.js:7048` 的 non-goal 只禁止 **credit → token / credit → USD** 的汇率换算，与本清单 P4 的内容估算不冲突。

## 方案清单

| 编号 | 方案 | 产出性质 | 成本 | 风险 | 依赖 |
|---|---|---|---|---|---|
| **P0** | **`QODER_EXPOSE_TOKEN_USAGE=1`（官方开关）** | **真值** | **极低** | **低** | 需重启 Qoder |
| P1 | SDK 调试日志（`QODER_AGENT_SDK_DEBUG`） | 可能直接拿到真值 | 极低 | 低 | 需重启 Qoder |
| P2 | `QODERCLI_PATH` 包装层拦截 | 真值 | 低 | 中 | 需重启 Qoder；**P0 成立则作废** |
| P3 | `/algo/api/v2/model/list` 权威常数 | 真值（窗口 / 费率 / 真实模型名） | 低 | 低 | 需 `QODER_COOKIE` |
| P4 | 转录本地 tokenize 估算 | 估算（标注 estimated） | 中 | 低 | 无；降级为 P0 未开启时的兜底 |
| P5 | `context_usage_ratio` 定标 | 给 P4 校准 | 低 | 低 | P3 + P4 |
| P6 | 推理 SSE 抓包 | 真值 | 高 | 高 | **P0 成立则作废** |

> P2 / P6 的存在理由原本都是"证明真值是否存在于本地进程内"。静态分析已在源码层面确认这一点（见「关键发现」），所以一旦 P0 实测通过，两者立即作废。

### P1 · 打开 SDK 调试日志（已静态判定为弱方案）

asar 静态证据确认该变量真实存在：

```js
var Oa="QODER_AGENT_SDK_DEBUG";
function qa(t){return t.debugFile?!0:t.debug===!0||ja(process.env[Oa])}
function Uu(t){if(t.debug!==!0)return Eu(on(),"logs",`sdk-daemon-${process.pid}-${Date.now()}.log`)}
```

**两个不利证据**：

1. debug 文件日志**默认就在写**，无需开关 —— 本机已存在 `~/.qoder/logs/sdk-daemon-5113-1796151005624.log`。但其内容只有生命周期行（`initialize` / `open_session` / `close_session` / `shutdown`），**不含 per-turn usage**：

   ```text
   [DaemonLaunch] mode=worker command=/Applications/Qoder.app/Contents/MacOS/Qoder
     args=["…/qoder-worker-runtime.obf.mjs","--sdk"]
   [DaemonSession] sessionId=48227ee6-… session opened cwd=… workerArgs=43
   ```

2. `Uu()` 的语义是 `debug !== true` 才返回文件路径 —— 显式设 `QODER_AGENT_SDK_DEBUG` 反而可能把输出从文件改道到 stderr，而 sidecar 的 stderr 未必被收集。

**结论**：P1 预期收益低于 P0，仅在 P0 失败且需要观察 sidecar 内部行为时再试。同一 bundle 的 env 清洗函数还会删除 `QODER_AGENT_SDK_DEBUG`，继承性同样待验。

**阻塞项**：需要重启 Qoder。Electron `SingletonLock` 在位，同 profile 无法并存第二实例；**重启会终止当前 agent 会话**。

### P2 · `QODERCLI_PATH` 包装层拦截

**做法**：把 `QODERCLI_PATH` 指向一个透传 wrapper，记录 sidecar 的原始 stdout / JSON，再由 TokenTracker 解析。

asar 静态证据，环境变量优先级最高，且会强制 `transport:"process"`：

```js
function ke(){if(process.env.QODERCLI_PATH)return process.env.QODERCLI_PATH; …}
```

App 自己也用同一变量注入 worker runtime：`QODERCLI_PATH: t+"/bin/qoder-worker-runtime"`。

**判据**：wrapper 捕获的 sidecar 输出里出现非零 token 字段。若有，则 P4/P5 全部作废（可直接读真值）；若无（sidecar 也只见零），说明清零发生在服务端，退回 P3 + P4。

**风险**：替换可执行文件路径属于侵入式改动；wrapper 必须严格透传 argv 与 stdio，否则破坏会话功能。与 P1 同样需要重启 Qoder。

### P3 · 拉取 `/algo/api/v2/model/list`

**动机**：当前 bucket 记的是档位别名 `efficient`，`isQoderGenericAutoModel()`（`rollout.js:7139`）只特判 `"auto"`，因此 per-model 统计粒度受限；且 `runtime-config.contextWindow` 为 `null`，P5 缺的正是这个窗口值。

端点来自 sidecar 运行日志，仓库尚未使用：

```text
/algo/api/v2/model/list
/algo/api/v2/service/pro/sse/agent_chat_generation
/sash/api/v2/me/usage
/sash/api/v1/ai-conversations/credits-heatmap
/sash/api/v1/ai-conversations/credits-summary
/sash/api/v1/me/usages/big_model_credits/histories
```

**做法**：复用 `src/lib/qoder-limits.js` 已有的 COSY 签名与凭证链路 —— `buildQoderActivityHeaders()`（`qoder-limits.js:462`）、`fetchQoderActivity()`（`527`）、`fetchQoderUsage()`（`555`）。`/algo/**` 与 activity 端点同源（`openapi.qoder.sh`），签名可直接套用。

**判据**：响应含 `contextWindow`（或等价的 `max_input_tokens` / 窗口档位）以及 `efficient` 背后的真实模型标识；若同时带 credit 费率，则 P5 的定标基础成立。

**注意**：这是**带凭据的外部请求**。本机凭证通道已在步骤 0 判定为不可用（见「评估进展」），P3 需走 `QODER_COOKIE`（`qoder-limits.js:947` 已支持，但尚未写进 `.env.example`）。`/algo/**` 与 activity 端点同源（`openapi.qoder.sh`），签名可直接套用。

`credits-heatmap` / `credits-summary` / `big_model_credits/histories` 从命名看仍是 credit 维度，但同签名机制，值得顺带探一次返回字段。

### P4 · 转录本地 tokenize 估算（保底方案）

**动机**：JSONL 里正文是全的 —— `thinking` / `text` / `tool_use.input` / `tool_result.content` 逐块可见，因此可以本地重算。

**做法**：在 `parseQoderNewIncremental()` 的行循环里累计内容并估算，写 `usage_precision: "estimated"`。

- **output 侧精度接近真值**：assistant 正文完整可见，误差主要来自每轮的 framing；
- **input 侧需要常数修正**：system prompt 与 tool schema 不在转录里，表现为"每轮固定开销 + 累积正文"，可回归出截距。

**改动范围**：约几十行，集中在 `rollout.js:7335` 起的行循环；bucket 结构不变（已有 `usage_precision` 字段）。

**判据**：与 P5 的 ratio 序列同向、且 bucket 增量能被 `credits` 增量在合理汇率范围内解释。

**硬约束**：估算值不得进入 `total_cost_usd`，不得混入 reported 精度的 leaderboard 聚合 —— 沿用 `rollout.js:24216` 已有的 reported / estimated 分离逻辑。

### P5 · 用 `context_usage_ratio` 给 P4 定标

`context_usage_ratio` 非零且单调上升，是 prompt 体积的线性代理；但它覆盖不到 output，单独使用给不出精确值。

**实测回归**（2026-12-02，23 个数据点，跳过首轮 system prompt 未入累加器的行）：

```
R² = 0.8024
隐含尺度 ≈ 318,566 tokens / unit-ratio
```

即：字符估算与 ratio 同向性成立，但单点误差过大，不足以独立产出 token；而 `318k` 落在"200k–256k 窗口 + 每轮固定开销"的区间，说明**窗口值一确定（P3），定标就可用**。

> **2026-12-05 更新（P0 开启后）**：真值已可直接验证 —— `input_tokens / context_usage_ratio` 在 6 条非零行上均精确等于 **200,000**（`auto` 路由）。窗口常数由此直接得到，P5 不再依赖 P3 的 `contextWindow`；旧的 318k / R² 回归仅作为 0.6.1 时点记录。

**做法**：用 `contextWindow`（`auto` 路由已确认 200,000；其他模型待 P3）反解 `prompt_tokens = ratio × window`，并与 P4 的估算逐行对比，回归出每轮固定开销，反过来给 P4 标定系数。

**判据**：`ratio × window` 与 P4 估算的残差稳定（变异系数低）→ 说明系数可信，P4 可以正式产出。

### P6 · 抓推理 SSE（最后手段）

推理走 `/algo/api/v2/service/pro/sse/agent_chat_generation`。COSY 的 `aes-128-cbc`（`qoder-limits.js:487`）目前只观察到用于 activity **请求体**，SSE 响应是否明文未验证。

**不推荐先做**：需要改 app 启动参数与证书信任、可能违反服务条款、随版本立即失效。仅在 P1–P3 全部失败且用户明确要求时考虑。

## 评估顺序

| 步 | 动作 | 是否需要重启 Qoder | 是否发起外部请求 | 状态 |
|---|---|---|---|---|
| 0 | P3 静态准备：确认本机是否还有 `SharedClientCache/.info.json` 凭证通道 | 否 | 否 | ✅ 已完成 |
| 0b | 静态分析 worker runtime，定位清零点 | 否 | 否 | ✅ 已完成 → 产出 P0 |
| 1 | **P0：带 `QODER_EXPOSE_TOKEN_USAGE=1` 启动并跑一轮，检查 JSONL 是否非零** | **是** | 否 | ✅ 已完成（2026-12-05，JSONL 非零） |
| 2 | P1 带 `QODER_AGENT_SDK_DEBUG=1` 启动（P0 失败时再试） | **是** | 否 | 降级（仅排查失败请求） |
| 3 | P3 调 `model/list`，确认窗口与真实模型名（服务 per-model 粒度） | 否 | **是** | 可选（窗口已由 ratio 反解为 200k） |
| 4 | P4 落地估算 + `usage_precision:"estimated"`（作为 P0 未开启时的兜底） | 否 | 否 | 兜底（用户未开启开关时） |
| 5 | P5 用 P3 的窗口定标，残差校验 | 否 | 否 | 兜底（窗口常数已确认） |
| 6 | P2 / P6 | 是 | 否 | **作废（P0 成立）** |

步骤 1、2 会终止当前 agent 会话（Electron 单实例 `SingletonLock`），需在会话外执行或由用户手动完成。

## 评估进展

### 步骤 0 · P3 凭证通道判定 —— 已完成（2026-12-02，纯本地检查）

结论：**本机已无本地凭据通道，P3 必须走 `QODER_COOKIE`。**

| 检查项 | 结果 |
|---|---|
| `SharedClientCache/.info.json`（三处候选目录） | 不存在 |
| `SharedClientCache` 目录本身 | 不存在 |
| `~/.qoder/ipc/` | 空目录 |
| `~/.qoder/.auth/` | 仅 `machine_id`、`dynamic-texts.json`、`dynamic-error-codes.json`，无 token 类文件 |

影响：`qoderRpcRequest()`（`qoder-limits.js:179`）在 0.6.1 上必然 reject（"Qoder local service is not running."）。limits 侧目前靠 `main.log` 的 `[AccountUsage]` 摘要兜底工作正常，但那条链路只给 credit。

因此 P3 的前置条件是用户手工提供 `QODER_COOKIE`（浏览器登录 qoder.com 后取）。代码已支持该 env（`qoder-limits.js:947`），缺口是 `.env.example` 未列出。

### 步骤 0b · worker runtime 静态分析 —— 已完成（2026-12-02，纯本地只读）

命中清零点 `lj()` 与开关 `QODER_EXPOSE_TOKEN_USAGE`，产出 P0，并使 P2 / P6 的必要性大幅下降（详见「关键发现」）。同时推翻了对 P1 的原预期：debug 文件日志默认已在写，且不含 per-turn usage。

### 步骤 1 · P0 —— ✅ 已完成（2026-12-05）

执行方式：`launchctl setenv QODER_EXPOSE_TOKEN_USAGE 1` + 完全退出并重启 Qoder（`launchctl getenv` 与 sidecar env 均为 `1`）。结果：

| 检查 | 结果 |
|---|---|
| sidecar env（pid 80219） | `QODER_EXPOSE_TOKEN_USAGE=1`、`QODER_CLIENT_VERSION=0.6.2` |
| JSONL 非零 | 会话 `3029fd7a` 出现多条非零：`input 112248–124017 / output 1441–3034 / cache_read 111616–118784`，`billable:true` |
| `context_usage_ratio` | 6 条非零行上 `input_tokens / ratio` 精确等于 **200,000** |
| TokenTracker 解析 | `parseQoderNewIncremental()` 392 条消息 → `auto` 桶 `total_tokens` 非零；**无需改代码** |
| 持久化 | 用户级 LaunchAgent `com.acfufu.qoder.expose-token-usage` 已加载；`unsetenv` + `kickstart` 验证可重放（exit 0） |

结论：P0 成立，P2 / P6 作废；P4 / P5 仅在用户未开启开关时作为兜底。

### 步骤 2 及以后 —— 未开始

P1 优先级降为"排查失败请求"用。P3 的 `contextWindow` 已可由 `ratio` 反解为 200k（`auto` 路由），不再阻塞 P5；仍需 `QODER_COOKIE` 才能拿 per-model 真实模型名与费率。

## 已排除

| 路径 | 排除原因 |
|---|---|
| legacy `SharedClientCache/cache/db/local.db` | 本机该目录不存在；即便存在也是同一份零值语义 |
| `sessions/<id>/state.json` | 已加密（`p`/`t` + `.keychain-salt`），体积 898 字节，不像含 usage |
| `/sash/api/v2/me/usage` | 只回 `unit:"credits"`（本机实测 `total:20000 / used:0`） |
| `main.log` `[AccountUsage]` 摘要 | 同上，账号级 credit，非 per-request token |
| credit → token 换算 | `rollout.js:7048` 明确 non-goal：无官方汇率，禁止凭空数字进 totals / 趋势 / 成就 / leaderboard |

## 2026-12-05 追加：模型别名 → 真实名映射（已解决）与旧会话回捞评估

### Q2 · 别名映射 —— 本地即可解决

落盘 `message.model` / `businessModelKey` 用的是服务端内部别名（实测语料出现 `auto` / `efficient` / `smodel` / `gfmodel` / `mmodel_latest` / `<synthetic>`；config-service 日志另有 `lmodel` / `qmodel_latest` / `qfmodel` / `qmodel_38max`）。app.asar 与 worker runtime 对这些别名 **0 命中** —— 映射表不在客户端二进制里，由服务端下发。

**证据源 1（权威）：`~/.qoder/.auth/dynamic-texts.json`**，服务端下发的 UI 文案缓存（文件随登录刷新），`locales.en["modelSelector.item.<alias>"]` 就是完整映射：

| 别名 | 显示名 | 别名 | 显示名 |
|---|---|---|---|
| `smodel` | **Sonus** | `qmodel` / `qmodel_latest` | Qwen3.7-Plus / Qwen4-Max |
| `gfmodel` | GLM-5.3-Flash | `qmodel_38max` / `qfmodel` | Qwen3.8-Max / Qwen3.8-Flash |
| `mmodel` / `mmodel_latest` | MiniMax-M3.1-Flash / **MiniMax-M4** | `qmodel_preview` / `qmodel_latest_preview` | Qwen3.8-Max-Preview / Qwen4-Max-Preview |
| `gmodel` / `gmodel_latest` / `gm51model` | GLM-5.3 / GLM-5.4 / GLM-5.2 | `q35model` / `q35model_preview` | Qwen3.5-Plus / Qwen3.7-Max-DogFooding |
| `dmodel` / `dfmodel` | DeepSeek-V4-Pro / DeepSeek-Flash | `cmodel` / `hmodel` / `jmodel` | Cantus / HungerG / Step-5 |
| `kmodel` / `kmodel_latest` | Kimi-K2.8-Preview / Kimi-K3.1-Pro | `efficient` / `auto` / `ultimate` / `fast` / `lite` / `performance` | 档位，非具体模型 |

两点限制：

- `smodel` = "Sonus" 本身仍是 Qoder 产品代号，不等于厂商原始 id；要厂商 id / 窗口 / 费率仍需 P3（`/algo/api/v2/model/list` + `QODER_COOKIE`）。
- `auto` / `efficient` 是路由档位，服务端每请求实际选的模型不在转录里。#1092 的 runtime-config 继承已把 auto 归到所选档位；再往下只能靠 P3。

**证据源 2（交叉验证）：hook 日志**。`~/.qoder/logs/runs/<run>/qodercli.log` 的 `hook.started hook_name="SessionStart"` 行，`hook_input.model` 携带运行时解析后的显示名（实测出现 `"GLM-5.3-Flash"` / `"Sonus"` / `"MiniMax-M4"` / `"Auto"` / `"Efficient"`），与会话 JSONL 别名逐一对应（gfmodel↔GLM-5.3-Flash、smodel↔Sonus、mmodel_latest↔MiniMax-M4）。会话中途切换模型会再次触发 SessionStart hook（78a60ac8 同一会话先后记到 Efficient、Sonus）。注意：该来源依赖装了带 SessionStart hook 的插件（qoder-context 为内置捆绑插件），不适合作为唯一依赖；dynamic-texts.json 才是映射权威。

### Q1 · 旧会话回捞 —— 精确值不可恢复；input 侧可高精度重建

精确 token 值在写转录前即被清零（见「关键发现」），本地无第二份拷贝，**精确恢复不可能**。但旧行保留了两个代理：

1. **`context_usage_ratio` → input 侧（精度极高）**：P0 开启后的全部 39 条非零行（auto 25 + gfmodel 14）上 `input_tokens / context_usage_ratio` 精确等于 **200,000**，即 `ratio = 该请求 input_tokens / 200000`。旧行 input 可重建为 `round(ratio × 200000)`。
   - 窗口是 **per-alias 常数**：`auto` / `gfmodel` 已确证 200k；其余别名未确证（config-service 显示 `qfmodel` / `qmodel_38max` 的 compact 阈值为 600k，别名间窗口不同，不能一刀切 200k）。安全做法：只对已确证别名回捞；未确证别名等未来 P0 会话出现该别名的真值后标定窗口，再回捞。
   - cache 细分（cached / cache_creation）无法从 ratio 恢复，回捞行只能给 input 总量。
2. **output 侧**：只能走 P4 内容估算（转录完整），或保持 0。
3. `credits` 也在，但 credit→token 是 non-goal，不用于回捞。

**落地成本极低，且不需要动 cursor**：`parseQoderNewIncremental()` 是快照差分设计（`rollout.js:7510` 起）——stored totals 与当前重算 totals 不同时自动"减旧 + 加新"。只要行循环里对"零值 + ratio>0"的行改产估算 totals 并标 `usage_precision:"estimated"`，**下一次同步会自动重记账历史桶**，无双计风险；`usage_precision` 通道已端到端贯通（#22266/#24089/#24216 既有约定）。

### Q1 落地实现（2026-12-05，已完成并实测）

`parseQoderNewIncremental()`（`src/lib/rollout.js`）行循环内新增估算分支：

- `QODER_RATIO_PROMPT_DENOMINATORS`：per-alias 比值分母表，当前 `{auto: 200000, gfmodel: 200000}`；未列入的别名保持零值（绝不跨别名猜 200000）。新别名用 P0 会话真值标定后加表即可回捞该别名的全部历史。
- `estimateQoderTokensFromRatio(usage, model)`：`round(ratio × 分母)` 重建 prompt 侧；output / cache 细分保持 0（ratio 无此信号）。totals 与真实行走完全相同的字段结构（`input_tokens` / `cached_input_tokens` / … / `billable_total_tokens`），标 `usage_precision:"estimated"`。
- 快照差分自动重记账：旧行已存在 cursor 里（全零 totals），重算 totals 变化即触发"减旧加新"——**无需重置 cursor，无双计**。实测重放 463 条消息后第二次同步 `eventsAggregated: 0`。
- 混合桶精度：P0 前后同桶（同会话跨开关）时 last-writer-wins 会把真实行也标成 estimated，新增 `mergeQoderBucketPrecision()` 折叠为 `"mixed"`（与 session-analytics 同规）。实测：`auto` 17:00 桶（纯估算）→ `estimated`，17:30 桶（真实+估算）→ `mixed`。

端到端（2026-12-05，真实语料空 cursor 重放）：`auto` 历史桶恢复非零（749k / 5.47M 两桶），`efficient` 桶诚实保持 0（分母未标定），P0 真实行不变；测试 `test/qoder-new-parser.test.js` 新增回捞用例（含 ratio 变化后的 subtract-on-change 不变式）。

#### 修正：mixed 折叠在 cursor 差分路径下失效 → 已修复并加自愈（2026-12-05 追加）

上面的"混合桶精度"首版实现有一处真实数据暴露的缺陷：真实行携带 `usage_precision: undefined`，而 `totalsKey` 只含数值字段——数值不变的真实行在差分循环里命中 unchanged 分支，**永远不会重新 merge 精度**。结果首版 merge 把"undefined"当成"real 已贡献"，17:30 桶（真实+估算混合）被错标为 `estimated`（纯 last-writer-wins），E2E 测试（空 cursor）因处理顺序与真实 cursor 路径不同而未能发现。

三部分修复（`src/lib/rollout.js`）+ 回归测试（"self-heals an estimated label on buckets that also hold real rows"）：

1. **merge 语义**：`mergeQoderBucketPrecision(bucket, precision, addedTokens)` —— undefined 分支只在"桶里已有 tokens 且 incoming 是估算"时折叠为 mixed；真实行（undefined + addedTokens>0）加入 `estimated` 桶也翻转为 mixed。`addedTokens` 是 incoming 行自身 tokens，不是桶总量。
2. **调用顺序**：全部 4 个 add 调用点改为 **merge BEFORE addTotals**（"无存储精度"分支读取的是桶的当前 tokens 来判断其真实性）。
3. **unchanged 分支自愈**：数值不变的行改为 peek 既有桶（绝不 `getHourlyBucket` 创建——桶缺失说明该小时已被修复掉，不能重新发布全零行）重新 merge 精度，仅标签实际变动时才 touch 重新入队。

生产账本实测：17:30 auto 桶恢复为 `mixed`（input 1.92M / output 33k 真实 + 估算），自愈同步 `eventsAggregated: 0`（无重记账，仅标签修复+重新入队），再次同步 `bucketsQueued: 0`（稳定）。

#### ⚠️ 陈旧解析器的回退乒乓（未重建 app 前回捞数据会被反复撤销）

所有 syncing 副本共享同一 cursor 存储（`~/.tokentracker/tracker` cursor-store-v2），但**只有带估算分支的新解析器会维持估算桶**。两类陈旧副本会做"减估算 + 加真值"的 revert：

- **已安装的 TokenTracker.app**（/Applications，Electron shell + EmbeddedServer `tracker.js serve`）——其构建日期若早于本次改动，后台同步即 revert。
- **dashboard dev server 的本地同步**（`dashboard/vite.config.js` `runLocalSyncCommand` spawn `npx tokentracker-cli sync` = npm 发布版 1.5.35，同样无估算分支）。

症状：queue.jsonl 里估算桶交替出现 revert 行（总数缩回纯真值）与 restore 行（repo `node bin/tracker.js sync --wait-for-lock` 恢复）。**根治 = 用当前代码重建/重装 app**；重建前可用 repo sync 恢复，但每次陈旧副本后台同步都会再次撤销。临时规避：dev server 同步也可指到 repo CLI（或暂时关闭陈旧 app 的后台同步）。

### 方案升级：回填原始转录（2026-12-05 第二轮，已落地并实测）

parse 时估算只进 TT 账本——其他读 `~/.qoder` 的工具（如 [magpie](https://github.com/yetone/magpie)）看到的仍是 0。经用户确认，升级为**直接回填原始转录**：估算值写进 jsonl 行本身，任何读方零适配可见。

- **magpie 源码验证**（`internal/sessions/cc_usage.go` / `calls.go`）：magpie 把 Qoder 会话按 Claude Code 形态读，usage 只认 `input_tokens` / `output_tokens` / `cache_read_input_tokens` / `cache_creation_input_tokens` / `cache_creation` 五个键，**未知键原样跳过**（对 marker / model_display 无害）；token 非零即直接采用；零值行走 credits 回退。缓存按 size+mtime 失效、全量重析——改写文件后自动生效（重启 magpie 或等它的刷新周期）。
- **`scripts/backfill-qoder-usage.cjs`**：默认 dry-run，`--apply` 落盘。逐行条件与解析器 admission 完全一致（四个 token 字段全零 + ratio>0 + 别名已标定 + billable/credits 门）；写 `usage.input_tokens = round(ratio × 分母)`（与估算器同公式同舍入，保证 TT 重算 totals 不变）、行内 `usage.usage_source = "ratio-estimate"`（provenance + 幂等）、行级 `model_display`（来自映射表）。未触碰行原样字节拷贝，仅改写行重新序列化；逐文件备份到 `~/.tokentracker/backups/qoder-usage-backfill-*`；tmp+rename 原子写；`--min-age-minutes`（默认 10）跳过可能正被 Qoder 追加的活跃文件。
- **解析器配套**（`rollout.js`）：导出 `QODER_BACKFILL_USAGE_SOURCE` / `QODER_RATIO_PROMPT_DENOMINATORS`；行循环识别 marker → totals 仍标 `estimated`（防自愈 merge 把回填行当真值折叠进 mixed）。回归测试："a raw-backfilled row (input_tokens + usage_source marker) counts as estimated, not real"——含全估算桶不被翻成 mixed、二次同步零事件两条不变式。
- **映射共享化**：`sync-qoder-model-names.cjs` 现同时产出 `~/.tokentracker/model-names.json`（alias→display + 时间戳），仓库外工具读这一份即可；magpie 有自己的 catalog/用户改名体系（`provider.ShownNames`），不想适配的用户也可在其 Providers 页手动命名。
- **实测**（2026-12-05）：dry-run 18 文件 32 行（全 `auto`，2,612,703 input tokens，唯一匹配文件静置 9h+ 无并发风险）→ apply 全部落盘，抽样 `round(0.138755×200000)=27751` 精确、credits 未动；随后 `sync --wait-for-lock` **零抖动**（qoder auto 账本最后一行仍是稳定态 5,476,289 mixed，无新增行）。
- **附带收益**：陈旧解析器乒乓自动终结——revert 的根源是"估算只在解析时合成、文件里是 0"；值进了文件后，旧 app / npx 1.5.35 重算即得同样数字，所有副本自然收敛，无需等 app 重建。
- **不写 `model` 字段**：真实 id 未知（只有展示名）、TT bucket key 以 model 命名、Qoder 自身消费不可控——映射一律走共享 JSON / 行内新增 `model_display`，绝不改写。
- **残余代价**：不认识 marker 的读方会把估算 input 当真值（这是方案的本质取舍）；output 侧仍 0；未标定别名等标定后重跑工具增量补。
- **efficient 标定并回捞**（2026-12-05 第二批）：efficient 首批 17 条 P0 真实行分母全部 = 200000 → 加入 `QODER_RATIO_PROMPT_DENOMINATORS` 后重跑工具，215 条零值行回捞 20,124,068 tokens；TT 账本 5 个历史桶全部 `estimated`（12-04 17:00 桶 12.07M），与 magpie 一致。
- **零值行是持续产生的，工具是维护型而非一次性**：Qoder 桌面端的辅助 worker（标题/摘要等后台调用）不带 `QODER_EXPOSE_TOKEN_USAGE`，会持续写零值行（本会话转录实测持续出现 gfmodel 零值行）。活跃文件由 `--min-age-minutes` 保护跳过——**会话安静后重跑 `node scripts/backfill-qoder-usage.cjs --apply` 即增量补齐**（marker 幂等）。
- **smodel（129 行）/ mmodel_latest（12 行）无标定来源**：转录里没有任何这两个别名的 P0 真实行，分母无从确认，诚实保持 0（TT 与 magpie 一致地显示 0）。用这两个模型跑出第一批真实行后即可标定+回捞。
- **gfmodel 窗口时代**：其真实行分母在 12-04 19:04 前为 200000，12-05 03:03 起出现 400000（窗口升级）。已实现**分时代分母**（`QODER_RATIO_DENOMINATOR_SEGMENTS` + `qoderRatioDenominator(model, timestampMs)`）：03:00Z 前行按 200000、之后按 400000，解析器估算与回填工具共用同一 helper，TT 快照差分自动重记账；回归测试覆盖两代。
- **smodel 标定并回捞**（2026-12-05 第三批）：重启 Qoder 后首条真实行 `24538 / 0.12269 = 200000` 精确命中（单行标定，随真实行累积需复核）→ 130 条零值行回捞 10,604,612 tokens；账本 2 个 `estimated` 桶 + 1 个 `mixed` 桶（真实行与估算同桶正确折叠）。此前"重发仍为 0"的原因：重发发生在 Qoder 重启**之前**——见下条。
- **辅助 worker 零值行的开关 = `launchctl setenv QODER_EXPOSE_TOKEN_USAGE 1` + 重启 Qoder**：agent-sdk worker 由 app 主进程 spawn、继承其环境；launchctl 全局设置后（重）启动的 app 整棵进程树（主进程 10245 / worker 10404 实测）都带 flag，主会话与后台辅助调用的行都携带真实 tokens。重启前写的行仍是零值，回填工具补历史、解析时估算补 TT。
- **mmodel_latest = MiniMax-M4**（dynamic-texts `modelSelector.item.mmodel_latest`；宣称 1M context 但 ratio 分母实测仍 200000——`27367 / 0.136835`，2026-12-05T04:05Z 单行标定，绝不沿用宣传值）；mmodel = MiniMax-M3.1-Flash，单行标定 200000（2026-12-05T04:13Z `27263 / 0.136315`，无历史零值行，仅装备未来估算），真实行 27,275 已入账。12 条零值行已回捞 694,364 tokens（16:30 桶 `estimated`）+ 真实行 27,501，账本合计 721,865。

### Q2 落地实现（映射自动化）

- `scripts/sync-qoder-model-names.cjs`：从 `~/.qoder/.auth/dynamic-texts.json`（可传参指定别的安装）提取 `locales.en["modelSelector.item.*"]`（排除 description 类长文案），生成 `dashboard/src/lib/qoder-model-names.generated.ts`。新别名 / 改名重跑一次即刷新，脚本会打印增删改清单。
- `dashboard/src/lib/qoder-model-names.ts`：`qoderModelDisplayName()`，查表大小写不敏感，未知键原样放行（新别名未同步时自动降级为原始 id）。
- 接入点（展示层，bucket 键不动）：`dashboard/src/lib/model-breakdown.ts` 的 `resolveModelName()`（覆盖 fleet / top models / all-models 排行，本地与云模式都生效）与 SessionsPage 的 `ThreadModelUsage` 模型筛选按钮标签（筛选键保持原始 id）。

## 复现命令

```bash
# 会话目录与 usage 形态
node -e 'const fs=require("fs"),p=require("path");
const d=p.join(require("os").homedir(),".qoder/projects");
for(const s of fs.readdirSync(d)) for(const e of fs.readdirSync(p.join(d,s)))
  if(e.endsWith(".jsonl")) for(const l of fs.readFileSync(p.join(d,s,e),"utf8").split("\n").filter(Boolean)){
    let r;try{r=JSON.parse(l)}catch(x){continue}
    if(r?.message?.usage) console.log(JSON.stringify(r.message.usage));
  }'

# 解析器实跑（空 cursor）
node -e '(async()=>{const os=require("os"),path=require("path"),fs=require("fs");
const m=require("./src/lib/rollout.js");
const dir=m.resolveQoderProjectsDir({home:os.homedir(),env:process.env,platform:process.platform});
const files=await m.listQoderNewSessionFiles(dir);
const cursors={},tmp=fs.mkdtempSync(path.join(os.tmpdir(),"qt-"));
console.log(await m.parseQoderNewIncremental({sessionFiles:files,cursors,
  queuePath:path.join(tmp,"q.jsonl"),projectQueuePath:path.join(tmp,"p.jsonl"),
  sourceKey:"qoder",cursorKey:"qoderNew"}));})();'

# 全量零值确认
grep -rilE "input_tokens|prompt_tokens" ~/.qoder/logs/ | head

# P0 验证（开启开关跑一轮后执行，期望出现非零）
node -e 'const fs=require("fs"),p=require("path");
const d=p.join(require("os").homedir(),".qoder/projects");let nz=0,tot=0;
for(const s of fs.readdirSync(d))for(const e of fs.readdirSync(p.join(d,s))){
 if(!e.endsWith(".jsonl"))continue;
 for(const l of fs.readFileSync(p.join(d,s,e),"utf8").split("\n").filter(Boolean)){
  let r;try{r=JSON.parse(l)}catch(x){continue}
  const u=r?.message?.usage; if(!u||!("input_tokens"in u))continue; tot++;
  if(u.input_tokens>0||u.output_tokens>0){nz++; if(nz<=3)console.log(JSON.stringify(u).slice(0,240));}
 }}
console.log("usage rows:",tot,"non-zero:",nz);'

# 确认开关是否已进入 sidecar 进程 env（空 = 未开启；QODER_EXPOSE_TOKEN_USAGE=1 = 已开启）
ps eww -p "$(pgrep -f qoder-worker-runtime | head -1)" | tr " " "\n" | grep EXPOSE_TOKEN

# asar 静态证据
strings /Applications/Qoder.app/Contents/Resources/app.asar \
  | grep -oE ".{80}(QODER_AGENT_SDK_DEBUG|QODERCLI_PATH).{120}" | head

# 清零点定位（worker runtime，35 MB）
node -e 'const fs=require("fs");
const W="/Applications/Qoder.app/Contents/Resources/app.asar.unpacked/node_modules/@qoder-ai/qoder-agent-sdk/dist/_worker/qoder-worker-runtime.obf.mjs";
const s=fs.readFileSync(W,"utf8");
const i=s.indexOf(`"total_tokens","prompt_tokens","completion_tokens"]`);
console.log(s.slice(i-900,i+120));          // lj() 清零函数 + _Z() 门
console.log(s.match(/Vu="[^"]+"/)[0]);       // env 前缀 → QODER_
console.log(s.match(/[A-Za-z0-9_$]+=Do\("EXPOSE_TOKEN_USAGE"\)/)[0]);'
```

```bash
# 别名 → 显示名映射（dynamic-texts.json，服务端下发缓存）
node -e 'const j=require(require("os").homedir()+"/.qoder/.auth/dynamic-texts.json");
for(const[k,v]of Object.entries(j.locales.en))if(k.startsWith("modelSelector.item."))console.log(k.slice(20),"=",v);'

# hook 交叉验证：run 日志里 SessionStart hook_input 的显示名 + 会话 id
grep -h 'hook_name="SessionStart' ~/.qoder/logs/runs/*/qodercli.log \
  | grep -oE '"session_id":"[^"]*"|"model":"[^"]*"' | paste - - | sort -u

# 窗口常数标定（P0 开启后的非零行）：input_tokens / context_usage_ratio 应为常数
node -e 'const fs=require("fs"),p=require("path"),os=require("os");
const d=p.join(os.homedir(),".qoder/projects");const by={};
for(const s of fs.readdirSync(d)){const sp=p.join(d,s);if(!fs.statSync(sp).isDirectory())continue;
for(const e of fs.readdirSync(sp)){if(!e.endsWith(".jsonl"))continue;
for(const l of fs.readFileSync(p.join(sp,e),"utf8").split("\n").filter(Boolean)){
let r;try{r=JSON.parse(l)}catch(x){continue}const u=r?.message?.usage;if(!u)continue;
const m=r.model||r.message?.model;
if(u.input_tokens>0&&u.context_usage_ratio>0)(by[m]=by[m]||[]).add(Math.round(u.input_tokens/u.context_usage_ratio));
}}}
for(const[m,ws]of Object.entries(by))console.log(m,[...ws].join(","));'
