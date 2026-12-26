import { Children, isValidElement, memo, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import "katex/dist/katex.min.css";
import { normalizeMathDelimiters } from "./math-markdown.ts";
import { CodeBlock } from "./CodeBlock";
import { isTauri } from "@tauri-apps/api/core";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { FolderOpen, ArrowUpRight } from "lucide-react";

/** Recursively pull plain text out of rendered (possibly highlighted) children. */
function extractText(children: ReactNode): string {
  if (typeof children === "string") return children;
  if (typeof children === "number") return String(children);
  if (Array.isArray(children)) return children.map(extractText).join("");
  if (isValidElement(children)) {
    const props = children.props as { children?: ReactNode };
    return extractText(props.children);
  }
  return "";
}

/** Renders a markdown code block into a CodeBlock, everything else as normal. */
function PreBlock({ children }: { children?: ReactNode }) {
  const first = Children.toArray(children)[0];
  if (!isValidElement(first)) {
    return <pre>{children}</pre>;
  }

  const props = first.props as { className?: string; children?: ReactNode };
  const className = String(props.className ?? "");
  const match = /language-(\w+)/.exec(className);
  const rawText = extractText(props.children);

  return (
    <CodeBlock language={match?.[1]} code={rawText}>
      {props.children}
    </CodeBlock>
  );
}

function isAbsolutePath(text: string): boolean {
  return /^(?:\/(?:Users|Volumes|tmp|private|var|opt|Applications)\/|[A-Za-z]:\\)/.test(text);
}

function FilePath({ path, children }: { path: string; children?: ReactNode }) {
  const [error, setError] = useState(false);
  if (!isTauri()) return <code className="md-path-text">{children ?? path}</code>;
  return <span className="md-path-wrap"><button type="button" className="md-path-button" title={`在访达中显示：${path}`} aria-label={`在访达中显示 ${path}`} onClick={() => {
    setError(false);
    void revealItemInDir(path).catch(() => setError(true));
  }}><FolderOpen size={14} aria-hidden="true" /><span>{children ?? path}</span><ArrowUpRight size={13} aria-hidden="true" /></button>{error && <span className="md-path-error" role="status">无法在访达中显示，请检查路径</span>}</span>;
}

function MarkdownCode({ className, children }: { className?: string; children?: ReactNode }) {
  const text = extractText(children).trim();
  if (!className && isAbsolutePath(text)) return <FilePath path={text} />;
  return <code className={className}>{children}</code>;
}

// Recognize absolute local paths in prose without touching links or code blocks.
function remarkLocalPaths() {
  type Node = { type: string; value?: string; children?: Node[] };
  return (tree: Node) => {
    const visit = (node: Node) => {
      if (!node.children || ["link", "linkReference", "code", "inlineCode"].includes(node.type)) return;
      node.children = node.children.flatMap((child) => {
        if (child.type !== "text" || !child.value) { visit(child); return [child]; }
        const parts: Node[] = [];
        const pattern = /\/(?:Users|Volumes|tmp|private|var|opt|Applications)\/[^\s，。；：、（）()<>“”"'`]+/g;
        let last = 0;
        for (const match of child.value.matchAll(pattern)) {
          const index = match.index;
          if (index > last) parts.push({ type: "text", value: child.value.slice(last, index) });
          parts.push({ type: "inlineCode", value: match[0] });
          last = index + match[0].length;
        }
        if (!parts.length) return [child];
        if (last < child.value.length) parts.push({ type: "text", value: child.value.slice(last) });
        return parts;
      });
    };
    visit(tree);
  };
}

interface MarkdownProps {
  layoutPlugin?: NonNullable<import("react-markdown").Options["rehypePlugins"]>;
  content: string;
  highlightCode?: boolean;
  image?: React.ComponentType<{ src?: string; alt?: string }>;
}

export const Markdown = memo(function Markdown({ content, image, highlightCode = true, layoutPlugin = [] }: MarkdownProps) {
  return (
    <div className="md-body">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath, remarkLocalPaths]}
        rehypePlugins={[...layoutPlugin, rehypeKatex, ...(highlightCode ? [rehypeHighlight] : [])]}
        components={{
          ...(image && { img: image }),
          pre: PreBlock,
          code: MarkdownCode,
          a: ({ href, children }) => href && isAbsolutePath(href)
            ? <FilePath path={href}>{children}</FilePath>
            : <a href={href}>{children}</a>,
          table: ({ children }) => (
            <div className="md-table-scroll">
              <table>{children}</table>
            </div>
          ),
        }}
      >
        {normalizeMathDelimiters(content)}
      </ReactMarkdown>
    </div>
  );
});
