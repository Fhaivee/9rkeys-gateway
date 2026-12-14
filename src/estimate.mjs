// estimate.mjs — conservative pre-flight token bounds.
//
// The reservation gate must know more than a fixed floor: the request body and
// the requested maximum output are the only honest information available before
// the upstream answers. Missing output limits are bounded by a configured default
// and that bound is injected into the forwarded request. This is still an
// estimate, not a hard cap against a dishonest upstream or tokenizer differences.

export const GENERATION_ROUTES = new Set([
  "/v1/chat/completions", "/v1/completions", "/v1/responses",
]);

const OUTPUT_FIELDS = {
  "/v1/chat/completions": ["max_tokens", "max_completion_tokens"],
  "/v1/completions": ["max_tokens"],
  "/v1/responses": ["max_output_tokens"],
};
const DEFAULT_OUTPUT_FIELD = {
  "/v1/chat/completions": "max_tokens",
  "/v1/completions": "max_tokens",
  "/v1/responses": "max_output_tokens",
};
const ALL_OUTPUT_FIELDS = ["max_tokens", "max_completion_tokens", "max_output_tokens"];

const bad = (message) => Object.assign(new Error(message), { status: 400 });

export function estimateRequest(parsed, path, {
  defaultOutputTokens = 8192,
  maxOutputTokens = 131072,
} = {}) {
  const body = parsed && typeof parsed === "object" ? parsed : {};
  if (!Number.isSafeInteger(defaultOutputTokens) || defaultOutputTokens <= 0) {
    throw Object.assign(new Error("default output bound must be a positive safe integer"), { status: 500 });
  }
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < defaultOutputTokens) {
    throw Object.assign(new Error("max output bound must be a safe integer >= default"), { status: 500 });
  }
  let outputTokens = 0;
  let outputField = null;
  let outputValue = 0;
  let outputInjected = false;

  if (GENERATION_ROUTES.has(path)) {
    const allowed = OUTPUT_FIELDS[path];
    for (const field of ALL_OUTPUT_FIELDS) {
      if (body[field] != null && !allowed.includes(field)) {
        throw bad(`${field} is not a valid output limit for ${path}`);
      }
    }
    const present = allowed.filter((field) => body[field] != null);
    if (present.length > 1) throw bad("conflicting output limit fields");
    outputField = present[0] || DEFAULT_OUTPUT_FIELD[path];
    const requested = present.length ? body[outputField] : defaultOutputTokens;
    outputInjected = present.length === 0;
    if (!Number.isSafeInteger(requested) || requested <= 0) {
      throw bad("max output tokens must be a positive safe integer");
    }
    const n = body.n == null ? 1 : body.n;
    if (!Number.isSafeInteger(n) || n < 1 || n > 16) {
      throw bad("n must be a safe integer between 1 and 16");
    }
    if (path === "/v1/responses" && body.n != null) throw bad("n is not supported by /v1/responses");
    outputTokens = requested * n;
    outputValue = requested;
    if (outputTokens > maxOutputTokens) {
      throw bad(`requested output exceeds the ${maxOutputTokens} token bound`);
    }
  } else {
    for (const field of ALL_OUTPUT_FIELDS) {
      if (body[field] != null) throw bad(`${field} is not valid for ${path}`);
    }
  }

  // Whole-body UTF-8 byte count. /2 is deliberately conservative versus the
  // usual bytes/4 heuristic, but tokenizers differ; this is not a guarantee.
  let bytes = 0;
  try { bytes = Buffer.byteLength(JSON.stringify(body), "utf8"); }
  catch { throw bad("request body is not JSON-serializable"); }
  const inputTokens = Math.max(1, Math.ceil(bytes / 2)) + 32;

  return { inputTokens, outputTokens, holdTokens: inputTokens + outputTokens,
    outputField, outputValue, outputInjected };
}

// Used only when a 2xx non-stream response omits the usage object. Never record
// zero for a successful completion.
export function estimateCompletionTokens(raw) {
  let text = "";
  if (typeof raw === "string") text = raw;
  else if (raw && typeof raw === "object") {
    try { text = JSON.stringify(raw); } catch { text = ""; }
  }
  if (!text) return 1;
  let outBytes = 0;
  let recognized = false;
  const addText = (v) => {
    if (typeof v === "string") { outBytes += Buffer.byteLength(v, "utf8"); return; }
    if (Array.isArray(v)) { for (const item of v) addText(item); return; }
    if (v && typeof v === "object") {
      for (const key of ["content", "text", "output_text"]) {
        if (key in v) addText(v[key]);
      }
    }
  };
  const addToolCalls = (v) => {
    for (const call of Array.isArray(v) ? v : []) {
      const fn = call?.function || call;
      if (typeof fn?.arguments === "string") outBytes += Buffer.byteLength(fn.arguments, "utf8");
    }
  };

  let parsed = null;
  try { parsed = typeof raw === "string" ? JSON.parse(raw) : raw; } catch { /* plain text */ }
  if (parsed && typeof parsed === "object") {
    if (Array.isArray(parsed.choices)) {
      recognized = true;
      for (const choice of parsed.choices) {
        const m = choice?.message || choice?.delta || {};
        addText(m.content); addText(m.reasoning_content); addText(m.reasoning); addText(m.text);
        addToolCalls(m.tool_calls);
        if (m.function_call) { recognized = true; addToolCalls([m.function_call]); }
      }
    }
    if (Array.isArray(parsed.output)) {
      recognized = true;
      for (const item of parsed.output) {
        if (item?.type === "message" || item?.type === "output_text") addText(item.content ?? item.text);
        else if (item?.type === "function_call") addToolCalls([item]);
      }
    }
    if (typeof parsed.output_text === "string") { recognized = true; addText(parsed.output_text); }
    if (typeof parsed.completion === "string") { recognized = true; addText(parsed.completion); }
    if (Array.isArray(parsed.tool_calls)) { recognized = true; addToolCalls(parsed.tool_calls); }
    if (parsed.function_call) { recognized = true; addToolCalls([parsed.function_call]); }
    if (outBytes === 0 && !recognized) {
      // Unknown response shape: fall back to its serialized bytes rather than
      // silently billing the completion as one token.
      try { outBytes = Buffer.byteLength(JSON.stringify(parsed), "utf8"); } catch { outBytes = 0; }
    }
  } else if (typeof raw === "string") {
    outBytes = Buffer.byteLength(raw, "utf8");
  }
  return Math.max(1, Math.ceil(outBytes / 2));
}
