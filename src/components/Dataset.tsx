import { JsonSample } from "./JsonSample";
import { invoke } from "@tauri-apps/api/core";
import { BadgeCheck, Database, Plus, FileText, Folder, ChevronRight, ArrowLeft, RefreshCw, X } from "lucide-react";
import { useId, useEffect, useState, useRef } from "react";

type Entry = { name: string; directory: boolean };
type Preview = {
  entries?: Entry[];
  size?: number;
  lines?: number;
  text?: string;
  image?: string;
  notice?: string;
  truncated?: boolean;
};

export type DatasetFocus = number | "add" | "add-validation" | { validation: number };
export type DatasetPaths = string | string[];
export function datasetPaths(value: DatasetPaths) {
  return Array.isArray(value) ? value : value ? [value] : [];
}

export function DatasetFields({ train, validation, focus }: {
  train?: DatasetPaths;
  validation?: DatasetPaths;
  focus?: DatasetFocus;
}) {
  return (
    <>
      <p>文件和文件夹均可多选。多选追加，单选替换当前行。</p>
      <DatasetFieldList name="train" label="训练集" paths={train}
        focus={typeof focus === "number" || focus === "add" ? focus : undefined} />
      <DatasetFieldList name="validation" label="验证集" paths={validation}
        focus={typeof focus === "object" ? focus.validation : focus === "add-validation" ? "add" : undefined} />
    </>
  );
}

function DatasetFieldList({ name, label, paths, focus }: {
  name: "train" | "validation";
  label: string;
  paths?: DatasetPaths;
  focus?: number | "add";
}) {
  const [fields, setFields] = useState(() => {
    const initial = datasetPaths(paths ?? "");
    return (focus === "add" || !initial.length ? [...initial, ""] : initial).map((path, id) => ({ path, id }));
  });
  const nextId = useRef(fields.length);
  const [target, setTarget] = useState(focus === "add" ? fields.length - 1 : focus);
  function choosePaths(index: number, paths: string[]) {
    const current = fields[index];
    const replace = paths.length === 1 || !current.path.trim();
    const used = new Set(fields.filter((f) => !replace || f.id !== current.id).map((f) => f.path.trim()));
    const fresh = [...new Set(paths)].filter((path) => !used.has(path));
    if (!fresh.length) return "所选" + label + "已在列表中";
    const next = [...fields];
    if (replace) next[index] = { ...current, path: fresh.shift()! };
    for (const path of fresh) {
      const empty = next.findIndex((f) => !f.path.trim());
      if (empty >= 0) next[empty] = { ...next[empty], path };
      else next.push({ id: nextId.current++, path });
    }
    setFields(next);
    return "";
  }
  return (
    <div className="dataset-fields">
      {fields.map(({ id, path }, index) => (
        <DatasetField
          key={id}
          label={label + " " + (index + 1)}
          name={name}
          value={path}
          change={(value) => setFields(fields.map((f) => (f.id === id ? { ...f, path: value } : f)))}
          choose={(paths) => choosePaths(index, paths)}
          focus={target === id}
          remove={fields.length > 1 ? () => setFields(fields.filter((f) => f.id !== id)) : undefined}
        />
      ))}
      <button
        className="lab-button"
        type="button"
        onClick={() => {
          const id = nextId.current++;
          setFields([...fields, { path: "", id }]);
          setTarget(id);
        }}
      >
        <Plus size={14} />
        添加{label}
      </button>
    </div>
  );
}

