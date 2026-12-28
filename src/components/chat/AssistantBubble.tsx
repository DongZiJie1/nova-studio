import type { AgentAvatarId } from "../../lib/agent-avatars";
import { NovaAvatarImage } from "../common/NovaAvatarImage";
import { Markdown } from "./Markdown";

interface AssistantBubbleProps {
  content: string;
  avatarId: AgentAvatarId;
  author?: string;
  streaming?: boolean;
}

export function AssistantBubble({ content, avatarId, author = "Nova", streaming }: AssistantBubbleProps) {
  if (!content && !streaming) return null;
  return (
    <div className="msg-bubble msg-bubble-assistant">
      {content ? (
        <Markdown content={content} highlightCode={!streaming} />
      ) : (
        <span className="msg-thinking"><i /><i /><i /></span>
      )}
      <div className="msg-signature">
        <NovaAvatarImage avatarId={avatarId} alt="" />
        <span>@{author}</span>
        {streaming && content && <span className="msg-cursor" />}
      </div>
    </div>
  );
}
