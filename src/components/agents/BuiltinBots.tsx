import { WeReadConnection } from "./WeReadConnection";
import { useEffect, useRef, useState } from "react";
import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { BotIcon } from "./BotIcon";
import { ListChecks, Info, X, Clock3, ChevronDown, Plus, Trash2 } from "lucide-react";
import "./builtin-bots.css";

type CheckProgress = { name: string; current: number; total: number; index?: number; phase?: "fetch" | "review" };
const focusLimit = 800;
type Source = { name: string; article: string; feed: string };
type Config = { enabled: boolean; hours: number; focus: string; sources: Source[] };
type Log = {
  name: string;
  at: number;
  status: string;
  detail: string;
  url?: string;
  references?: { name: string; title: string; url: string }[];
  review?: { score: number; reason: string; summary: string; change?: string };
};
type Snapshot = {
  authExpired?: boolean;
  config: Config;
  last: number;
  next?: number;
  logs: Log[];
  running: boolean;
  ready: boolean;
  heartbeat: { enabled: boolean; repository: string };
  reflection: boolean;
  lastReflection?: string;
  checks?: Record<string, number>;
};
type Queue = {
  items: {
    id: string;
    created: number;
    status: string;
    message?: string;
    reason: string;
    event: { kind: string; title?: string; text?: string; summary?: string; todo?: { title: string } };
  }[];
  history: { at: number; text: string }[];
  lastAttempt: number;
  error?: string;
};
const bots = [
  {
    id: "wechat" as const,
    title: "公众号阅读员",
    kinds: ["wechat"],
    about: "阅读公众号文章，按阅读偏好和证据质量评分。4–5 分交给消息编辑官。",
    timer: "每分钟检查订阅是否到期",
  },
  {
    id: "todos" as const,
    title: "待办管家",
    kinds: ["deadline", "stalled"],
    about: "关注前后 24 小时内到期的待办，以及超过 3 天未更新的高优待办。",
    timer: "09:00–22:00 每 15 分钟检查",
  },
  {
    id: "chat" as const,
    title: "对话跟进助手",
    kinds: ["conversation"],
    about: "跟进未解决的目标。只有出现新思路或到了约定时间才提醒。",
    timer: "每天 10:00 后检查一次，优先处理待办",
  },
  {
    id: "release" as const,
    title: "版本观察员",
    kinds: ["github_release"],
    about: "关注指定 GitHub 仓库的最新公开发布。首次检查只记录当前版本。",
    timer: "日间至少间隔 3 小时检查",
  },
  {
    id: "reflection" as const,
    title: "每日回顾助手",
    kinds: ["daily_reflection"],
    about: "回顾对话中你明确承诺的事项，必要时创建待办或提醒。",
    timer: "每 15 分钟检查，每天完成一次",
  },
  {
    id: "editor" as const,
    title: "消息编辑官",
    kinds: [] as string[],
    about: "整理内置助手、定时任务和外部事件的消息。自定义 Bot 自主发送，跳过编辑审核。所有来源每天合计最多 10 条，自动推送间隔至少 2 小时。",
    timer: "09:00–22:00 每分钟检查，也可由优先线索唤醒",
  },
];
const stamp = (time?: number) => (time ? new Date(time * 1000).toLocaleString("zh-CN", { hour12: false }) : "暂无");
const status: Record<string, string> = { sent: "已汇报", pending: "待整理", ready: "待发送", discarded: "已过滤" };
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function openArticle(url: string) {
  if (!/^https:\/\/mp\.weixin\.qq\.com\/s[/?]/.test(url)) throw new Error("微信原文链接无效");
  if (isTauri()) return invoke<void>("open_wechat_article", { url });
  window.open(url, "_blank", "noopener,noreferrer");
}

function ArticleActions({ url }: { url: string }) {
  const [message, setMessage] = useState("");
  return (
    <div className="builtin-actions">
      <button onClick={() => {
        setMessage("");
        void openArticle(url).catch((e) => setMessage(errorText(e) + "，请复制链接到浏览器打开"));
      }}>查看原文 ↗</button>
      <button onClick={async () => {
        try {
          await navigator.clipboard.writeText(url);
          setMessage("已复制，可在微信中打开");
        } catch {
          setMessage(url);
        }
      }}>复制链接</button>
      <small role="status" style={{ userSelect: "text" }}>{message}</small>
    </div>
  );
}

