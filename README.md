# Telegram-SuperGM

## TG 双向机器人超级群组 Cloudflare Worker 版

部署在 **Cloudflare Workers** 上的 Telegram 机器人中间层，实现“私聊 ↔ 超级群话题”的隔离转发，适合客服、中介、工单等场景。

```text
用户私聊  ──▶ Bot / Worker ──▶ 用户专属话题（Supergroup Topic）
    ▲                               │
    └─────────────◀─────────────────┘
           话题回复回流到用户私聊
```

## 项目亮点

- **Turnstile 人机验证**：验证结果由 Cloudflare 服务端确认，未验证消息不会转发。
- **并发与重试安全**：每个用户的验证状态由独立 Durable Object 串行处理，使用 Telegram `update_id` 阻止验证前更新在重试时误转发。
- **独立话题沟通**：每个用户对应独立 Telegram Forum Topic，关闭话题即可阻止后续私聊转发。
- **多媒体支持**：支持图片、视频、文件及相册聚合转发。
- **无需自建服务器**：使用 Workers、KV 和 Durable Objects，按量计费，额度与费用以 Cloudflare 当前规则为准。

## 项目结构

- `woker.js`：Worker 入口、Turnstile 页面、`VerificationCoordinator` Durable Object、话题映射与消息转发。
- `wrangler.toml`：KV、Durable Object 绑定及首次迁移配置。
- `test/woker.test.mjs`：正常流程、并发、重试、过期及旧版本兼容测试。

## Cloudflare 资源

### KV

KV 保存用户与话题映射、媒体组暂存数据及旧版本验证状态兼容数据。

1. 创建 KV Namespace，例如 `tg-topic-map`。
2. 将 `wrangler.toml` 中 `REPLACE_WITH_KV_NAMESPACE_ID` 替换为实际 Namespace ID。
3. 绑定名必须保持为 `TOPIC_MAP`。

常见键包括：

- `user:<uid>` → `{ thread_id, title, closed }`
- `verified:<uid>`、`verify:<token>` → 旧版本验证数据，升级时自动兼容
- `mg:*` → 短期媒体组聚合数据

### Durable Object

验证状态不再通过 KV 做非原子读改写，而是由 `VerificationCoordinator` 保存：

- 每个 Telegram 用户对应一个实例；
- 同一用户的验证消息和验证完成操作串行执行；
- 验证链接 15 分钟有效，60 秒冷却期内不重复发送；
- 记录验证前最后处理的 `update_id`，避免旧更新重试后进入转发流程。

绑定名必须为 `VERIFICATION_COORDINATOR`，类名必须为 `VerificationCoordinator`。首次部署必须通过 Wrangler 应用 `wrangler.toml` 中的 migration；仅在 Dashboard 粘贴代码不会完成该步骤。

## 环境变量

| 变量名 | 必须 | 说明 |
|---|---|---|
| `BOT_TOKEN` | 是 | Telegram Bot Token，使用 Wrangler Secret 保存 |
| `BOT_ID` | 是 | Bot Token 冒号前的数字 |
| `SUPERGROUP_ID` | 是 | 目标超级群 chat id，形如 `-100xxxxxxxxxx` |
| `TURNSTILE_SITEKEY` | 是 | Cloudflare Turnstile Site Key |
| `TURNSTILE_SECRET` | 是 | Cloudflare Turnstile Secret，使用 Wrangler Secret 保存 |
| `PUBLIC_BASE` | 否 | Worker 公网源地址，如 `https://tgbot.example.com`；未配置时使用 webhook 请求源地址 |
| `API_BASE` | 否 | Telegram API 地址，默认 `https://api.telegram.org` |

非 secret 变量可加入 `wrangler.toml`：

```toml
[vars]
BOT_ID = "123456789"
SUPERGROUP_ID = "-100xxxxxxxxxx"
TURNSTILE_SITEKEY = "your-site-key"
PUBLIC_BASE = "https://tgbot.example.com"
```

在 Cloudflare Dashboard 创建 Turnstile Widget 时，应将实际使用的自定义域名或 `workers.dev` 域名加入 Hostname 列表。

