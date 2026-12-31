// Cloudflare Worker 入口（Turnstile + KV 验证状态 + 相册聚合）
const VERIFICATION_TTL_SECONDS = 900;
const VERIFICATION_TTL_MS = VERIFICATION_TTL_SECONDS * 1000;
const VERIFICATION_RESEND_COOLDOWN_MS = 60 * 1000;
// Telegram webhook 重试可能持续一段时间，门控记录用于阻止旧更新误转发。
const VERIFICATION_GATE_TTL_SECONDS = 48 * 60 * 60;

export default {
  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);
      if (url.pathname === "/verify") {
        if (request.method === "GET") return renderVerifyPage(url, env);
        if (request.method === "POST") return handleVerifySubmit(request, env);
        return new Response("Method Not Allowed", { status: 405 });
      }

      if (request.method !== "POST") return new Response("OK");

      let update;
      try {
        update = await request.json();
      } catch {
        return new Response("OK");
      }

      const msg = update.message;
      if (!msg) return new Response("OK");

      // 先尝试 flush 超时的媒体组（>2 秒未追加）
      await flushExpiredMediaGroups(env, Date.now());

      if (msg.chat && msg.chat.type === "private") {
        const updateId = Number(update.update_id);
        if (!Number.isSafeInteger(updateId)) return new Response("OK");
        await handlePrivateMessage(msg, env, ctx, updateId, url.origin);
        return new Response("OK");
      }

      const supergroupId = Number(env.SUPERGROUP_ID);
      if (msg.chat && Number(msg.chat.id) === supergroupId) {
        if (msg.forum_topic_closed && msg.message_thread_id) {
          await markThreadClosed(msg.message_thread_id, env);
          return new Response("OK");
        }
        if (msg.forum_topic_reopened && msg.message_thread_id) {
          await markThreadReopened(msg.message_thread_id, env);
          return new Response("OK");
        }
        if (msg.message_thread_id) {
          await handleTopicMessage(msg, env, ctx);
          return new Response("OK");
        }
      }

      return new Response("OK");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("worker-request-failed", { message });
      try {
        await env.TOPIC_MAP.put(
          "diag:last_error",
          JSON.stringify({ message, timestamp: new Date().toISOString() }),
          { expirationTtl: 3600 },
        );
      } catch {}
      return new Response("Internal Server Error", { status: 500 });
    }
  },
};

// 私聊 -> 话题
async function handlePrivateMessage(msg, env, ctx, updateId, publicBase) {
  const userId = msg.chat.id;
  const key = `user:${userId}`;

  if (!(await handleVerificationMessage(msg, env, updateId, publicBase))) return;
  if (msg.text && msg.text.trim().toLowerCase().startsWith("/start")) return;

  let rec = await env.TOPIC_MAP.get(key, { type: "json" });
  if (rec && rec.closed) {
    await tgCall(env, "sendMessage", {
      chat_id: userId,
      text: "当前话题已被管理员关闭，如需继续对话请联系管理员或等待重新开启。",
    });
    return;
  }
  if (!rec) rec = await createAndStoreTopic(msg.from, key, env);

  // 相册聚合：用户 -> 话题
  if (msg.media_group_id) {
    await handleMediaGroup(msg, env, ctx, { direction: "p2t", targetChat: env.SUPERGROUP_ID, threadId: rec.thread_id });
    return;
  }

  const res = await tgCall(env, "forwardMessage", {
    chat_id: env.SUPERGROUP_ID,
    from_chat_id: userId,
    message_id: msg.message_id,
    message_thread_id: rec.thread_id,
  });

  if (!res.ok && isThreadMissingError(res)) {
    const newRec = await createAndStoreTopic(msg.from, key, env);
    await tgCall(env, "forwardMessage", {
      chat_id: env.SUPERGROUP_ID,
      from_chat_id: userId,
      message_id: msg.message_id,
      message_thread_id: newRec.thread_id,
    });
  }
}

