import { useEffect, useRef, useState } from "react";
import { onAgentEvent, sendExtensionUIResponse } from "../lib/tauri-bridge";
import type {
  AgentEventPayload,
  ExtensionUIRequest,
} from "../lib/rpc-types";
import { ArrowRight, Check, MessageCircleQuestion, PenLine, ShieldCheck, X } from "lucide-react";
import { DeleteConfirmation } from "./todos/DeleteConfirmation";

interface PendingDialog {
  agentId: string;
  request: ExtensionUIRequest;
}

const DIALOG_METHODS = new Set(["select", "confirm", "input"]);

/** nova's ask_user_question appends this sentinel to select options; selecting it
 * means "let the user type a custom answer" (ask-user-question.ts). */
const TYPE_SOMETHING = "Type something";

export function ExtensionUIPrompt({ onPendingAgentChange }: { onPendingAgentChange: (agentId: string | null) => void }) {
  const [queue, setQueue] = useState<PendingDialog[]>([]);
  const [inputValue, setInputValue] = useState("");
  const [customValue, setCustomValue] = useState("");
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const unlisten = onAgentEvent((payload: AgentEventPayload) => {
      const evt = payload.event as AgentEventPayload["event"] &
        ExtensionUIRequest;
      if (evt.type === "extension_ui_request" && DIALOG_METHODS.has(evt.method)) {
        setQueue((q) => [...q, { agentId: payload.agentId, request: evt }]);
      } else if (evt.type === "extension_ui_cancel") {
        setQueue((q) => q.filter((item) => item.request.id !== evt.id));
      }
    });
    return unlisten;
  }, []);

  const current = queue[0];
  const pendingAgentId = current?.agentId ?? null;

  useEffect(() => {
    onPendingAgentChange(pendingAgentId);
  }, [onPendingAgentChange, pendingAgentId]);

  useEffect(() => {
    if (current?.request.method === "input") {
      inputRef.current?.focus();
    }
  }, [current]);

  useEffect(() => {
    if (current) {
      setCustomValue("");
    }
  }, [current]);

  // nova resolves its own timeout and emits extension_ui_cancel. If that event is lost
  // (dropped RPC, agent crash) the sheet would sit there forever, so expire it locally
  // too. No response is sent — nova has already moved on.
  useEffect(() => {
    if (!current?.request.timeout) return;
    const { agentId, request } = current;
    const timer = setTimeout(() => {
      setQueue((q) => q.filter((item) => !(item.agentId === agentId && item.request.id === request.id)));
    }, request.timeout);
    return () => clearTimeout(timer);
  }, [current]);

  if (!current) return null;

  const { agentId, request } = current;
  const title = request.title || "Nova";
  const message = request.message || "";
  const isToolPermission = request.method === "confirm" && title === "允许执行工具？";

  const respond = (
    resp: { value?: string; confirmed?: boolean; cancelled?: boolean },
  ) => {
    void sendExtensionUIResponse(agentId, { id: request.id, ...resp });
    setQueue((q) => q.filter((item) => !(item.agentId === agentId && item.request.id === request.id)));
    setInputValue("");
  };

  if (request.method === "confirm" && request.variant === "danger") {
    return (
      <DeleteConfirmation
        key={request.id}
        title={title}
        description={message}
        onCancel={() => respond({ cancelled: true })}
        onConfirm={() => respond({ confirmed: true })}
      />
    );
  }

  return (
    <div className="nova-question-overlay" onClick={() => respond({ cancelled: true })}>
      <div className={`nova-question-card${isToolPermission ? " nova-question-card-permission" : ""}`} role="dialog" aria-modal="true" aria-labelledby="nova-question-title" onClick={(e) => e.stopPropagation()}>
        <header className="nova-question-header">
          <span className="nova-question-icon">{isToolPermission ? <ShieldCheck size={20} /> : <MessageCircleQuestion size={20} />}</span>
          <div><span>{isToolPermission ? "工具权限" : "需要你的选择"}</span><h2 id="nova-question-title">{title}</h2></div>
          {queue.length > 1 && <span className="nova-question-queue">还有 {queue.length - 1} 项</span>}
          <button type="button" className="nova-question-close" onClick={() => respond({ cancelled: true })} aria-label="拒绝"><X size={17} /></button>
        </header>
        <div className="nova-question-body">
          {message ? <div className="nova-question-message">{message}</div> : null}

          {request.method === "select" && (
            <div className="nova-question-options">
              {(request.options ?? []).map((opt, i) =>
                opt === TYPE_SOMETHING ? (
                  <label className="nova-question-custom" key={i}><PenLine size={15} /><input placeholder="输入其他答案…" value={customValue} onChange={(e) => setCustomValue(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && customValue.trim()) respond({ value: customValue.trim() }); }} /><button type="button" disabled={!customValue.trim()} onClick={() => customValue.trim() && respond({ value: customValue.trim() })} aria-label="提交自定义答案"><ArrowRight size={15} /></button></label>
                ) : (
                  <button key={i} type="button" className="nova-question-option" onClick={() => respond({ value: opt })}><span className="nova-question-option-index">{i + 1}</span><span>{opt}</span><ArrowRight size={15} /></button>
                ),
              )}
            </div>
          )}

          {request.method === "input" && (
            <div className="nova-question-input-section">
              <textarea ref={inputRef} placeholder={request.placeholder || "输入你的回答…"} value={inputValue} onChange={(e) => setInputValue(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); respond({ value: inputValue }); } if (e.key === "Escape") respond({ cancelled: true }); }} />
              <div className="nova-question-actions">
                <button type="button" className="nova-question-button-secondary" onClick={() => respond({ cancelled: true })}>取消</button>
                <button type="button" className="nova-question-button-primary" onClick={() => respond({ value: inputValue })}><ArrowRight size={15} />提交</button>
              </div>
            </div>
          )}
        </div>

        {request.method === "confirm" && (
          <div className="nova-question-actions">
            <button type="button" className="nova-question-button-secondary" onClick={() => respond({ cancelled: true })}>{isToolPermission ? "拒绝" : "取消"}</button>
            <button type="button" className="nova-question-button-primary" onClick={() => respond({ confirmed: true })}><Check size={15} />{isToolPermission ? "允许执行" : "确认"}</button>
          </div>
        )}

      </div>
    </div>
  );
}
