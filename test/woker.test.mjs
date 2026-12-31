import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const source = fs.readFileSync(new URL("../woker.js", import.meta.url), "utf8");
const worker = (await import(`data:text/javascript,${encodeURIComponent(source)}`)).default;
const TURNSTILE_SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

function createHarness() {
  const values = new Map();
  const expirations = new Map();
  const updateDates = new Map();
  const calls = [];
  let nextThreadId = 100;
  let nextUpdateId = 1;
  let nextTelegramFailure = null;
  let turnstileSuccess = true;
  let turnstileHostname = "worker.example";
  let now = 1_800_000_000_000;

  function purgeExpired(key) {
    const expiresAt = expirations.get(key);
    if (expiresAt !== undefined && expiresAt <= now) {
      values.delete(key);
      expirations.delete(key);
    }
  }

  const kv = {
    async get(key, options) {
      purgeExpired(key);
      const value = values.get(key);
      if (value == null) return null;
      return options?.type === "json" ? JSON.parse(value) : value;
    },
    async put(key, value, options) {
      values.set(key, String(value));
      if (options?.expirationTtl) {
        expirations.set(key, now + options.expirationTtl * 1000);
      } else {
        expirations.delete(key);
      }
    },
    async delete(key) {
      values.delete(key);
      expirations.delete(key);
    },
    async list({ prefix = "" } = {}) {
      for (const key of values.keys()) purgeExpired(key);
      return {
        keys: [...values.keys()]
          .filter((key) => key.startsWith(prefix))
          .map((name) => ({ name })),
      };
    },
  };

  const env = {
    TOPIC_MAP: kv,
    BOT_TOKEN: "test-token",
    BOT_ID: "999",
    SUPERGROUP_ID: "-1001",
    TURNSTILE_SITEKEY: "test-site-key",
    TURNSTILE_SECRET: "test-secret",
    PUBLIC_BASE: "https://worker.example",
  };

  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  Date.now = () => now;
  globalThis.fetch = async (url, options) => {
    if (url === TURNSTILE_SITEVERIFY_URL) {
      return new Response(JSON.stringify({
        success: turnstileSuccess,
        hostname: turnstileHostname,
      }));
    }

    const body = JSON.parse(options.body);
    const method = url.split("/").pop();
    calls.push({ method, body });

    if (nextTelegramFailure?.method === method) {
      const failure = nextTelegramFailure;
      nextTelegramFailure = null;
      if (failure.kind === "network") throw new Error("injected network failure");
      if (failure.kind === "429") {
        return new Response(JSON.stringify({
          ok: false,
          error_code: 429,
          description: "Too Many Requests",
          parameters: { retry_after: 1 },
        }));
      }
      if (failure.kind === "403") {
        return new Response(JSON.stringify({
          ok: false,
          error_code: 403,
          description: "Forbidden: bot was blocked by the user",
        }));
      }
    }

    const result = method === "createForumTopic"
      ? { message_thread_id: nextThreadId++ }
      : {};
    return new Response(JSON.stringify({ ok: true, result }));
  };

  function verificationCalls() {
    return calls.filter(({ method, body }) =>
      method === "sendMessage" && body.text.includes("/verify?token="));
  }

  function tokenFromCall(call) {
    const match = call.body.text.match(/[?&]token=([^"&]+)/);
    assert.ok(match, "验证消息中应包含 token");
    return decodeURIComponent(match[1]);
  }

  return {
    values,
    calls,
    env,
    restore() {
      globalThis.fetch = originalFetch;
      Date.now = originalNow;
    },
    advanceTime(ms) {
      now += ms;
    },
    setTurnstileSuccess(value) {
      turnstileSuccess = value;
    },
    setTurnstileHostname(value) {
      turnstileHostname = value;
    },
    failNextTelegram(method, kind) {
      nextTelegramFailure = { method, kind };
    },
    getPending(userId = 42) {
      const raw = values.get(`verify_pending:${userId}`);
      return raw ? JSON.parse(raw) : null;
    },
    getVerified(userId = 42) {
      const raw = values.get(`verified:${userId}`);
      return raw ? JSON.parse(raw) : null;
    },
    getVerificationToken() {
      const pending = verificationCalls().at(-1);
      assert.ok(pending, "应发送验证链接");
      return tokenFromCall(pending);
    },
    getVerificationTokens() {
      return verificationCalls().map(tokenFromCall);
    },
    verificationCallCount() {
      return verificationCalls().length;
    },
    async send(text, { updateId, messageId, userId = 42, date } = {}) {
      const id = updateId ?? nextUpdateId++;
      nextUpdateId = Math.max(nextUpdateId, id + 1);
      const messageDate = date ?? updateDates.get(id) ?? Math.floor(now / 1000);
      updateDates.set(id, messageDate);
      const request = new Request("https://worker.example/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: id,
          message: {
            chat: { id: userId, type: "private" },
            from: { id: userId, first_name: "测试用户" },
            message_id: messageId ?? id,
            date: messageDate,
            text,
          },
        }),
      });
      return worker.fetch(request, env, { waitUntil() {} });
    },
    async verify(token) {
      const request = new Request("https://worker.example/verify", {
        method: "POST",
        body: new URLSearchParams({
          token,
          "cf-turnstile-response": "test-turnstile-response",
        }),
      });
      return worker.fetch(request, env, { waitUntil() {} });
    },
    async verifyPage(token) {
      const request = new Request(`https://worker.example/verify?token=${encodeURIComponent(token)}`);
      return worker.fetch(request, env, { waitUntil() {} });
    },
  };
}

