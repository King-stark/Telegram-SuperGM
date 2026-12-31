# Telegram-SuperGM

## TG 双向机器人超级群组 Cloudflare Worker 版

部署在 **Cloudflare Workers** 上的 Telegram 机器人中间层，实现“私聊 ↔ 超级群话题”的隔离转发，适合个人客服、中介和工单等场景。

```text
用户私聊  ──▶ Bot / Worker ──▶ 用户专属话题（Supergroup Topic）
    ▲                               │
    └─────────────◀─────────────────┘
           话题回复回流到用户私聊
```

## 项目亮点

- **Turnstile 人机验证**：由 Cloudflare 服务端确认验证结果和 hostname，未验证消息不会转发。
- **并发与重试保护**：每个验证 token 独立有效；通过 `update_id` 门控记录和消息时间戳防止验证前旧更新误转发。
- **部署简单**：只依赖 Workers 和 KV，可直接在 Cloudflare 后台粘贴代码，无需 Durable Object 或 Wrangler。
- **独立话题沟通**：每个用户对应独立 Telegram Forum Topic，关闭话题即可阻止后续私聊转发。
- **多媒体支持**：支持图片、视频、文件及相册聚合转发。

## 项目结构

- `woker.js`：Worker 入口、Turnstile 页面、KV 验证状态、话题映射与消息转发。
- `test/woker.test.mjs`：正常流程、并发、重试、过期、hostname 和旧版本兼容测试。

## KV 设置

KV 保存用户与话题映射、验证状态及短期媒体组数据。

1. 在 Cloudflare Dashboard 创建 KV Namespace，例如 `tg-topic-map`。
2. 在 Worker 的 **Settings → Bindings → KV Namespaces** 中绑定该 Namespace。
3. 绑定变量名必须设置为 `TOPIC_MAP`。

常见键包括：

- `user:<uid>` → `{ thread_id, title, closed }`
- `verified:<uid>` → 验证完成时间和验证入口 `update_id`；兼容旧版字符串 `"1"`
- `verify:<token>` → 独立的 Turnstile token，15 分钟过期
- `verify_pending:<uid>` → 当前验证链接及重发冷却状态
- `verify_gate:<uid>:<update_id>` → 验证前更新的防重放记录，48 小时过期
- `mg:*` → 短期媒体组聚合数据

升级时应继续绑定原来的 KV，以保留已有话题映射和旧验证状态。

## 环境变量

在 Worker 的 **Settings → Variables and Secrets** 中配置：

| 变量名 | 必须 | 说明 |
|---|---|---|
| `BOT_TOKEN` | 是 | Telegram Bot Token，建议保存为 Secret |
| `BOT_ID` | 是 | Bot Token 冒号前的数字 |
| `SUPERGROUP_ID` | 是 | 目标超级群 chat id，形如 `-100xxxxxxxxxx` |
| `TURNSTILE_SITEKEY` | 是 | Cloudflare Turnstile Site Key |
| `TURNSTILE_SECRET` | 是 | Cloudflare Turnstile Secret，保存为 Secret |
| `PUBLIC_BASE` | 建议 | Worker 公网源地址，如 `https://tgbot.example.com`；未配置时使用当前请求源地址 |
| `API_BASE` | 否 | Telegram API 地址，默认 `https://api.telegram.org` |

在 Cloudflare Dashboard 创建 Turnstile Widget 时，将实际使用的自定义域名或 `workers.dev` 域名加入 Hostname 列表。服务端会检查 Turnstile 返回的 hostname 是否与 `PUBLIC_BASE` 或当前验证页面一致。

## Cloudflare 后台部署

### 1. Telegram 侧

1. 在 **@BotFather** 创建机器人并记录 Token。
2. 使用 `/setprivacy` 关闭隐私模式，使 bot 能接收群内消息。
3. 将 bot 拉入目标超级群，启用 Topics，并授予“发消息、管理话题”等权限。
4. 获取群 `chat_id` 并配置为 `SUPERGROUP_ID`。