function normalizeRecord(log: Log): Log {
  // Older Studio versions stored the entire evaluation in one text field.
  const legacy = !log.review && log.url
    ? log.detail.match(/^([\s\S]*?) · ([1-5])\/5 · (.+?)\r?\n([\s\S]+)$/)
    : null;
  if (!legacy) return log;
  return { ...log, detail: legacy[1], review: { score: Number(legacy[2]), reason: legacy[3], summary: legacy[4] } };
}

function ReadingRecord({ log }: { log: Log }) {
  const { review, references } = log;
  const merged = references && references.length > 1;
  const changes: Record<string, string> = { evidence: "新增实测", update: "重要更新", conflict: "结论分歧" };
  const warning = ["授权过期", "读取失败", "追更受限", "未匹配"].includes(log.status);
  const tone = warning ? "warning" : log.status === "已入队" ? "queued" : "neutral";
  return (
    <article className={review ? "reading-entry evaluated" : "reading-entry"} data-tone={tone}>
      <header>
        <strong>{log.name}</strong>
        <span className="reading-status">{log.status}</span>
        {review?.change && changes[review.change] && <span className="reading-status">{changes[review.change]}</span>}
        {merged && <span>{references.length} 篇合并</span>}
        <time dateTime={new Date(log.at * 1000).toISOString()}>{stamp(log.at)}</time>
      </header>
      {review ? (
        <>
          <div className="reading-title">
            <h3>{log.detail || "未命名文章"}</h3>
            <span aria-label={`评分 ${review.score} 分，满分 5 分`}><b>{review.score}</b> / 5</span>
          </div>
          <dl>
            <dt>{merged ? "综合摘要" : "文章摘要"}</dt>
            <dd>{review.summary}</dd>
            <dt>{log.status === "已过滤" ? "过滤原因" : "评分依据"}</dt>
            <dd>{review.reason}</dd>
          </dl>
        </>
      ) : <p>{log.detail}</p>}
      {merged ? (
        <details className="reading-references">
          <summary>参考原文 · {Array.from(new Set(references.map((r) => r.name))).join("、")}</summary>
          {references.map((ref, i) => (
            <section key={ref.url}>
              <span>{i === 0 && "主文 · "}{ref.name} · {ref.title}</span>
              <ArticleActions url={ref.url} />
            </section>
          ))}
        </details>
      ) : log.url && <ArticleActions url={log.url} />}
    </article>
  );
}

