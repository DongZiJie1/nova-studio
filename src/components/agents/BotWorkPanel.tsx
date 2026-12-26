import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { Clock3, FolderOpen, Play } from "lucide-react";
import type { PersistentAgent } from "../../lib/persistent-agents";
import { onScheduledTaskRunUpdated, onScheduledTasksChanged, runScheduledTaskNow, type ScheduledTask } from "../../lib/tauri-bridge";
import "./bot-work.css";

type Work = {
  botId: string;
  interval: number;
  start: string;
  end: string;
  report: "nova" | "direct" | "record";
};
type Job = ScheduledTask & { proactive: Work };
type Draft = { enabled: boolean; goal: string; projectPath: string; work: Work };

const templates = [
  ["AI 官方博客", "跟踪 OpenAI、Anthropic 和 Google DeepMind 官方博客。只汇报上次检查后有实质变化的模型、研究和 Agent 产品，附原文链接、发布日期和影响。"],
  ["岗位调研", "搜索上海、广州、深圳、杭州的 Agent RL 研发岗位。优先核实企业招聘官网，排除已关闭和重复职位。列出公司、城市、岗位要求、发布日期与申请链接，不投递简历。"],
];
const status = { running: "执行中", completed: "已完成", missed: "已错过", error: "失败", skipped: "已跳过" };

