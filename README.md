# magpie-pirten-continuation

针对 Magpie 自定义供应商 `pirten`（Responses API）的网关中间件、本地回环中继与监控页，改编自 `dsh-passthrough-compact@0.3.0` 的原文折叠与伪会话中继设计（MIT）。

> **实测结论（重要）：`pirten` 的 100 轮（及 100 次调用）限制尝试过多种方案，目前无法绕过。**
> - 无损原文折叠、完整会话/线程/窗口/元数据标识轮换、`400` 换 `alias` 重试，以及 `archive` / `wrapup` 两阶段本地归档交接均已在真实流量中实测：
>   - 仅轮换会话标识仍会被上游拦截并返回 `400 当前会话已达 100 轮上限`（上游还会结合历史内容关联会话）。
>   - 强行裁切历史开新会话会触发 `400 历史上下文引用无效`（`invalid_vault_reference`），并且会把新段拆成 `用户 1 轮` 或 `< 15` 轮助手回复导致上游审核判为 `不予采用`；`wrapup` 提示词还可能使无人接管的会话停在第 83 轮。
> - **当前推荐仅保留真正有效且无副作用的能力**：**出站脱敏过滤**（`redactSecrets` / `redactTerms` / `redactPatterns`）与**内联媒体转本地缓存路径**（`visionMode: "cache"`），将 `foldEnabled: false`、`rotateEvery: 0`、`stripContinuationFields: false`、`handoffMode: "off"`、`retryOn100: false`、`retryOn250k: false` 保持关闭。
> - 跨 100 轮请由调用方在 **80～90 轮前**主动收尾并新开会话（保证每段至少 2 轮真实用户提问与 15 轮助手回复）。相关折叠与中继轮换代码暂作为兼容/实验选项保留，默认关闭。

## 背景与根因

根据本机 `~/.config/magpie/usage.jsonl` 与脱敏诊断记录中的真实报错，`pirten` 存在以下限制：

1. **会话累计调用 100 次 / 100 轮上限（无法绕过）**
   - 报错：`Pirten: 本会话累计调用已达 100 次上限` / `当前会话已达 100 轮上限`（HTTP 400）。
   - 单靠中间件折叠请求历史轮数无法重置计数；即使同步轮换 `session_id` / `x-session-id` / `thread-id` / `x-client-request-id` / `x-codex-window-id` / `x-codex-turn-metadata` / `client_metadata` / `metadata` / `prompt_cache_key` 并通过 `handoff` 裁切历史，仍会命中 100 轮上限或触发 `400 历史上下文引用无效`（`invalid_vault_reference`），同时破坏单会话 `≥ 2` 轮用户提问与 `≥ 15` 轮助手回复的审核要求。
   - **已尝试但放弃**：无损 JSON 折叠（接近 250K 时 JSON 包装反而会膨胀体积）、全载体 `alias` 轮换与 400 重试、`archive` / `wrapup` 两阶段自动交接。
   - **250K 上下文与压缩限制**：上游对 `compact` 压缩请求会返回 `400 本站不支持上下文压缩`；平时依靠 `visionMode: "cache"` 降低媒体 token 体积并控制单次输出体积，在 80～90 轮前收尾即可避免触线。
2. **直接附带在 `user` 消息尾部的图片/非文本媒体被拦截，而工具回传的图片可通过请求校验**
   - `pirten/gpt-6.3-astra` 列表声明 `modalities.input: ["text", "image", "audio"]`（`vision: on`）。
   - `01a2ab81` 中用户直接发图（`role: "user"` 位于请求尾部）时，上游报错：`Pirten: 本站只收文本，请去掉图片、音频、文件等非文本内容`（HTTP 400，`up_parts.images = 407124`）。
   - 同会话随后用户只发 `"继续"`（图片仍在历史里，`up_parts.images = 407321`）返回 HTTP 200，但模型回复出现了幻觉描述（无法确认 `user` 消息中的图片是否被上游忽略）。
   - `01a2ab8a` 中 `view_image` / `node_repl` 通过 `custom_tool_call_output.output[]` 回传的多张 `data:image/*;base64,...`（`up_parts.images` 最高达 `1,746,570` 字节）连续返回 HTTP 200，未再触发“本站只收文本”。
   - **尚未实测确认**：`custom_tool_call_output` 中的像素是否被上游模型真正解析（而非仅通过了网关校验）；本次未在未授权下发起付费实时探测。

