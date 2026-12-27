import assert from "node:assert/strict";
import { test } from "node:test";
import { formatMessageTime } from "../src/components/chat/message-time.ts";

test("conversation and notices keep distinct local dates and 24-hour times", () => {
  const previous = process.env.TZ;
  try {
    process.env.TZ = "Asia/Shanghai";
    const now = Date.parse("2027-01-01T00:01:00+08:00");
    const format = (timestamp) => formatMessageTime(timestamp, now);
    assert.equal(format(Date.parse("2026-12-31T15:59:00Z")), "昨天 23:59");
    assert.equal(format(Date.parse("2026-12-30T08:16:00Z")), "前天 16:16");
    assert.equal(format(Date.parse("2026-12-29T15:59:00Z")), "2026-12-29 23:59");
    assert.equal(format(1797263659458), "2026-12-14 23:54");
    assert.equal(format(Date.parse("2026-12-15T02:06:43Z")), "2026-12-15 10:06");
    assert.equal(format(Date.parse("2026-12-16T01:02:21Z")), "2026-12-16 09:02");
    assert.equal(format(Date.parse("2026-12-31T16:00:00Z")), "00:00");
    process.env.TZ = "America/New_York";
    assert.equal(formatMessageTime(Date.parse("2026-03-07T23:59"), Date.parse("2026-03-09T00:01")), "前天 23:59");
    process.env.TZ = "UTC";
    assert.equal(format(1797263659458), "2026-12-14 15:54");
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test("invalid timestamps do not display a fabricated date", () => {
  assert.equal(formatMessageTime(NaN), "时间未知");
});