// 话题 -> 私聊
async function handleTopicMessage(msg, env, ctx) {
  const threadId = msg.message_thread_id;
  const botId = Number(env.BOT_ID || 0);
  if (msg.from && Number(msg.from.id) === botId) return;

  const userId = await findUserByThread(threadId, env);
  if (!userId) return;

  // 相册聚合：话题 -> 用户
  if (msg.media_group_id) {
    await handleMediaGroup(msg, env, ctx, { direction: "t2p", targetChat: userId, threadId: null });
    return;
  }

  const res = await tgCall(env, "copyMessage", {
    chat_id: userId,
    from_chat_id: env.SUPERGROUP_ID,
    message_id: msg.message_id,
  });
  if (!res.ok) {
    const res2 = await tgCall(env, "forwardMessage", {
      chat_id: userId,
      from_chat_id: env.SUPERGROUP_ID,
      message_id: msg.message_id,
    });
    console.log("forwardMessage fallback result", { ok: res2.ok, error_code: res2.error_code, description: res2.description });
  }
}

// 创建话题
async function createAndStoreTopic(from, key, env) {
  const title = buildTopicTitle(from);
  const res = await tgCall(env, "createForumTopic", { chat_id: env.SUPERGROUP_ID, name: title });
  if (!res.ok) throw new Error("createForumTopic failed: " + res.description);
  const rec = { thread_id: res.result.message_thread_id, title, closed: false };
  await env.TOPIC_MAP.put(key, JSON.stringify(rec));
  return rec;
}

// 话题标题：昵称 + @username
function buildTopicTitle(from) {
  const first = from.first_name || "";
  const last = from.last_name || "";
  const nick = `${first} ${last}`.trim();
  if (from.username) {
    const at = "@" + from.username;
    return (nick ? `${nick} ${at}` : at).slice(0, 128);
  }
  return (nick || "User").slice(0, 128);
}