## 架构与分层

- [pirten-continuation.middleware.js](pirten-continuation.middleware.js)（运行于 Magpie 内置 `moejs` 引擎，同步、ES2019、零依赖、无 I/O）：
  - 仅作用于 `providerIds`（默认 `["pirten", "pirten-2"]`）且 `protocol === "responses"` 的请求。
  - 当可见模型输出段（`assistant` 与连续 `reasoning` / 工具调用等）达到 `triggerTurns`（默认 `90`）时，将较早历史无损序列化为单条 `user` checkpoint，保留最近 `maxRetainedTurns`（默认 `14`）段完整上下文、工具调用配对及尾部 `reasoning`（含 `encrypted_content`）。
  - 同时从 `message.content` 与 `function_call_output` / `custom_tool_call_output` / `local_shell_call_output` 的数组 `output` 中提取 `input_image` / `input_file` 至 checkpoint 附件区，避免把数 MB 图片的 base64 文本直接序列化进 checkpoint 文本造成 token 爆炸。
  - 所有 `system` / `developer` 消息与最新 `compaction` / 严格匹配完整头部与尾部的既有 checkpoint 作为硬屏障不被跨越（用户粘贴代码片段含标签名不会误触发屏障）；未知结构或孤立工具输出保守跳过（返回 `undefined`）。
  - 默认启用出站脱敏过滤（`redactSecrets: true`），覆盖请求体文本字段（`instructions`、`message.content`、`reasoning.summary` 的 `summary_text`、工具调用参数与文本输出、`local_shell_call.action.command` / `action.env`、`mcp_call`），将疑似密钥与凭据形态（如 `sk-...` 含下划线前缀、常见云/平台令牌前缀 `gh[pousr]_` / `github_pat_` / `glpat-` / `hf_` / `npm_` / `AKIA` / `ASIA` / `AIza` / `whsec_` / `ya29.` / `pypi-AgEI` / `dop_v1_` / `sbp_` / `cfut_` / `vcp_` / `xox*-` / TG Bot Token / Slack Webhook、JWT、PEM 私钥、短/长 `Bearer` 与 `Authorization: Basic`、`Cookie` / `Set-Cookie`、`X-API-Key` / `X-Auth-Token` / `X-Access-Token`、`_authToken=`、带密码 URL 含 `redis://:pass@host`，以及保守防误伤的 `API_KEY` / `SECRET` / `PASSWORD` / `TOKEN` 赋值）替换为幂等的 JSON 安全占位符（如 `[REDACTED_KEY]`），不修改 `encrypted_content`、图片/文件/音视频 base64 与 ID 字段；并支持通过 `redactTerms`（不区分大小写字面量）与 `redactPatterns`（自定义正则）过滤私有域名或敏感词（避免在公开配置中硬编码个人域名）。
  - **注意**：出站脱敏仅作用于发往上游的请求体，无法拦截模型自身回复或工具调用中生成的疑似凭据字面量；建议在项目规范/提示词中也明确禁止写出伪凭据示例。
  - 可通过 `foldEnabled: false` 完全关闭原文折叠（`package.json` 预设已设为 `false`），同时保留全部出站脱敏过滤；`normalizeConfig()` 编程调用时 `foldEnabled` 默认兼容为 `true`。
  - 默认仅在真正发生折叠时移除 `previous_response_id` / `conversation`；`package.json` 预设已关闭 `stripContinuationFields: false` 与 `rotatePromptCacheKey: false`。
