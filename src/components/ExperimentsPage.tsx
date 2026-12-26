import { useState, useRef } from "react";
import "./experiments.css";
import { DatasetGroup, DatasetFields } from "./Dataset";
import { ChevronRight, Folder, Layers, ChartNoAxesCombined, HardDrive, Pencil, Plus, Trash2 } from "lucide-react";

const loraFields = [
  ["model", "基座", "Qwen2.5-0.5B Base", "text"],
  ["epochs", "Epoch", "1", "positive"],
  ["learningRate", "学习率", "2e-4", "positive"],
  ["rank", "LoRA Rank", "8", "integer"],
  ["batchSize", "有效 Batch Size", "4", "integer"],
  ["updates", "梯度更新次数", "100", "count"],
  ["tokens", "监督 Token", "7039", "count"],
  ["endToken", "结束标记", "<|im_end|>", "text"],
] as const;
type LoraConfig = Record<(typeof loraFields)[number][0], string>;
type Run = {
  config?: { type: "LoRA"; values: LoraConfig };
  id: string;
  name: string;
  model: string;
  params: string;
  metrics: string;
  notes: string;
  created: number;
};
type Version = { id: string; name: string; train: string | string[]; validation: string; runs: Run[] };
type Project = { id: string; name: string; versions: Version[] };
type Editor =
  | { kind: "项目"; item?: Project }
  | { kind: "版本"; item?: Version; focus?: number | "validation" | "add" }
  | { kind: "实验记录"; item?: Run };
const key = "nova.model-experiments.v1";
const button = "lab-button";
const primary = "lab-button lab-primary";
const card = "lab-card";

