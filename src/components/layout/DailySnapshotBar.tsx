import { RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { requestContextSnapshot } from "../../lib/tauri-bridge";

export function DailySnapshotBar({ agentId, updatedAt, busy }: {
  agentId: string; updatedAt?: string; busy: boolean;
}) {
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (pending === null) return;
    if (updatedAt && updatedAt !== pending) {
      setPending(null);
      return;
    }
    const timer = window.setTimeout(() => {
      setPending(null);
      setError("未收到刷新确认，请稍后重试");
    }, 10000);
    return () => window.clearTimeout(timer);
  }, [updatedAt, pending]);

  async function refresh() {
    setError("");
    setPending(updatedAt ?? "");
    try {
      await requestContextSnapshot(agentId, true);
    } catch (cause) {
      setPending(null);
      setError(String(cause));
    }
  }
  return (
    <div className="daily-snapshot-bar">
      <span aria-live="polite">
        {error || (updatedAt ? "快照更新于 " + new Date(updatedAt).toLocaleString("zh-CN", {hour12:false}) : "当天首次提问时生成快照")}
      </span>
      <button type="button" disabled={busy || pending !== null} onClick={refresh}
        title={busy ? "请等待当前回复结束" : "重新读取长期记忆、近三天待办进度和实验目录，不清空对话"}>
        <RefreshCw size={13} />{pending !== null ? "刷新中…" : "刷新快照"}
      </button>
    </div>
  );
}
