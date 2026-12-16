// Studio's display-only timeline entries preserve the byline as plain text.
export function attentionMessage(text: string) {
  const header = /^【Bot 汇报 · ([^\r\n]+)】\n\n/.exec(text);
  return {
    proactive: true,
    authorLabel: header ? `Nova · Bot 汇报 · ${header[1]}` : "Nova · 主动关注",
    content: header ? text.slice(header[0].length) : text,
  };
}