function DatasetField({
  label,
  name,
  value,
  change,
  choose,
  focus,
  remove,
}: {
  label: string;
  name: string;
  value: string;
  change: (value: string) => void;
  choose?: (paths: string[]) => string;
  focus: boolean;
  remove?: () => void;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focus) input.current?.focus();
  }, [focus]);

  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function pick(directory: boolean) {
    setBusy(true);
    setError("");
    try {
      const paths = await invoke<string[]>("pick_dataset", { directory, multiple: Boolean(choose) });
      if (!paths.length) return;
      if (choose) setError(choose(paths));
      else change(paths[0]);
    } catch (e) {
      setError("选择失败，请在桌面端重试。" + String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div>
      <div className="dataset-bar">
        <label htmlFor={id}>{label}</label>
        <button type="button" disabled={busy} className="lab-button lab-end" onClick={() => pick(false)}>
          <FileText size={14} />
          选文件
        </button>
        <button type="button" disabled={busy} className="lab-button" onClick={() => pick(true)}>
          <Folder size={14} />
          选文件夹
        </button>
        {remove && (
          <button className="lab-button lab-cancel" type="button" aria-label={"移除" + label} onClick={remove}>
            移除
          </button>
        )}
      </div>
      <input
        className="dataset-path"
        id={id}
        ref={input}
        name={name}
        required
        value={value}
        title={value}
        placeholder="选择本地数据，或填写路径或链接"
        onChange={(e) => {
          setError("");
          change(e.target.value);
        }}
      />
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

export function DatasetGroup({
  train,
  validation,
  edit,
}: {
  train: string | string[];
  validation: DatasetPaths;
  edit: (focus: DatasetFocus) => void;
}) {
  const paths = datasetPaths(train);
  return (
    <div className="dataset-group">
      <DatasetSection label="训练集" paths={paths} add={() => edit("add")} edit={edit} />
      <DatasetSection label="验证集" paths={datasetPaths(validation)} add={() => edit("add-validation")} edit={(index) => edit({ validation: index })} />
    </div>
  );
}

function directoryOf(path: string) {
  return path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
}

function DatasetSection({
  label,
  paths,
  edit,
  add,
}: {
  label: string;
  paths: string[];
  edit: (index: number) => void;
  add?: () => void;
}) {
  const directory = directoryOf(paths[0] ?? "");
  const shared = directory && paths.every((path) => directoryOf(path) === directory);
  return (
    <section>
      <header className="dataset-bar">
        {label === "训练集" ? <Database size={16} /> : <BadgeCheck size={17} />}
        <h3>{label}</h3>
        <span>{paths.length}</span>
        {shared && <small title={directory}>{directory}</small>}
        {add && (
          <button className="lab-button lab-end" onClick={add} aria-label={"添加" + label}>
            <Plus size={14} />
            添加
          </button>
        )}
      </header>
      <div className="dataset-rows" data-compact={Boolean(shared && paths.length > 1)}>
        {paths.map((path, index) => (
          <DatasetRow
            key={path}
            label={paths.length > 1 ? label + " " + (index + 1) : label}
            root={path}
            showPath={!shared}
            edit={() => edit(index)}
          />
        ))}
      </div>
    </section>
  );
}

function DatasetRow({
  label,
  root,
  edit,
  showPath,
}: {
  label: string;
  root: string;
  edit: () => void;
  showPath: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [active, setActive] = useState(false);
  const filename = root.split(/[\\/]/).filter(Boolean).pop() || root;
  return (
    <div className="dataset-row">
      <button
        className="dataset-preview"
        title={root}
        aria-label={`查看数据 · ${label} · ${filename}`}
        onClick={() => {
          setActive(true);
          dialog.current?.showModal();
        }}
      >
        <FileText size={16} />
        <strong>{filename}</strong>
        {showPath && <small>{directoryOf(root)}</small>}
        <ChevronRight className="lab-end" size={15} />
      </button>
      <button className="dataset-change" title={"更换 " + filename} onClick={edit}>
        更换
      </button>
      <dialog
        aria-label={label + "预览"}
        className="lab-modal dataset-view"
        onMouseDown={(event) => {
          if (event.target !== event.currentTarget) return;
          const bounds = event.currentTarget.getBoundingClientRect();
          const { clientX: x, clientY: y } = event;
          if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) {
            event.currentTarget.close();
          }
        }}
        ref={dialog}
        onClose={() => setActive(false)}
      >
        {active && (
          <Browser
            root={root}
            label={label}
            close={() => dialog.current?.close()}
            edit={() => {
              dialog.current?.close();
              edit();
            }}
          />
        )}
      </dialog>
    </div>
  );
}

function Browser({ root, label, close, edit }: { root: string; label: string; close: () => void; edit: () => void }) {
  const [parts, setParts] = useState<string[]>([]);
  const [data, setData] = useState<Preview>();
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  function navigate(next: string[]) {
    setData(undefined);
    setError("");
    setPage(0);
    setQuery("");
    setParts(next);
  }
  useEffect(() => {
    let current = true;
    invoke<Preview>("preview_dataset", { root, parts })
      .then((result) => {
        if (!current) return;
        result.entries?.sort(
          (a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name, "zh", { numeric: true }),
        );
        setData(result);
      })
      .catch((e) => {
        if (current) setError(String(e));
      });
    return () => {
      current = false;
    };
  }, [root, parts]);
  const [raw, setRaw] = useState(false);
  const jsonl = data?.text != null && /\.(jsonl|ndjson)$/i.test(parts[parts.length - 1] ?? root);
  const samples = jsonl && !raw;
  const matches = (s: string) => s.toLowerCase().includes(query.toLowerCase());
  const lines =
    data?.text === ""
      ? []
      : data?.text
          ?.replace(/\r?\n$/, "")
          .split(/\r?\n/)
          .map((text, i) => ({ text, i }));
  const rows = lines?.filter((r) => matches(r.text));
  const entries = data?.entries?.filter((e) => matches(e.name));
  const total = entries?.length ?? rows?.length ?? 0;
  const start = page * 50;
  const location = [root, ...parts].join("/");
  const filename = location.split(/[\\/]/).filter(Boolean).pop() || root;
  return (
    <>
      <header className="dataset-bar">
        {parts.length > 0 && (
          <button className="lab-button" aria-label="返回上级" onClick={() => navigate(parts.slice(0, -1))}>
            <ArrowLeft size={16} />
          </button>
        )}
        <span className="todo-modal-icon">
          <Database size={17} />
        </span>
        <div className="dataset-heading">
          <h2>
            {label} · {filename}
          </h2>
          <p className="dataset-location" title={location}>
            {location}
          </p>
        </div>
        <button className="lab-button lab-end" onClick={() => navigate([...parts])}>
          <RefreshCw size={14} />
          刷新
        </button>
        <button className="lab-button lab-cancel" aria-label="关闭预览" onClick={close}>
          <X size={16} />
        </button>
      </header>

      {error ? (
        <div role="alert">
          {error}{" "}
          <button className="lab-button" onClick={edit}>
            重新选择
          </button>
        </div>
      ) : !data ? (
        <p>正在读取…</p>
      ) : (
        <>
          <div className="dataset-bar">
            <span>
              {data.entries ? data.entries.length + " 个项目" : (data.size ?? 0).toLocaleString() + " 字节"}
              {data.lines != null && " · " + data.lines.toLocaleString() + " 行"}
              {data.truncated && " · 仅预览前 256 KiB"}
            </span>
            {jsonl && (
              <div className="json-switch">
                {["样本", "原文"].map((mode, i) => (
                  <button key={mode} aria-pressed={raw === Boolean(i)} onClick={() => setRaw(Boolean(i))}>
                    {mode}
                  </button>
                ))}
              </div>
            )}
            {(entries || rows) && (
              <input
                type="search"
                className="dataset-path lab-end"
                placeholder={entries ? "搜索当前目录" : jsonl ? "搜索样本内容" : "筛选预览中的行"}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setPage(0);
                }}
              />
            )}
          </div>
          {data.notice && <p>{data.notice}</p>}
          {data.image && <img src={data.image} alt="数据集图片预览" />}
          {(entries || rows) && (
            <>
              <div
                className={samples ? "dataset-list json-list" : "dataset-list"}
                key={JSON.stringify([page, query, samples])}
              >
                {entries?.slice(start, start + 50).map((e) => (
                  <button key={e.name} onClick={() => navigate([...parts, e.name])}>
                    {e.directory ? <Folder size={16} /> : <FileText size={16} />}
                    {e.name}
                    <ChevronRight size={14} className="lab-end" />
                  </button>
                ))}
                {rows?.slice(start, start + 50).map((r) =>
                  samples ? (
                    <JsonSample
                      key={r.i}
                      line={r.i + 1}
                      text={r.text}
                      partial={Boolean(data.truncated && r.i === lines!.length - 1 && !data.text?.endsWith("\n"))}
                    />
                  ) : (
                    <pre key={r.i}>
                      <span>{r.i + 1}</span>
                      {r.text}
                    </pre>
                  ),
                )}
                {(!total || data.size === 0) && <p>{query ? "没有匹配结果" : "暂无数据"}</p>}
              </div>
              {total > 50 && (
                <footer className="dataset-bar">
                  <button className="lab-button" disabled={!page} onClick={() => setPage(page - 1)}>
                    上一页
                  </button>
                  {page + 1} / {Math.ceil(total / 50)}
                  <button className="lab-button" disabled={start + 50 >= total} onClick={() => setPage(page + 1)}>
                    下一页
                  </button>
                </footer>
              )}
            </>
          )}
        </>
      )}
    </>
  );
}
