export type ResponseUsage = { input: number; output: number; cacheRead?: number; cacheWrite?: number };

export function responseStats(raw: unknown) {
  if (!raw || typeof raw !== "object") return;
  const { input, output, cacheRead, cacheWrite } = raw as ResponseUsage;
  const valid = (n: number) => Number.isSafeInteger(n) && n >= 0;
  if (![input, output, cacheRead ?? 0, cacheWrite ?? 0].every(valid)) return;
  const totalInput = input + (cacheRead ?? 0) + (cacheWrite ?? 0);
  if (!totalInput && !output) return;
  return {
    totalInput, output, cacheRead, cacheWrite,
    hitRate: totalInput && cacheRead != null ? (100 * cacheRead / totalInput).toFixed(1) + "%" : "—",
  };
}

// Count the row payload only. Tool diagnostics and binary attachments aren't prompt text.
export function trajectoryText(data: Record<string, unknown>) {
  const text = (value: unknown): string => typeof value === "string" ? value : JSON.stringify(value) ?? "";
  const tool = ({name, args, result}: Record<string, unknown>) => {
    const body = result && typeof result === "object" && "content" in result ? result.content : result;
    const output = Array.isArray(body) ? body.map(block => block?.text ?? (typeof block === "string" ? block : "")).join("") : text(body);
    return [name, text(args), output].filter(Boolean).join("\n");
  };
  if (data.type === "active_tool_call") return tool(data);
  if (Array.isArray(data.toolCalls) && data.toolCalls.length) return data.toolCalls.map(tool).join("\n");
  if (Array.isArray(data.items)) {
    if (!data.items.length) return "";
    return text(data.items.map(({sourceInfo, ...item}) => item));
  }
  return text(data.content);
}