// Telegram API
async function tgCall(env, method, body) {
  const base = env.API_BASE || "https://api.telegram.org";
  const resp = await fetch(`${base}/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  try {
    return await resp.json();
  } catch {
    return { ok: false, description: "invalid json from telegram" };
  }
}

function isThreadMissingError(res) {
  if (!res || res.ok) return false;
  const desc = (res.description || "").toUpperCase();
  return (
    desc.includes("MESSAGE THREAD NOT FOUND") ||
    desc.includes("MESSAGE_THREAD_NOT_FOUND") ||
    desc.includes("THREAD_NOT_FOUND") ||
    desc.includes("TOPIC_NOT_FOUND") ||
    desc.includes("FORUM_TOPIC_NOT_FOUND")
  );
}

async function markThreadClosed(threadId, env) {
  const list = await env.TOPIC_MAP.list({ prefix: "user:" });
  for (const { name } of list.keys) {
    const rec = await env.TOPIC_MAP.get(name, { type: "json" });
    if (rec && Number(rec.thread_id) === Number(threadId)) {
      rec.closed = true;
      await env.TOPIC_MAP.put(name, JSON.stringify(rec));
      break;
    }
  }
}
async function markThreadReopened(threadId, env) {
  const list = await env.TOPIC_MAP.list({ prefix: "user:" });
  for (const { name } of list.keys) {
    const rec = await env.TOPIC_MAP.get(name, { type: "json" });
    if (rec && Number(rec.thread_id) === Number(threadId)) {
      rec.closed = false;
      await env.TOPIC_MAP.put(name, JSON.stringify(rec));
      break;
    }
  }
}

// Turnstile + KV 验证。token 和门控记录均使用不可变 key，避免并发覆盖导致链接失效。
async function handleVerificationMessage(msg, env, updateId, publicBase) {
  const userId = Number(msg.chat.id);
  const verified = await getVerifiedRecord(userId, env);
  if (verified) return canForwardVerifiedMessage(msg, updateId, verified, env);

  if (!env.TURNSTILE_SITEKEY || !env.TURNSTILE_SECRET) {
    throw new Error("Turnstile is not configured");
  }

  const now = Date.now();
  // 先记录每一个被拦截的更新；验证完成后，重放同一更新不得进入转发路径。
  await env.TOPIC_MAP.put(
    `verify_gate:${userId}:${updateId}`,
    JSON.stringify({ createdAt: now }),
    { expirationTtl: VERIFICATION_GATE_TTL_SECONDS },
  );

  const pendingKey = `verify_pending:${userId}`;
  let pending = await getVerificationJson(pendingKey, env);
  if (!pending || typeof pending.token !== "string" || Number(pending.expiresAt) <= now) {
    pending = {
      token: `${userId}.${crypto.randomUUID()}`,
      updateId,
      expiresAt: now + VERIFICATION_TTL_MS,
      lastSentAt: 0,
    };
  }

  const tokenKey = `verify:${pending.token}`;
  const tokenRecord = await getVerificationJson(tokenKey, env);
  const remainingTtl = Math.max(60, Math.ceil((Number(pending.expiresAt) - now) / 1000));
  if (!tokenRecord || Number(tokenRecord.uid) !== userId || Number(tokenRecord.expiresAt) !== Number(pending.expiresAt)) {
    // 并发请求可能产生不同 token，但每个 token 都独立有效，不会互相覆盖。
    await env.TOPIC_MAP.put(tokenKey, JSON.stringify({
      uid: userId,
      updateId: Number(pending.updateId) || updateId,
      expiresAt: Number(pending.expiresAt),
    }), { expirationTtl: remainingTtl });
  }

  const shouldSend = now - Number(pending.lastSentAt || 0) >= VERIFICATION_RESEND_COOLDOWN_MS;
  // 发送前先保存 pending，失败后重试可复用同一 token。
  await env.TOPIC_MAP.put(pendingKey, JSON.stringify(pending), { expirationTtl: remainingTtl });
  if (!shouldSend) return false;

  const base = (env.PUBLIC_BASE || publicBase || "").replace(/\/$/, "");
  if (!base) throw new Error("PUBLIC_BASE is not configured and request origin is unavailable");
  const link = `${base}/verify?token=${encodeURIComponent(pending.token)}`;
  const res = await tgCall(env, "sendMessage", {
    chat_id: userId,
    text: `⚠️ 请先完成人机验证：<a href="${escapeHtml(link)}">点击前往</a>\n\n验证链接 15 分钟内有效。验证完成后，请回到 Telegram 发送新消息。`,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  });

  if (!res.ok) {
    const errorCode = Number(res.error_code || 0);
    if (errorCode >= 400 && errorCode < 500 && errorCode !== 429) {
      // 永久错误不再触发 webhook 无限重试；冷却后可由新消息再次尝试。
      pending.lastSentAt = Date.now();
      await env.TOPIC_MAP.put(pendingKey, JSON.stringify(pending), { expirationTtl: remainingTtl });
      console.error("verification link permanent delivery failure", { error_code: errorCode });
      return false;
    }
    throw new Error(`sendMessage verification link failed: ${res.error_code || "unknown"} ${res.description || ""}`);
  }

  pending.lastSentAt = Date.now();
  await env.TOPIC_MAP.put(pendingKey, JSON.stringify(pending), { expirationTtl: remainingTtl });
  return false;
}

async function getVerificationJson(key, env) {
  const raw = await env.TOPIC_MAP.get(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    // KV 读写异常仍会抛出；这里仅将损坏数据视为可重建的验证记录。
    return null;
  }
}

async function getVerifiedRecord(userId, env) {
  const raw = await env.TOPIC_MAP.get(`verified:${userId}`);
  if (!raw) return null;
  // 仅明确兼容旧版本写入的 "1"，损坏或未知状态必须重新验证，不能放行。
  if (raw === "1") return { legacy: true };
  try {
    const record = JSON.parse(raw);
    if (record && Number.isFinite(Number(record.verifiedAt))) return record;
  } catch {}
  return null;
}

async function canForwardVerifiedMessage(msg, updateId, verified, env) {
  if (verified.legacy) return true;
  if (updateId <= Number(verified.verifiedThroughUpdateId || 0)) return false;

  const gate = await env.TOPIC_MAP.get(`verify_gate:${msg.chat.id}:${updateId}`);
  if (gate) return false;

  // 门控记录过期或 KV 尚未同步时，使用消息原始时间兜底，宁可拦截也不误发旧消息。
  const messageTime = Number(msg.date) * 1000;
  if (!Number.isFinite(messageTime) || !Number.isFinite(Number(verified.verifiedAt))) return false;
  return messageTime > Number(verified.verifiedAt);
}

async function completeVerification(token, env) {
  const record = await getVerificationJson(`verify:${token}`, env);
  if (!record || !Number.isSafeInteger(Number(record.uid))) {
    return { ok: false, error: "验证链接无效或已过期，请返回 Telegram 重新获取" };
  }
  if (record.expiresAt && Number(record.expiresAt) <= Date.now()) {
    return { ok: false, error: "验证链接已过期，请返回 Telegram 重新获取" };
  }

  const userId = Number(record.uid);
  const existing = await getVerifiedRecord(userId, env);
  if (!existing) {
    await env.TOPIC_MAP.put(`verified:${userId}`, JSON.stringify({
      verifiedAt: Date.now(),
      verifiedThroughUpdateId: Number(record.updateId) || 0,
    }));
  }

  // 状态提交后的清理失败不影响验证结果，剩余 token 会按 TTL 自动过期。
  try {
    await env.TOPIC_MAP.delete(`verify:${token}`);
    const pendingKey = `verify_pending:${userId}`;
    const pending = await getVerificationJson(pendingKey, env);
    if (pending && pending.token === token) await env.TOPIC_MAP.delete(pendingKey);
  } catch (error) {
    console.error("verification token cleanup failed", { message: error instanceof Error ? error.message : String(error) });
  }
  return { ok: true, userId };
}

async function handleVerifySubmit(request, env) {
  if (!env.TURNSTILE_SECRET || !env.TURNSTILE_SITEKEY) {
    return renderVerifyView({ title: "验证未配置", message: "请联系管理员完成 Turnstile 配置。", statusCode: 500 });
  }

  const form = await request.formData();
  const responseToken = form.get("cf-turnstile-response");
  const token = form.get("token");
  if (!responseToken || !token) {
    return renderVerifyView({ title: "验证参数不完整", message: "请刷新页面或返回 Telegram 重新获取链接。", statusCode: 400 });
  }

  const verifyResponse = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: responseToken }),
  });
  const verification = await verifyResponse.json();
  const expectedHostname = new URL(env.PUBLIC_BASE || request.url).hostname;
  if (!verification.success || verification.hostname !== expectedHostname) {
    return renderVerifyView({ title: "人机验证未通过", message: "请返回 Telegram 重新打开链接后再试。", statusCode: 400 });
  }

  const completion = await completeVerification(token, env);
  if (!completion.ok) {
    return renderVerifyView({ title: "验证链接已失效", message: completion.error, statusCode: 410 });
  }

  // 验证状态已经持久化；通知失败不能回滚状态，也不能导致旧 Telegram 更新被转发。
  try {
    const notice = await tgCall(env, "sendMessage", {
      chat_id: completion.userId,
      text: "✅ 人机验证成功，请回到 Telegram 发送新消息。",
    });
    if (!notice.ok) console.error("verification confirmation failed", { error_code: notice.error_code });
  } catch (error) {
    console.error("verification confirmation failed", { message: error.message });
  }

  return renderVerifyView({ title: "验证成功", message: "请回到 Telegram 发送新消息。" });
}

function renderVerifyPage(url, env) {
  const token = url.searchParams.get("token") || "";
  if (!token) {
    return renderVerifyView({ title: "验证链接无效", message: "请返回 Telegram 重新获取验证链接。", statusCode: 400 });
  }
  if (!env.TURNSTILE_SITEKEY || !env.TURNSTILE_SECRET) {
    return renderVerifyView({ title: "验证未配置", message: "请联系管理员完成 Turnstile 配置。", statusCode: 500 });
  }

  const content = `<form method="POST" action="/verify">
    <div class="cf-turnstile" data-sitekey="${escapeHtml(env.TURNSTILE_SITEKEY)}"></div>
    <input type="hidden" name="token" value="${escapeHtml(token)}">
    <button type="submit">提交验证</button>
  </form>
  <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>`;
  return renderVerifyView({ title: "请完成人机验证", message: "验证完成后，请回到 Telegram 发送新消息。", content });
}

function renderVerifyView({ title, message, content = "", statusCode = 200 }) {
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>${escapeHtml(title)}</title>
  <style>
    body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f5f7fb;color:#172033;font:16px system-ui,sans-serif}
    main{width:min(440px,90vw);padding:32px;box-sizing:border-box;background:#fff;border-radius:18px;box-shadow:0 16px 50px #17203318}
    h1{font-size:24px;margin-top:0}p{color:#526079;line-height:1.6}form{display:grid;gap:22px;margin-top:24px}
    button{border:0;border-radius:10px;padding:13px;background:#3460ff;color:#fff;font-size:16px;cursor:pointer}
  </style>
</head>
<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>${content}</main></body>
</html>`;
  return new Response(html, { status: statusCode, headers: { "content-type": "text/html; charset=utf-8" } });
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);
}

