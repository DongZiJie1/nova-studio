import assert from "node:assert/strict";
import { test } from "node:test";
import { attentionMessage } from "../src/stores/attention-message.ts";

test("merged bot byline stays out of Markdown and copied text", () => {
  const body = "**更新**\n\n- 岗位\n- 博客";
  assert.deepEqual(attentionMessage("【Bot 汇报 · 岗位助手、观察员】\n\n" + body), {
    proactive: true,
    authorLabel: "Nova · Bot 汇报 · 岗位助手、观察员",
    content: body,
  });
});

test("Nova and old messages keep their full body", () => {
  const content = "待办提醒\n【Bot 汇报 · 示例】\n\n原文";
  assert.deepEqual(attentionMessage(content), { proactive: true, authorLabel: "Nova · 主动关注", content });
});
