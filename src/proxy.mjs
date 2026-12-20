// proxy.mjs — forward an OpenAI-compatible request upstream and account for tokens.
//
// Streaming: bytes are piped to the client as they arrive (no buffering) while a
// tee parses SSE lines for the final `usage` chunk. `stream_options.include_usage`
// is injected so 9router emits usage even when the client didn't ask for it.
//
// Accounting is delegated to db.settleUsage, which writes the cycle counters,
// per-key usage and request_log in ONE transaction. The reservation itself is
// released exactly once by the caller's finally block.

import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { settleUsage } from "./db.mjs";
import { buckets } from "./ratelimit.mjs";
import { estimateCompletionTokens } from "./estimate.mjs";

export const liveBus = new EventEmitter();
liveBus.setMaxListeners(200);
const activeRequests = new Map();
const recentLive = [];

const sanitizeLiveFor = (item, includeAdminFields) => includeAdminFields ? { ...item } : {
  id: item.id,
  key_name: item.key_name,
  model: item.model,
  stream: item.stream,
  started_at: item.started_at,
  finished_at: item.finished_at ?? null,
  status: item.status,
  input_tokens: item.input_tokens,
  output_tokens: item.output_tokens,
  total_tokens: item.total_tokens ?? (item.input_tokens + item.output_tokens),
  latency_ms: item.latency_ms ?? null,
  estimated: !!item.estimated,
};

export function snapshotLive({ userId = null, admin = false } = {}) {
  const filter = (r) => admin || (userId && r.user_id === userId);
  return {
    active: [...activeRequests.values()].filter(filter).map((r) => sanitizeLiveFor(r, admin)),
    recent: recentLive.filter(filter).slice(0, 6).map((r) => sanitizeLiveFor(r, admin)),
  };
}
export { sanitizeLiveFor };

const UPSTREAM = process.env.UPSTREAM_URL || "http://127.0.0.1:20128";
const MASTER_KEY = process.env.NINE_ROUTER_KEY || "";
const TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS || 300_000);

// In-flight quota reservations keyed by the accounting owner (legacy key id or
// user+cycle for tenant keys). Synchronous check-and-reserve is what prevents
// N concurrent requests from all passing against the same stored total.
const inflight = new Map();
export const reserved = (owner) => inflight.get(owner) || 0;
export const reserve = (owner, n) => inflight.set(owner, (inflight.get(owner) || 0) + n);
export const release = (owner, n) => {
  const left = (inflight.get(owner) || 0) - n;
  if (left > 0) inflight.set(owner, left); else inflight.delete(owner);
};

