import test from "node:test";
import assert from "node:assert/strict";
import { estimateRequest, estimateCompletionTokens } from "../src/estimate.mjs";

const OPTS = { defaultOutputTokens: 8192, maxOutputTokens: 10000 };

test("input estimate grows with the whole request body", () => {
  const small = estimateRequest({ model: "m", messages: [{ role: "user", content: "hi" }], max_tokens: 10 }, "/v1/chat/completions", OPTS);
  const big = estimateRequest({ model: "m", messages: [{ role: "user", content: "x".repeat(30000) }], max_tokens: 10 }, "/v1/chat/completions", OPTS);
  assert.ok(big.inputTokens > small.inputTokens * 100);
  assert.equal(small.outputTokens, 10);
  assert.equal(small.holdTokens, small.inputTokens + 10);
});

test("missing output limit uses the conservative default and reports the field to inject", () => {
  const e = estimateRequest({ model: "m", messages: [] }, "/v1/chat/completions", OPTS);
  assert.equal(e.outputTokens, 8192);
  assert.ok(e.holdTokens >= 8192);
  assert.equal(e.outputField, "max_tokens");
  assert.equal(e.outputValue, 8192);
  assert.equal(e.outputInjected, true);
});

test("endpoint-appropriate output fields are honored", () => {
  const chat = estimateRequest({ max_completion_tokens: 321 }, "/v1/chat/completions", OPTS);
  assert.equal(chat.outputTokens, 321);
  assert.equal(chat.outputField, "max_completion_tokens");
  assert.equal(chat.outputInjected, false);
  const resp = estimateRequest({ max_output_tokens: 654 }, "/v1/responses", OPTS);
  assert.equal(resp.outputTokens, 654);
  assert.equal(resp.outputField, "max_output_tokens");
  const missingResp = estimateRequest({}, "/v1/responses", OPTS);
  assert.equal(missingResp.outputField, "max_output_tokens");
  assert.equal(missingResp.outputInjected, true);
});

test("n multiplies the output bound", () => {
  assert.equal(estimateRequest({ max_tokens: 100, n: 3 }, "/v1/completions", OPTS).outputTokens, 300);
});

test("embeddings have no generation output bound", () => {
  assert.equal(estimateRequest({ model: "m", input: "hello" }, "/v1/embeddings", OPTS).outputTokens, 0);
});

test("invalid, conflicting, misplaced or excessive output limits fail closed", () => {
  for (const body of [{ max_tokens: 0 }, { max_tokens: -1 }, { max_tokens: "100" },
    { max_tokens: 10001 }, { max_tokens: 100, n: 101 }, { max_tokens: 100, n: 0 },
    { max_tokens: 100, max_completion_tokens: 100 }, { max_output_tokens: 100 },
    { max_tokens: Number.MAX_SAFE_INTEGER + 1 }]) {
    assert.throws(() => estimateRequest(body, "/v1/chat/completions", OPTS), (e) => e.status === 400, JSON.stringify(body));
  }
  assert.throws(() => estimateRequest({ max_tokens: 10 }, "/v1/responses", OPTS), (e) => e.status === 400);
  assert.throws(() => estimateRequest({ max_tokens: 10 }, "/v1/embeddings", OPTS), (e) => e.status === 400);
  assert.throws(() => estimateRequest({ max_tokens: 10, n: 2 }, "/v1/responses", OPTS), (e) => e.status === 400);
});

test("invalid configured bounds fail closed", () => {
  assert.throws(() => estimateRequest({}, "/v1/chat/completions", { defaultOutputTokens: 0 }), (e) => e.status === 500);
  assert.throws(() => estimateRequest({}, "/v1/chat/completions", { defaultOutputTokens: 10, maxOutputTokens: 9 }), (e) => e.status === 500);
});

test("unserializable request bodies fail closed", () => {
  const circular = {}; circular.self = circular;
  assert.throws(() => estimateRequest(circular, "/v1/chat/completions", OPTS), (e) => e.status === 400);
});

test("input estimate is byte-based, not UTF-16 character based", () => {
  const ascii = estimateRequest({ messages: [{ content: "a".repeat(900) }] }, "/v1/chat/completions", OPTS);
  const cjk = estimateRequest({ messages: [{ content: "漢".repeat(900) }] }, "/v1/chat/completions", OPTS);
  assert.ok(cjk.inputTokens > ascii.inputTokens * 2.5, "UTF-8 CJK must reserve far more than ASCII");
});

test("completion output estimate reads assistant text and reasoning", () => {
  const text = JSON.stringify({
    choices: [
      { message: { content: "a".repeat(400) } },
      { message: { reasoning_content: "b".repeat(200) } },
    ],
    output_text: "c".repeat(100),
  });
  const out = estimateCompletionTokens(text);
  assert.equal(out, Math.ceil((400 + 200 + 100) / 2));
});

test("completion estimate includes nested Responses output and tool arguments", () => {
  const text = JSON.stringify({
    output: [
      { type: "message", content: [{ type: "output_text", text: "d".repeat(80) }] },
      { type: "function_call", arguments: "e".repeat(40) },
    ],
    choices: [{ message: { tool_calls: [{ function: { arguments: "f".repeat(20) } }] } }],
  });
  assert.equal(estimateCompletionTokens(text), Math.ceil(140 / 2));
  assert.ok(estimateCompletionTokens(JSON.stringify({ unknown_shape: "x".repeat(100) })) >= 50);
});

test("completion estimate ignores unrelated response metadata", () => {
  const text = JSON.stringify({ id: "resp_test", output: [{ type: "reasoning", summary: [{ text: "internal" }] }] });
  assert.equal(estimateCompletionTokens(text), 1);
});

test("empty response estimates at least one completion token", () => {
  assert.equal(estimateCompletionTokens(""), 1);
  assert.equal(estimateCompletionTokens("not-json"), 4);
});
