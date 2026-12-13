// proxy.mjs — forward an OpenAI-compatible request upstream and account for tokens.
//
// Streaming: bytes are piped to the client as they arrive (no buffering) while a
// tee parses SSE lines for the final `usage` chunk. `stream_options.include_usage`
// is injected so 9router emits usage even when the client didn't ask for it.
// Non-streaming: read JSON, count usage, return it.

import { addUsage, periodKey, logRequest } from "./db.mjs";
// quota reservations are owned by server.mjs (it knows the 8000 floor); this file
// only touches the TPS buckets.
import { buckets } from "./ratelimit.mjs";

const UPSTREAM = process.env.UPSTREAM_URL || "http://127.0.0.1:20128";
const MASTER_KEY = process.env.NINE_ROUTER_KEY || "";
const TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS || 300_000);

// Rough estimate used only for the pre-flight TPS reservation, so a huge prompt
// cannot slip past the bucket before its real cost is known. ~4 chars/token.
const estimateTokens = (body) => {
  try {
    const j = typeof body === "string" ? JSON.parse(body) : body;
    const parts = [];
    if (typeof j.prompt === "string") parts.push(j.prompt);
    for (const m of j.messages || []) parts.push(typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""));
    return Math.max(1, Math.ceil(parts.join(" ").length / 4));
  } catch { return 1; }
};

// In-flight quota reservations. Without these, N concurrent requests all pass the
// pre-flight quota check against the same stored total, then each spends: measured
// 5 parallel calls on a 1,000-token key consumed 38,285 tokens, all HTTP 200.
const inflight = new Map(); // keyId -> reserved tokens
export const reserved = (keyId) => inflight.get(keyId) || 0;
export const reserve = (keyId, n) => inflight.set(keyId, (inflight.get(keyId) || 0) + n);
export const release = (keyId, n) => {
  const left = (inflight.get(keyId) || 0) - n;
  if (left > 0) inflight.set(keyId, left); else inflight.delete(keyId);
};

