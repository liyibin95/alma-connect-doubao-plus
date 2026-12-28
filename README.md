# alma-connect-doubao-plus

把本机已登录的 **豆包 CLI**（`@bytedance/doubao-cli`，`doubao acp serve`）接成 Alma 的模型提供方。
不需要 API Key，也不碰网页 Cookie —— 走 CLI 自己的 ACP 协议（JSON-RPC over stdio）。

## 文件

| 文件 | 作用 |
| --- | --- |
| `manifest.json` | Alma 插件清单：provider `doubao` + 3 条命令 |
| `main.ts` | 插件入口：注册 provider、模型目录、登录状态、自定义 `fetch`、命令 |
| `acp.ts` | ACP 客户端：拉起 `doubao acp serve`、`initialize` / `session/new` / `load` / `prompt` / `cancel`、路径沙箱 |
| `chat.ts` | 一轮对话的会话管理：同一会话续用 CLI session 只发增量，否则新建 session 发全文；把 CLI 的工具步骤映射为思考文本 |
| `prompt.ts` | OpenAI 消息 → ACP 单条 prompt 的扁平化、会话标识（`prompt_cache_key` 或首条用户消息哈希）、推理强度映射、图片落地提示 |
| `cli-status.ts` | 只读调用 `doubao auth status` 判断 CLI 是否已登录 |
| `test-harness.ts` | 本地自测脚本（`bun test-harness.ts nonstream|stream [model] [--status]`） |

## 工作方式

```
Alma → provider: plugin:alma-connect-doubao-plus:doubao
     → getSDKConfig() 返回 baseURL + 自定义 fetch
     → fetch 把 OpenAI 对话压成一条 prompt，驱动 doubao acp serve 的一轮 session/prompt
     → session/update 的文本增量 → OpenAI SSE content；思考/工具步骤 → reasoning_content
```

- 模型目录实时取自 CLI 的 `session/new` → `configOptions[model]`，当前账号 22 个模型（`9`=Auto 默认、`seed-2-2-preview`=豆包 2.2 Turbo、`5`=Doubao 2.1 Pro 等）。
- 推理强度：`reasoning_effort` 映射到 ACP `effort` 的 low / medium / high。
- 会话续聊：同一 Alma 会话（由 `prompt_cache_key` 或首条用户消息哈希识别）复用同一个 CLI session，只发送新增消息。
- 图片：仅支持内联 `data:` 图片，写入工作区 `.alma-doubao-inbound/`，在 prompt 里附路径让 CLI 自带的 Read 工具读取，回合结束即清理。
- 工具步骤（`tool_call` / `plan`）以文本形式进入 reasoning，不作为 OpenAI `tool_calls`（模型 `functionCalling: false`）。

## 命令（Alma 插件命令面板）

- `Doubao: connection status` —— 显示 CLI 路径/版本、登录状态、工作区、模型数量、记住的 CLI 会话数
- `Doubao: fetch models and enable them in Alma` —— 重新拉取模型列表并全部勾选启用
- `Doubao: forget remembered CLI sessions` —— 清空「会话 → CLI session」映射

## 环境变量

- `DOUBAO_CLI_PATH`：显式指定 `doubao` 可执行文件
- `DOUBAO_ACP_WORKDIR` / `ALMA_DOUBAO_WORKDIR`：CLI 工具运行的工作目录，默认用户主目录

## 安装位置

`~/.config/alma/plugins/alma-connect-doubao-plus/`（本目录即源码，安装时整体复制过去）。
修改后可在 Alma 里禁用再启用插件，或调用 `POST /api/plugins/refresh` 重载。

## 已实测（2026-12-28）

- 插件状态 `enabled`，6 项权限全部 `granted`，provider `plugin:alma-connect-doubao-plus:doubao` 启用、22 个模型全部勾选，`GET /api/models` 可见。
- 经 Alma `POST /api/chat/completions`：非流式返回 `Alma 成功`；流式 SSE 正常逐帧输出并以 `[DONE]` 结束。
- 多轮续聊：第一轮让记住暗号「蓝鲸42」，第二轮问「刚才的暗号是什么？」，回答 `蓝鲸42`。
- 另测 `seed-2-2-preview` 模型正常返回；`status` / `enableModels` / `resetSessions` 三条命令均执行成功。

## 已知限制

- 需要用户自己先在终端 `doubao login`；插件不会发起登录也不会登出 CLI。
- `functionCalling: false`：外层模型不能调用 Alma 声明的工具，CLI 自己的工具步骤只以文字呈现。
- 部分模型（仅实测过 `9`、`seed-2-2-preview`）才验证过可用；`vision: true` 是统一声明，实际读图取决于 CLI 是否用其 Read 工具查看落地图片。