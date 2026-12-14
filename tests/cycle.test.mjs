import test from "node:test";
import assert from "node:assert/strict";
import {
  cycleStart, cycleIndexAt, cycleRange, cycleAt, daysInMonth, localParts,
} from "../src/cycle.mjs";

const TZ = "Asia/Jakarta";
// 2026-01-31 14:00 Asia/Jakarta (UTC+7)
const ANCHOR = "2026-01-31T07:00:00.000Z";
const iso = (d) => d.toISOString();

test("short-month anniversary keeps the original day and returns to it", () => {
  assert.equal(iso(cycleStart(ANCHOR, 0, TZ)), "2026-01-31T07:00:00.000Z");
  assert.equal(iso(cycleStart(ANCHOR, 1, TZ)), "2026-02-28T07:00:00.000Z");
  assert.equal(iso(cycleStart(ANCHOR, 2, TZ)), "2026-03-31T07:00:00.000Z");
  assert.equal(iso(cycleStart(ANCHOR, 3, TZ)), "2026-04-30T07:00:00.000Z");
  assert.equal(iso(cycleStart(ANCHOR, 4, TZ)), "2026-05-31T07:00:00.000Z");
});

test("leap year reaches Feb 29", () => {
  const anchor = "2028-01-31T07:00:00.000Z";
  assert.equal(iso(cycleStart(anchor, 1, TZ)), "2028-02-29T07:00:00.000Z");
  assert.equal(iso(cycleStart(anchor, 2, TZ)), "2028-03-31T07:00:00.000Z");
  assert.equal(daysInMonth(2028, 2), 29);
  assert.equal(daysInMonth(2026, 2), 28);
});

test("cycle index changes exactly at the boundary instant", () => {
  const start1 = Date.parse(cycleStart(ANCHOR, 1, TZ));
  assert.equal(cycleIndexAt(ANCHOR, new Date(start1 - 1), TZ), 0);
  assert.equal(cycleIndexAt(ANCHOR, new Date(start1), TZ), 1);
  assert.equal(cycleIndexAt(ANCHOR, new Date(start1 + 1), TZ), 1);
  const start2 = Date.parse(cycleStart(ANCHOR, 2, TZ));
  assert.equal(cycleIndexAt(ANCHOR, new Date(start2 - 1), TZ), 1);
  assert.equal(cycleIndexAt(ANCHOR, new Date(start2), TZ), 2);
});

test("before approval there is no cycle", () => {
  assert.equal(cycleIndexAt(ANCHOR, new Date("2026-01-31T06:59:59.999Z"), TZ), -1);
  assert.equal(cycleAt(ANCHOR, new Date("2026-01-30T00:00:00Z"), TZ), null);
});

test("missed cycles jump to the correct current index without drift", () => {
  assert.equal(cycleIndexAt(ANCHOR, new Date("2026-06-15T00:00:00Z"), TZ), 4);
  const c = cycleAt(ANCHOR, new Date("2026-06-15T00:00:00Z"), TZ);
  assert.equal(c.index, 4);
  assert.equal(iso(c.start), "2026-05-31T07:00:00.000Z");
  assert.equal(iso(c.end), "2026-06-30T07:00:00.000Z");
});

test("UTC timezone uses the anchor's UTC calendar day", () => {
  const anchor = "2026-01-31T23:30:00.000Z";
  assert.equal(iso(cycleStart(anchor, 1, "UTC")), "2026-02-28T23:30:00.000Z");
  const p = localParts(anchor, "Asia/Jakarta");
  assert.equal(p.day, 1); // 2026-02-01 06:30 Jakarta
});

test("unknown timezone is rejected, not silently treated as UTC", () => {
  assert.throws(() => cycleStart(ANCHOR, 1, "America/New_York"), /unsupported CYCLE_TIMEZONE/);
});

test("cycle range is contiguous", () => {
  const a = cycleRange(ANCHOR, 1, TZ);
  const b = cycleRange(ANCHOR, 2, TZ);
  assert.equal(a.end.getTime(), b.start.getTime());
});
