import assert from "node:assert/strict";
import { test } from "node:test";
import { responseStats, trajectoryText } from "../src/lib/trajectory-usage.ts";

test("Nova input excludes cache reads and writes", () => {
  const stats = responseStats({ input: 100, cacheRead: 800, cacheWrite: 100, output: 12 });
  assert.equal(stats.totalInput, 1000);
  assert.equal(stats.hitRate, "80.0%");
  assert.equal(stats.output, 12);
});
test("missing usage and cache information are distinct from a cache miss", () => {
  assert.equal(responseStats({ input: 0, output: 0 }), undefined);
  assert.equal(responseStats({ input: 10, output: 1 }).hitRate, "—");
  assert.equal(responseStats({ input: 0, output: 1, cacheRead: 0 }).hitRate, "—");
  assert.equal(responseStats({ input: 10, output: 1, cacheRead: 0 }).hitRate, "0.0%");
});
test("tool text includes arguments and output without internal details or image bytes", () => {
  const call = {name:"read", args:{path:"a"}, result:{content:[{type:"text",text:"ok"},{type:"image",data:"bytes"}], details:"extra"}};
  assert.equal(trajectoryText({toolCalls:[call]}), 'read\n{"path":"a"}\nok');
  assert.equal(trajectoryText({items:[]}), "");
  assert.equal(trajectoryText({content:"正文",usage:{input:100}}), "正文");
});