export function BuiltinBots() {
  const history = useRef<HTMLDialogElement>(null);
  const help = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState("订阅管理");
  const [selected, select] = useState("wechat");
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [queue, setQueue] = useState<Queue>();
  const [changes, setChanges] = useState<Config>();
  const draft = changes ?? snapshot?.config;
  const dirty = !!changes && JSON.stringify(changes) !== JSON.stringify(snapshot?.config);
  const [progress, setProgress] = useState<CheckProgress>();
  const [busy, setBusy] = useState<"save" | "check">();
  const revision = useRef(0);
  const [notice, note] = useState("");
  const [error, fail] = useState("");
  function edit(config: Config) {
    note("");
    fail("");
    setChanges(JSON.stringify(config) === JSON.stringify(snapshot?.config) ? undefined : config);
  }
  async function refresh() {
    const request = ++revision.current;
    const [data, inbox] = await Promise.all([invoke<Snapshot>("builtin_bots"), invoke<Queue>("inbox_status")]);
    if (request !== revision.current) return;
    setSnapshot(data);
    setQueue(inbox);
  }
  useEffect(() => {
    const load = () => void refresh().catch((e) => fail(errorText(e)));
    load();
    const timer = window.setInterval(load, 30000);
    return () => window.clearInterval(timer);
  }, []);
  async function act(run: "save" | "check", target?: number) {
    if (target !== undefined && dirty) return;
    if (!draft || busy || snapshot?.running || (run === "save" && !dirty)) return;
    setBusy(run);
    note("");
    fail("");
    try {
      if (dirty) {
        await invoke("save_wechat_reader", { config: draft, checkNow: run === "check" });
        revision.current++;
        setSnapshot((current) => current && { ...current, config: draft });
        setChanges(undefined);
      }
      if (run === "save") {
        note("已保存");
        return;
      }
      const channel = new Channel<CheckProgress>();
      channel.onmessage = setProgress;
      const visited = await invoke<number>("run_wechat_reader", {
        target: target ?? null,
        progress: channel,
        paste: null,
      });
      if (target !== undefined) {
        note(`${draft.sources[target].name} 检查结束`);
      } else {
        note(`已检查 ${visited}/${draft.sources.length} 个公众号` +
          (visited < draft.sources.length ? "，本轮已达 8 篇上限，下轮继续" : ""));
      }
    } catch (e) {
      fail(errorText(e));
    } finally {
      await refresh().catch((e) => fail(errorText(e)));
      setProgress(undefined);
      setBusy(undefined);
    }
  }
  const bot = bots.find((b) => b.id === selected)!;
  const enabled = (id: string) => {
    if (!snapshot) return false;
    if (id === "wechat") return snapshot.config.enabled;
    if (id === "reflection") return snapshot.reflection;
    if (id === "editor") return true;
    return snapshot.heartbeat.enabled && (id !== "release" || !!snapshot.heartbeat.repository);
  };
  const rows = (queue?.items ?? []).filter((i) => bot.kinds.includes(i.event.kind)).reverse();
  const reader = selected === "wechat";
  const editor = selected === "editor";
  const articles: Log[] = [];
  const operations: Log[] = [];
  const latestBySource = new Map<string, Log>();
  const logs = snapshot?.logs ?? [];
  for (let i = 0; i < logs.length; i++) {
    const raw = logs[i];
    let log = normalizeRecord(raw);
    // Older versions logged both the discovery warning and the subsequent fetch failure.
    const nextLog = logs[i + 1];
    if (raw.status === "读取失败" && nextLog?.status === "追更受限" &&
        nextLog.name === raw.name && Math.abs(raw.at - nextLog.at) <= 20) {
      i++;
      log = { ...log, detail: nextLog.detail.startsWith("此短链接")
        ? "短链接暂未识别，已保留原链接，后续检查时自动重试。"
        : [...new Set([nextLog.detail, raw.detail])].join("。") };
    }
    if (log.detail.includes("短链接") && (log.detail.includes("验证") || log.detail.includes("__biz"))) {
      log = { ...log, detail: "短链接暂未识别，已保留原链接，后续检查时自动重试。" };
    }
    if (log.detail === "微信读书未提供文章正文") {
      log = { ...log, detail: "旧版未识别到正文，可能是登录超时或文章格式不支持。" };
    }
    if (log.review) articles.push(log);
    else operations.push(log);
    // Records are newest first, including events within the same second.
    for (const source of [log, ...(log.references ?? [])]) {
      if (!latestBySource.has(source.name)) latestBySource.set(source.name, log);
    }
  }
  function sourceProblem(source: Source) {
    const log = latestBySource.get(source.name);
    if (!log || !snapshot?.last || log.at < snapshot.last ||
        !["读取失败", "追更受限", "未匹配"].includes(log.status)) return;
    if ((log.detail.includes("短链接") || log.detail.includes("已保留原链接")) && (source.feed || source.article.includes("__biz="))) return;
    return log.detail;
  }
  const autoRetry = (detail?: string) => detail?.includes("自动重试");
  const lastProblem = snapshot?.config.sources.some((source) => {
    const problem = sourceProblem(source);
    return problem && !autoRetry(problem);
  });
  const next = reader
    ? snapshot?.next
    : snapshot?.checks?.[editor || selected === "reflection" ? selected : "heartbeat"];
  const last = reader
    ? stamp(snapshot?.last)
    : editor
      ? stamp(queue?.lastAttempt)
      : selected === "reflection"
        ? snapshot?.lastReflection || "暂无"
        : stamp(rows[0]?.created);
  function change(index: number, patch: Partial<Source>) {
    if (draft) edit({ ...draft, sources: draft.sources.map((s, i) => (i === index ? { ...s, ...patch } : s)) });
  }
  return (
    <div className="agent-workbench builtin-layout">
      <aside className="agent-profile-list">
        <div className="agent-list-heading">
          内置 Bot <small>{bots.length}</small>
        </div>
        <div className="agent-profile-items">
          {bots.map((b) => (
            <button
              key={b.id}
              className={"agent-profile-card " + (selected === b.id ? "selected" : "")}
              aria-pressed={selected === b.id}
              onClick={() => {
                select(b.id);
                note("");
              }}
            >
              <BotIcon id={b.id} />
              <span className="agent-profile-copy">
                <strong>{b.title}</strong>
                <small>
                  {!snapshot
                    ? "读取中"
                    : b.id === "wechat" && snapshot.running
                      ? "正在阅读"
                      : b.id === "wechat" && (lastProblem || snapshot.authExpired) && enabled(b.id)
                        ? "读取受限"
                        : enabled(b.id)
                          ? snapshot.ready
                            ? "已启用"
                            : "等待 Nova"
                          : b.id === "release" && !snapshot.heartbeat.repository
                            ? "未配置"
                            : "未启用"}
                </small>
              </span>
            </button>
          ))}
        </div>
      </aside>
      <section className="builtin-detail" key={selected}>
        <header>
          <h2><BotIcon id={bot.id} />{bot.title}</h2>
          <div className="builtin-actions">
            {reader && (
              <button className="reader-info" aria-label="阅读员工作原理" title="阅读员工作原理"
                aria-haspopup="dialog" onClick={() => {
                  help.current?.showModal();
                  help.current?.querySelector("h2")?.focus();
                }}>
                <Info size={17} />
              </button>
            )}
            {reader && (
              <button className="reader-info history-trigger" aria-haspopup="dialog" onClick={() => {
                history.current?.showModal();
                history.current?.querySelector("h2")?.focus();
              }}>
                <ListChecks size={16} />运行日志
              </button>
            )}
            {reader && (
              <button disabled={!!busy || snapshot?.running || !draft?.sources.length} onClick={() => act("check")}>
                {busy === "check" || (!busy && snapshot?.running) ? "正在检查…" : dirty ? "保存并检查全部" : "检查全部"}
              </button>
            )}
          </div>
        </header>
        {reader && (
          <dialog ref={history} className="reader-help reader-history" aria-labelledby="reader-history-title"
            onClick={(event) => {
              if (event.target === event.currentTarget) event.currentTarget.close();
            }}>
            <div>
              <header>
                <h2 id="reader-history-title" tabIndex={-1}>运行日志</h2>
                <button className="reader-close" aria-label="关闭运行日志" onClick={() => history.current?.close()}>
                  <X size={15} />
                </button>
              </header>
              {!operations.length && <p>暂无运行日志</p>}
              {operations.map((log, index) => <ReadingRecord key={index} log={log} />)}
            </div>
          </dialog>
        )}
        {reader && (
          <dialog ref={help} className="reader-help" aria-labelledby="reader-help-title"
            onClick={(event) => {
              if (event.target === event.currentTarget) event.currentTarget.close();
            }}>
            <div>
              <header>
                <h2 id="reader-help-title" tabIndex={-1}>阅读员工作原理</h2>
                <button className="reader-close" aria-label="关闭说明" onClick={() => help.current?.close()}>
                  <X size={15} />
                </button>
              </header>
              <h3>检查全部与单独检查</h3>
              <p>公众号旁的「立即检查」仅检查该号，不改变定时计划或轮询顺序。</p>
              <p>「检查全部」每批并发采集最多 3 个公众号，单个公众号读取失败会继续检查下一个。每轮最多尝试处理 8 篇新稿，达到上限后下轮从下一个公众号继续。开启定时阅读时，检查间隔从本次开始时间重新计算。</p>
              <h3>采集范围</h3>
              <p>通过微信读书每次同步公众号最新一篇，可能漏掉两次检查之间的其他发文。未连接时尝试公开主页。短链接会自动识别并保存。必要时仅用公众号名称在 Bing 搜索。</p>
              <h3>文章分析与推送</h3>
              <p>模型根据标题与前 600 字合并同一事件的报道。主文最多读取 16,000 字，其他报道合计最多读取 16,000 字，按阅读偏好和证据质量综合评分。</p>
              <p>对照近 7 天的消息，重复报道仅记录。新实验、重要更新或相反证据会重新评分。4–5 分的事件交给消息编辑官。</p>
              <h3>授权与隐私</h3>
              <p>微信读书授权仅保存在本机，断开授权后清除。</p>
            </div>
          </dialog>
        )}
        <p>{bot.about}</p>
        <div className="builtin-stats">
          <div>
            <small>运行规则</small>
            {reader && snapshot ? (enabled(selected) ? `每 ${snapshot.config.hours} 小时` : "定时阅读已关闭") : bot.timer}
          </div>
          <div>
            <small>{editor ? "上次整理" : reader || selected === "reflection" ? "上次运行" : "最近产生线索"}</small>
            {last}
          </div>
          <div>
            <small>下次检查</small>
            {enabled(selected) ? (next ? stamp(next) : "等待调度") : "未安排"}
          </div>
        </div>
        {!reader && !editor && (
          <p>
            在「主动关注」中管理{selected === "reflection" ? "每日回顾" : "主动联系"}。
            {selected === "release" && snapshot?.heartbeat.repository}
          </p>
        )}
        {reader && (
          <nav aria-label="阅读员详情">
            {["订阅管理", "阅读记录", "线索与汇报"].map((name) => (
              <button key={name} aria-pressed={tab === name} onClick={() => setTab(name)}>{name}</button>
            ))}
          </nav>
        )}
        {reader && <div hidden={tab !== "订阅管理"}>
        <WeReadConnection expired={snapshot?.authExpired} onConnected={() => {
          void refresh().catch((e) => fail(errorText(e)));
          note("授权已保存，已开启的订阅会在下一次轮询时检查");
        }} />
        </div>}
        {reader && busy === "check" && progress && (
          <div role="status" className="reader-progress">
            <span>{progress.phase === "review" ? "" : "正在检查 "}{progress.name}</span>
            <progress value={progress.current} max={progress.total} />
            <span>{progress.current}/{progress.total}</span>
          </div>
        )}
        {reader && !snapshot?.authExpired && notice && notice !== "已保存" && <p role="status">{notice}</p>}
        {error && <p role="alert">{error}</p>}
        {reader && tab === "订阅管理" && draft && (
          <fieldset disabled={!!busy || snapshot?.running}>
            <header>
              <h3>公众号订阅 <span className="source-count">{draft.sources.length}</span></h3>
            <button
              disabled={draft.sources.length >= 20}
              onClick={() => edit({ ...draft, sources: [...draft.sources, { name: "", article: "", feed: "" }] })}
            >
              <Plus size={14} />
              添加公众号
            </button>
            </header>
            {!draft.sources.length && <p>添加公众号后，阅读员会按你的偏好筛选文章。</p>}
            {draft.sources.map((s, i) => {
              const saved = snapshot?.config.sources.find((item) =>
                item.name === s.name && item.article === s.article && item.feed === s.feed);
              const problem = saved && sourceProblem(saved);
              return (
              <div className="reader-source-row" key={i}>
              <button className="source-check" disabled={dirty}
                title={dirty ? "请先保存设置再单独检查" : `只检查 ${s.name}`}
                aria-label={`立即检查 ${s.name}`} onClick={() => act("check", i)}>
                {busy === "check" && progress?.index === i ? "检查中…" : "立即检查"}
              </button>
              <details className="builtin-source" open={!snapshot?.config.sources[i]}>
                <summary>
                  <ChevronDown size={15} />
                  <span className="source-initial" aria-hidden="true">{Array.from(s.name.trim())[0] || "+"}</span>
                  <strong>{s.name || "新公众号"}</strong>
                  {problem && <small className="source-status" title={problem}>
                    {autoRetry(problem) ? "待重试" : "读取受限"}
                  </small>}
                  {!s.feed && !s.article && <small>待配置</small>}
                </summary>
                <div className="source-editor">
                  {problem && <div className="source-note" role="status">{problem}</div>}
                  <div className="source-fields">
                    <label>公众号名称
                      <input value={s.name} placeholder="例如 PaperToDay" maxLength={60}
                        onChange={(e) => change(i, { name: e.target.value })} />
                    </label>
                    <label>公众号识别链接
                      <input value={s.article} placeholder="粘贴该公众号任意一篇文章链接" title={s.article}
                        onChange={(e) => change(i, { article: e.target.value })} />
                    </label>
                    <button className="source-remove" aria-label={"移除 " + s.name}
                      onClick={() => edit({ ...draft, sources: draft.sources.filter((_, j) => i !== j) })}>
                      <Trash2 size={14} />移除
                    </button>
                  </div>
                </div>
              </details>
              </div>
              );
            })}
            <h3 className="settings-title">阅读设置</h3>
            <div className="reader-schedule">
              <Clock3 size={16} />
              <div><strong>定时阅读</strong><small>仅在 Studio 运行时生效</small></div>
              <label>每
                <input aria-label="间隔小时" type="number" min="1" max="168"
                  disabled={!draft.enabled} value={draft.hours}
                  onChange={(e) => edit({ ...draft, hours: Number(e.target.value) })} />
                小时检查一次
              </label>
              <input type="checkbox" role="switch" aria-label="定时阅读" checked={draft.enabled}
                onChange={(e) => edit({ ...draft, enabled: e.target.checked })} />
            </div>
            <label>
              <span className="focus-heading">阅读偏好<small>{Array.from(draft.focus).length} / {focusLimit} 字符</small></span>
              <textarea aria-label="阅读偏好"
                aria-describedby="reader-focus-help"
                rows={2}
                value={draft.focus}
                onChange={(e) => edit({ ...draft, focus: Array.from(e.target.value).slice(0, focusLimit).join("") })}
              />
            </label>
            <small id="reader-focus-help" className="block">
              告诉阅读员你对什么感兴趣，它会据此筛选文章，只向你推荐值得阅读的内容。
            </small>
            <div className="builtin-actions">
              {dirty && (
                <button className="primary" onClick={() => act("save")}>
                  {busy === "save" ? "正在保存…" : "保存设置"}
                </button>
              )}
              <small role="status">{notice === "已保存" ? notice : ""}</small>
            </div>
          </fieldset>
        )}
        {reader && tab === "阅读记录" && (
          <>
            {!articles.length && <p>暂无已评分文章。采集情况可在右上角「运行日志」查看。</p>}
            {articles.map((log, index) => (
              <ReadingRecord key={`${log.at}-${log.url ?? index}`} log={log} />
            ))}
          </>
        )}
        {(!reader || tab === "线索与汇报") && <>
        {!reader && <h3>{editor ? "近期汇报" : "近期线索与汇报"}</h3>}
        {editor && queue?.error && <p role="alert">{queue.error}</p>}
        {editor
          ? queue?.history
              .slice()
              .reverse()
              .map((h, i) => (
                <article key={i}>
                  <small>{stamp(h.at)} · 已发送</small>
                  <p>{h.text}</p>
                </article>
              ))
          : rows.map((i) => (
              <article key={i.id}>
                <small>
                  {stamp(i.created)} · {status[i.status]} · {i.reason}
                </small>
                <p>{i.event.todo?.title || i.event.title || i.event.text || i.event.summary}</p>
                {i.message && (
                  <details>
                    <summary>查看 Nova 汇报</summary>
                    <p>{i.message}</p>
                  </details>
                )}
              </article>
            ))}
        {!(editor ? queue?.history.length : rows.length) && <p>近期暂无记录</p>}
        </>}
      </section>
    </div>
  );
}
