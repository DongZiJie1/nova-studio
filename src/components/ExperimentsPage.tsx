import { Markdown } from "./chat/Markdown";
import { ExperimentMarkdown, ResultEditor, ResultContent, savedResults, type Results } from "./RunResults";
import { FolderCard } from "./FolderCard";
import { useEffect, useState, useRef, useLayoutEffect, type CSSProperties } from "react";
import { readExperiments, saveExperiments } from "../lib/experiments";
import "./experiments.css";
import { DatasetGroup, DatasetFields, type DatasetFocus, type DatasetPaths } from "./Dataset";
import { NotebookText, ChevronRight, Folder, Layers, ChartNoAxesCombined, ArrowLeft, Pencil, Plus, Trash2, SlidersHorizontal } from "lucide-react";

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
type Version = { id: string; name: string; background?: string; conclusion?: string; train: string | string[]; validation: DatasetPaths; runs: Run[] };
type Project = { id: string; name: string; conclusion?: string; versions: Version[] };
type Editor =
  | { kind: "项目"; item?: Project }
  | { kind: "版本"; item?: Version; focus?: DatasetFocus; showConclusion?: boolean }
  | { kind: "实验记录"; item?: Run; showResults?: boolean };
const button = "lab-button";
const primary = "lab-button lab-primary";

function update<T extends { id: string }>(items: T[], item: T, remove: boolean) {
  if (remove) return items.filter((i) => i.id !== item.id);
  return items.some((i) => i.id === item.id) ? items.map((i) => (i.id === item.id ? item : i)) : [item, ...items];
}
function VersionBackground({ background }: { background: string }) {
  const paragraphs = background.trim().split(/\r?\n[ \t]*\r?\n/);
  const long = paragraphs.length > 2 || background.length > 220 || background.split("\n").length > 5;

  return (
    <section className="version-background" aria-label="实验背景">
      {long ? (
        <>
          <details className="version-background-details">
            <summary>
              <span>实验背景</span>
              <span className="version-background-toggle">
                <span className="version-background-expand">展开</span>
                <span className="version-background-collapse">收起</span>
                <ChevronRight size={14} aria-hidden="true" />
              </span>
            </summary>
            <div className="version-background-body"><ExperimentMarkdown content={background} /></div>
          </details>
          <div className="version-background-preview">
            <Markdown content={paragraphs[0]} />
          </div>
        </>
      ) : (
        <>
          <h3>实验背景</h3>
          <div className="version-background-body"><ExperimentMarkdown content={background} /></div>
        </>
      )}
    </section>
  );
}

