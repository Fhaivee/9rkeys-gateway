// cycle.mjs — pure monthly anniversary cycle arithmetic.
//
// The anchor is an exact instant. Its *local* calendar day/time is the
// anniversary. Short months clamp to their last day, but the stored anchor day
// is never changed, so Jan 31 → Feb 28 → Mar 31 (never drifts to the 28th).
//
// Asia/Jakarta has no DST. UTC is supported for explicit compatibility. Any
// other identifier is rejected rather than silently treated as UTC.

const ZONE_OFFSET_SECONDS = {
  "Asia/Jakarta": 7 * 3600,
  "UTC": 0,
};

export function zoneOffsetSeconds(timezone) {
  if (!Object.hasOwn(ZONE_OFFSET_SECONDS, timezone)) {
    throw new Error(`unsupported CYCLE_TIMEZONE ${timezone}; expected Asia/Jakarta or UTC`);
  }
  return ZONE_OFFSET_SECONDS[timezone];
}

const DAY_MS = 86_400_000;

export function daysInMonth(year, month /* 1-12 */) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function localParts(instant, timezone) {
  const off = zoneOffsetSeconds(timezone) * 1000;
  const d = new Date(new Date(instant).getTime() + off);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
    millisecond: d.getUTCMilliseconds(),
  };
}

export function localToInstant(parts, timezone) {
  return new Date(Date.UTC(
    parts.year, parts.month - 1, parts.day,
    parts.hour || 0, parts.minute || 0, parts.second || 0, parts.millisecond || 0,
  ) - zoneOffsetSeconds(timezone) * 1000);
}

// Anchor's local calendar shape, frozen at approval time.
export function anchorShape(anchorAt, timezone) {
  const p = localParts(anchorAt, timezone);
  return {
    day: p.day,
    hour: p.hour,
    minute: p.minute,
    second: p.second,
    millisecond: p.millisecond,
  };
}

// Start instant for cycle `index` (0 = approval instant itself).
export function cycleStart(anchorAt, index, timezone = "Asia/Jakarta") {
  if (!Number.isInteger(index) || index < 0) throw new Error("cycle index must be a non-negative integer");
  zoneOffsetSeconds(timezone);
  if (index === 0) return new Date(anchorAt);
  const a = localParts(anchorAt, timezone);
  const shape = anchorShape(anchorAt, timezone);
  const zeroBased = (a.month - 1) + index;
  const year = a.year + Math.floor(zeroBased / 12);
  const month = (zeroBased % 12) + 1;
  return localToInstant({
    year, month,
    day: Math.min(shape.day, daysInMonth(year, month)),
    hour: shape.hour, minute: shape.minute, second: shape.second, millisecond: shape.millisecond,
  }, timezone);
}

export function cycleRange(anchorAt, index, timezone = "Asia/Jakarta") {
  return {
    start: cycleStart(anchorAt, index, timezone),
    end: cycleStart(anchorAt, index + 1, timezone),
  };
}

// Which cycle contains `now`? Cycles before the anchor do not exist.
export function cycleIndexAt(anchorAt, now = new Date(), timezone = "Asia/Jakarta") {
  const anchor = new Date(anchorAt);
  const at = new Date(now);
  if (at.getTime() < anchor.getTime()) return -1;

  const a = localParts(anchor, timezone);
  const n = localParts(at, timezone);
  let rough = (n.year - a.year) * 12 + (n.month - a.month);
  if (rough < 0) rough = 0;

  let idx = rough;
  while (idx > 0 && cycleStart(anchor, idx, timezone).getTime() > at.getTime()) idx--;
  while (cycleStart(anchor, idx + 1, timezone).getTime() <= at.getTime()) idx++;
  return idx;
}

export function cycleAt(anchorAt, now = new Date(), timezone = "Asia/Jakarta") {
  const index = cycleIndexAt(anchorAt, now, timezone);
  if (index < 0) return null;
  const { start, end } = cycleRange(anchorAt, index, timezone);
  return { index, start, end, now: new Date(now) };
}

export function nextResetAfter(anchorAt, now = new Date(), timezone = "Asia/Jakarta") {
  const c = cycleAt(anchorAt, now, timezone);
  return c ? c.end : null;
}