export function buildUpstreamRequest(req, bodyBuf, parsedBody = null, upstreamPath = null) {
  let body = parsedBody;
  let needsSerialize = false;
  if (!body || typeof body !== "object") {
    body = {};
    try { body = JSON.parse(bodyBuf.toString("utf8")); } catch { /* passthrough */ }
  }
  if (body && typeof body === "object" && Array.isArray(body.messages) && body.stream === true) {
    if (!body.stream_options?.include_usage) {
      body = { ...body, stream_options: { ...(body.stream_options || {}), include_usage: true } };
      needsSerialize = true;
    }
  }
  const targetPath = upstreamPath || req.url;
  const serialized = (req.method === "GET" || req.method === "HEAD")
    ? undefined
    : (needsSerialize || !bodyBuf?.length ? JSON.stringify(body) : bodyBuf);
  return {
    url: UPSTREAM.replace(/\/$/, "") + targetPath,
    init: {
      method: req.method,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${MASTER_KEY}`,
      },
      body: serialized,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
    parsed: body,
  };
}

const SANITIZE_PATTERNS = [
  /\[[^\]]*\/[^\]]*\]/g,
  /https?:\/\/\S+/g,
  /\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g,
  /\b(host\.docker\.internal|localhost|127\.0\.0\.1)\b/gi,
];
const sanitizeMessage = (raw, fallback = "Upstream request failed.") => {
  let m = typeof raw === "string" ? raw : "";
  for (const re of SANITIZE_PATTERNS) m = m.replace(re, "");
  m = m.replace(/\s{2,}/g, " ").trim();
  if (m.length < 12 || /codebuddy|openrouter|anthropic|openai-compatible/i.test(m)) m = "";
  return m ? `${fallback} ${m}`.trim() : fallback;
};

const sseUsage = (chunk) => {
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

const hasTokenUsage = (u) => {
  if (!u || typeof u !== "object") return false;
  return ["prompt_tokens", "input_tokens", "completion_tokens", "output_tokens", "total_tokens"]
    .some((k) => Number.isFinite(u[k]) && u[k] > 0);
};

/**
 * Runs one proxied request. Writes the response directly to `res`.
 * `gate` = { key, userId, cycleId, reservedTokens, owner, kind }.
 */
export async function proxyRequest(req, res, gate, bodyBuf) {
  const started = Date.now();
  const reqId = randomUUID();
  const key = gate.key;
  const { url, init, parsed } = buildUpstreamRequest(req, bodyBuf, gate.parsedBody, gate.upstreamPath);
  const isStream = parsed?.stream === true;
  const model = parsed?.model ?? null;
  const echoModel = gate.requestedModel || model || null;
  const displayModel = echoModel || "unknown";
  const reservedInput = Math.max(1, gate.inputTokens || 1);
  const extraTake = Math.max(0, reservedInput - (gate.tpsPreTaken || 0));
  const preTps = buckets.take(key.id, key.tps, extraTake);
  const tpsReserved = (gate.tpsPreTaken || 0) + extraTake;

  const liveItem = {
    id: reqId,
    user_id: gate.userId ?? null,
    user_email: gate.userEmail ?? null,
    key_name: key.name || key.key_prefix || "key",
    model: displayModel,
    target: model || displayModel,
    stream: isStream,
    started_at: started,
    status: "live",
    input_tokens: reservedInput,
    output_tokens: 0,
    estimated: true,
  };
  activeRequests.set(reqId, liveItem);
  liveBus.emit("live", { type: "start", item: { ...liveItem } });

  let settled = false;
  const settle = (usage, { status, error = null, estimated = false } = {}) => {
    if (settled) return;
    settled = true;
    activeRequests.delete(reqId);
    const latency = Date.now() - started;
    settleUsage({
      key, userId: gate.userId ?? null, cycleId: gate.cycleId ?? null, usage,
      status, model, stream: isStream, latency_ms: latency,
      error, estimated,
    });
    if (key.tps) buckets.settle(key.id, key.tps,
      Math.max(tpsReserved, usage?.total_tokens || 0), tpsReserved);
    const inTok = usage?.prompt_tokens ?? usage?.input_tokens ?? 0;
    const outTok = usage?.completion_tokens ?? usage?.output_tokens ?? 0;
    const doneItem = {
      ...liveItem,
      status: status ?? 200,
      input_tokens: inTok,
      output_tokens: outTok,
      total_tokens: usage?.total_tokens ?? (inTok + outTok),
      latency_ms: latency,
      estimated: !!estimated,
      error: error || null,
      finished_at: Date.now(),
    };
    recentLive.unshift(doneItem);
    if (recentLive.length > 20) recentLive.length = 20;
    liveBus.emit("live", { type: "done", item: doneItem });
  };

  let upstream;
  try {
    upstream = await fetch(url, init);
  } catch (err) {
    const msg = err?.name === "TimeoutError" ? "upstream timeout" : "upstream unreachable";
    settle(null, { status: 502, error: msg });
    res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: msg, type: "upstream_error" } }));
    return { status: 502 };
  }

  const headers = {};
  for (const [k, v] of upstream.headers) {
    if (!["connection", "transfer-encoding", "keep-alive", "content-encoding", "content-length"].includes(k)) headers[k] = v;
  }
  if (key.tps) headers["x-ratelimit-remaining"] = String(preTps.remaining ?? 0);
  if (key.rpm) headers["x-ratelimit-limit"] = String(key.rpm);

  let usage = null;

  // Errors are buffered and sanitized even when the client requested a stream:
  // an upstream can answer `stream:true` with a JSON error naming its provider.
  if (upstream.status >= 400 || !isStream || !upstream.body) {
    const text = await upstream.text();
    let parsedOut = null;
    let strippedDone = false;
    try { parsedOut = JSON.parse(text); } catch { /* not json */ }
    if (!parsedOut && !isStream && upstream.status < 400) {
      const stripped = text.replace(/\s*data:\s*\[DONE\]\s*$/i, "");
      if (stripped !== text) {
        try {
          parsedOut = JSON.parse(stripped);
          strippedDone = true;
        } catch { /* not json */ }
      }
    }
    if (parsedOut?.usage && hasTokenUsage(parsedOut.usage)) usage = parsedOut.usage;
    if (upstream.status >= 400) {
      const msg = sanitizeMessage(parsedOut?.error?.message || text, "Upstream request failed.");
      const clean = JSON.stringify({ error: {
        message: msg,
        type: upstream.status === 429 ? "rate_limit_error" : "upstream_error",
        param: null, code: null } });
      settle(usage, { status: upstream.status, error: msg });
      res.writeHead(upstream.status, { ...headers, "content-type": "application/json", "content-length": Buffer.byteLength(clean) });
      res.end(clean);
      return { status: upstream.status, usage, latency: Date.now() - started };
    }
    let outText = text;
    if (parsedOut && typeof parsedOut === "object") {
      const changedModel = Boolean(echoModel && "model" in parsedOut && parsedOut.model !== echoModel);
      if (changedModel) parsedOut.model = echoModel;
      if (changedModel || strippedDone) outText = JSON.stringify(parsedOut);
    }
    if (!usage) {
      // A successful completion without usage is still billable work. Never
      // record zero: estimate the prompt from the admitted request bound and the
      // completion from the response text, and mark the row estimated.
      const prompt = Math.max(1, gate.inputTokens || reservedInput);
      const completion = estimateCompletionTokens(outText);
      usage = { prompt_tokens: prompt, completion_tokens: completion,
                total_tokens: prompt + completion, estimated: true };
    }
    // settle BEFORE the client is told we are done: a crash here cannot lose tokens
    settle(usage, { status: upstream.status, estimated: !!usage.estimated });
    res.writeHead(upstream.status, headers);
    res.end(outText);
    return { status: upstream.status, usage, latency: Date.now() - started };
  }

  // streaming success
  res.writeHead(upstream.status, headers);
  const reader = upstream.body.getReader();
  const decoder = new StringDecoder("utf8");
  let tail = "";
  let sseBuf = "";
  let outChars = 0;
  let lastProgressAt = 0;
  let hasEmitted = false;
  let aborted = false;
  let clientGone = false;
  const processSseLine = (line) => {
    const t = line.trim();
    if (!t.startsWith("data:")) return line;
    const p = t.slice(5).trim();
    if (!p || p === "[DONE]") return line;
    try {
      const j = JSON.parse(p);
      const c = j?.choices?.[0]?.delta?.content;
      if (typeof c === "string") outChars += c.length;
      if (echoModel && j && typeof j === "object" && "model" in j && j.model !== echoModel) {
        j.model = echoModel;
        return "data: " + JSON.stringify(j) + (line.endsWith("\r") ? "\r" : "");
      }
    } catch { /* partial */ }
    return line;
  };
  const maybeEmitProgress = () => {
    const now = Date.now();
    if (now - lastProgressAt < 250) return;
    lastProgressAt = now;
    const estOut = outChars ? Math.ceil(outChars / 4) : 0;
    if (estOut !== liveItem.output_tokens) {
      liveItem.output_tokens = estOut;
      liveBus.emit("live", { type: "progress", item: { ...liveItem } });
    }
  };
  const onClose = () => {
    if (res.writableEnded) return;
    clientGone = true;
    reader.cancel().catch(() => {});
  };
  res.on("close", onClose);
  res.on("error", onClose);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (clientGone || res.destroyed || res.socket?.destroyed) {
        throw Object.assign(new Error("client disconnected"), { clientGone: true });
      }
      const txt = decoder.write(Buffer.from(value));
      if (txt.length) hasEmitted = true;
      sseBuf += txt;
      const lines = sseBuf.split("\n");
      sseBuf = lines.pop();
      for (const line of lines) {
        const outLine = processSseLine(line) + "\n";
        if (!res.write(outLine)) { /* backpressure; chunks are small */ }
        tail = (tail + outLine).slice(-8192);
      }
      maybeEmitProgress();
    }
  } catch {
    aborted = true;
    try { await reader.cancel(); } catch { /* already gone */ }
  }

  res.off("close", onClose);
  res.off("error", onClose);
  const rem = decoder.end();
  if (rem) sseBuf += rem;
  if (sseBuf) {
    const outLine = processSseLine(sseBuf);
    if (!aborted && !clientGone && !res.writableEnded) res.write(outLine);
    tail = (tail + outLine).slice(-8192);
  }
  if (clientGone) aborted = true;
  usage = sseUsage(tail);
  if (usage && !hasTokenUsage(usage)) usage = null;
  if (!usage && (aborted || hasEmitted)) {
    const estPrompt = Math.max(reservedInput, gate.inputTokens || 0);
    const estOut = Math.max(outChars ? Math.ceil(outChars / 4) : 0, aborted ? 1 : 0);
    usage = { prompt_tokens: estPrompt, completion_tokens: estOut,
              total_tokens: estPrompt + estOut, estimated: true };
  }

  if (aborted) {
    settle(usage, { status: 499, error: "stream aborted by client (usage estimated)", estimated: true });
    if (res.writableEnded === false) res.end();
    return { status: 499, usage, aborted: true };
  }

  settle(usage, { status: upstream.status, estimated: !!usage?.estimated });
  res.end();
  return { status: upstream.status, usage, latency: Date.now() - started };
}