export function ExperimentsPage() {
  const [snapshot, setSnapshot] = useState<{ raw: string | null; projects: Project[] } | null>();
  const projects = snapshot?.projects;
  const [pid, selectProject] = useState("");
  const [vid, selectVersion] = useState<string | null>("");
  const [editor, setEditor] = useState<Editor>();
  const [error, setError] = useState("");
  const [deleting, setDeleting] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const saving = useRef(false);
  const settingsDialog = useRef<HTMLDialogElement>(null);
  const [settingsRun, setSettingsRun] = useState<Run>();
  const settingsTitle = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    let stopped = false;
    async function refresh() {
      if (dialog.current?.open || saving.current) return;
      try {
        const raw = await readExperiments();
        const projects: Project[] = JSON.parse(raw ?? "[]");
        if (!Array.isArray(projects) || !projects.every((project) =>
          Array.isArray(project.versions) && project.versions.every((version) => Array.isArray(version.runs))
        )) throw new Error("实验数据格式无效");
        if (!stopped && !dialog.current?.open && !saving.current) {
          setSnapshot((previous) => previous?.raw === raw ? previous : { raw, projects });
        }
      } catch {
        if (!stopped && !dialog.current?.open && !saving.current) setSnapshot(null);
      }
    }
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, 2000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, []);
  useLayoutEffect(() => {
    if (!settingsRun) return;
    settingsDialog.current?.showModal();
    settingsTitle.current?.focus({ preventScroll: true });
  }, [settingsRun]);
  const project = projects?.find((p) => p.id === pid);
  const page = useRef<HTMLElement>(null);
  function enter(id: string) {
    setNoteError("");
    selectProject(id);
    selectVersion("");
    page.current?.scrollTo(0, 0);
  }
  const version = project?.versions.find((v) => v.id === vid) ?? project?.versions[0];
  function navigate(id: string | null) {
    selectVersion(id);
    page.current?.scrollTo(0, 0);
  }
  function open(e: Editor) {
    setError("");
    setDeleting(false);
    setEditor(e);
    dialog.current?.showModal();
  }
  const resultRun = editor?.kind === "实验记录" && editor.showResults ? editor.item : undefined;
  const conclusionVersion = editor?.kind === "版本" && editor.showConclusion ? editor.item : undefined;
  const [drafts, setDrafts] = useState<Record<string, { base: string; text: string }>>({});
  const [noteError, setNoteError] = useState("");
  const [pending, setPending] = useState(false);
  const savedNote = project?.conclusion ?? "";
  const draft = drafts[pid];
  const conflict = draft && draft.base !== savedNote && draft.text !== savedNote;

  async function saveNote() {
    if (!project || !snapshot || !draft || conflict || saving.current) return;
    const projects = update(snapshot.projects, { ...project, conclusion: draft.text || undefined }, false);
    const raw = JSON.stringify(projects);
    saving.current = true;
    setPending(true);
    setNoteError("");
    try {
      if (!await saveExperiments(snapshot.raw, raw)) {
        setNoteError("实验数据已更新，请稍后重试。");
        return;
      }
      setSnapshot({ raw, projects });
      setDrafts((previous) => {
        const next = { ...previous };
        delete next[pid];
        return next;
      });
    } catch {
      setNoteError("保存失败，请检查存储权限后重试。");
    } finally {
      saving.current = false;
      setPending(false);
    }
  }
  async function save(data: FormData) {
    if (!snapshot || !projects || !editor || saving.current) return;
    const field = (k: string) => String(data.get(k) ?? "").trim();
    const name = conclusionVersion?.name ?? resultRun?.name ?? (deleting ? editor.item!.name : field("name"));
    const id = editor.item?.id ?? crypto.randomUUID();
    const items = editor.kind === "项目" ? projects : editor.kind === "版本" ? project!.versions : version!.runs;
    if (!deleting && (!name || items.some((i) => i.id !== id && i.name === name)))
      return setError("请输入未使用的名称");
    let next: Project[];
    if (editor.kind === "项目") {
      next = update(projects, {
        ...editor.item, id, name, versions: editor.item?.versions ?? [],
      }, deleting);
    } else {
      let versions: Version[];
      if (conclusionVersion) {
        versions = update(project!.versions, {
          ...conclusionVersion,
          conclusion: field("resultMarkdown") || undefined,
        }, false);
      } else if (editor.kind === "版本") {
        const background = field("background");
        if (!deleting && !editor.item && !background) return setError("请填写实验背景");
        const train = data.getAll("train").map((value) => String(value).trim()),
          validation = data.getAll("validation").map((value) => String(value).trim());
        if (!deleting && (!train.length || train.some((path) => !path) || !validation.length || validation.some((path) => !path)))
          return setError("请填写训练集和验证集");
        if (!deleting && new Set(train).size !== train.length) return setError("请移除重复的训练集");
        if (!deleting && new Set(validation).size !== validation.length) return setError("请移除重复的验证集");
        versions = update(project!.versions, { id, name, background, conclusion: editor.item?.conclusion, train, validation, runs: editor.item?.runs ?? [] }, deleting);
      } else if (resultRun) {
        const runs = update(
          version!.runs,
          { ...resultRun, results: savedResults(data, editor.item?.results, version!.validation) },
          false,
        );
        versions = update(project!.versions, { ...version!, runs }, false);
      } else {
        let config: Run["config"];
        if (!deleting && editor.item?.config) {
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
    const raw = JSON.stringify(next);
    saving.current = true;
    try {
      if (!await saveExperiments(snapshot.raw, raw)) {
        return setError("实验数据已更新，请关闭编辑窗口，等待页面刷新后重新编辑。");
      }
    } catch {
      return setError("本地保存失败，请检查可用空间和存储权限");
    } finally {
      saving.current = false;
    }
    setSnapshot({ raw, projects: next });
    if (editor.kind === "项目" && (deleting || !editor.item)) enter(deleting ? "" : id);
    if (editor.kind === "版本") navigate(id);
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
        {snapshot === undefined ? (
          <p role="status">正在读取实验数据…</p>
        ) : !projects ? (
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
              <div className="lab-project-link">
                <button className="lab-version" aria-pressed={vid === null} onClick={() => navigate(null)}>
                  <NotebookText size={17} />
                  <span>项目结论</span>
                </button>
              </div>
              <h2>版本 · {project.versions.length}</h2>
              <nav aria-label="实验版本">
                {/* New versions are stored at the front. Display them in creation order. */}
                {[...project.versions].reverse().map((v) => (
                  <button
                    key={v.id}
                    className="lab-version"
                    aria-pressed={vid !== null && version === v}
                    onClick={() => navigate(v.id)}
                  >
                    <Layers size={16} />
                    <span>{v.name}</span>
                    <small>{v.runs.length} 条记录</small>
                  </button>
                ))}
              </nav>
            </aside>
            <div className="lab-detail" key={vid === null ? "project" : version?.id}>
              {vid === null ? (
                <article className="project-notes">
                  <header>
                    <h2>项目结论</h2>
                    <button className={primary} disabled={pending || conflict || !draft || draft.text === savedNote}
                      onClick={() => void saveNote()}>
                      {pending ? "保存中…" : savedNote && (!draft || draft.text === savedNote) ? "已保存" : "保存"}
                    </button>
                  </header>
                  {conflict ? (
                    <p role="alert">项目结论已在其他位置更新，请先复制草稿。
                      <button className={button} onClick={() => setDrafts(({ [pid]: _, ...rest }) => rest)}>载入最新结论</button>
                    </p>
                  ) : noteError && <p role="alert">{noteError}</p>}
                  <ResultEditor label="项目结论" value={draft?.text ?? savedNote} readOnly={pending}
                    onEdit={(text) => {
                      setNoteError("");
                      setDrafts((previous) => {
                        const next = { ...previous };
                        if (text === savedNote) delete next[pid];
                        else next[pid] = { base: draft?.base ?? savedNote, text };
                        return next;
                      });
                    }}
                  />
                </article>
              ) : !version ? (
                <div className="lab-empty">
                  <Layers size={34} />
                  <h2>创建第一个版本</h2>
                  <p>选择训练集和验证集后，就可以记录实验。</p>
                  {add("版本")}
                </div>
              ) : (
                <>
                  <header>
                    <div className="version-heading">
                      <h2>{version.name}</h2>
                      {edit({ kind: "版本", item: version })}
                    </div>
                    {version.background && (
                      <VersionBackground background={version.background} />
                    )}
                  </header>
                  <DatasetGroup
                    train={version.train}
                    validation={version.validation}
                    edit={(focus) => open({ kind: "版本", item: version, focus })}
                  />
                  <section className="version-background version-conclusion" aria-label="版本结论">
                    <header className="dataset-bar">
                      <h3>版本结论</h3>
                      <button
                        type="button"
                        className={button + " lab-end"}
                        onClick={() => open({ kind: "版本", item: version, showConclusion: true })}
                      >
                        {version.conclusion ? "编辑结论" : "填写结论"}
                      </button>
                    </header>
                    {version.conclusion && (
                      <div className="version-background-body">
                        <ExperimentMarkdown content={version.conclusion} />
                      </div>
                    )}
                  </section>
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
        data-new-run={!!conclusionVersion || (editor?.kind === "实验记录" && (!editor.item || !!resultRun))}
        ref={dialog}
        onClose={() => setEditor(undefined)}
        className={
          resultRun || conclusionVersion
            ? "lab-modal run-dialog only-results"
            : editor?.kind === "实验记录" && !deleting
              ? "lab-modal run-dialog"
              : "lab-modal"
        }
      >
        {editor && (
          <form
            className="lab-form"
            onSubmit={(e) => {
              e.preventDefault();
              void save(new FormData(e.currentTarget));
            }}
          >
            <h2 id="lab-dialog-title">
              <span>
                {deleting ? (
                  <Trash2 size={18} />
                ) : editor.kind === "项目" ? (
                  <Folder size={18} />
                ) : editor.kind === "版本" && !conclusionVersion ? (
                  <Layers size={18} />
                ) : (
                  <ChartNoAxesCombined size={18} />
                )}
              </span>
              {conclusionVersion
                ? "版本结论 · " + conclusionVersion.name
                : resultRun
                ? "实验结果 · " + resultRun.name
                : (deleting ? "删除" : editor.item ? "编辑" : "新建") + editor.kind}
              {editor.kind === "实验记录" && !deleting && editor.item?.config && (
                <small className="run-type">LoRA</small>
              )}
            </h2>
            {conclusionVersion ? (
              <ResultEditor initialText={conclusionVersion.conclusion} label="版本结论" />
            ) : resultRun ? (
              <ResultEditor initial={resultRun.results} />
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
                    {editor.item ? (
                      <details className="run-comparison">
                        <summary>实验结果 · Markdown</summary>
                        <ResultEditor initial={editor.item.results} />
                      </details>
                    ) : (
                      <div className="grid gap-2">
                        <h3 className="text-sm font-medium">实验结果</h3>
                        <ResultEditor />
                      </div>
                    )}
                    {editor.item?.config ? (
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
                    ) : (editor.item?.model || editor.item?.params) ? (
                      <>
                        {input("模型", "model", editor.item?.model)}
                        {input("训练参数", "params", editor.item?.params, "学习率、批大小、轮数等", true)}
                      </>
                    ) : null}
                    {(editor.item?.config || editor.item?.metrics || editor.item?.notes) && (
                      <div className="run-results">
                        {input("其他指标", "metrics", editor.item?.metrics, "例如 F1 = 0.92", true)}
                        {input("备注", "notes", editor.item?.notes, "版本结论、产物路径等", true)}
                      </div>
                    )}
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
              {editor.item && !deleting && !resultRun && !conclusionVersion && (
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
              <button type="submit" className={deleting ? button + " lab-danger" : primary}>
                {deleting ? "确认删除" : "保存"}
              </button>
            </footer>
          </form>
        )}
      </dialog>
    </section>
  );
}
