import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowLeft, Inbox, RefreshCw, Sparkles } from "lucide-react";
import "./inbox.css";

type Entry = {
  id: string;
  created: number;
  retryAt: number;
  expires: number;
  status: "pending" | "ready" | "sent" | "discarded";
  reason: string;
  message?: string;
  event: {
    kind: string;
    source?: string;
    title?: string;
    text?: string;
    summary?: string;
    todo?: { title: string };
    repo?: string;
    tag?: string;
    urgent?: boolean;
    scores?: { importance: number; urgency: number; relevance: number };
  };
};
type Snapshot = { items: Entry[]; sentToday: number; lastAttempt: number; error?: string };
const sources: Record<string, string> = {
  wechat: "公众号阅读员", bot: "Bot", scheduled_task: "定时任务", external: "外部事件", daily_reflection: "每日回顾",
  deadline: "待办管家 · 到期", stalled: "待办管家 · 停滞", github_release: "版本观察员", conversation: "对话跟进助手",
};
const filters = { pending: "待处理", sent: "已采用", discarded: "已过滤", all: "全部" };
const date = (seconds: number) => new Date(seconds * 1000).toLocaleString("zh-CN", {
  month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
});

export function InboxPage({ onBack }: { onBack: () => void }) {
  const [data, setData] = useState<Snapshot>();
  const [filter, setFilter] = useState<keyof typeof filters>("pending");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const sequence = useRef(0);
  const refresh = useCallback(async () => {
    const id = ++sequence.current;
    try {
      const snapshot = await invoke<Snapshot>("inbox_status");
      if (sequence.current === id) {
        setData(snapshot);
        setError("");
      }
    } catch (cause) { if (sequence.current === id) setError(String(cause)); }
  }, []);
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 15000);
    return () => { window.clearInterval(timer); ++sequence.current; };
  }, [refresh]);
  const act = async (id?: string) => {
    setBusy(true);
    setNote(id ? "" : "正在处理消息…");
    try {
      if (id) {
        await invoke("dismiss_inbox_item", { id });
        setNote("已忽略这条消息");
      } else {
        const count = await invoke<number>("curate_inbox");
        setNote(count ? "已向 Nova 主对话发送 " + count + " 条消息" : "本轮没有发送消息");
      }
    } catch (cause) { setNote(String(cause)); }
    finally { await refresh(); setBusy(false); }
  };
  const items = data?.items ?? [];
  const matches = (entry: Entry, tab: string) => tab === "all" || entry.status === tab || (tab === "pending" && entry.status === "ready");
  const rows = items.filter((entry) => matches(entry, filter)).reverse();
  const now = Date.now() / 1000;
  return (
    <section className="todo-page task-page schedule-page inbox-page">
      <header className="task-page-header">
        <div>
          <button className="inbox-back" onClick={onBack}><ArrowLeft size={14} />定时任务</button>
          <h1>主动消息中心</h1>
          <p>今天已发送 {data?.sentToday ?? 0} 条消息 · {data?.lastAttempt ? "上次整理 " + date(data.lastAttempt) : "尚未整理"}</p>
        </div>
        <div className="inbox-actions">
          <button className="task-toolbar-button" aria-label="刷新" disabled={busy} onClick={() => void refresh()}><RefreshCw size={15} /></button>
          <button className="todo-primary-button" disabled={busy || !items.some((e) => matches(e, "pending") && e.retryAt <= now)}
            onClick={() => void act()}><Sparkles size={15} />立即整理</button>
        </div>
      </header>
      <p className="inbox-hint">自定义 Bot 自主决定是否发送，原文优先投递。其他线索通常等候 30 分钟再整理。自动推送时段 09:00–22:00，所有来源每天合计最多 10 条，批次间隔至少 2 小时。手动整理不受时段和间隔限制，每次最多 2 条，计入每日额度。</p>
      <nav aria-label="按处理状态筛选">
        {(Object.keys(filters) as Array<keyof typeof filters>).map((tab) =>
          <button key={tab} aria-pressed={filter === tab} onClick={() => setFilter(tab)}>
            {filters[tab]} <span>{items.filter((item) => matches(item, tab)).length}</span>
          </button>)}
      </nav>
      {(note || error || data?.error) && <p role="status" className="inbox-hint">{error || data?.error || note}</p>}
      <ol className="schedule-list">
        {!rows.length && <li className="inbox-empty"><Inbox size={28} />{data ? "暂无" + (filter === "all" ? "" : filters[filter]) + "消息" : "正在读取…"}</li>}
        {rows.map(({ event: ev, ...entry }) => (
          <li key={entry.id} className="inbox-item">
            <div className="inbox-meta">
              {ev.urgent && <strong>优先</strong>}
              <span>{sources[ev.kind] ?? ev.kind}</span>
              <span>{ev.title || ev.source || ev.repo}</span>
              {ev.scores && <span>重要性 {ev.scores.importance} · 紧急性 {ev.scores.urgency} · 相关性 {ev.scores.relevance}</span>}
              <time>{date(entry.created)}</time>
            </div>
            <p>{ev.summary || ev.text || ev.todo?.title || ev.tag}</p>
            {entry.message && <details><summary>查看已发送内容</summary><p>{entry.message}</p></details>}
            <footer>
              <span>{entry.status === "pending" ? entry.retryAt > now ? "延后至 " + date(entry.retryAt) : (ev.kind === "bot" ? "等待发送 · " : "等待整理 · ") + date(entry.expires) + " 到期"
                : entry.status === "ready" ? "等待发送" : (entry.status === "sent" ? "已采用 · " : "已过滤 · ") + entry.reason}</span>
              {entry.status === "pending" && <button disabled={busy} onClick={() => void act(entry.id)}>忽略</button>}
            </footer>
          </li>
        ))}
      </ol>
    </section>
  );
}
