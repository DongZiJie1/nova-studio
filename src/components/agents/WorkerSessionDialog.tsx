import { useEffect, useId, useRef, useState } from "react";
import { ArrowLeft, Bot, Terminal, FileText, Globe, Wrench, ChevronDown, Check, CircleAlert, LoaderCircle } from "lucide-react";
import type { AgentState } from "../../stores/agent-store";
import { Markdown } from "../chat/Markdown";

export type WorkerSessionView = "chat" | "trajectory";

const STATUS_LABELS = {
  starting: "启动中",
  idle: "空闲",
  streaming: "执行中",
  error: "异常",
  stopped: "已停止",
};

const TRACE_LABELS = {
  running: "执行中",
  success: "完成",
  error: "失败",
  cancelled: "已取消",
  interrupted: "已中断",
};

export function WorkerSessionDialog({ agent, initialView, onClose, onLoadTraces }: {
  agent: AgentState;
  initialView: WorkerSessionView;
  onClose: () => void;
  onLoadTraces: (agentId: string) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [view, setView] = useState(initialView);
  const messages = agent.messages.filter((message) => message.role === "user" || message.role === "assistant");
  const traces = agent.executionTraces.filter((trace) => trace.category === "tool");
  const calls = new Map(agent.messages.flatMap((message) => message.toolCalls ?? []).map((call) => [call.id, call]));
  const name = agent.name ?? "Worker";

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  useEffect(() => {
    if (view === "trajectory") onLoadTraces(agent.id);
  }, [agent.id, onLoadTraces, view]);

  return (
    <dialog
      ref={dialogRef}
      className="worker-session-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <div className="worker-session-header">
        <button type="button" className="worker-session-back" onClick={onClose}>
          <ArrowLeft size={16} />返回 Nova
        </button>
        <div className="worker-session-identity">
          <span className="worker-session-avatar"><Bot size={23} /></span>
          <div>
            <h2 id={titleId}>{name}</h2>
            <p title={agent.cwd}>{agent.cwd}</p>
          </div>
          <span className="worker-session-status" data-status={agent.status}>{STATUS_LABELS[agent.status]}</span>
        </div>
        <nav aria-label="Worker 会话视图" className="worker-session-tabs">
          <button type="button" aria-pressed={view === "chat"} onClick={() => setView("chat")}>会话</button>
          <button type="button" aria-pressed={view === "trajectory"} onClick={() => setView("trajectory")}>工具轨迹</button>
        </nav>
      </div>
      <div className="worker-session-content">
        {view === "chat" ? (
          <>
            {messages.map((message) => (
              <article className="worker-session-message" data-role={message.role} key={message.id}>
                <header>{message.role === "user" ? (message.authorLabel ?? "任务指令") : name}</header>
                {message.role === "user" && (message.content.length > 240 || message.content.split("\n").length > 5) ? (
                  <details className="worker-task-instruction">
                    <summary><span className="worker-task-preview">{message.content.trim().replace(/\s+/g, " ").slice(0, 110)}{message.content.trim().length > 110 ? "…" : ""}</span><span className="worker-task-expand"><span className="worker-task-expand-open">展开任务指令</span><span className="worker-task-expand-close">收起任务指令</span><ChevronDown size={14} /></span></summary>
                    <div className="worker-task-full"><Markdown content={message.content} /></div>
                  </details>
                ) : <Markdown content={message.content} />}
              </article>
            ))}
            {agent.streamingText && (
              <article className="worker-session-message" data-role="assistant">
                <header>{name}</header>
                <Markdown content={agent.streamingText} />
              </article>
            )}
            {!messages.length && !agent.streamingText && <p className="worker-session-empty">暂无会话记录</p>}
          </>
        ) : (
          traces.length ? (
            <div className="worker-trace-view">
              <div className="worker-trace-heading"><div><strong>执行记录</strong><p>按执行顺序查看工具调用</p></div><span>{traces.length} 次调用</span></div>
              <ol className="worker-session-traces">
                {traces.map((trace, index) => {
                  const call = trace.toolCallId ? calls.get(trace.toolCallId) : undefined;
                  const args = call?.args && typeof call.args === "object" ? call.args as Record<string, unknown> : undefined;
                  const preview = args && [args.command, args.path, args.file_path, args.query, args.pattern].find((value) => typeof value === "string" && value.trim());
                  const renderValue = (value: unknown) => typeof value === "string" ? value : JSON.stringify(value, null, 2);
                  const Icon = trace.toolName === "bash" ? Terminal : trace.toolName === "read" || trace.toolName === "write" || trace.toolName === "edit" ? FileText : trace.toolName?.includes("search") || trace.toolName?.includes("web") ? Globe : Wrench;
                  return <li key={trace.traceId} className="worker-trace-item">
                    <details>
                      <summary><span className="worker-trace-icon"><Icon size={16} /></span><span className="worker-trace-main"><strong>{trace.toolName ?? "工具调用"}</strong><span>{typeof preview === "string" ? preview : `步骤 ${String(index + 1).padStart(2, "0")}`}</span></span>
                        <span className="worker-trace-meta">{trace.durationMs !== undefined && <span>{trace.durationMs < 1000 ? `${trace.durationMs} ms` : `${(trace.durationMs / 1000).toFixed(1)} s`}</span>}<span className={`worker-trace-status is-${trace.status}`}>{trace.status === "success" ? <Check size={12} /> : trace.status === "running" ? <LoaderCircle size={12} /> : <CircleAlert size={12} />}{TRACE_LABELS[trace.status]}</span></span><ChevronDown className="worker-trace-chevron" size={15} /></summary>
                      <div className="worker-trace-details">
                        {call?.args !== undefined && <section><h4>调用参数</h4><pre>{renderValue(call.args)}</pre></section>}
                        {call?.result !== undefined && <section><h4>返回结果</h4><pre>{renderValue(call.result)}</pre></section>}
                        {trace.errorMessage && <section><h4>错误信息</h4><pre>{trace.errorMessage}</pre></section>}
                        {call?.args === undefined && call?.result === undefined && !trace.errorMessage && <p>此记录没有保存调用详情。</p>}
                      </div>
                    </details>
                  </li>;
                })}
              </ol>
            </div>
          ) : <p className="worker-session-empty">暂无工具轨迹</p>
        )}
      </div>
    </dialog>
  );
}
