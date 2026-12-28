import { useEffect, useRef, useState } from "react";
import { AssistantBubble } from "./AssistantBubble";
import type { AgentAvatarId } from "../../lib/agent-avatars";

const STREAM_RENDER_INTERVAL_MS = 100;

function useThrottledContent(content: string): string {
  const [rendered, setRendered] = useState(content);
  const lastRenderAt = useRef(performance.now());
  const latestContent = useRef(content);

  useEffect(() => {
    latestContent.current = content;
    if (content.length < rendered.length) {
      setRendered(content);
      lastRenderAt.current = performance.now();
      return;
    }

    const remaining = STREAM_RENDER_INTERVAL_MS - (performance.now() - lastRenderAt.current);
    const timer = window.setTimeout(() => {
      setRendered(latestContent.current);
      lastRenderAt.current = performance.now();
    }, Math.max(0, remaining));
    return () => window.clearTimeout(timer);
  }, [content, rendered.length]);

  return rendered;
}

export function StreamingText({ content, avatarId, author }: { content: string; avatarId: AgentAvatarId; author?: string }) {
  const renderedContent = useThrottledContent(content);
  return (
    <div className="msg-row msg-row-assistant">
      <div className="msg-column">
        <AssistantBubble content={renderedContent} avatarId={avatarId} author={author} streaming />
      </div>
    </div>
  );
}