export function buildUpstreamRequest(req, bodyBuf) {
  let body = {};
  try { body = JSON.parse(bodyBuf.toString("utf8")); } catch { /* passthrough */ }
  if (body && typeof body === "object" && Array.isArray(body.messages)) {
    if (body.stream === true) {
      body.stream_options = { ...(body.stream_options || {}), include_usage: true };
    }
  }
  return {
    url: UPSTREAM.replace(/\/$/, "") + req.url.replace(/^\/v1/, "/v1"),
    init: {
      method: req.method,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${MASTER_KEY}`,
      },
      body: req.method === "GET" || req.method === "HEAD" ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
    parsed: body,
  };
}

// Upstream failures can name the real provider and even its billing URL
// ("[codebuddy-intl/glm-5.2] … codebuddy.ai/profile/usage"). Never forward those.
const SANITIZE_PATTERNS = [
  /\[[^\]]*\/[^\]]*\]/g,                    // [provider/model] tags
  /https?:\/\/\S+/g,                          // any URL
  /\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g,        // IPs
  /\b(host\.docker\.internal|localhost|127\.0\.0\.1)\b/gi,
];
const sanitizeMessage = (raw, fallback = "Upstream request failed.") => {
  let m = typeof raw === "string" ? raw : "";
  for (const re of SANITIZE_PATTERNS) m = m.replace(re, "");
  m = m.replace(/\s{2,}/g, " ").trim();
  // drop the message entirely if it was almost all redacted, or still smells internal
  if (m.length < 12 || /codebuddy|openrouter|anthropic|openai-compatible/i.test(m)) m = "";
  return m ? `${fallback} ${m}`.trim() : fallback;
};

const sseUsage = (chunk) => {
  // scan `data: {...}` lines for a usage object; returns null when absent
  for (const line of chunk.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("data:")) continue;
    const payload = t.slice(5).trim();
    if (payload === "[DONE]") continue;
    try {
      const j = JSON.parse(payload);
      if (j && j.usage && typeof j.usage === "object") return j.usage;
    } catch { /* partial line */ }
  }
  return null;
};

/**
 * Runs one proxied request. Resolves to a summary {status, usage, latency}.
 * Writes the response directly to `res`.
 */
export async function proxyRequest(req, res, key, bodyBuf, allowance = 0) {
  const started = Date.now();
  const pk = periodKey(key.quota_period);
  const { url, init, parsed } = buildUpstreamRequest(req, bodyBuf);
  const isStream = parsed?.stream === true;
  const model = parsed?.model ?? null;

  // TPS: reserve the estimated input cost up front (settled later with the real total)
  const reservedInput = estimateTokens(parsed ?? {});
  const preTps = buckets.take(key.id, key.tps, reservedInput);

  let upstream;
  try {
    upstream = await fetch(url, init);
  } catch (err) {
    const msg = err?.name === "TimeoutError" ? "upstream timeout" : `upstream unreachable: ${err.message}`;
    logRequest({ key_id: key.id, ts: new Date().toISOString(), model, stream: isStream,
      status: 502, latency_ms: Date.now() - started, error: msg });
    res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: msg, type: "upstream_error" } }));
    return { status: 502 };
  }

  // pass upstream status + headers through (minus hop-by-hop)
  const headers = {};
  for (const [k, v] of upstream.headers) {
    if (!["connection", "transfer-encoding", "keep-alive", "content-encoding", "content-length"].includes(k)) headers[k] = v;
  }
  if (key.tps) headers["x-ratelimit-remaining"] = String(preTps.remaining ?? 0);
  if (key.rpm) headers["x-ratelimit-limit"] = String(key.rpm);

  res.writeHead(upstream.status, headers);

  let usage = null;

  if (!isStream || !upstream.body) {
    // non-streaming: buffer, parse, forward
    const text = await upstream.text();
    let parsedOut = null;
    try { parsedOut = JSON.parse(text); } catch { /* not json */ }
    if (parsedOut?.usage) usage = parsedOut.usage;
    if (upstream.status >= 400) {
      // rewrite error bodies so provider names / endpoints never reach the client
      const msg = sanitizeMessage(parsedOut?.error?.message || text, "Upstream request failed.");
      const clean = JSON.stringify({ error: {
        message: msg,
        type: upstream.status === 429 ? "rate_limit_error" : "upstream_error",
        param: null, code: null } });
      res.writeHead(upstream.status, { ...headers, "content-type": "application/json", "content-length": Buffer.byteLength(clean) });
      res.end(clean);
    } else {
      // settle the quota and the log BEFORE the client is told we are done, so a
      // crash here cannot lose accounted tokens
      const p0 = usage?.prompt_tokens ?? usage?.input_tokens ?? 0;
      const c0 = usage?.completion_tokens ?? usage?.output_tokens ?? 0;
      const t0 = usage?.total_tokens ?? (p0 + c0);
      if (usage) {
        addUsage(key.id, pk, { requests: 1, input_tokens: p0, output_tokens: c0, total_tokens: t0 });
        buckets.settle(key.id, key.tps, Math.max(reservedInput, t0), reservedInput);
      }
      logRequest({ key_id: key.id, ts: new Date().toISOString(), model, stream: false,
        status: upstream.status, input_tokens: p0, output_tokens: c0, total_tokens: t0,
        latency_ms: Date.now() - started });
      res.end(text);
      return { status: upstream.status, usage, latency: Date.now() - started };
    }
  } else {
    // streaming: forward each chunk immediately, tee the tail for usage
    const reader = upstream.body.getReader();
    let tail = "";
    let emitted = "";            // everything we actually delivered to the client
    let aborted = false;
    let clientGone = false;
    const onClose = () => {
      if (res.writableEnded) return;
      clientGone = true;
      reader.cancel().catch(() => {});   // unblock a pending read right away
    };
    res.on("close", onClose);
    res.on("error", onClose);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        // `close` is not guaranteed to have fired yet when we get here — measured a
        // run where the socket was already destroyed but the event had not landed, so
        // the stream ran to completion and was billed as a normal 200. Check the flag.
        if (clientGone || res.destroyed || res.socket?.destroyed) {
          throw Object.assign(new Error("client disconnected"), { clientGone: true });
        }
        const buf = Buffer.from(value);
        if (!res.write(buf)) { /* backpressure; keep going, small chunks */ }
        const txt = buf.toString("utf8");
        emitted += txt;
        tail = (tail + txt).slice(-8192);               // remember only the tail
      }
    } catch (err) {
      aborted = true;
      // The client hung up. Usage never arrived, but tokens WERE spent and partly
      // delivered — account for them from what we actually sent, or the quota
      // silently under-counts on every aborted request (measured: 0 recorded).
      try { await reader.cancel(); } catch { /* already gone */ }
    }

    res.off("close", onClose);
    res.off("error", onClose);
    if (clientGone) aborted = true;   // cancel() resolves the read instead of throwing
    usage = sseUsage(tail);
    if (!usage && (aborted || emitted.length)) {
      // estimate from the text we forwarded: count content deltas and prompt
      let outChars = 0;
      for (const line of emitted.split("\n")) {
        const t = line.trim();
        if (!t.startsWith("data:")) continue;
        const p = t.slice(5).trim();
        if (p === "[DONE]") continue;
        try {
          const j = JSON.parse(p);
          const c = j?.choices?.[0]?.delta?.content;
          if (typeof c === "string") outChars += c.length;
        } catch { /* partial */ }
      }
      const estPrompt = Math.max(reservedInput, allowance || 0);
      const estOut = Math.max(outChars ? Math.ceil(outChars / 4) : 0, aborted ? 1 : 0);
      usage = { prompt_tokens: estPrompt, completion_tokens: estOut,
                total_tokens: estPrompt + estOut, estimated: true };
    }
    if (aborted) {
      logRequest({ key_id: key.id, ts: new Date().toISOString(), model, stream: true,
        status: 499, input_tokens: usage?.prompt_tokens ?? 0, output_tokens: usage?.completion_tokens ?? 0,
        total_tokens: usage?.total_tokens ?? 0, latency_ms: Date.now() - started,
        error: "stream aborted by client (usage estimated)" });
      if (res.writableEnded === false) res.end();
      if (usage) {
        addUsage(key.id, pk, { requests: 1, input_tokens: usage.prompt_tokens || 0,
          output_tokens: usage.completion_tokens || 0, total_tokens: usage.total_tokens || 0 });
        buckets.settle(key.id, key.tps, Math.max(reservedInput, usage.total_tokens || 0), reservedInput);
      }
      return { status: 499, usage, aborted: true };
    }
    res.end();
  }

  const prompt = usage?.prompt_tokens ?? usage?.input_tokens ?? 0;
  const completion = usage?.completion_tokens ?? usage?.output_tokens ?? 0;
  const total = usage?.total_tokens ?? (prompt + completion);

  if (usage) {
    addUsage(key.id, pk, { requests: 1, input_tokens: prompt, output_tokens: completion, total_tokens: total });
    buckets.settle(key.id, key.tps, Math.max(reservedInput, total), reservedInput);
  }

  logRequest({ key_id: key.id, ts: new Date().toISOString(), model, stream: isStream,
    status: upstream.status, input_tokens: prompt, output_tokens: completion, total_tokens: total,
    latency_ms: Date.now() - started });

  return { status: upstream.status, usage, latency: Date.now() - started };
}