export function BotWorkPanel({ bot, projects, profileDirty, onDirty, onOpenSession }: {
  bot: PersistentAgent;
  projects: Array<{ path: string; name: string }>;
  profileDirty: boolean;
  onDirty: (value: boolean) => void;
  onOpenSession: (id: string) => void;
}) {
  const [job, setJob] = useState<Job | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saved, setSaved] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dirty = JSON.stringify(saved) !== JSON.stringify(draft);
  useEffect(() => onDirty(dirty), [dirty, onDirty]);

  const defaultPath = projects[0]?.path ?? "";
  const accept = useCallback((value: Job | null) => {
    const next: Draft = value
      ? { enabled: value.enabled, goal: value.prompt, projectPath: value.projectPath, work: value.proactive }
      : { enabled: false, goal: "", projectPath: defaultPath,
          work: { botId: bot.id, interval: 24, start: "09:00", end: "22:00", report: "nova" } };
    setJob(value);
    setDraft(next);
    setSaved(next);
  }, [bot.id, defaultPath]);

  useEffect(() => {
    let active = true;
    const read = () => invoke<Job | null>("bot_work", { botId: bot.id });
    const fail = (cause: unknown) => { if (active) setError(String(cause)); };
    const refresh = () => void read().then((value) => { if (active) setJob(value); }).catch(fail);
    void read().then((value) => { if (active) accept(value); }).catch(fail);
    const listeners = [
      onScheduledTasksChanged(refresh),
      onScheduledTaskRunUpdated((e) => { if (e.taskId === "bot_" + bot.id) refresh(); }),
    ];
    for (const listener of listeners) void listener.catch(fail);
    return () => {
      active = false;
      for (const listener of listeners) void listener.then((off) => off()).catch(fail);
    };
  }, [bot.id, accept]);

  if (!draft) return <p role="status">{error || "正在读取计划…"}</p>;
  const { work, goal, projectPath, enabled } = draft;
  const change = (patch: Partial<Work>) => setDraft({ ...draft, work: { ...work, ...patch } });
  const running = job?.lastRunStatus === "running";
  const blocked = busy || running || profileDirty;
  const action = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try { await fn(); } catch (cause) { setError(String(cause)); } finally { setBusy(false); }
  };
  return (
    <section className="bot-work">
      <div className="agent-config-section-heading">
        <span className="agent-section-icon"><Clock3 size={18} /></span>
        <div>
          <h3>主动工作</h3>
          <p>{dirty ? (enabled ? "保存后自动唤醒" : "保存后关闭自动唤醒") : job?.nextRunAt ? "下次工作 " + new Date(job.nextRunAt).toLocaleString() : "自动唤醒已关闭"}
            {dirty && " · 有未保存的修改"}</p>
        </div>
        <button className="bot-work-switch" type="button" role="switch" aria-checked={enabled}
          aria-label="启用主动工作" disabled={blocked} onClick={() => setDraft({ ...draft, enabled: !enabled })} />
      </div>
      <fieldset disabled={blocked} className="agent-identity-fields">
        <label>长期目标（选填）
          <textarea rows={4} maxLength={50000} value={goal} placeholder="留空时按 Bot 最新的身份指令执行。可在这里补充需要持续关注的内容。"
            onChange={(e) => setDraft({ ...draft, goal: e.target.value })} />
        </label>
        {!goal && <div className="bot-work-examples">{templates.map(([name, text]) =>
          <button key={name} type="button" onClick={() => setDraft({ ...draft, goal: text })}>{name}</button>)}</div>}
        {!bot.tools.includes("web_search") && <p>此 Bot 未启用 web_search。要搜索博客或岗位，请在「工具与技能」开启网络搜索并保存。</p>}
        <div className="bot-work-row">
          <label>唤醒频率<select value={work.interval} onChange={(e) => change({ interval: Number(e.target.value) })}>
            {[1, 2, 4, 6, 12, 24].map((n) => <option key={n} value={n}>{n === 24 ? "每天一次" : "每 " + n + " 小时"}</option>)}
          </select></label>
          <label>开始时间<input type="time" value={work.start} onChange={(e) => change({ start: e.target.value })} /></label>
          <label>结束时间<input type="time" value={work.end} onChange={(e) => change({ end: e.target.value })} /></label>
        </div>
        <div className="bot-work-row">
          <label>汇报方式<select value={work.report} onChange={(e) => change({ report: e.target.value as Work["report"] })}>
            <option value="nova">交给 Nova 判断</option><option value="direct">优先整理</option>
            <option value="record">仅记录</option>
          </select></label>
          <label>工作目录<select value={projectPath} onChange={(e) => setDraft({ ...draft, projectPath: e.target.value })}>
            {!projectPath && <option value="">请选择目录</option>}
            {projectPath && !projects.some((p) => p.path === projectPath) && <option>{projectPath}</option>}
            {projects.map((p) => <option key={p.path} value={p.path}>{p.name}</option>)}
          </select></label>
          <button type="button" className="agent-icon-button" aria-label="选择本地目录" onClick={() => void action(async () => {
            const path = await open({ directory: true, multiple: false });
            if (path) setDraft({ ...draft, projectPath: path });
          })}><FolderOpen size={16} /></button>
        </div>
        <p>使用已保存的 Bot 身份和工具，按本地时间从开始时刻唤醒，结束时刻不再启动。Studio 需保持运行，每轮消耗模型额度，最长 30 分钟。Bot 会自动执行已启用的工具，无需逐次确认。</p>
        {work.report !== "record" && <p>首次使用前请先和 Nova 对话。新发现进入主动消息中心，优先整理可提前唤醒 Nova，仍遵循统一的推送时段和额度。</p>}
        {job && (goal.trim() !== job.prompt || projectPath !== job.projectPath) &&
          <p>更改目标或目录将重新开始工作，清空本计划的运行记录。</p>}
        <div className="bot-work-actions">
          <button className="todo-primary-button" disabled={!dirty || !projectPath || !work.start || !work.end || work.start >= work.end}
            onClick={() => void action(async () => accept(await invoke<Job>("save_bot_work", { input: draft })))}>保存计划</button>
          {job && <button className="agent-secondary-button" disabled={dirty} onClick={() => void action(async () => {
            await runScheduledTaskNow(job.id);
            setJob(await invoke<Job>("bot_work", { botId: bot.id }));
          })}><Play size={14} />{running ? "执行中" : "立即执行一次"}</button>}
        </div>
      </fieldset>
      {profileDirty && <p>请先保存上方的 Bot 配置。</p>}
      {work.start >= work.end && <p role="alert">结束时间应晚于开始时间。</p>}
      {error && <p role="alert">{error}</p>}
      {job?.runs.map((run) => <article key={run.id}>
        <strong>{status[run.status]}</strong> · {new Date(run.startedAt).toLocaleString()}
        {run.agentId && <button onClick={() => onOpenSession(run.agentId!)}>查看会话</button>}
        <p>{run.error || run.summary?.replace(/<\/?finding>|<scores>[^<]*<\/scores>/g, "")}</p>
      </article>)}
    </section>
  );
}
