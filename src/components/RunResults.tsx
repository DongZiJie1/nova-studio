import { DescriptionEditor, TodoImage } from "./todos/TodoImages";
import { datasetPaths, type DatasetPaths } from "./Dataset";
import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { Markdown } from "./chat/Markdown";

import type { Element, Root, RootContent } from "hast";

function elements(node: Root | Element) {
  const children: RootContent[] = node.children;
  return children.filter((child): child is Element => child.type === "element");
}

function tableTitle(node?: RootContent) {
  return node?.type === "element" && (/^h[1-6]$/.test(node.tagName) ||
    (node.tagName === "p" && node.children.length === 1 && elements(node)[0]?.tagName === "strong"));
}

// Keep Markdown parsing (including code fences and references) intact. Only lay out top-level tables.
function resultLayout() {
  return (tree: Root) => {
    const blocks: RootContent[] = [];
    for (const node of tree.children) {
      if (node.type === "text" && !node.value.trim()) continue;
      if (node.type !== "element" || node.tagName !== "table") {
        blocks.push(node);
        continue;
      }
      const title = tableTitle(blocks[blocks.length - 1]) ? blocks.pop() as Element : undefined;
      blocks.push({ type: "element", tagName: "div", properties: { className: ["result-table"] },
        children: title ? [title, node] : [node] });

      // GFM can absorb a bold subsection label immediately after a table as a padded row.
      const body = elements(node).find(el => el.tagName === "tbody");
      const row = body && elements(body).slice(-1)[0];
      if (!row || !body) continue;
      const [first, ...rest] = elements(row);
      if (first?.children.length === 1 && elements(first)[0]?.tagName === "strong" &&
          rest.length && rest.every(cell => !cell.children.length) &&
          row.position && row.position.end.offset === first.position?.end.offset) {
        body.children.splice(body.children.indexOf(row), 1);
        blocks.push({ type: "element", tagName: "p", properties: {}, children: first.children });
      }
    }
    tree.children = blocks;
  };
}

const experimentLayoutPlugins = [resultLayout];

function ExperimentImage({ src, alt }: { src?: string; alt?: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [preview, setPreview] = useState("");
  return (
    <>
      <TodoImage src={src} alt={alt} onPreview={url => {
        setPreview(url);
        dialog.current?.showModal();
      }} />
      {createPortal(
        <dialog ref={dialog} className="result-image-dialog" aria-label="图片预览"
          onClose={event => {
            event.stopPropagation();
            setPreview("");
          }}
          onClick={event => {
            event.preventDefault();
            event.stopPropagation();
            if (event.target === event.currentTarget) dialog.current?.close();
          }}>
          <button type="button" aria-label="关闭图片预览" onClick={() => dialog.current?.close()}>
            <X size={22} />
          </button>
          {preview && <img src={preview} alt={alt || "图片"} />}
        </dialog>,
        document.body,
      )}
    </>
  );
}

export function ExperimentMarkdown({ content }: { content: string }) {
  return <Markdown image={ExperimentImage} layoutPlugin={experimentLayoutPlugins} content={content} />;
}

type Values = Record<string, string>;
type LegacyResults = { base: Values; after: Values; validation: DatasetPaths };
export type Results = LegacyResults | { markdown: string; validation: DatasetPaths };

// Convert previously saved comparisons only when the user edits their Markdown.
function source(results?: Results) {
  if (!results) return "";
  if ("markdown" in results) return results.markdown;
  const { base, after } = results;
  const labels = [...new Set([...Object.keys(base), ...Object.keys(after)])];
  const mismatch =
    base["验证样本数"] && after["验证样本数"] && Number(base["验证样本数"]) !== Number(after["验证样本数"]);
  const rows = labels.flatMap((label) => {
    const a = base[label],
      b = after[label];
    if (!a && !b) return [];
    const rate = label.endsWith("率") || label.endsWith("ROUGE-L");
    const show = (value: string) => (value ? value + (rate ? "%" : "") : "—");
    const delta =
      a && b && label !== "验证样本数" && (!mismatch || label.includes("训练 Loss"))
        ? Number((Number(b) - Number(a)).toPrecision(8))
        : null;
    const change = delta === null ? "—" : (delta > 0 ? "+" : "") + delta + (rate ? " 个百分点" : "");
    return [`| ${label} | ${show(a)} | ${show(b)} | ${change} |`];
  });
  if (!rows.length) return "";
  return [
    mismatch ? "验证样本数不同，已隐藏验证指标差值。\n" : "",
    "| 指标 | Base · 训练前 | 微调后 | 变化 |",
    "| --- | ---: | ---: | ---: |",
    ...rows,
  ]
    .join("\n")
    .trim();
}

export function savedResults(data: FormData, previous: Results | undefined, validation: DatasetPaths): Results | undefined {
  const markdown = String(data.get("resultMarkdown") ?? "");
  if (markdown === source(previous)) return previous;
  return markdown.trim() ? { markdown, validation: previous?.validation ?? validation } : undefined;
}

export function ResultEditor({ initial, initialText, value, onEdit, readOnly, label = "实验结果" }: {
  initial?: Results;
  initialText?: string;
  value?: string;
  onEdit?: (text: string) => void;
  readOnly?: boolean;
  label?: string;
}) {
  const [localText, setText] = useState(() => initialText ?? source(initial));
  const text = value ?? localText;
  const [preview, setPreview] = useState(false);
  return (
    <div className="result-editor">
      <div className="dataset-bar">
        <div className="json-switch">
          {["编辑", "预览"].map((label, index) => (
            <button
              type="button"
              key={label}
              aria-pressed={preview === Boolean(index)}
              onClick={() => setPreview(Boolean(index))}
            >
              {label}
            </button>
          ))}
        </div>
        <small className="lab-end">Markdown</small>
      </div>
      <fieldset hidden={preview} disabled={readOnly} style={{ minWidth: 0 }}>
        <DescriptionEditor
          aria-label={label + " Markdown"}
          name="resultMarkdown"
          spellCheck={false}
          placeholder={label === "项目结论"
            ? "用 Markdown 写下项目总结…"
            : "## 版本结论\n\n在这里记录训练前后的变化、验证集表现和观察到的问题…"}
          value={text}
          readOnly={readOnly}
          onValue={onEdit ?? setText}
        />
      </fieldset>
      {preview && (
        <div className="result-preview">
          {text.trim() ? <ExperimentMarkdown content={text} /> : <p>输入 Markdown 后即可预览。</p>}
        </div>
      )}
    </div>
  );
}

export function ResultContent({ results, validation }: { results: Results; validation: DatasetPaths }) {
  const original = datasetPaths(results.validation);
  const current = new Set(datasetPaths(validation));
  const changed = original.length !== current.size || original.some((path) => !current.has(path));
  return (
    <section className="result-content">
      <h5>实验结果</h5>
      {changed && <p>原验证集路径：{original.join("、")}</p>}
      <ExperimentMarkdown content={source(results)} />
    </section>
  );
}
