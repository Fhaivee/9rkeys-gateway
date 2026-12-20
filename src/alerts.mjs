// alerts.mjs - optional fire-and-forget webhook / Telegram notifications.
// Zero DB schema changes; in-memory cooldowns prevent spam.

const ERROR_WINDOW_MS = 5 * 60_000;
const ERROR_THRESHOLD = 3;
const ERROR_COOLDOWN_MS = 15 * 60_000;
const MAX_KEYS = 2000;

export function createAlertManager({
  webhookUrl = process.env.ALERT_WEBHOOK_URL || "",
  telegramToken = process.env.TELEGRAM_BOT_TOKEN || "",
  telegramChatId = process.env.TELEGRAM_CHAT_ID || "",
  fetchImpl = globalThis.fetch,
  nowFn = Date.now,
} = {}) {
  const sent = new Map();
  let errTimestamps = [];

  const configured = () => Boolean(webhookUrl || (telegramToken && telegramChatId));

  const remember = (key, ttlMs) => {
    const now = nowFn();
    const exp = sent.get(key);
    if (exp && exp > now) return false;
    if (sent.size >= MAX_KEYS) {
      for (const [k, v] of sent) if (v <= now) sent.delete(k);
      if (sent.size >= MAX_KEYS) sent.delete(sent.keys().next().value);
    }
    sent.set(key, now + ttlMs);
    return true;
  };

  const dispatch = async (text) => {
    const tasks = [];
    if (webhookUrl) {
      tasks.push(fetchImpl(webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: text, text }),
        signal: AbortSignal.timeout(5000),
      }).catch(() => {}));
    }
    if (telegramToken && telegramChatId) {
      const tgUrl = `https://api.telegram.org/bot${telegramToken}/sendMessage`;
      tasks.push(fetchImpl(tgUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: telegramChatId, text }),
        signal: AbortSignal.timeout(5000),
      }).catch(() => {}));
    }
    await Promise.allSettled(tasks);
  };

  const check = ({ userId = null, userEmail = null, cycle = null, totalTokens = null, status = 200, model = null } = {}) => {
    if (!configured()) return false;
    let triggered = false;
    const who = userEmail || userId || "unknown";

    if (cycle && cycle.monthly_token_allowance > 0 && Number.isFinite(totalTokens)) {
      const pct = Math.round((totalTokens / cycle.monthly_token_allowance) * 100);
      const tier = pct >= 95 ? 95 : pct >= 80 ? 80 : 0;
      if (tier > 0 && remember(`quota:${userId}:${cycle.id}:${tier}`, 31 * 86400_000)) {
        triggered = true;
        void dispatch(`[MAG] Kuota ${who} tembus ${pct}% (${totalTokens}/${cycle.monthly_token_allowance} token).`);
      }
    }

    if (status === 429 || status >= 500) {
      const now = nowFn();
      errTimestamps = errTimestamps.filter((t) => now - t < ERROR_WINDOW_MS);
      errTimestamps.push(now);
      if (errTimestamps.length >= ERROR_THRESHOLD && remember("upstream:err-burst", ERROR_COOLDOWN_MS)) {
        triggered = true;
        void dispatch(`[MAG] Upstream error burst: ${errTimestamps.length} error (terakhir HTTP ${status}, model ${model || "-"}) dalam 5 menit terakhir.`);
      }
    }

    return triggered;
  };

  return { configured, check };
}
