import { useEffect, useRef, useState, type ClipboardEvent, type ComponentProps } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Node, NodeViewWrapper, ReactNodeViewRenderer } from "@tiptap/react";
import { ImagePlus, X } from "lucide-react";
import "./todo-images.css";

const localImage = /^todo-images\/([a-f0-9-]{36})$/;

export function TodoImage({ src, alt, onPreview }: { src?: string; alt?: string; onPreview?: (url: string) => void }) {
  const id = src?.match(localImage)?.[1];
  const [url, setUrl] = useState("");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
    setUrl("");
    if (!id) return;
    let active = true;
    let objectUrl = "";
    invoke<ArrayBuffer>("read_todo_image", { id }).then(bytes => {
      if (!active) return;
      objectUrl = URL.createObjectURL(new Blob([bytes]));
      setUrl(objectUrl);
    }).catch(() => { if (active) setFailed(true); });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [id]);
  if (failed) return <span>图片加载失败</span>;
  const source = id ? url : src;
  if (!source) return <span>{id ? "图片加载中…" : alt}</span>;
  const image = <img className="todo-inline-image" src={source} alt={alt || "图片"} onError={() => setFailed(true)} />;
  if (!onPreview) return image;
  return (
    <button type="button" className="result-image-trigger" aria-haspopup="dialog"
      aria-label={`放大查看${alt || "图片"}`}
      onClick={event => {
        event.preventDefault();
        event.stopPropagation();
        onPreview(source);
      }}>
      {image}
    </button>
  );
}

export const ProgressImage = Node.create({
  name: "image",
  group: "inline",
  inline: true,
  atom: true,
  addAttributes: () => ({ src: { default: "" }, alt: { default: "" }, title: { default: null } }),
  parseHTML: () => [{ tag: "img[src]" }],
  renderHTML: ({ HTMLAttributes }) => ["img", HTMLAttributes],
  parseMarkdown: token => ({
    type: "image",
    attrs: { src: token.href, alt: token.text, title: token.title },
  }),
  renderMarkdown: node => {
    const { alt, src, title } = node.attrs!;
    return `![${alt.replace(/[\[\]]/g, "\\$&")}](${src.replace(/ /g, "%20")}${title ? ' "' + title.replace(/"/g, '\\"') + '"' : ""})`;
  },
  addNodeView() {
    return ReactNodeViewRenderer(({ node }) => (
      <NodeViewWrapper as="span"><TodoImage src={node.attrs.src} alt={node.attrs.alt} /></NodeViewWrapper>
    ), { as: "span" });
  },
});

export function useTodoImages(insert: (sources: string[]) => void) {
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function add(files: File[]) {
    if (!files.length || busy) return;
    setBusy(true);
    setError("");
    try {
      const sources = [];
      for (const file of files) {
        if (file.size > 10 * 1024 * 1024) throw new Error("单张图片不能超过 10 MB");
        const id = await invoke<string>("save_todo_image", await file.arrayBuffer());
        sources.push("todo-images/" + id);
      }
      insert(sources);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }
  function paste(event: ClipboardEvent) {
    const files = Array.from(event.clipboardData.files).filter(file => file.type.startsWith("image/"));
    if (!files.length) return;
    event.preventDefault();
    event.stopPropagation();
    void add(files);
  }
  const toolbar = <div className="todo-image-actions">
    <input hidden style={{ display: "none" }} type="file" multiple accept="image/png,image/jpeg,image/gif,image/webp" ref={input}
      onChange={event => {
        void add(Array.from(event.target.files ?? []));
        event.target.value = "";
      }} />
    <button type="button" disabled={busy} onMouseDown={event => event.preventDefault()}
      onClick={event => { event.preventDefault(); input.current?.click(); }}>
      <ImagePlus size={14} />{busy ? "保存中…" : "插入图片"}
    </button>
    {error ? <span role="alert">{error}</span> : <span>也可直接粘贴截图</span>}
  </div>;
  return { paste, toolbar };
}

export function DescriptionEditor({ value, onValue, ...props }: Omit<ComponentProps<"textarea">, "value"> & {
  value: string;
  onValue: (value: string) => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const images = useTodoImages(sources => {
    const field = ref.current;
    if (!field) return;
    const text = sources.map(src => `![图片](${src})`).join("\n");
    if (field.maxLength >= 0 && field.value.length + text.length - (field.selectionEnd - field.selectionStart) > field.maxLength) {
      throw new Error("插入后将超过字数限制");
    }
    field.setRangeText(text, field.selectionStart, field.selectionEnd, "end");
    onValue(field.value);
    field.focus();
  });
  const attachments = Array.from(value.matchAll(/!\[([^\]]*)\]\((todo-images\/[a-f0-9-]{36})\)/g));
  return <>
    <textarea {...props} ref={ref} value={value} onChange={event => onValue(event.target.value)} onPaste={images.paste} />
    {attachments.length > 0 && <div className="todo-image-strip">
      {attachments.map((match, position) => {
        const [markup, alt, src] = match;
        const index = match.index!;
        return (
        <div key={src + position}>
          <TodoImage src={src} alt={alt} />
          <button type="button" aria-label={`移除第 ${position + 1} 张图片`} onClick={event => {
            event.preventDefault();
            onValue(value.slice(0, index) + value.slice(index + markup.length));
          }}><X size={12} /></button>
        </div>
        );
      })}
    </div>}
    {images.toolbar}
  </>;
}