async function withHarness(callback) {
  const harness = createHarness();
  try {
    await callback(harness);
  } finally {
    harness.restore();
  }
}

test("未验证消息不转发，Turnstile 通过后才允许新消息", async () => {
  await withHarness(async (harness) => {
    await harness.send("/start");
    const token = harness.getVerificationToken();
    assert.equal(harness.calls.some(({ method }) => method === "forwardMessage"), false);

    const page = await harness.verifyPage(token);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /cf-turnstile/);

    await harness.send("仍未验证");
    assert.equal(harness.verificationCallCount(), 1, "冷却期内不应重复发送链接");
    assert.equal(harness.calls.some(({ method }) => method === "forwardMessage"), false);

    assert.equal((await harness.verify(token)).status, 200);
    assert.ok(harness.getVerified().verifiedAt);

    harness.advanceTime(2000);
    await harness.send("你好");
    assert.equal(harness.calls.at(-2).method, "createForumTopic");
    assert.equal(harness.calls.at(-1).method, "forwardMessage");
    assert.equal(harness.calls.at(-1).body.message_id, 3);
  });
});

test("Turnstile 失败不会写入验证状态或放行消息", async () => {
  await withHarness(async (harness) => {
    await harness.send("需要验证");
    const token = harness.getVerificationToken();
    harness.setTurnstileSuccess(false);

    assert.equal((await harness.verify(token)).status, 400);
    assert.equal(harness.values.has("verified:42"), false);
    await harness.send("仍不能转发");
    assert.equal(harness.calls.some(({ method }) => method === "forwardMessage"), false);
  });
});

test("Turnstile hostname 不匹配时拒绝验证", async () => {
  await withHarness(async (harness) => {
    await harness.send("需要验证");
    const token = harness.getVerificationToken();
    harness.setTurnstileHostname("evil.example");

    assert.equal((await harness.verify(token)).status, 400);
    assert.equal(harness.values.has("verified:42"), false);
  });
});

test("验证前的更新在验证完成后重放也不会误转发", async () => {
  await withHarness(async (harness) => {
    await harness.send("验证前消息", { updateId: 1, messageId: 1 });
    const token = harness.getVerificationToken();
    assert.equal((await harness.verify(token)).status, 200);

    await harness.send("验证前消息", { updateId: 1, messageId: 1 });
    assert.equal(harness.calls.some(({ method }) => method === "forwardMessage"), false);

    harness.advanceTime(2000);
    await harness.send("验证后的新消息", { updateId: 2, messageId: 2 });
    const forwards = harness.calls.filter(({ method }) => method === "forwardMessage");
    assert.deepEqual(forwards.map(({ body }) => body.message_id), [2]);
  });
});

test("门控记录缺失时仍按消息时间拦截验证前旧消息", async () => {
  await withHarness(async (harness) => {
    await harness.send("验证入口", { updateId: 1, messageId: 1 });
    const token = harness.getVerificationToken();
    assert.equal((await harness.verify(token)).status, 200);

    await harness.send("未被记录的旧消息", {
      updateId: 2,
      messageId: 2,
      date: Math.floor((Date.now() - 1000) / 1000),
    });
    assert.equal(harness.calls.some(({ method }) => method === "forwardMessage"), false);

    harness.advanceTime(2000);
    await harness.send("真正的新消息", { updateId: 3, messageId: 3 });
    assert.equal(harness.calls.at(-1).body.message_id, 3);
  });
});

for (const failureKind of ["429", "network"]) {
  test(`验证链接投递 ${failureKind} 失败后安全重试并复用 token`, async () => {
    await withHarness(async (harness) => {
      harness.failNextTelegram("sendMessage", failureKind);
      const first = await harness.send("第一条消息", { updateId: 1, messageId: 1 });
      assert.equal(first.status, 500);
      const firstToken = harness.getVerificationToken();
      assert.equal(harness.getPending().lastSentAt, 0);

      const retry = await harness.send("第一条消息", { updateId: 1, messageId: 1 });
      assert.equal(retry.status, 200);
      assert.equal(harness.getVerificationToken(), firstToken);
      assert.equal(harness.verificationCallCount(), 2);

      assert.equal((await harness.verify(firstToken)).status, 200);
      harness.advanceTime(2000);
      await harness.send("新消息", { updateId: 2, messageId: 2 });
      const forwards = harness.calls.filter(({ method }) => method === "forwardMessage");
      assert.deepEqual(forwards.map(({ body }) => body.message_id), [2]);
    });
  });
}

