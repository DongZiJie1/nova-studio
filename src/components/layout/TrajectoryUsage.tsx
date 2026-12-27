import { useEffect, useRef, useState } from "react";
import { responseStats, trajectoryText } from "../../lib/trajectory-usage";
import type { ExecutionTrace } from "../../lib/rpc-types";

const format = (n?: number) => n == null ? "—" : n.toLocaleString("en-US");

export function TrajectoryUsage({ data, traces, currentModel }: {
  data: unknown; traces: ExecutionTrace[]; currentModel: string;
}) {
  const row = (data ?? {}) as Record<string, unknown>;
  const role = String(row.role ?? row.type);
  const isModel = ["thinking", "assistant", "streaming_thinking", "streaming_assistant"].includes(role);
  const trace = isModel && row.entryId
    ? traces.find(t => t.category === "model" && t.messageEntryId === row.entryId) : undefined;
  const stats = responseStats(trace?.usage) ?? responseStats(row.usage);
  const model = typeof row.model === "string" ? row.model : trace?.model ?? (role.startsWith("streaming_") ? currentModel : "未记录");
  const worker = useRef<Worker | null>(null);
  const [result, setResult] = useState<{ data: unknown; count?: number }>();
  useEffect(() => {
    const instance = new Worker(new URL("../../lib/trajectory-token.worker.ts", import.meta.url), { type: "module" });
    worker.current = instance;
    return () => instance.terminate();
  }, []);
  const sequence = useRef(0);
  useEffect(() => {
    const instance = worker.current!;
    const id = ++sequence.current;
    instance.onmessage = event => {
      if (event.data.id === id) setResult({ data, count: event.data.count });
    };
    instance.onerror = () => setResult({ data });
    instance.postMessage({ id, text: trajectoryText(row) });
  }, [data]);
  return (
    <section className="trajectory-usage" aria-label="Token 用量">
      <div title="按 o200k_base 对本条文本分词，工具包含名称、参数和返回文本。上下文可能重复，不能直接相加。">
        本条文本 · 估算 <strong>{result?.data === data ? format(result?.count) : "…"} tokens</strong>
      </div>
      {isModel && <>
        <div>本次模型调用 <strong>{model}</strong></div>
        {stats ? (
          <dl>
            <div title={`含缓存读取 ${format(stats.cacheRead)}、缓存写入 ${format(stats.cacheWrite)} tokens`}><dt>输入 tokens</dt><dd>{format(stats.totalInput)}</dd></div>
            <div><dt>输出 tokens</dt><dd>{format(stats.output)}</dd></div>
            <div title="缓存读取 ÷ 总输入"><dt>缓存命中率</dt><dd>{stats.hitRate}</dd></div>
          </dl>
        ) : <small>{role.startsWith("streaming_") ? "生成中，等待用量" : "暂无调用用量"}</small>}
        {stats && <small>同一次调用的 THINK 和 ASSISTANT 共享以上统计</small>}
      </>}
    </section>
  );
}