// 按 thread_id 反查用户
async function findUserByThread(threadId, env) {
  const list = await env.TOPIC_MAP.list({ prefix: "user:" });
  for (const { name } of list.keys) {
    const rec = await env.TOPIC_MAP.get(name, { type: "json" });
    if (rec && Number(rec.thread_id) === Number(threadId)) return Number(name.slice("user:".length));
  }
  return null;
}

// ---------------- 媒体组批量发送：攒到 10 张，或 2 秒未追加则发送 ----------------
async function handleMediaGroup(msg, env, ctx, { direction, targetChat, threadId }) {
  const groupId = msg.media_group_id;
  const key = `mg:${direction}:${groupId}`;
  const now = Date.now();

  const item = extractMedia(msg, direction, msg.chat.id, msg.message_id);
  if (!item) {
    console.log("media group item unsupported, fallback single", { groupId });
    return direction === "p2t"
      ? tgCall(env, "forwardMessage", { chat_id: targetChat, from_chat_id: msg.chat.id, message_id: msg.message_id, message_thread_id: threadId })
      : tgCall(env, "copyMessage", { chat_id: targetChat, from_chat_id: msg.chat.id, message_id: msg.message_id });
  }

  let rec = await env.TOPIC_MAP.get(key, { type: "json" });
  if (!rec) rec = { direction, targetChat, threadId, items: [], last_ts: now };

  rec.items.push(item);
  rec.last_ts = now;
  await env.TOPIC_MAP.put(key, JSON.stringify(rec), { expirationTtl: 60 });
  console.log("media group buffered", { key, count: rec.items.length });
  scheduleMediaGroupFlush(ctx, env, key, now);

  // 满 10 张立即发送
  if (rec.items.length >= 10) {
    await flushMediaGroup(rec, env, key);
    await env.TOPIC_MAP.delete(key);
  }
}