test("永久投递错误返回成功并进入冷却，避免 webhook 无限重试", async () => {
  await withHarness(async (harness) => {
    harness.failNextTelegram("sendMessage", "403");
    const response = await harness.send("第一条消息", { updateId: 1 });
    assert.equal(response.status, 200);
    assert.ok(harness.getPending().lastSentAt > 0);

    await harness.send("第一条消息", { updateId: 1 });
    assert.equal(harness.verificationCallCount(), 1);
    assert.equal(harness.values.has("verified:42"), false);
    assert.equal(harness.calls.some(({ method }) => method === "forwardMessage"), false);
  });
});

test("并发首消息产生的独立 token 均有效且不会互相覆盖", async () => {
  await withHarness(async (harness) => {
    await Promise.all([
      harness.send("并发消息一", { updateId: 1, messageId: 1 }),
      harness.send("并发消息二", { updateId: 2, messageId: 2 }),
    ]);
    const tokens = harness.getVerificationTokens();
    assert.equal(tokens.length, 2);
    assert.equal(new Set(tokens).size, 2);
    assert.ok(harness.values.has("verify_gate:42:1"));
    assert.ok(harness.values.has("verify_gate:42:2"));

    assert.equal((await harness.verify(tokens[0])).status, 200);
    const firstVerifiedAt = harness.getVerified().verifiedAt;
    harness.advanceTime(1000);
    assert.equal((await harness.verify(tokens[1])).status, 200);
    assert.equal(harness.getVerified().verifiedAt, firstVerifiedAt, "重复验证不能回退或覆盖状态");

    await Promise.all([
      harness.send("并发消息一", { updateId: 1, messageId: 1 }),
      harness.send("并发消息二", { updateId: 2, messageId: 2 }),
    ]);
    assert.equal(harness.calls.some(({ method }) => method === "forwardMessage"), false);

    harness.advanceTime(2000);
    await harness.send("验证后消息", { updateId: 3, messageId: 3 });
    assert.equal(harness.calls.at(-1).body.message_id, 3);
  });
});

test("过期链接被拒绝且不能放行消息", async () => {
  await withHarness(async (harness) => {
    await harness.send("需要验证");
    const token = harness.getVerificationToken();
    harness.advanceTime(901000);

    assert.equal((await harness.verify(token)).status, 410);
    assert.equal(harness.values.has("verified:42"), false);
  });
});

test("损坏的 pending 和 token JSON 会自动重建而不是持续 500", async () => {
  await withHarness(async (harness) => {
    harness.values.set("verify_pending:42", "not-json");
    const first = await harness.send("触发 pending 重建", { updateId: 1 });
    assert.equal(first.status, 200);
    const token = harness.getVerificationToken();

    harness.values.set(`verify:${token}`, "broken-json");
    harness.advanceTime(61000);
    const repaired = await harness.send("触发 token 重建", { updateId: 2 });
    assert.equal(repaired.status, 200);
    assert.equal(harness.getVerificationToken(), token);
    assert.equal((await harness.verify(token)).status, 200);
  });
});

test("损坏或未知的验证状态必须失败关闭并重新验证", async () => {
  await withHarness(async (harness) => {
    harness.values.set("verified:42", "corrupted-state");
    await harness.send("不能直接信任的消息");
    assert.equal(harness.verificationCallCount(), 1);
    assert.equal(harness.calls.some(({ method }) => method === "forwardMessage"), false);
  });
});

test("旧版 KV 已验证用户无需重新验证", async () => {
  await withHarness(async (harness) => {
    harness.values.set("verified:42", "1");
    await harness.send("老用户消息");
    assert.equal(harness.verificationCallCount(), 0);
    assert.equal(harness.calls.at(-1).method, "forwardMessage");
  });
});

test("旧版有效 Turnstile token 仍可完成验证", async () => {
  await withHarness(async (harness) => {
    harness.values.set("verify:legacy-token", JSON.stringify({ uid: 42 }));
    assert.equal((await harness.verify("legacy-token")).status, 200);
    assert.ok(harness.getVerified().verifiedAt);
    assert.equal(harness.values.has("verify:legacy-token"), false);

    harness.advanceTime(2000);
    await harness.send("迁移后的新消息");
    assert.equal(harness.calls.at(-1).method, "forwardMessage");
  });
});

test("已验证用户不能被任意伪造 token 重复触发通知", async () => {
  await withHarness(async (harness) => {
    await harness.send("需要验证");
    const token = harness.getVerificationToken();
    assert.equal((await harness.verify(token)).status, 200);
    const callCount = harness.calls.length;

    assert.equal((await harness.verify("42.forged-token")).status, 410);
    assert.equal(harness.calls.length, callCount);
  });
});