function WelcomeChart() {
  return (
    <svg className="lab-chart" aria-hidden="true" viewBox="0 0 360 200" fill="none">
      <defs>
        <pattern id="experiment-grid" width="40" height="40" patternUnits="userSpaceOnUse">
          <path d="M0 40V0H40" stroke="currentColor" strokeOpacity=".15" />
        </pattern>
        <linearGradient id="experiment-fill" x2="0" y2="1">
          <stop stopColor="currentColor" stopOpacity=".32" />
          <stop offset="1" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
      </defs>
      <rect width="360" height="200" fill="url(#experiment-grid)" />
      <path d="M0 170L40 142L80 155L120 90L160 105L200 58L240 70L280 45L320 28V200H0Z" fill="url(#experiment-fill)" />
      <path
        d="M0 170L40 142L80 155L120 90L160 105L200 58L240 70L280 45L320 28"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinejoin="round"
      />
      <path
        d="M0 185L40 166L80 169L120 132L160 140L200 99L240 114L280 80L320 70"
        stroke="#56cbbf"
        strokeWidth="2"
        strokeDasharray="6 5"
      />
      <circle cx="320" cy="28" r="13" fill="currentColor" opacity=".2" />
      <circle cx="320" cy="28" r="5" fill="currentColor" />
    </svg>
  );
}
function update<T extends { id: string }>(items: T[], item: T, remove: boolean) {
  if (remove) return items.filter((i) => i.id !== item.id);
  return items.some((i) => i.id === item.id) ? items.map((i) => (i.id === item.id ? item : i)) : [item, ...items];
}
function readProjects(): Project[] | null {
  try {
    const projects = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(projects) &&
      projects.every((p) => Array.isArray(p.versions) && p.versions.every((v: Version) => Array.isArray(v.runs)))
      ? projects
      : null;
  } catch {
    return null;
  }
}
export function ExperimentsPage() {
  const [projects, setProjects] = useState(readProjects);
  const [pid, selectProject] = useState("");
  const [vid, selectVersion] = useState("");
  const [choosingType, setChoosingType] = useState(false);
  const [editor, setEditor] = useState<Editor>();
  const [error, setError] = useState("");
  const [deleting, setDeleting] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const project = projects?.find((p) => p.id === pid) ?? projects?.[0];
  const version = project?.versions.find((v) => v.id === vid) ?? project?.versions[0];
  function open(e: Editor) {
    setError("");
    setDeleting(false);
    setChoosingType(e.kind === "实验记录" && !e.item);
    setEditor(e);
    dialog.current?.showModal();
  }
  function save(data: FormData) {
    if (!projects || !editor || choosingType) return;
    const field = (k: string) => String(data.get(k) ?? "").trim();
    const name = deleting ? editor.item!.name : field("name");
    const id = editor.item?.id ?? crypto.randomUUID();
    const items = editor.kind === "项目" ? projects : editor.kind === "版本" ? project!.versions : version!.runs;
    if (!deleting && (!name || items.some((i) => i.id !== id && i.name === name)))
      return setError("请输入未使用的名称");
    let next: Project[];
    if (editor.kind === "项目") {
      next = update(projects, { id, name, versions: editor.item?.versions ?? [] }, deleting);
    } else {
      let versions: Version[];
      if (editor.kind === "版本") {
        const train = data.getAll("train").map((value) => String(value).trim()),
          validation = field("validation");
        if (!deleting && (!train.length || train.some((path) => !path) || !validation))
          return setError("请填写训练集和验证集");
        if (!deleting && new Set(train).size !== train.length) return setError("请移除重复的训练集");
        versions = update(project!.versions, { id, name, train, validation, runs: editor.item?.runs ?? [] }, deleting);
      } else {
        let config: Run["config"];
        if (!deleting && (!editor.item || editor.item.config)) {
          const values = {} as LoraConfig;
          for (const [key, label, , kind] of loraFields) {
            const value = field(key);
            if (!value) return setError("请填写" + label);
            if (kind !== "text") {
              const number = Number(value);
              if (
                !Number.isFinite(number) ||
                (kind === "count" ? number < 0 : number <= 0) ||
                (kind !== "positive" && !Number.isSafeInteger(number))
              ) {
                return setError(
                  label + "应为" + (kind === "count" ? "非负整数" : kind === "integer" ? "正整数" : "正数"),
                );
              }
            }
            values[key] = value;
          }
          config = { type: "LoRA", values };
        }
        const runs = update(
          version!.runs,
          {
            id,
            name,
            created: editor.item?.created ?? Date.now(),
            config,
            model: field("model"),
            params: field("params"),
            metrics: field("metrics"),
            notes: field("notes"),
          },
          deleting,
        );
        versions = update(project!.versions, { ...version!, runs }, false);
      }
      next = update(projects, { ...project!, versions }, false);
    }
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      return setError("本地保存失败，请检查可用空间和存储权限");
    }
    setProjects(next);
    if (editor.kind === "项目") selectProject(id);
    if (editor.kind === "版本") selectVersion(id);
    dialog.current?.close();
  }
  function edit(e: Editor) {
    return (
      <button className={button} aria-label={"编辑" + e.kind} onClick={() => open(e)}>
        <Pencil size={14} />
      </button>
    );
  }
  function add(kind: Editor["kind"]) {
    return (
      <button className={primary} onClick={() => open({ kind })}>
        <Plus size={15} />
        新建{kind}
      </button>
    );
  }
  function input(label: string, k: string, value = "", hint = "", multi = false) {
    const props = {
      name: k,
      autoFocus: k === "name",
      defaultValue: value,
      placeholder: hint,
      required: k === "name",
      className: "w-full mt-1 bg-bg-glass border border-border-glass rounded-lg p-2 text-text-primary",
    };
    return (
      <label className="block text-text-secondary">
        {label}
        {multi ? <textarea rows={2} {...props} /> : <input {...props} />}
      </label>
    );
  }
  return (
    <section className="lab">
      <div className="lab-inner">
        <header className="flex items-center justify-between">
          <h1>模型实验</h1>
          {project ? (
            add("项目")
          ) : (
            <span className="lab-local">
              <HardDrive size={15} />
              仅保存在本机
            </span>
          )}
        </header>
        {!projects ? (
          <p role="alert">无法读取本地实验数据，已暂停写入。</p>
        ) : !project ? (
          <div className="lab-welcome">
            <div className="lab-hero">
              <div>
                <h2>创建第一个实验项目</h2>
                <p>按版本管理训练集和验证集，记录每次实验的参数与评估结果。</p>
                {add("项目")}
              </div>
              <WelcomeChart />
            </div>
            <div className="lab-guide">
              <div>
                <Folder />
                <h3>项目</h3>
                <p>按研究任务归档实验</p>
              </div>
              <div>
                <Layers />
                <h3>版本</h3>
                <p>指定训练集和验证集</p>
              </div>
              <div>
                <ChartNoAxesCombined />
                <h3>实验记录</h3>
                <p>记录模型、参数、指标和结论</p>
              </div>
            </div>
          </div>
        ) : (
          <div className="lab-workspace">
            <aside>
              <h2>项目 · {projects.length}</h2>
              {projects.map((p) => (
                <button
                  key={p.id}
                  className="lab-project"
                  aria-pressed={p === project}
                  onClick={() => selectProject(p.id)}
                >
                  <Folder size={16} />
                  {p.name}
                </button>
              ))}
            </aside>
            <div className="lab-detail">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-lg font-semibold">{project.name}</h2>
                {edit({ kind: "项目", item: project })}
                <div className="lab-end">{add("版本")}</div>
              </div>
              {!version ? (
                <p>新建版本，填写训练集和验证集。</p>
              ) : (
                <>
                  <div className="flex flex-wrap gap-2 items-center">
                    <span className="text-text-secondary">版本</span>
                    {project.versions.map((v) => (
                      <button
                        key={v.id}
                        className={button + " aria-pressed:bg-accent-start/20"}
                        aria-pressed={version === v}
                        onClick={() => selectVersion(v.id)}
                      >
                        {v.name}
                      </button>
                    ))}
                    {edit({ kind: "版本", item: version })}
                  </div>
                  <DatasetGroup
                    train={version.train}
                    validation={version.validation}
                    edit={(focus) => open({ kind: "版本", item: version, focus })}
                  />
                  <div className="flex items-center justify-between">
                    <h3 className="font-semibold">实验记录 · {version.runs.length}</h3>
                    {add("实验记录")}
                  </div>
                  {!version.runs.length && <p className="text-text-secondary">这个版本还没有实验记录。</p>}
                  {version.runs.map((r) => (
                    <article key={r.id} className={card}>
                      <header className="flex items-center justify-between gap-3">
                        <div>
                          <h4 className="font-semibold">
                            {r.name}
                            {r.config && <span className="run-type">{r.config.type}</span>}
                          </h4>
                          <small className="text-text-secondary">{new Date(r.created).toLocaleString()}</small>
                        </div>
                        {edit({ kind: "实验记录", item: r })}
                      </header>
                      {r.config && (
                        <dl className="run-summary">
                          {loraFields.map(([key, label]) => (
                            <div key={key}>
                              <dt>{label}</dt>
                              <dd>{r.config!.values[key]}</dd>
                            </div>
                          ))}
                        </dl>
                      )}
                      {[
                        ["模型", r.config ? "" : r.model],
                        ["参数", r.params],
                        ["指标", r.metrics],
                        ["备注", r.notes],
                      ].map(
                        ([label, value]) =>
                          value && (
                            <div className="lab-row" key={label}>
                              <span className="text-text-secondary">{label}</span>
                              <span className="min-w-0">{value}</span>
                            </div>
                          ),
                      )}
                    </article>
                  ))}
                </>
              )}
            </div>
          </div>
        )}
      </div>
      <dialog
        aria-labelledby="lab-dialog-title"
        data-new-run={editor?.kind === "实验记录" && !editor.item}
        ref={dialog}
        onClose={() => setEditor(undefined)}
        className={
          editor?.kind === "实验记录" && !choosingType && !deleting && (!editor.item || editor.item.config)
            ? "lab-modal run-dialog"
            : "lab-modal"
        }
      >
        {editor && (
          <form
            className="lab-form"
            onSubmit={(e) => {
              e.preventDefault();
              save(new FormData(e.currentTarget));
            }}
          >
            <h2 id="lab-dialog-title">
              <span>
                {deleting ? (
                  <Trash2 size={18} />
                ) : editor.kind === "项目" ? (
                  <Folder size={18} />
                ) : editor.kind === "版本" ? (
                  <Layers size={18} />
                ) : (
                  <ChartNoAxesCombined size={18} />
                )}
              </span>
              {deleting ? "删除" : editor.item ? "编辑" : "新建"}
              {editor.kind}
              {editor.kind === "实验记录" && !choosingType && !deleting && (!editor.item || editor.item.config) && (
                <small className="run-type">LoRA</small>
              )}
            </h2>
            {choosingType ? (
              <>
                <p>选择实验类型</p>
                <button type="button" autoFocus className="run-choice" onClick={() => setChoosingType(false)}>
                  <Layers size={20} />
                  <strong>LoRA</strong>
                  <span className="run-type">默认</span>
                  <ChevronRight className="lab-end" size={18} />
                </button>
              </>
            ) : deleting ? (
              <p className="break-words">确认删除「{editor.item?.name}」及其全部下级数据？此操作无法撤销。</p>
            ) : (
              <>
                {input(editor.kind + "名称", "name", editor.item?.name, "请输入" + editor.kind + "名称")}
                {editor.kind === "版本" && (
                  <>
                    <DatasetFields
                      train={editor.item?.train}
                      validation={editor.item?.validation}
                      focus={editor.focus}
                    />
                    <p>选择后可在本机预览。更换关联不会修改或删除原文件。</p>
                  </>
                )}
                {editor.kind === "实验记录" && (
                  <>
                    {!editor.item || editor.item.config ? (
                      <div className="run-fields">
                        {loraFields.map(([key, label, defaultValue, kind]) => (
                          <label key={key}>
                            {label}
                            <input
                              className="dataset-path"
                              name={key}
                              required
                              type={kind === "text" ? "text" : "number"}
                              step={kind === "integer" || kind === "count" ? 1 : "any"}
                              min={kind === "integer" ? 1 : kind === "text" ? undefined : 0}
                              defaultValue={editor.item?.config?.values[key] ?? defaultValue}
                            />
                          </label>
                        ))}
                      </div>
                    ) : (
                      <>
                        {input("模型", "model", editor.item?.model)}
                        {input("训练参数", "params", editor.item?.params, "学习率、批大小、轮数等", true)}
                      </>
                    )}
                    <div className="run-results">
                      {input("评估指标", "metrics", editor.item?.metrics, "例如 F1 = 0.92", true)}
                      {input("备注", "notes", editor.item?.notes, "实验结论、产物路径等", true)}
                    </div>
                  </>
                )}
              </>
            )}
            {error && (
              <p role="alert" className="text-error">
                {error}
              </p>
            )}
            <footer className="flex gap-2">
              {editor.item && !deleting && (
                <button
                  type="button"
                  className={button + " text-error"}
                  onClick={() => {
                    setError("");
                    setDeleting(true);
                  }}
                >
                  <Trash2 size={14} />
                  删除
                </button>
              )}
              <button type="button" className={button + " lab-end lab-cancel"} onClick={() => dialog.current?.close()}>
                取消
              </button>
              {!choosingType && (
                <button type="submit" className={deleting ? button + " lab-danger" : primary}>
                  {deleting ? "确认删除" : "保存"}
                </button>
              )}
            </footer>
          </form>
        )}
      </dialog>
    </section>
  );
}