- [service.mjs](service.mjs) + [lib/status-snapshot.mjs](lib/status-snapshot.mjs) + [page/](page/)（Magpie 插件宿主托管中继与监控页）：
  - 由 Magpie 的 Bun 插件宿主加载 `service.mjs`，启动前先探测 `http://127.0.0.1:18886/health`（命中则复用，避免终端 `magpie plugin list` 等临时宿主冲突）。
  - 监控页通过定期原子写入的 `page/data.js` 展示状态（兼容 `connect-src 'none'` 沙箱，不发起 `fetch`），仅展示脱敏计数、SHA-256 前 8 位、图片缓存用量与耗时，不含正文、密钥、别名 UUID 或原会话 ID。
  - 侧边页「插件配置（本机保存）」通过 `_magpie/bridge.js` 的 `magpie.options.get()` / `magpie.options.set()` 直接读写本机插件选项（带输入校验、合并保留未知字段、手动保存与 `1.1s` 冷却防抖，不把私有 `redactTerms` / `redactPatterns` 写入 `page/data.js` 或仓库）。
- [lib/relay.mjs](lib/relay.mjs) + [bin/pirten-relay.mjs](bin/pirten-relay.mjs)（亦可独立运行 Node.js >= 22 进程）：
  - Magpie 中间件无法监听端口或发起网络请求，因此伪会话轮换与图片预处理运行在独立中继中。
  - 仅绑定 `127.0.0.1`，仅开放 `POST /v1/responses` 与 `GET /health`（仅返回脱敏计数，无正文、凭据或原始会话 ID），并带并发上限（默认 32）。
  - 拒绝带 `Origin` 的浏览器来源请求（403）和缺失 `Authorization` 的请求（401）；遇到非空 `previous_response_id` / `conversation` 默认返回 409（拒绝静默丢弃）。
  - 持久化文件 `~/.config/magpie/pirten-continuation/sessions.json`（目录 `0700` / 文件 `0600`，原子写 + 带 `O_EXCL` 互斥保护的 PID 死锁回收，会话条目上限 `1024`），仅保存原会话标识的 SHA-256、随机 UUID `alias` 与计数；损坏 JSON 启动失败且不覆盖原文件。
  - `createRelay()` 默认 `rotateEvery: 0`（关闭主动轮换，仅保留请求计数与可选媒体预处理）；若显式设为 `1..99` 则在达到阈值前轮换 `alias` 并同步改写 `session_id` / `session-id` / `x-session-id` / `x-session-affinity`、`thread_id` / `thread-id` / `x-thread-id`、`conversation_id` / `conversation-id` / `x-conversation-id`、`x-codex-window-id`（保留 `:suffix`）、`x-codex-turn-metadata` 与 `body.client_metadata` 中的会话/线程/窗口/轮次标识（保留 `installation_id`）、`body.metadata` 中与原会话一致的标识、`prompt_cache_key`，以及与原会话 ID 相同的 `x-client-request-id`（独立请求 ID 保持原样）。实测即使完整轮换也**无法绕过上游 100 轮上限**，推荐保持 `rotateEvery: 0`。
  - 仅当 HTTP 400 的 JSON `error.message`（或非 JSON 原文）匹配精准中文会话上限（`本会话累计调用已达 100 次上限`、`当前会话已达 100 轮上限`、`当前会话上下文已接近 250K 上限`）且尚未向客户端发送响应头时，换新 `alias` 重试一次（并发同批请求共用已轮换的新 `alias`，避免双倍轮换）。其他 400 / 403 / 429 一律原样透传不重试。若上游按单次请求体本身强校验 250K 上限而非会话状态锁定，则仅靠轮换别名无法通过，需另行精简或新开会话。
  - 支持按 `mtime`（每秒最多检查 1 次）热加载同目录 `runtime.json`（默认 `~/.config/magpie/pirten-continuation/runtime.json`，无需重启进程）：可动态调整 `rotateEvery`、`retryOn100`、`retryOn250k`、`handoffMode`（`off` / `archive` / `wrapup`，默认 `off`）、`handoffWrapUpAt`（默认 `82`）、`handoffEvery`（默认 `90`）、`handoffKeepTurns`（默认 `2`）、`handoffMaxBytes`（默认 `1200000`），以及开关仅记录键名与布尔值（不含任何值/正文/密钥/Cookie 内容）的脱敏诊断 `diagEnabled` / `diagFile` / `diagMaxEntries` / `diagOnlyLimitErrors`（写入异常会如实反映在 `/health` 的 `diagLastError` 中）。
  - [lib/archive.mjs](lib/archive.mjs)（**默认关闭**）：
    - `archive` 模式：在接近轮数/字节阈值或收到 `400 session_100` / `context_250k` 时，将早先已完成的脱敏对话历史按内容 SHA-256 原子写入 `~/.config/magpie/pirten-continuation/archives/<sha256>.jsonl`（目录 `0700` / 文件 `0600`，LRU 上限 32 个 / 128 MiB，剥离超长内联媒体与 `encrypted_content`），并用含路径和本地结构化摘要的短交接消息开启新会话。仅保护开头连续的 `system` / `developer` 前缀；对话中途插入的小体积 `developer` 约束会被提取保留在交接消息之前，不会锁死更早历史。按字节触发的二次交接带冷却与最小缩减率校验，避免超大会话每轮重复归档。
    - `wrapup` 模式（**零额外模型**的两阶段交接）：达到 `handoffWrapUpAt` 时在当轮末尾注入一次收尾提醒，让**当前模型**直接在回复中输出 ```` ```handoff ```` 代码块（不再要求写沙箱外路径）；检测到代码块或达到 `handoffEvery`/`handoffMaxBytes`（含 `400` 重试分支）后，自动归档全文 JSONL 并携带 `<pirten-handoff-doc>` 切到全新会话继续（后续轮次复用同一交接前缀保持缓存命中）。
  - `diagEnabled` / `diagOnlyLimitErrors` 同时覆盖 `session_100`、`context_250k` 与 `invalid_history_ref`（`400 历史上下文引用无效`，仅记录脱敏状态、长度、前缀统计和错误类型，不自动重试、不落正文或完整 ID）。
  - `relay.close()` 默认最多优雅排空 `drainTimeoutMs`（`15000ms`），先停收新请求并关闭空闲 keep-alive 连接，待在途流自然完成后再退出；超时后才强断剩余连接。
- [lib/media.mjs](lib/media.mjs)（供 `pirten-relay` 可选调用的 `message` 媒体预处理）：
  - **仅改写 `message` 项**（`user` 与 checkpoint 附件），**保留 `custom_tool_call_output.output` 中的媒体块原样不变**，避免破坏模型主动调用 `view_image` 读图。
  - 仅处理内联 base64 载荷（严格 MIME/格式白名单 + 解码大小上限 + `0600` 文件权限，不走命令行参数传递 base64，不抓取远程 URL，不读取任意本地路径；`input_file.filename` 仅经清洗后用于提示文本，落盘路径固定为 `<sha256>.<ext>`）。
  - 原位替换为 `input_text`，保持 `<pirten-continuation-checkpoint>` 中 `archived_attachment_index` 的下标对齐。
  - 支持五种模式：
    - `cache`（默认）：同时支持 `input_image`、`input_audio`、`input_video`、`input_file`（含 `data:` URL 与白名单扩展名/格式的原始 base64）。按内容 SHA-256 原子写入 `~/.config/magpie/pirten-continuation/media/<sha256>.<ext>`（目录强制 `0700` / 文件 `0600`，单请求结束统一按 LRU 淘汰，默认上限 `64` 项 / `256 MiB`），原位替换为绝对路径提示：图片引导调用 `view_image` / OCR；视频引导 `ffmpeg` 抽帧配合 `view_image` 及音轨转写；音频引导本地语音转写；文件引导本地解析工具。
    - `auto`：仅处理 `input_image`；每次请求实时读取 Magpie `vision` 配置（无 TTL 缓存），若已配置非 `pirten/*` 且非 `group/*` 的视觉模型则优先调用 `magpie tool analyze_image`，否则回退本地 OCR。
    - `ocr`：仅处理 `input_image`；使用本地 OCR（macOS 优先编译缓存 Apple Vision `VNRecognizeTextRequest`，含 EXIF 方向校正，共享单次超时预算，回退 `tesseract`）。
    - `magpie`：仅处理 `input_image`；调用 Magpie `vision` 工具（实时拒绝对 `pirten/*` 与 `group/*` 的递归调用）。
    - `off`：不做媒体预处理（`createRelay()` 编程调用默认 `off`）。
  - 任一媒体处理失败时保留原块并记录失败计数，不静默丢弃；远程 URL 与 `file_id` 原样保留。

## 配置与使用（需手动执行，项目不会自动修改现有 Magpie 配置）

### 1. 运行测试与语法检查

```bash
cd <repo-dir>
npm run check
npm test
```

### 2. 添加 Magpie 中间件

```bash
/Applications/magpie.app/Contents/MacOS/magpie plugin add <repo-dir>
```

推荐参数（仅保留出站脱敏过滤与媒体缓存，关闭折叠与突破 100 轮相关逻辑）：

```bash
/Applications/magpie.app/Contents/MacOS/magpie plugin options magpie-pirten-continuation '{
  "enabled": true,
  "foldEnabled": false,
  "rotateEvery": 0,
  "stripContinuationFields": false,
  "rotatePromptCacheKey": false,
  "visionMode": "cache",
  "redactSecrets": true,
  "redactTerms": ["git.example.com"],
  "redactPatterns": [{ "pattern": "\\bexample-cli\\b", "flags": "gi", "replacement": "[REDACTED_TERM]" }]
}'
```

### 3. 启动本地中继

```bash
node <repo-dir>/bin/pirten-relay.mjs start \
  --upstream https://free.pirten.com/v1 \
  --port 18886 \
  --vision cache
```

> 注：独立 CLI `bin/pirten-relay.mjs` 的 `--rotate-every` 当前默认仍为 `90`（范围 `1..99`）；如需彻底关闭主动轮换（`rotateEvery: 0`），请在插件托管模式（`service.mjs`）或 `~/.config/magpie/pirten-continuation/runtime.json` 中设置 `"rotateEvery": 0`。

检查健康状态：

```bash
node <repo-dir>/bin/pirten-relay.mjs status --port 18886
```

### 4. 将 `pirten` 供应商地址指向本地中继（仅影响 `pirten`）

```bash
/Applications/magpie.app/Contents/MacOS/magpie provider set pirten responses=http://127.0.0.1:18886/v1
```

如需回滚：

```bash
/Applications/magpie.app/Contents/MacOS/magpie provider set pirten responses=https://free.pirten.com/v1
```

### 5. （可选）修正 `pirten` 视觉能力声明与配置全局识图模型

```bash
# 如实告知客户端 Pirten 不直接接收图片
/Applications/magpie.app/Contents/MacOS/magpie model spec pirten/gpt-6.3-astra --vision off

# 如希望 --vision auto / magpie 使用独立多模态模型描述图片（切勿设为 pirten/*）
/Applications/magpie.app/Contents/MacOS/magpie settings set vision <其他支持视觉的provider/model>
```

## 参数参考

### 中间件选项（`ctx.options`）

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 是否启用中间件（**关闭会连带停用脱敏过滤**） |
| `foldEnabled` | `package.json` 预设 `false`（`normalizeConfig` 默认 `true`） | 是否启用历史原文折叠；设为 `false` 时跳过折叠但保留全部脱敏过滤 |
| `providerIds` | `["pirten", "pirten-2"]` | 生效的 Magpie 供应商 ID 列表 |
| `triggerTurns` | `90` | 触发原文折叠的可见模型输出段阈值（范围 `2..99`，仅 `foldEnabled: true` 时生效） |
| `maxRetainedTurns` | `14` | 折叠后保留的近期模型输出段数（范围 `1..triggerTurns-1`） |
| `maxFoldExpandedBytes` | `1400000` | 折叠后体积若大于原体积且超过该字节阈值，跳过无损 JSON 折叠避免推高接近 250K 的上下文（`0` 关闭保护） |
| `rotatePromptCacheKey` | `false` | 是否在每次折叠时按递增 epoch 生成新的 `prompt_cache_key` |
| `stripContinuationFields` | `false` | 是否在未达折叠阈值时也移除 `previous_response_id` 与 `conversation` |
| `redactSecrets` | `true` | 是否在出站文本字段（含 `summary_text`、`local_shell_call.action.env`、`mcp_call`）中脱敏常见密钥/令牌/Cookie/鉴权头/带密码 URL/保守赋值，跳过 `encrypted_content` 与媒体数据 |
| `redactTerms` | `[]` | 自定义敏感词字面量数组（最多 64 项，不区分大小写，统一替换为 `[REDACTED_TERM]`），适合过滤私有域名/内部工具名 |
| `redactPatterns` | `[]` | 自定义正则规则数组（最多 32 项，支持字符串或 `{ pattern, flags, replacement }`；非法正则自动忽略不阻塞请求） |

### `pirten-relay` CLI 选项

| 参数 | 环境变量 | 默认值 |
| --- | --- | --- |
| `--upstream` | `PIRTEN_UPSTREAM_BASE` | `https://free.pirten.com/v1` |
| `--port` | `PIRTEN_RELAY_PORT` | `18886` |
| `--rotate-every` | `PIRTEN_ROTATE_EVERY` | `90`（CLI 当前范围 `1..99`；`createRelay()` / `runtime.json` 默认/支持 `0` 关闭轮换） |
| `--state` | `PIRTEN_STATE_FILE` | `~/.config/magpie/pirten-continuation/sessions.json` |
| `--vision` | `PIRTEN_VISION_MODE` | `cache`（可选 `off` / `cache` / `ocr` / `magpie` / `auto`） |
| `--timeout-ms` | — | `300000` |
| `--max-body-bytes` | — | `67108864`（64 MiB） |
| `--max-image-bytes` | — | `16777216`（16 MiB） |
| `--max-media-bytes` | — | `50331648`（48 MiB，音频/视频/文件） |
| `--media-cache-dir` | — | `~/.config/magpie/pirten-continuation/media` |
| `--magpie-bin` | `PIRTEN_MAGPIE_BIN` | `/Applications/magpie.app/Contents/MacOS/magpie` |
| `--ocr-cache-dir` | — | `~/.config/magpie/pirten-continuation/bin` |

## 已知边界与风险

- **100 轮 / 100 次上限无法绕过**：上游会结合会话与历史内容追踪累计轮次；折叠、标识轮换、`400` 重试与自动归档交接（`archive` / `wrapup`）均已实测无效或产生副作用（`400 invalid_vault_reference`、`用户 1 轮 · 不予采用`、以及无人接管会话停在第 83 轮）。请在 80～90 轮前主动收尾并新开会话。
- **出站脱敏防不住模型自身输出**：中间件只改写客户端发往上游的请求，无法拦截上游模型在回复或工具调用中生成的疑似凭据字面量；请在项目规范/提示词中禁用带密码 URL、鉴权头或 `token=` 伪凭据示例。
- 中继当前仅开放 `POST /v1/responses` 与 `GET /health`，不转发模型列表等其他路径。
- 会话轮换（若手动开启）会影响上游基于会话标识的 prompt cache 命中率与亲和性。
- 中继依赖客户端重发完整 `input`；若上游请求仍携带 `previous_response_id` 或 `conversation`，中继会返回 409。
- `ocr` 模式只能提取图像中的文字，无法替代真正的视觉理解；需要理解图表/布局/物体时应配置非 `pirten/*` 的 Magpie `vision` 模型。
- `input_file` 与 `input_audio` 不会被转写；`http(s)` 图片 URL 与 `file_id` 不会由中继代为拉取。
- 启用插件后 `service.mjs` 由 Magpie Bun 插件宿主自动托管中继与监控页（`Pirten 接续`）；终端独立调试可运行 `bin/pirten-relay.mjs start`。
- 涉及 Pirten 账号限额/风控规则变化（例如按账号或 IP 而非会话计数、403 无订阅）时，中继与折叠均无法替代上游权限恢复。
- 若使用 `--vision off` 且发生历史折叠，工具回传的 `input_image` 会被提取至 checkpoint `user` 消息附件区，可能触发上游对 `user` 图片的拦截或忽略。