function extractMedia(msg, direction, fromChatId, messageId) {
  if (msg.photo && msg.photo.length) {
    const best = msg.photo[msg.photo.length - 1];
    return { type: "photo", file_id: best.file_id, caption: msg.caption || "", from_chat_id: fromChatId, message_id: messageId };
  }
  if (msg.video) return { type: "video", file_id: msg.video.file_id, caption: msg.caption || "", from_chat_id: fromChatId, message_id: messageId };
  if (msg.document) return { type: "document", file_id: msg.document.file_id, caption: msg.caption || "", from_chat_id: fromChatId, message_id: messageId };
  return null;
}

// 遍历所有 mg:*，超过 2 秒未追加就发送
async function flushExpiredMediaGroups(env, now) {
  const list = await env.TOPIC_MAP.list({ prefix: "mg:" });
  for (const { name } of list.keys) {
    const rec = await env.TOPIC_MAP.get(name, { type: "json" });
    if (!rec || !rec.items || !rec.items.length) {
      await env.TOPIC_MAP.delete(name);
      continue;
    }
    if (now - (rec.last_ts || 0) > 2000) { // 2秒未追加，认为该组结束
      await flushMediaGroup(rec, env, name);
      await env.TOPIC_MAP.delete(name);
    }
  }
}

async function flushMediaGroup(rec, env, key) {
  if (rec.items.length === 1) {
    // 单条，用普通 copy/forward
    const it = rec.items[0];
    if (rec.direction === "p2t") {
      await tgCall(env, "forwardMessage", {
        chat_id: rec.targetChat,
        from_chat_id: it.from_chat_id,
        message_id: it.message_id,
        message_thread_id: rec.threadId,
      });
    } else {
      await tgCall(env, "copyMessage", {
        chat_id: rec.targetChat,
        from_chat_id: it.from_chat_id,
        message_id: it.message_id,
      });
    }
    console.log("flushMediaGroup single", { key });
    return;
  }

  if (rec.direction === "p2t") {
    await forwardMediaGroupToTopic(rec, env);
  } else {
    await sendMediaGroupToUser(rec, env);
  }
  console.log("flushMediaGroup batch forwarded", { key, count: rec.items.length, direction: rec.direction });
}

