import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const source = fs.readFileSync(new URL("../woker.js", import.meta.url), "utf8");
const module = await import(`data:text/javascript,${encodeURIComponent(source)}`);
const worker = module.default;
const { VerificationCoordinator } = module;
const TURNSTILE_SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

function createHarness() {
  const values = new Map();
  const calls = [];
  const coordinators = new Map();
  const stores = new Map();
  let nextThreadId = 100;
  let nextUpdateId = 1;
  let nextTelegramFailure = null;
  let turnstileSuccess = true;

  const kv = {
    async get(key, options) {
      const value = values.get(key);
      if (value == null) return null;
      return options?.type === "json" ? JSON.parse(value) : value;
    },
    async put(key, value) {
      values.set(key, String(value));
    },
    async delete(key) {
      values.delete(key);
    },
    async list({ prefix = "" } = {}) {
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

  const namespace = {
    idFromName(name) {
      return String(name);
    },
    get(id) {
      if (!coordinators.has(id)) {
        const storage = new Map();
        stores.set(id, storage);
        let queue = Promise.resolve();
        const ctx = {
          storage: {
            async get(key) {
              const value = storage.get(key);
              return value === undefined ? undefined : structuredClone(value);
            },
            async put(key, value) {
              storage.set(key, structuredClone(value));
            },
          },
          blockConcurrencyWhile(callback) {
            const result = queue.then(callback, callback);
            queue = result.catch(() => {});
            return result;
          },
        };
        coordinators.set(id, new VerificationCoordinator(ctx, env));
      }
      const coordinator = coordinators.get(id);
      return {
        fetch(input, init) {
          return coordinator.fetch(new Request(input, init));
        },
      };
    },
  };
  env.VERIFICATION_COORDINATOR = namespace;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (url === TURNSTILE_SITEVERIFY_URL) {
      return new Response(JSON.stringify({ success: turnstileSuccess }));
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
    },
    setTurnstileSuccess(value) {
      turnstileSuccess = value;
    },
    failNextTelegram(method, kind) {
      nextTelegramFailure = { method, kind };
    },
    getState(userId = 42) {
      return stores.get(String(userId))?.get("state");
    },
    getVerificationToken() {
      const pending = verificationCalls().at(-1);
      assert.ok(pending, "应发送验证链接");
      return tokenFromCall(pending);
    },
    verificationCallCount() {
      return verificationCalls().length;
    },
    async send(text, { updateId, messageId, userId = 42 } = {}) {
      const id = updateId ?? nextUpdateId++;
      nextUpdateId = Math.max(nextUpdateId, id + 1);
      const request = new Request("https://worker.example/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: id,
          message: {
            chat: { id: userId, type: "private" },
            from: { id: userId, first_name: "测试用户" },
            message_id: messageId ?? id,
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

    const verified = await harness.verify(token);
    assert.equal(verified.status, 200);
    assert.equal(harness.getState().verified, true);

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

    const response = await harness.verify(token);
    assert.equal(response.status, 400);
    assert.equal(harness.getState().verified, false);

    await harness.send("仍不能转发");
    assert.equal(harness.calls.some(({ method }) => method === "forwardMessage"), false);
  });
});

test("验证前的更新在验证完成后重放也不会误转发", async () => {
  await withHarness(async (harness) => {
    await harness.send("验证前消息", { updateId: 1, messageId: 1 });
    const token = harness.getVerificationToken();
    assert.equal((await harness.verify(token)).status, 200);

    await harness.send("验证前消息", { updateId: 1, messageId: 1 });
    assert.equal(harness.calls.some(({ method }) => method === "forwardMessage"), false);

    await harness.send("验证后的新消息", { updateId: 2, messageId: 2 });
    const forwards = harness.calls.filter(({ method }) => method === "forwardMessage");
    assert.deepEqual(forwards.map(({ body }) => body.message_id), [2]);
  });
});

for (const failureKind of ["429", "network"]) {
  test(`验证链接投递 ${failureKind} 失败后安全重试并复用 token`, async () => {
    await withHarness(async (harness) => {
      harness.failNextTelegram("sendMessage", failureKind);
      const first = await harness.send("第一条消息", { updateId: 1, messageId: 1 });
      assert.equal(first.status, 500);
      const firstToken = harness.getVerificationToken();
      assert.equal(harness.getState().pending.lastSentAt, 0);

      const retry = await harness.send("第一条消息", { updateId: 1, messageId: 1 });
      assert.equal(retry.status, 200);
      assert.equal(harness.getVerificationToken(), firstToken);
      assert.equal(harness.verificationCallCount(), 2);

      assert.equal((await harness.verify(firstToken)).status, 200);
      await harness.send("新消息", { updateId: 2, messageId: 2 });
      const forwards = harness.calls.filter(({ method }) => method === "forwardMessage");
      assert.deepEqual(forwards.map(({ body }) => body.message_id), [2]);
    });
  });
}

test("并发首消息被串行处理，只发一道有效验证链接", async () => {
  await withHarness(async (harness) => {
    await Promise.all([
      harness.send("并发消息一", { updateId: 1, messageId: 1 }),
      harness.send("并发消息二", { updateId: 2, messageId: 2 }),
    ]);
    assert.equal(harness.verificationCallCount(), 1);
    assert.equal(harness.getState().lastGatedUpdateId, 2);

    const token = harness.getVerificationToken();
    assert.equal((await harness.verify(token)).status, 200);
    await Promise.all([
      harness.send("并发消息一", { updateId: 1, messageId: 1 }),
      harness.send("并发消息二", { updateId: 2, messageId: 2 }),
    ]);
    assert.equal(harness.calls.some(({ method }) => method === "forwardMessage"), false);

    await harness.send("验证后消息", { updateId: 3, messageId: 3 });
    assert.equal(harness.calls.at(-1).body.message_id, 3);
  });
});

test("过期链接被拒绝且不能放行消息", async () => {
  await withHarness(async (harness) => {
    await harness.send("需要验证");
    const token = harness.getVerificationToken();
    const originalNow = Date.now;
    try {
      Date.now = () => harness.getState().pending.expiresAt + 1;
      const response = await harness.verify(token);
      assert.equal(response.status, 410);
      assert.equal(harness.getState().verified, false);
    } finally {
      Date.now = originalNow;
    }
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

test("旧版有效 Turnstile token 在迁移后仍可完成验证", async () => {
  await withHarness(async (harness) => {
    harness.values.set("verify:legacy-token", JSON.stringify({ uid: 42 }));
    const response = await harness.verify("legacy-token");
    assert.equal(response.status, 200);
    assert.equal(harness.getState().verified, true);
    assert.equal(harness.values.has("verify:legacy-token"), false);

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

    const forged = await harness.verify("42.forged-token");
    assert.equal(forged.status, 410);
    assert.equal(harness.calls.length, callCount);
  });
});
