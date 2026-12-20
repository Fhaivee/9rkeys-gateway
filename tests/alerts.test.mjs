import test from "node:test";
import assert from "node:assert/strict";
import { createAlertManager } from "../src/alerts.mjs";

test("alert manager sends quota 80/95 and error burst alerts with cooldowns", async () => {
  const sent = [];
  const fakeFetch = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return { ok: true };
  };
  let now = 1_000_000;
  const mgr = createAlertManager({
    webhookUrl: "https://hooks.example.test/mag",
    telegramToken: "123:abc",
    telegramChatId: "999",
    fetchImpl: fakeFetch,
    nowFn: () => now,
  });

  // 80% alert fires once per cycle/tier
  const cycle = { id: "cyc-1", monthly_token_allowance: 1000 };
  assert.equal(mgr.check({ userId: "u1", userEmail: "a@b.c", cycle, totalTokens: 800, status: 200 }), true);
  assert.equal(mgr.check({ userId: "u1", userEmail: "a@b.c", cycle, totalTokens: 850, status: 200 }), false);
  // 95% alert fires once
  assert.equal(mgr.check({ userId: "u1", userEmail: "a@b.c", cycle, totalTokens: 960, status: 200 }), true);

  // Error burst triggers on 3rd 429/5xx within 5 minutes, then cools down
  assert.equal(mgr.check({ status: 429, model: "Deepseek-4.1-1017" }), false);
  assert.equal(mgr.check({ status: 502, model: "Deepseek-4.1-1017" }), false);
  assert.equal(mgr.check({ status: 500, model: "Deepseek-4.1-1017" }), true);
  assert.equal(mgr.check({ status: 500, model: "Deepseek-4.1-1017" }), false);

  await new Promise((r) => setImmediate(r));
  // 3 alerts x 2 channels (webhook + telegram) = 6 calls
  assert.equal(sent.length, 6);
  assert.match(sent[0].body.text, /80%/);
  assert.match(sent[2].body.text, /96%/);
  assert.match(sent[4].body.text, /Upstream error burst/);

  // Unconfigured manager is a no-op
  const noop = createAlertManager({ webhookUrl: "", telegramToken: "", telegramChatId: "", fetchImpl: fakeFetch });
  assert.equal(noop.configured(), false);
  assert.equal(noop.check({ userId: "u1", cycle, totalTokens: 1000, status: 500 }), false);
});
