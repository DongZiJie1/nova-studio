function display(value: unknown): string {
  if (typeof value === "string") {
    if (!/^\s*[{[]/.test(value)) return value;
    try {
      return JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      return value;
    }
  }
  return JSON.stringify(value, null, 2);
}

export function JsonSample({ text, line, partial }: { text: string; line: number; partial: boolean }) {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return (
      <article className="json-sample">
        <header>
          第 {line} 行 · {partial ? "预览已截断" : text.trim() ? "JSON 格式错误" : "空行"}
        </header>
        <code>{text}</code>
      </article>
    );
  }
  const record: Record<string, unknown> =
    value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const input = ["source_text", "input", "text", "prompt", "instruction", "question"].find((k) => k in record);
  const output = ["reference", "response", "output", "answer", "completion", "target"].find((k) => k in record);
  const structured = Boolean(input || output);
  const extra = Object.entries(record).filter(([k]) => !["id", "task", "domain", input, output].includes(k));
  return (
    <article className="json-sample">
      <header>
        <span>#{line}</span>
        {record.id != null && <strong>{display(record.id)}</strong>}
        {["task", "domain"].map(
          (k) =>
            record[k] != null && (
              <span key={k} title={k}>
                {display(record[k])}
              </span>
            ),
        )}
      </header>
      {structured ? (
        <div className="json-pair">
          {input && (
            <section>
              <h4>输入文本</h4>
              <div>{display(record[input])}</div>
            </section>
          )}
          {output && (
            <section>
              <h4>参考答案</h4>
              <code>{display(record[output])}</code>
            </section>
          )}
        </div>
      ) : (
        <code>{display(value)}</code>
      )}
      {structured && extra.length > 0 && (
        <details>
          <summary>{extra.some(([k]) => k === "prompt") ? "查看提示词和其他字段" : "查看其他字段"}</summary>
          {extra.map(([k, v]) => (
            <section key={k}>
              <h4>{k}</h4>
              <code>{display(v)}</code>
            </section>
          ))}
        </details>
      )}
    </article>
  );
}
