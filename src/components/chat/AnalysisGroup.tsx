import { useState, type ReactNode } from "react";
import { Brain, ChevronRight, GitBranch, Sparkles, type LucideIcon } from "lucide-react";
import type { ChatMessage, ToolCall } from "../../stores/agent-store";
import { Markdown } from "./Markdown";
import { parseRetrievedFacts } from "../../lib/memory-retrieval.ts";
import { MemoryRetrievalContent } from "./MemoryRetrievalCard.tsx";
import { ToolDetail, toolIcon, toolSummary } from "./ToolCallCard.tsx";

const toolLabels: Record<string, string> = {
  read: "读取文件", edit: "修改文件", write: "写入文件",
  bash: "执行命令", shell: "执行命令", grep: "搜索代码",
  find: "查找文件", glob: "查找文件", ls: "查看目录",
  web_search: "网络搜索", fetch_url: "读取网页",
  nova_data: "查询数据", todo: "更新待办",
  read_memory: "回忆", search_memory: "回忆", retrieve_memory: "回忆",
  write_memory: "整理记忆", write_user_memory: "整理记忆",
  query_scheduled_tasks: "查询计划任务", write_scheduled_task: "更新计划任务",
  ask_user_question: "等待你的回答",
};

interface Step {
  id: string;
  icon: LucideIcon;
  label: string;
  subtitle?: string;
  timestamp?: number;
  status?: string;
  active?: boolean;
  detail?: ReactNode;
}

function toolStep(tool: ToolCall, timestamp?: number): Step {
  const active = tool.status === "running" || tool.status === "pending";
  return {
    id: tool.id,
    icon: toolIcon(tool.name),
    label: toolLabels[tool.name] ?? tool.name,
    subtitle: toolSummary(tool.name, tool.args),
    status: tool.status === "error" ? "失败" : active ? "进行中" : undefined,
    active,
    timestamp,
    detail: tool.args !== undefined || tool.result !== undefined
      ? <ToolDetail name={tool.name} args={tool.args} result={tool.result} />
      : undefined,
  };
}

function elapsedLabel(start?: number, end?: number) {
  if (start === undefined || end === undefined || end < start) return undefined;
  const seconds = Math.floor((end - start) / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function AnalysisGroup({ activities, tools, thinking, running, turnStartedAt }: {
  activities: ChatMessage[];
  tools: ToolCall[];
  thinking: string;
  running: boolean;
  turnStartedAt?: number;
}) {
  const [open, setOpen] = useState(true);
  let thinkingCount = 0;
  const steps = activities.flatMap((activity): Step[] => {
    if (activity.role === "thinking") {
      return [{
        id: `thinking-${thinkingCount++}`, icon: Sparkles, label: "思考", timestamp: activity.timestamp,
        detail: <div className="activity-detail thinking-message"><Markdown content={activity.content} highlightCode={false} /></div>,
      }];
    }
    if (activity.role === "memory") {
      const facts = parseRetrievedFacts(activity.content);
      return [{
        id: activity.id, icon: Brain, label: "回忆", timestamp: activity.timestamp,
        subtitle: facts.length ? `${facts.length} 条相关记忆` : undefined,
        detail: <MemoryRetrievalContent facts={facts} content={activity.content} />,
      }];
    }
    return (activity.toolCalls ?? []).map(tool => toolStep(tool, activity.timestamp));
  });
  steps.push(...tools.map(tool => toolStep(tool)));
  if (thinking || (running && steps.length === 0)) {
    steps.push({
      id: `thinking-${thinkingCount}`, icon: Sparkles, label: "思考", active: true, status: "进行中",
      detail: thinking ? <div className="activity-detail thinking-message"><Markdown content={thinking} highlightCode={false} /></div> : undefined,
    });
  }
  if (!steps.length) return null;

  return (
    <details className="msg-row msg-row-special analysis-group" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="analysis-group-header">
        <GitBranch size={16} aria-hidden="true" />
        <span>Nova 工作记录</span>
        <span className="analysis-group-count">{steps.length} 步</span>
        {!open && (running || steps.some(step => step.active)) && <span className="analysis-step-status">进行中</span>}
        <ChevronRight size={14} className="analysis-group-chevron" aria-hidden="true" />
      </summary>
      <ol className="analysis-group-steps">
        {steps.map(({ id, icon: Icon, label, subtitle, timestamp, status, active, detail }) => {
          const elapsed = elapsedLabel(turnStartedAt, timestamp);
          const row = (
            <>
              <span className="analysis-step-icon"><Icon size={15} aria-hidden="true" /></span>
              <span className="analysis-step-label">{label}</span>
              {subtitle && <span className="analysis-step-subtitle" title={subtitle}>{subtitle}</span>}
              <span className="analysis-step-meta">
                {status && <span className="analysis-step-status">{status}</span>}
                {elapsed && <span className="analysis-step-time" title="距本轮提问的时间">{elapsed}</span>}
              </span>
              <ChevronRight size={13} className="analysis-step-chevron" aria-hidden="true" data-visible={!!detail} />
            </>
          );
          return (
            <li className="analysis-step" key={id} aria-current={active ? "step" : undefined}>
              {detail ? (
                <details>
                  <summary className="analysis-step-row">{row}</summary>
                  <div className="analysis-step-detail">{detail}</div>
                </details>
              ) : <div className="analysis-step-row">{row}</div>}
            </li>
          );
        })}
      </ol>
    </details>
  );
}
