import { ResultEditor, ResultContent, savedResults, type Results } from "./RunResults";
import { FolderCard } from "./FolderCard";
import { useState, useRef, useLayoutEffect, type CSSProperties } from "react";
import "./experiments.css";
import { DatasetGroup, DatasetFields, type DatasetFocus, type DatasetPaths } from "./Dataset";
import { ChevronRight, Folder, Layers, ChartNoAxesCombined, ArrowLeft, Pencil, Plus, Trash2, SlidersHorizontal } from "lucide-react";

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
  results?: Results;
  config?: { type: "LoRA"; values: LoraConfig };
  id: string;
  name: string;
  model: string;
  params: string;
  metrics: string;
  notes: string;
  created: number;
};
type Version = { id: string; name: string; background?: string; train: string | string[]; validation: DatasetPaths; runs: Run[] };
type Project = { id: string; name: string; versions: Version[] };
type Editor =
  | { kind: "项目"; item?: Project }
  | { kind: "版本"; item?: Version; focus?: DatasetFocus }
  | { kind: "实验记录"; item?: Run; showResults?: boolean };
const key = "nova.model-experiments.v1";
const button = "lab-button";
const primary = "lab-button lab-primary";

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
  const settingsDialog = useRef<HTMLDialogElement>(null);
  const [settingsRun, setSettingsRun] = useState<Run>();
  const settingsTitle = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (!settingsRun) return;
    settingsDialog.current?.showModal();
    settingsTitle.current?.focus({ preventScroll: true });
  }, [settingsRun]);
  const project = projects?.find((p) => p.id === pid);
  const page = useRef<HTMLElement>(null);
  function enter(id: string) {
    selectProject(id);
    selectVersion("");
    page.current?.scrollTo(0, 0);
  }
  const version = project?.versions.find((v) => v.id === vid) ?? project?.versions[0];
  function open(e: Editor) {
    setError("");
    setDeleting(false);
    setChoosingType(e.kind === "实验记录" && !e.item);
    setEditor(e);
    dialog.current?.showModal();
  }
  const resultRun = editor?.kind === "实验记录" && editor.showResults ? editor.item : undefined;
  function save(data: FormData) {
    if (!projects || !editor || choosingType) return;
    const field = (k: string) => String(data.get(k) ?? "").trim();
    const name = resultRun?.name ?? (deleting ? editor.item!.name : field("name"));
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
        const background = field("background");
        if (!deleting && !editor.item && !background) return setError("请填写实验背景");
        const train = data.getAll("train").map((value) => String(value).trim()),
          validation = data.getAll("validation").map((value) => String(value).trim());
        if (!deleting && (!train.length || train.some((path) => !path) || !validation.length || validation.some((path) => !path)))
          return setError("请填写训练集和验证集");
        if (!deleting && new Set(train).size !== train.length) return setError("请移除重复的训练集");
        if (!deleting && new Set(validation).size !== validation.length) return setError("请移除重复的验证集");
        versions = update(project!.versions, { id, name, background, train, validation, runs: editor.item?.runs ?? [] }, deleting);
      } else if (resultRun) {
        const runs = update(
          version!.runs,
          { ...resultRun, results: savedResults(data, editor.item?.results, version!.validation) },
          false,
        );
        versions = update(project!.versions, { ...version!, runs }, false);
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
            results: savedResults(data, editor.item?.results, version!.validation),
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
    if (editor.kind === "项目" && (deleting || !editor.item)) enter(deleting ? "" : id);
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
  function input(label: string, k: string, value = "", hint = "", multi = false, required = k === "name") {
    const props = {
      name: k,
      autoFocus: k === "name",
      defaultValue: value,
      placeholder: hint,
      required,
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
    <section className="lab" ref={page}>
      <div className="lab-inner">
        <header className="lab-toolbar">
          {project ? (
            <>
              <button className="lab-back" onClick={() => enter("")}>
                <ArrowLeft size={16} />
                全部项目
              </button>
              <ChevronRight size={16} />
              <h1>{project.name}</h1>
              {edit({ kind: "项目", item: project })}
            </>
          ) : (
            <>
              <h1>模型实验</h1>
              {projects && <span>{projects.length} 个项目</span>}
            </>
          )}
          {projects && (project ? project.versions.length > 0 : projects.length > 0) && (
            <div className="lab-end">{add(project ? "版本" : "项目")}</div>
          )}
        </header>
        {!projects ? (
          <p role="alert">无法读取本地实验数据，已暂停写入。</p>
        ) : !project ? (
          <div className="todo-folder-scroll lab-folders">
            {projects.length === 0 ? (
              <div className="lab-empty">
                <Folder size={38} />
                <h2>创建第一个实验项目</h2>
                <p>在项目中按版本管理数据集、训练配置和评测结果。</p>
                {add("项目")}
              </div>
            ) : (
              <div className="todo-folder-grid">
                {projects.map((p) => (
                  <FolderCard
                    key={p.id}
                    colorKey={p.id}
                    name={p.name}
                    openLabel={"打开项目：" + p.name}
                    onOpen={() => enter(p.id)}
                    addLabel={"在" + p.name + "新建版本"}
                    onAdd={() => {
                      enter(p.id);
                      open({ kind: "版本" });
                    }}
                    previews={p.versions.slice(0, 4).map((v, slot) => (
                      <span
                        key={v.id}
                        className="todo-folder-preview"
                        style={{ "--slot": slot, zIndex: 4 - slot } as CSSProperties}
                      >
                        <span className="todo-file-heading">
                          <strong>{v.name}</strong>
                          <span className="todo-file-status">{v.runs.length} 条记录</span>
                        </span>
                        <span className="todo-file-body">
                          <span className="todo-file-lines">
                            <i />
                            <i />
                            <i />
                          </span>
                        </span>
                      </span>
                    ))}
                  >
                    <small>
                      {p.versions.length} 个版本 · {p.versions.reduce((n, v) => n + v.runs.length, 0)} 条实验记录
                    </small>
                    <span className="todo-folder-notice">
                      {p.versions.length ? "最新版本 · " + p.versions[0].name : "尚未创建版本"}
                    </span>
                  </FolderCard>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="lab-workspace">
            <aside>
              <h2>版本 · {project.versions.length}</h2>
              <nav aria-label="实验版本">
                {/* New versions are stored at the front. Display them in creation order. */}
                {[...project.versions].reverse().map((v) => (
                  <button
                    key={v.id}
                    className="lab-version"
                    aria-pressed={version === v}
                    onClick={() => {
                      selectVersion(v.id);
                      page.current?.scrollTo(0, 0);
                    }}
                  >
                    <Layers size={16} />
                    <span>{v.name}</span>
                    <small>{v.runs.length} 条记录</small>
                  </button>
                ))}
              </nav>
            </aside>
            <div className="lab-detail" key={version?.id}>
              {!version ? (
                <div className="lab-empty">
                  <Layers size={34} />
                  <h2>创建第一个版本</h2>
                  <p>选择训练集和验证集后，就可以记录实验。</p>
                  {add("版本")}
                </div>
              ) : (
                <>
                  <header>
                    <div className="flex items-center gap-2">
                      <h2 className="text-lg font-semibold">{version.name}</h2>
                      {edit({ kind: "版本", item: version })}
                    </div>
                    {version.background && (
                      <p className="mt-1 whitespace-pre-wrap break-words text-text-secondary">{version.background}</p>
                    )}
                  </header>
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
                  {[...version.runs].reverse().map((r) => (
                    <article key={r.id} className="lab-card experiment-run">
                      <header className="flex items-center justify-between gap-3">
                        <div className="run-title">
                          <h4 className="font-semibold">
                            {r.name}
                            {r.config && <span className="run-type">{r.config.type}</span>}
                          </h4>
                          <small className="text-text-secondary">
                            {r.config && <>{r.config.values.model} · </>}
                            {new Date(r.created).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" })}
                          </small>
                        </div>
                        <div className="dataset-bar">
                          {(r.config || r.params) && (
                            <button
                              type="button"
                              className={button}
                              aria-haspopup="dialog"
                              onClick={() => setSettingsRun(r)}
                            >
                              训练参数
                            </button>
                          )}
                          <button
                            className={button}
                            onClick={() => open({ kind: "实验记录", item: r, showResults: true })}
                          >
                            {r.results ? "编辑结果" : "记录结果"}
                          </button>
                          {edit({ kind: "实验记录", item: r })}
                        </div>
                      </header>
                      {(r.results || (!r.config && r.model) || r.metrics || r.notes) && (
                        <details className="run-details">
                          <summary>实验详情</summary>
                            {r.results && <ResultContent results={r.results} validation={version.validation} />}
                            {[
                              ["模型", r.config ? "" : r.model],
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
                        </details>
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
        aria-labelledby="run-settings-title"
        className="lab-modal run-settings-modal"
        ref={settingsDialog}
        onClose={() => setSettingsRun(undefined)}
      >
        <form className="lab-form" method="dialog">
          <h2 id="run-settings-title" ref={settingsTitle} tabIndex={-1}>
            <span><SlidersHorizontal size={18} /></span>
            训练参数
            {settingsRun?.config && <small className="run-type">{settingsRun.config.type}</small>}
          </h2>
          {settingsRun && <p className="text-text-secondary">{settingsRun.name}</p>}
          {settingsRun?.config && (
            <dl className="run-summary">
              {loraFields.map(([key, label]) => (
                <div key={key}>
                  <dt>{label}</dt>
                  <dd>{settingsRun.config?.values[key]}</dd>
                </div>
              ))}
            </dl>
          )}
          {settingsRun?.params && <p className="run-extra-params">{settingsRun.params}</p>}
          <footer>
            <button className={button + " lab-end"}>关闭</button>
          </footer>
        </form>
      </dialog>
      <dialog
        aria-labelledby="lab-dialog-title"
        data-new-run={editor?.kind === "实验记录" && (!editor.item || !!resultRun)}
        ref={dialog}
        onClose={() => setEditor(undefined)}
        className={
          resultRun
            ? "lab-modal run-dialog only-results"
            : editor?.kind === "实验记录" && !choosingType && !deleting && (!editor.item || editor.item.config)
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
              {resultRun
                ? "实验结果 · " + resultRun.name
                : (deleting ? "删除" : editor.item ? "编辑" : "新建") + editor.kind}
              {editor.kind === "实验记录" && !choosingType && !deleting && (!editor.item || editor.item.config) && (
                <small className="run-type">LoRA</small>
              )}
            </h2>
            {resultRun ? (
              <ResultEditor initial={resultRun.results} />
            ) : choosingType ? (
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
                    {input(
                      editor.item ? "实验背景" : "实验背景（必填）",
                      "background",
                      editor.item?.background,
                      "说明这个版本要验证什么，或与上一版本相比改了什么",
                      true,
                      !editor.item,
                    )}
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
                    <details className="run-comparison">
                      <summary>实验结果 · Markdown</summary>
                      <ResultEditor initial={editor.item?.results} />
                    </details>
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
                      {input("其他指标", "metrics", editor.item?.metrics, "例如 F1 = 0.92", true)}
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
              {editor.item && !deleting && !resultRun && (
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