function scheduleMediaGroupFlush(ctx, env, key, expectedTs) {
  if (!ctx || typeof ctx.waitUntil !== "function") return;
  ctx.waitUntil(
    (async () => {
      await delay(2100);
      const rec = await env.TOPIC_MAP.get(key, { type: "json" });
      if (!rec || !rec.items || !rec.items.length) return;
      if ((rec.last_ts || 0) !== expectedTs) return;
      await flushMediaGroup(rec, env, key);
      await env.TOPIC_MAP.delete(key);
    })()
  );
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function forwardMediaGroupToTopic(rec, env) {
  const fromChatId = rec.items[0].from_chat_id;
  const sameSource = rec.items.every((it) => it.from_chat_id === fromChatId);
  if (sameSource) {
    const res = await tgCall(env, "forwardMessages", {
      chat_id: rec.targetChat,
      from_chat_id: fromChatId,
      message_thread_id: rec.threadId,
      message_ids: rec.items.map((it) => it.message_id),
    });
    if (res.ok) return;
    console.log("forwardMessages failed, fallback to single forwards", { error_code: res.error_code, description: res.description });
  }
  for (const it of rec.items) {
    await tgCall(env, "forwardMessage", {
      chat_id: rec.targetChat,
      from_chat_id: it.from_chat_id,
      message_id: it.message_id,
      message_thread_id: rec.threadId,
    });
  }
}

async function sendMediaGroupToUser(rec, env) {
  const media = rec.items.map((it, idx) => ({
    type: it.type,
    media: it.file_id,
    caption: idx === 0 ? it.caption : undefined,
  }));
  const res = await tgCall(env, "sendMediaGroup", {
    chat_id: rec.targetChat,
    media,
  });
  if (res.ok) return;

  console.log("sendMediaGroup to user failed, fallback to copy", { error_code: res.error_code, description: res.description });
  for (const it of rec.items) {
    const copyRes = await tgCall(env, "copyMessage", {
      chat_id: rec.targetChat,
      from_chat_id: it.from_chat_id,
      message_id: it.message_id,
    });
    if (!copyRes.ok) {
      await tgCall(env, "forwardMessage", {
        chat_id: rec.targetChat,
        from_chat_id: it.from_chat_id,
        message_id: it.message_id,
      });
    }
  }
}