## 部署指南

### 1. Telegram 侧

1. 在 **@BotFather** 创建机器人并记录 Token。
2. 使用 `/setprivacy` 关闭隐私模式，使 bot 能接收群内消息。
3. 将 bot 拉入目标超级群，启用 Topics，并授予“发消息、管理话题”等权限。
4. 获取群 `chat_id` 并配置为 `SUPERGROUP_ID`。

### 2. Cloudflare 侧

```bash
npx wrangler login
npx wrangler kv namespace create tg-topic-map
```

将命令输出的 Namespace ID 写入 `wrangler.toml`，配置上面的非 secret 变量，然后执行：

```bash
npx wrangler secret put BOT_TOKEN
npx wrangler secret put TURNSTILE_SECRET
npx wrangler deploy
```

`wrangler deploy` 会同时创建 Durable Object migration。已有 Worker 升级时也必须执行这一步，并继续使用原来的 `TOPIC_MAP` KV，以便接管旧验证状态和仍在有效期内的旧 Turnstile 链接。

如需自定义域名，在 Workers Routes 或 Custom Domains 中配置，并同步更新 `PUBLIC_BASE`、Turnstile Hostname 和 Telegram Webhook。

### 3. 启用 Webhook

首次部署、换域名或换路径后重新执行 `setWebhook`：

```bash
curl "https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://tgbot.example.com"
```

使用 `getWebhookInfo` 检查 URL、 pending update 数量和最近错误。仅修改代码且 URL 不变时无需重设 Webhook。

### 4. 功能验证

1. 私聊 bot，收到 Turnstile 验证链接；完成网页验证前发送的消息不得进入超级群。
2. 网页显示验证成功后，回到 Telegram **发送一条新消息**；验证前被拦截的旧消息不会补发。
3. 超级群应自动创建用户专属话题，并收到新消息。
4. 在话题中回复，消息应复制回用户私聊。
5. 关闭话题后，用户消息应被拦截；重新开启后恢复转发。
6. 重复发送同一 Telegram `update_id`，不得出现重复转发或旧验证消息误转发。

## 测试与日志

运行本地回归测试：

```bash
node --test test/woker.test.mjs
```

查看线上日志：

```bash
npx wrangler tail telegram-supergm
```

日志中的 429 或网络异常测试输出属于故障注入用例；生产环境出现 `worker-request-failed` 时，应结合 Telegram `getWebhookInfo` 和 Turnstile 配置排查。

## 常见问题

1. **私聊一直返回 500，日志提示 `VERIFICATION_COORDINATOR binding is missing`**
   - 未执行带 Durable Object migration 的 `wrangler deploy`，或绑定名被修改。按 `wrangler.toml` 重新部署。

2. **日志提示 `Turnstile is not configured`**
   - 检查 `TURNSTILE_SITEKEY` 和 `TURNSTILE_SECRET` 是否同时配置。

3. **旧验证链接失效**
   - 本次升级兼容旧 KV 中尚未过期的 Turnstile token；已过期链接需返回 Telegram 获取新链接。旧算术题不再使用。

4. **直接删除话题后的行为**
   - Worker 会在下一条私聊消息到达时尝试创建新话题；关闭话题与删除话题不是同一种状态。

## 更新记录

- **2026-12-31**：恢复 Turnstile 服务端验证；使用 Durable Object 修复并发题目覆盖、投递失败确认和重试误转发；增加旧验证数据兼容及 10 项回归测试。
- **2026-08-26**：验证改为 Telegram 内算术题。
- **2025-11-25**：新增 `ctx.waitUntil` 异步 flush，修复相册需要后续消息触发发送的问题。

## 安全提示

- 不要泄露 `BOT_TOKEN` 或 `TURNSTILE_SECRET`；泄露后立即轮换。
- 不要将真实 Token、Secret 或生产 KV ID 对应的敏感配置提交到公开仓库。
- 验证状态只保存用户 ID、验证 token、`update_id` 和时间信息；聊天内容仍由 Telegram 保存，媒体组仅按现有逻辑短期暂存转发所需元数据。