### 2. 更新 Worker

1. 备份 Cloudflare 后台现有 Worker 代码。
2. 打开本项目的 `woker.js`，复制完整内容到 Worker 编辑器。
3. 确认 `TOPIC_MAP` 仍绑定原来的 KV Namespace。
4. 配置上述变量，尤其是新增的 `TURNSTILE_SITEKEY`、`TURNSTILE_SECRET` 和建议配置的 `PUBLIC_BASE`。
5. 保存并部署。

本项目不需要创建 Durable Object，也不需要执行 Wrangler migration。

### 3. Telegram Webhook

Worker URL 不变时，不需要重新设置 Webhook。首次使用或更换域名时执行：

```bash
curl "https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://tgbot.example.com"
```

使用 `getWebhookInfo` 检查 URL、pending update 数量和最近错误。

## 功能验证

1. 私聊 bot，收到 Turnstile 验证链接；完成网页验证前发送的消息不得进入超级群。
2. 网页显示验证成功后，回到 Telegram **发送一条新消息**；验证前被拦截的旧消息不会补发。
3. 超级群应自动创建用户专属话题，并收到新消息。
4. 在话题中回复，消息应复制回用户私聊。
5. 关闭话题后，用户消息应被拦截；重新开启后恢复转发。
6. 重放验证前的 Telegram 更新，不得出现旧消息误转发。

如果验证后第一条新消息恰好与验证完成处于同一秒，保守策略可能将其拦截；等待下一秒重新发送即可。

## 测试与日志

运行本地回归测试：

```bash
node --test test/woker.test.mjs
```

测试覆盖正常验证、hostname 校验、并发 token、重复更新、时间戳兜底、429、网络异常、永久投递错误、过期链接和旧数据兼容。日志中的 429、403 或网络异常测试输出属于故障注入用例。

线上可在 Cloudflare Worker 日志中排查 `worker-request-failed`、Turnstile 配置和 Telegram API 错误。

## 设计边界

该版本面向个人及中小规模机器人，优先保持部署简单。KV 是最终一致存储，极端并发下可能重复发送验证链接，但每个链接都独立有效，不会因共享题目被覆盖而失效。若需要严格的每用户串行处理和跨地域强一致保证，应改用 Durable Object 架构。

## 常见问题

1. **日志提示 `Turnstile is not configured`**
   - 检查 `TURNSTILE_SITEKEY` 和 `TURNSTILE_SECRET` 是否同时配置。

2. **Turnstile 验证总是失败**
   - 检查 Widget Hostname 是否包含当前验证页面域名，以及 `PUBLIC_BASE` 是否与实际公网地址一致。

3. **旧验证链接失效**
   - 旧 KV 中尚未过期的 Turnstile token 仍可继续使用；已过期链接需返回 Telegram 获取新链接。旧算术题不再使用。

4. **直接删除话题后的行为**
   - Worker 会在下一条私聊消息到达时尝试创建新话题；关闭话题与删除话题不是同一种状态。

## 更新记录

- **2027-01-01**：简化为 Turnstile + KV 架构，移除 Durable Object 部署要求；使用独立 token、防重放记录和时间戳兜底处理并发与重试，增加 15 项回归测试。
- **2026-08-26**：验证改为 Telegram 内算术题。
- **2025-11-25**：新增 `ctx.waitUntil` 异步 flush，修复相册需要后续消息触发发送的问题。

## 安全提示

- 不要泄露 `BOT_TOKEN` 或 `TURNSTILE_SECRET`；泄露后立即轮换。
- 不要将真实 Token 或 Secret 提交到公开仓库。
- 验证状态只保存用户 ID、验证 token、`update_id` 和时间信息；聊天内容仍由 Telegram 保存，媒体组仅按现有逻辑短期暂存转发所需元数据。
