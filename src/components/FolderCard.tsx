import { useId, type CSSProperties, type ReactNode } from "react";
import { FolderOpen, Plus } from "lucide-react";
const FRONT_SHAPE =
  "M .06 .015 H .33 C .405 .015 .405 .17 .49 .17 H .94 Q 1 .17 1 .25 V .93 Q 1 1 .93 1 H .07 Q 0 1 0 .93 V .09 Q 0 .015 .06 .015 Z";
const BACK_SHAPE =
  "M .06 .15 H .43 C .50 .15 .52 .015 .59 .015 H .94 Q 1 .015 1 .09 V .93 Q 1 1 .93 1 H .07 Q 0 1 0 .93 V .225 Q 0 .15 .06 .15 Z";

interface FolderProps {
  colorKey: string;
  name: string;
  openLabel: string;
  onOpen: () => void;
  addLabel: string;
  onAdd: () => void;
  busy?: boolean;
  previews: ReactNode;
  children: ReactNode;
}
export function FolderCard({
  colorKey,
  name,
  openLabel,
  onOpen,
  addLabel,
  onAdd,
  busy,
  previews,
  children,
}: FolderProps) {
  const shapeId = useId().replace(/:/g, "");
  const hue = [...colorKey].reduce((value, char) => (value * 31 + char.charCodeAt(0)) % 360, 215);
  return (
    <div
      className="todo-folder"
      style={
        {
          "--folder-hue": hue,
          "--folder-front-shape": `url(#${shapeId}-front)`,
          "--folder-back-shape": `url(#${shapeId}-back)`,
        } as CSSProperties
      }
    >
      <svg width="0" height="0" className="todo-folder-shapes" aria-hidden="true">
        <defs>
          <clipPath id={`${shapeId}-front`} clipPathUnits="objectBoundingBox">
            <path d={FRONT_SHAPE} />
          </clipPath>
          <clipPath id={`${shapeId}-back`} clipPathUnits="objectBoundingBox">
            <path d={BACK_SHAPE} />
          </clipPath>
        </defs>
      </svg>

      <button className="todo-folder-open" onClick={onOpen} aria-label={openLabel} title={name}>
        <span className="todo-folder-back" />
        <span className="todo-folder-previews" aria-hidden="true">
          {previews}
        </span>
        <span className="todo-folder-front">
          <span className="todo-folder-glass" aria-hidden="true" />
          <svg fill="none" className="todo-folder-rim" viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true">
            <path d={FRONT_SHAPE} vectorEffect="non-scaling-stroke" />
          </svg>
          <span className="todo-folder-copy">
            <strong>{name}</strong>
            {children}
          </span>
          <span className="todo-folder-enter">
            <FolderOpen size={22} />
          </span>
        </span>
      </button>
      <button className="todo-folder-add" disabled={busy} onClick={onAdd} aria-label={addLabel} title={addLabel}>
        <Plus size={20} />
      </button>
    </div>
  );
}
