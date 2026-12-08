import "./style.css";
import { createBoard, type BoardView, type SubmitResult } from "./board";
import { element } from "./dom";
import { attachDrag, type DragHandle } from "./drag";
import { DEFAULT_DRAG_TUNING, DRAG_TUNING_FIELDS, loadDragTuning, parseDragTuning, saveDragTuning, type DragTuning } from "./drag-tuning";
import { DEFAULT_COLUMN_WIDTH, loadColumnWidth, parseColumnWidth, saveColumnWidth } from "./layout";
import { createGantt } from "./gantt";
import { withStatus } from "./frontmatter";
import { FetchError, isAbortError, SaveError, type FetchErrorKind, type SaveErrorKind } from "./github";
import { addCommitMessage, commitMessage, deleteCommitMessage, findWritableNames, groupByColumn, newTask, readRawStatus, readStatus, renameCommitMessage, toTasks, type ColumnKey, type Task } from "./parse";
import { attachPullToRefresh, type PullIndicator } from "./pull-to-refresh";
import { createSaveQueue } from "./save-queue";
import { normalizeFolder } from "./settings";
import { isWorkspaceComplete, loadWorkspaces, saveWorkspaces, type Workspace } from "./workspaces";
import { fetchFolderEntries, updateFile, renameFile, deleteFile } from "./storage";
import { editTaskMarkdown } from "./task-dates";
import { createTaskDetail } from "./task-detail";
import { isSameName, validateRename, validateTitle } from "./task-title";

const ERROR_MESSAGES: Record<FetchErrorKind, string> = {
  network: "通信できませんでした",
  auth: "トークンが無効か期限切れです",
  rateLimit: "GitHub の利用制限に達しました",
  repoNotFound: "リポジトリが見つからないか、トークンに権限がありません",
  folderNotFound: "フォルダが見つかりません",
  notFolder: "指定したパスはフォルダではありません",
  unknown: "取得に失敗しました",
};

const SAVE_ERROR_MESSAGES: Record<SaveErrorKind, string> = {
  conflict: "他の端末で変更されていたので、保存せずに取り直しました",
  exists: "保存先に同じ名前のタスクがあったので、変更せずに取り直しました",
  auth: "トークンが無効か期限切れのため保存できませんでした",
  forbidden: "トークンに書き込み権限が無いため保存できませんでした",
  rateLimit: "GitHub の利用制限に達したため保存できませんでした",
  unknownResult: "保存できたか確認できませんでした。引っ張って更新で確かめてください",
  unknown: "保存できませんでした",
};

const DUPLICATE_ADD_MESSAGE = "保存先に同じ名前のタスクがあったので、追加せずに取り直しました";

const NOTICE_MILLISECONDS = 4_000;

/**
 * 保存待ちの移動。ドロップした時点のタスク（sha・本文）を写して持ち、順番が来たときに最新の取得結果から読み直さない。
 * 読み直すと、ドロップの後で取得した他の端末の変更を上書きしてしまうため（仕様 R19）。
 */
interface MoveJob {
  kind: "move";
  task: Task & { text: string };
  to: ColumnKey;
}

/**
 * 保存待ちの追加。task は newTask で作った、まだ GitHub に無いタスク。
 */
interface AddJob {
  kind: "add";
  task: Task & { text: string };
}

/**
 * 保存待ちの名前の変更。from は編集欄を開いた時点のタスク、to は新しい名前にしたタスク（sha・本文・列は from と同じ）。
 */
interface RenameJob {
  kind: "rename";
  from: Task & { text: string };
  to: Task & { text: string };
}

/**
 * 保存待ちの削除。削除を押した時点のタスク（sha）を写して持つ。
 */
interface DeleteJob {
  kind: "delete";
  task: Task;
}

type EditSaveResult = { task: Task } | { error: string };

interface EditJob {
  kind: "edit";
  task: Task;
  content: string;
  finish(result: EditSaveResult): void;
}

type SaveJob = MoveJob | AddJob | RenameJob | DeleteJob | EditJob;

interface MainScreen {
  content: HTMLElement;
  detail: ReturnType<typeof createTaskDetail>;
  gantt: ReturnType<typeof createGantt>;
  boardButton: HTMLButtonElement;
  ganttButton: HTMLButtonElement;
  mode: "board" | "gantt";
  refreshing: HTMLElement;
  notice: HTMLElement;
  noticeMessage: HTMLElement;
  noticeDetail: HTMLElement;
}

const root = document.querySelector<HTMLDivElement>("#app");
if (root === null) throw new Error("#app が見つかりません");
const app: HTMLDivElement = root;

let workspaceSettings = loadWorkspaces();
let settings: Workspace | null = workspaceSettings.workspaces.find((workspace) => workspace.id === workspaceSettings.activeId) ?? null;
let dragTuning: DragTuning = loadDragTuning();
let columnWidth = loadColumnWidth();
let mainScreen: MainScreen | null = null;
let board: BoardView | null = null;
let drag: DragHandle | null = null;

// 画面の元になる状態。ボードは tasks に、保存中の操作を重ねたものを描く（visibleTasks を参照）。
// pending: 移動（ファイル名 → 移動先）、pendingAdds: 追加、pendingRenames: 名前の変更（古いファイル名 → 新しい名前のタスク）、pendingDeletes: 削除。
let tasks: Task[] | null = null;
const pending = new Map<string, ColumnKey>();
const pendingAdds = new Map<string, Task & { text: string }>();
const pendingRenames = new Map<string, Task & { text: string }>();
const pendingDeletes = new Set<string>();
const pendingEdits = new Set<string>();
let needsRender = false;
let noticeTimer: number | null = null;

const saveQueue = createSaveQueue<SaveJob>((job) => {
  switch (job.kind) {
    case "move":
      return saveMove(job);
    case "add":
      return saveAdd(job);
    case "rename":
      return saveRename(job);
    case "delete":
      return saveDelete(job);
    case "edit":
      return saveEdit(job);
  }
});

// 取得中に次のトリガーが来たら前の取得を中断し、連番が最新の取得の結果だけを画面に反映する。
let latestRequestId = 0;
let inFlight: AbortController | null = null;

start();

function start(): void {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      void refresh();
      return;
    }

    drag?.cancel();
  });

  if (settings === null || !isWorkspaceComplete(settings)) {
    showSettings();
    return;
  }

  showMain();
  void refresh();
}

async function refresh(): Promise<void> {
  if (settings === null || mainScreen === null) return;

  const screen = mainScreen;
  const requestId = cancelInFlight();
  const controller = new AbortController();
  inFlight = controller;
  screen.refreshing.hidden = false;

  const startedAt = performance.now();

  try {
    const entries = await fetchFolderEntries(settings, controller.signal);
    if (requestId !== latestRequestId) return;

    const fetchedAt = performance.now();
    const writableNames = await findWritableNames(entries);
    if (requestId !== latestRequestId) return;

    tasks = toTasks(entries, settings.folder, writableNames);
    renderTasks(screen);

    const renderedAt = performance.now();
    const textLength = entries.reduce((sum, entry) => sum + (entry.text?.length ?? 0), 0);
    console.info(
      `[numa-pocket] 取得 ${Math.round(fetchedAt - startedAt)} ms / 描画 ${Math.round(renderedAt - fetchedAt)} ms / ${entries.length} 件 / 本文 ${textLength} 文字`,
    );
  } catch (error) {
    if (requestId !== latestRequestId || isAbortError(error)) return;

    console.error("[numa-pocket] 取得に失敗しました", error);
    if (screen.detail.selectedName() !== null) {
      const kind = error instanceof FetchError ? error.kind : "unknown";
      notify(ERROR_MESSAGES[kind], error instanceof FetchError ? error.detail : String(error));
    } else {
      showError(screen, error);
    }
  } finally {
    if (requestId === latestRequestId) {
      inFlight = null;
      screen.refreshing.hidden = true;
    }
  }
}

function cancelInFlight(): number {
  inFlight?.abort();
  inFlight = null;
  latestRequestId += 1;

  return latestRequestId;
}

function showMain(): void {
  mainScreen?.gantt.destroy();
  app.style.setProperty("--desktop-column-width", `${columnWidth}px`);

  const header = element("header", "header");
  const refreshing = element("span", "refreshing", "更新中...");
  refreshing.hidden = true;

  const settingsButton = element("button", "secondary", "設定");
  settingsButton.addEventListener("click", showSettings);

  const titleGroup = element("div", "title-group workspace-title-group");
  titleGroup.append(element("span", "app-name", "numa-pocket"), element("h1", "title", settings?.label ?? "タスク"), refreshing);
  const boardButton = element("button", "view-button", "ボード");
  const ganttButton = element("button", "view-button", "ガント");
  const views = element("nav", "view-switch");
  views.setAttribute("aria-label", "タスクの表示");
  views.append(boardButton, ganttButton);
  header.append(titleGroup, views, settingsButton);

  const workspaceRail = element("nav", "workspace-rail");
  workspaceRail.setAttribute("aria-label", "ワークスペース");
  for (const workspace of workspaceSettings.workspaces) {
    const button = element("button", "workspace-tab");
    button.type = "button";
    button.title = workspace.label;
    button.setAttribute("aria-label", workspace.label);
    button.dataset.workspaceId = workspace.id;
    const active = workspace.id === settings?.id;
    if (active) button.setAttribute("aria-current", "true");

    const badge = element("span", "workspace-badge", Array.from(workspace.label).slice(0, 2).join(""));
    badge.setAttribute("aria-hidden", "true");
    const label = element("span", "workspace-tab-label", workspace.label);
    label.setAttribute("aria-hidden", "true");
    button.append(badge, label);
    button.addEventListener("click", () => {
      if (workspace.id === settings?.id) return;
      if (hasPendingSaves()) {
        notify("保存が終わってからワークスペースを切り替えてください", "");
        return;
      }

      if (!mainScreen?.detail.requestClose(false)) return;

      const next = { ...workspaceSettings, activeId: workspace.id };
      try {
        saveWorkspaces(next);
      } catch (error) {
        notify("ワークスペースの選択を保存できませんでした", String(error));
        return;
      }

      cancelInFlight();
      workspaceSettings = next;
      settings = workspace;
      showMain();
      app.querySelector<HTMLElement>('.workspace-tab[aria-current="true"]')?.focus({ preventScroll: true });
      void refresh();
    });
    workspaceRail.append(button);
  }

  const pull = element("div", "pull-indicator");
  const pullLabel = element("span", "pull-label");
  pull.append(pullLabel);

  const content = element("main", "content");
  content.append(element("p", "status", "取得中..."));

  const notice = element("div", "notice");
  notice.setAttribute("role", "status");
  notice.hidden = true;

  const noticeMessage = element("p", "notice-message");
  const noticeDetail = element("p", "notice-detail");
  notice.append(noticeMessage, noticeDetail);

  const gantt = createGantt(openTask);

  const detail = createTaskDetail({
    onSave: editTask,
    onRename: (task, title) => renameTask(task.name, title),
    onDelete: (task) => deleteTask(task.name),
    onClose: (name) => {
      const openers = content.querySelectorAll<HTMLButtonElement>(".card-open, .gantt-title");
      const opener = [...openers].find((button) => button.getClientRects().length > 0 &&
        (button.dataset.openTask ?? button.parentElement?.dataset.name) === name);
      (opener ?? (screen.mode === "board" ? boardButton : ganttButton)).focus({ preventScroll: true });
    },
  });

  const area = element("div", "task-area");
  area.append(content, detail.element);
  const panel = element("div", "main-panel");
  panel.append(header, pull, notice, area);
  const shell = element("div", "workspace-shell");
  shell.append(workspaceRail, panel);
  app.replaceChildren(shell);
  workspaceRail.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  const screen: MainScreen = { content, detail, gantt, boardButton, ganttButton, mode: "board", refreshing, notice, noticeMessage, noticeDetail };
  mainScreen = screen;
  resetBoard();
  updateViewVisibility(screen);
  boardButton.addEventListener("click", () => showView(screen, "board"));
  ganttButton.addEventListener("click", () => showView(screen, "gantt"));

  attachPullToRefresh(content, pullIndicator(pull, pullLabel), scrollerOf, () => void refresh(), () => drag?.isActive() ?? false);
}

// ドラッグ中は指の下の要素を消さないよう差し替えず、ドラッグが終わってから描く。
function renderTasks(screen: MainScreen): void {
  if (tasks === null) return;

  if (drag?.isActive()) {
    needsRender = true;
    return;
  }

  needsRender = false;

  const view = board ?? mountBoard(screen);
  const columns = groupByColumn(visibleTasks(), (task) => pending.get(task.name) ?? task.column);
  const saving = savingNames();
  view.update(columns, saving);
  if (screen.mode === "gantt") {
    screen.gantt.update(columns, saving);
  }

  const selected = screen.detail.selectedName();
  if (selected !== null) {
    screen.detail.update(tasks.find((task) => task.name === selected) ?? null, isSaving(selected));
  }
}

function mountBoard(screen: MainScreen): BoardView {
  const view = createBoard({ onAdd: addTask, onOpen: openTask });
  screen.content.replaceChildren(view.element, screen.gantt.element);
  view.showColumn(window.matchMedia("(min-width: 768px)").matches ? "idea" : "today");

  board = view;
  updateViewVisibility(screen);
  drag = attachDrag(view.element, {
    canLift: (card) => canLift(card.dataset.name ?? ""),
    onDrop: (card, to) => moveTask(screen, card.dataset.name ?? "", to),
    onActiveChange: (active) => {
      if (!active && needsRender) {
        renderTasks(screen);
      }
    },
    slide: (direction) => view.slide(direction),
  }, dragTuning);

  return view;
}

function showView(screen: MainScreen, mode: MainScreen["mode"]): void {
  if (screen.mode === mode || board === null) return;

  drag?.cancel();
  screen.mode = mode;
  updateViewVisibility(screen);
  if (mode === "gantt") {
    renderTasks(screen);
  }
}

function updateViewVisibility(screen: MainScreen): void {
  const showingBoard = screen.mode === "board";
  screen.boardButton.disabled = screen.ganttButton.disabled = board === null;
  screen.boardButton.setAttribute("aria-pressed", String(showingBoard));
  screen.ganttButton.setAttribute("aria-pressed", String(!showingBoard));
  screen.gantt.element.hidden = showingBoard;
  if (board !== null) {
    board.element.hidden = !showingBoard;
  }
}

// 名前を変えている途中のタスクは元の位置に新しい名前で、保存中の追加は一番下に出し、削除している途中のタスクは出さない。
// 取得で新しい名前・追加したファイルが先に届いていたら、保存が終わるまで保存中の方を出す。
function visibleTasks(): Task[] {
  const renamedNames = new Set([...pendingRenames.values()].map((task) => task.name));
  const placedRenames = new Set<string>();
  const shown: Task[] = [];

  for (const task of tasks ?? []) {
    if (pendingAdds.has(task.name) || pendingDeletes.has(task.name) || renamedNames.has(task.name)) continue;

    const renamed = pendingRenames.get(task.name);
    if (renamed !== undefined) {
      placedRenames.add(task.name);
      shown.push(renamed);
      continue;
    }

    shown.push(task);
  }

  for (const [fromName, renamed] of pendingRenames) {
    if (!placedRenames.has(fromName)) {
      shown.push(renamed);
    }
  }

  return [...shown, ...pendingAdds.values()];
}

function savingNames(): Set<string> {
  const renamedNames = [...pendingRenames.values()].map((task) => task.name);
  return new Set([...pending.keys(), ...pendingAdds.keys(), ...pendingEdits, ...renamedNames]);
}

function isSaving(name: string): boolean {
  return savingNames().has(name) || pendingRenames.has(name) || pendingDeletes.has(name);
}

// 保存中のカードと、本文をそのまま書き戻せないカード（findWritableNames を参照）は持ち上げない。
function canLift(name: string): boolean {
  if (isSaving(name)) return false;
  const detail = mainScreen?.detail;
  if (detail?.selectedName() === name && detail.hasDraft()) return false;

  const task = tasks?.find((candidate) => candidate.name === name);
  if (task === undefined) return false;

  if (!task.writable) {
    console.warn(`[numa-pocket] ${name} は本文を書き戻せないため動かせません`);
    return false;
  }

  return true;
}

function moveTask(screen: MainScreen, name: string, to: ColumnKey): void {
  const task = tasks?.find((candidate) => candidate.name === name);
  if (task === undefined || task.text === null || !canLift(name)) return;

  pending.set(name, to);
  renderTasks(screen);

  saveQueue.push({ kind: "move", task: { ...task, text: task.text }, to });
}

function addTask(column: ColumnKey, rawTitle: string, start: string, due: string): SubmitResult {
  if (settings === null || tasks === null) return { done: false, reason: "ボードを取得してから追加してください" };

  const check = validateTitle(rawTitle, visibleTasks().map((task) => task.name));
  if (!check.ok) return { done: false, reason: check.reason };

  const task = newTask(settings.folder, check.title, column);
  const draft = editTaskMarkdown(task.text, "", start, due);
  if ("error" in draft) return { done: false, reason: draft.error };

  task.text = draft.content;
  pendingAdds.set(task.name, task);
  rerender();

  saveQueue.push({ kind: "add", task });
  return { done: true, reason: null };
}

function openTask(name: string): void {
  if (isSaving(name)) return;

  const task = tasks?.find((candidate) => candidate.name === name);
  if (task !== undefined) {
    mainScreen?.detail.open(task);
  }
}

function editTask(task: Task, content: string): Promise<EditSaveResult> {
  const current = tasks?.find((candidate) => candidate.name === task.name);
  if (current === undefined || current.sha !== task.sha || !isWritable(current) || isSaving(task.name)) {
    return Promise.resolve({ error: "このタスクは今は変更できません" });
  }

  if (current.text === content) return Promise.resolve({ task: current });

  pendingEdits.add(task.name);
  rerender();

  return new Promise((finish) => saveQueue.push({ kind: "edit", task, content, finish }));
}

function isWritable(task: Task): task is Task & { text: string } {
  return task.writable && task.text !== null;
}

function renameTask(name: string, rawTitle: string): SubmitResult {
  const task = tasks?.find((candidate) => candidate.name === name);
  if (task === undefined || isSaving(name)) return { done: false, reason: "このタスクは今は変更できません" };
  if (!isWritable(task)) return { done: false, reason: null };

  if (rawTitle.trim() === task.title) return { done: true, reason: null };

  const check = validateRename(rawTitle, name, visibleTasks().map((candidate) => candidate.name));
  if (!check.ok) return { done: false, reason: check.reason };

  const folderPrefix = task.path.slice(0, task.path.length - task.name.length);
  const renamed: Task & { text: string } = { ...task, name: check.name, title: check.title, path: `${folderPrefix}${check.name}` };
  pendingRenames.set(name, renamed);
  rerender();

  saveQueue.push({ kind: "rename", from: task, to: renamed });
  return { done: true, reason: null };
}

function deleteTask(name: string): void {
  const task = tasks?.find((candidate) => candidate.name === name);
  if (task === undefined || isSaving(name) || !isWritable(task)) return;

  pendingDeletes.add(name);
  rerender();

  saveQueue.push({ kind: "delete", task });
}

async function saveEdit(job: EditJob): Promise<void> {
  const { task, content, finish } = job;

  try {
    if (settings === null) throw new SaveError("unknown", "設定がありません");

    const { sha } = await updateFile(settings, { path: task.path, content, sha: task.sha, message: `numa-pocket: ${task.title} を編集` });
    const saved: Task = { ...task, text: content, sha, rawStatus: readRawStatus(content), column: readStatus(content) };
    pendingEdits.delete(task.name);
    tasks = replaceOrAppend(tasks, saved);
    finish({ task: saved });
    rerender();

    if (inFlight !== null) {
      void refresh();
    }
  } catch (error) {
    pendingEdits.delete(task.name);
    const kind = error instanceof SaveError ? error.kind : "unknown";
    const message = kind === "conflict" ? "ファイルが変更されていたため保存できませんでした。入力内容は残っています。" : saveErrorMessage(kind);
    finish({ error: message });
    console.error(`[numa-pocket] ${task.name} の本文を保存できませんでした`, error);
    rerender();

    if (kind === "conflict" || kind === "unknownResult") {
      void refresh();
    }
  }
}

async function saveMove(job: MoveJob): Promise<void> {
  const { task, to } = job;

  try {
    if (settings === null) throw new SaveError("unknown", "設定がありません");

    const content = withStatus(task.text, to);
    const { sha } = await updateFile(settings, { path: task.path, content, sha: task.sha, message: commitMessage(task, to) });

    pending.delete(task.name);
    tasks = tasks?.map((candidate) => (candidate.name === task.name ? { ...candidate, column: to, rawStatus: to, sha, text: content, writable: true } : candidate)) ?? null;
    rerender();

    // 進行中の取得の結果は書き込み前の内容かもしれないので、書き込んだ後から取り直す。
    if (inFlight !== null) {
      void refresh();
    }
  } catch (error) {
    pending.delete(task.name);

    const kind: SaveErrorKind = error instanceof SaveError ? error.kind : "unknown";
    const detail = error instanceof SaveError ? error.detail : String(error);
    console.error(`[numa-pocket] ${task.name} を保存できませんでした`, error);

    rerender();
    notify(saveErrorMessage(kind), detail);

    if (kind === "conflict") {
      void refresh();
    }
  }
}

async function saveAdd(job: AddJob): Promise<void> {
  const { task } = job;

  try {
    if (settings === null) throw new SaveError("unknown", "設定がありません");

    const { sha } = await updateFile(settings, { path: task.path, content: task.text, message: addCommitMessage(task.title, task.column) });

    pendingAdds.delete(task.name);
    tasks = replaceOrAppend(tasks, { ...task, sha, writable: true });
    rerender();

    if (inFlight !== null) {
      void refresh();
    }
  } catch (error) {
    pendingAdds.delete(task.name);

    const kind: SaveErrorKind = error instanceof SaveError ? error.kind : "unknown";
    const detail = error instanceof SaveError ? error.detail : String(error);
    console.error(`[numa-pocket] ${task.name} を追加できませんでした`, error);

    rerender();

    if (kind !== "conflict") {
      notify(saveErrorMessage(kind), detail);
      return;
    }

    // 競合に寄せている 409 / 404 / 422 のどれが返ったかでは同名かどうかを決めきれないので、取り直して確かめる。
    void refresh().then(() => {
      const exists = tasks?.some((candidate) => isSameName(candidate.name, task.name)) ?? false;
      notify(exists ? DUPLICATE_ADD_MESSAGE : saveErrorMessage("unknown"), detail);
    });
  }
}

async function saveRename(job: RenameJob): Promise<void> {
  const { from, to } = job;

  try {
    if (settings === null) throw new SaveError("unknown", "設定がありません");

    await renameFile(settings, { fromPath: from.path, toPath: to.path, content: from.text, sha: from.sha, message: renameCommitMessage(from.title, to.title) });

    pendingRenames.delete(from.name);
    tasks = replaceRenamed(tasks, from.name, { ...to, writable: true });
    rerender();

    if (inFlight !== null) {
      void refresh();
    }
  } catch (error) {
    pendingRenames.delete(from.name);
    handleSaveFailure(error, `${from.name} の名前を変えられませんでした`);
  }
}

async function saveDelete(job: DeleteJob): Promise<void> {
  const { task } = job;

  try {
    if (settings === null) throw new SaveError("unknown", "設定がありません");

    await deleteFile(settings, { path: task.path, sha: task.sha, message: deleteCommitMessage(task.title) });

    pendingDeletes.delete(task.name);
    tasks = tasks?.filter((candidate) => candidate.name !== task.name) ?? null;
    rerender();

    if (inFlight !== null) {
      void refresh();
    }
  } catch (error) {
    pendingDeletes.delete(task.name);
    handleSaveFailure(error, `${task.name} を削除できませんでした`);
  }
}

// 画面を保存前に戻して知らせる。他の端末の変更とぶつかったときは取り直す。
function handleSaveFailure(error: unknown, logMessage: string): void {
  const kind: SaveErrorKind = error instanceof SaveError ? error.kind : "unknown";
  const detail = error instanceof SaveError ? error.detail : String(error);
  console.error(`[numa-pocket] ${logMessage}`, error);

  rerender();
  notify(saveErrorMessage(kind), detail);

  if (kind === "conflict" || kind === "exists") {
    void refresh();
  }
}

// 古い名前のタスクを新しい名前のタスクに置き換える。取得で新しい名前が先に届いていたらそちらは除き、古い名前が無ければ末尾に足す。
function replaceRenamed(current: Task[] | null, fromName: string, renamed: Task): Task[] | null {
  if (current === null) return null;

  const others = current.filter((candidate) => candidate.name !== renamed.name);
  if (!others.some((candidate) => candidate.name === fromName)) return [...others, renamed];

  return others.map((candidate) => (candidate.name === fromName ? renamed : candidate));
}

function replaceOrAppend(current: Task[] | null, task: Task): Task[] | null {
  if (current === null) return null;

  if (current.some((candidate) => candidate.name === task.name)) {
    return current.map((candidate) => (candidate.name === task.name ? task : candidate));
  }

  return [...current, task];
}

function notify(message: string, detail: string): void {
  if (mainScreen === null) return;

  showNotice(mainScreen, message, detail);
}

function rerender(): void {
  if (mainScreen === null) return;

  renderTasks(mainScreen);
}

function showNotice(screen: MainScreen, message: string, detail: string): void {
  if (noticeTimer !== null) {
    window.clearTimeout(noticeTimer);
  }

  screen.noticeMessage.textContent = message;
  screen.noticeDetail.textContent = detail;
  screen.notice.hidden = false;
  noticeTimer = window.setTimeout(() => {
    screen.notice.hidden = true;
    noticeTimer = null;
  }, NOTICE_MILLISECONDS);
}

function resetBoard(): void {
  board?.destroy();
  drag?.cancel();
  drag = null;
  board = null;
  tasks = null;
}

function showError(screen: MainScreen, error: unknown): void {
  resetBoard();
  screen.mode = "board";
  updateViewVisibility(screen);

  const kind: FetchErrorKind = error instanceof FetchError ? error.kind : "unknown";
  const detail = error instanceof FetchError ? error.detail : String(error);

  const section = element("section", "error");
  section.append(element("p", "error-message", ERROR_MESSAGES[kind]), element("p", "error-detail", detail));

  const retry = element("button", "primary", "再試行");
  retry.addEventListener("click", () => void refresh());

  const openSettings = element("button", "secondary", "設定を開く");
  openSettings.addEventListener("click", showSettings);

  section.append(retry, openSettings);
  screen.content.replaceChildren(section);
}

function saveErrorMessage(kind: SaveErrorKind): string {
  if (settings?.kind === "local") {
    if (kind === "conflict") return "ファイルが変更・移動されていたので、保存せずに取り直しました";
    if (kind === "forbidden") return "フォルダまたはファイルへのアクセス権限がないため保存できませんでした";
  }

  return SAVE_ERROR_MESSAGES[kind];
}

function hasPendingSaves(): boolean {
  return pending.size + pendingAdds.size + pendingRenames.size + pendingDeletes.size + pendingEdits.size > 0;
}

function showSettings(): void {
  if (hasPendingSaves()) {
    notify("保存が終わってから設定を開いてください", "");
    return;
  }

  if (mainScreen !== null && !mainScreen.detail.requestClose(false)) return;

  cancelInFlight();
  mainScreen?.gantt.destroy();
  mainScreen = null;
  resetBoard();

  const form = element("form", "settings");
  form.append(element("h1", "title", "設定"));
  const editors = element("div", "workspace-editors");
  const drafts = workspaceSettings.workspaces.map((workspace) => ({ ...workspace }));
  const readDrafts: (() => Workspace)[] = [];
  let activeId = settings?.id ?? "";

  function appendEditor(draft: Workspace): void {
    const section = element("fieldset", "tuning workspace-editor");
    section.append(element("legend", "tuning-legend", "ワークスペース"));
    const labelInput = input("label", "text", draft.label);
    const kindInput = element("select", "field-input");
    for (const [value, label] of [["github", "GitHub"], ["local", "ローカルフォルダ"]]) {
      const option = element("option", "", label);
      option.value = value;
      option.selected = value === draft.kind;
      kindInput.append(option);
    }

    const tokenInput = input("token", "password", "");
    tokenInput.placeholder = draft.token ? "保存済み（変更するときだけ入力）" : "github_pat_...";
    tokenInput.autocomplete = "off";
    const ownerInput = input("owner", "text", draft.owner);
    const repoInput = input("repo", "text", draft.repo);
    const githubFields = element("div", "workspace-fields");
    githubFields.append(field("トークン（Contents: Read and write）", tokenInput), field("owner", ownerInput), field("repo", repoInput));
    const folderInput = input("folder", "text", draft.folder);
    const hint = element("p", "workspace-hint");
    const updateKind = (): void => {
      githubFields.hidden = kindInput.value === "local";
      folderInput.placeholder = kindInput.value === "local" ? "/Users/名前/タスク または C:\\Tasks" : "Task/Data";
      hint.textContent = kindInput.value === "local"
        ? "npm run local で起動し、この PC のフォルダの絶対パスを指定。直下の .md を読み書きします。Git へのコミットは行いません。"
        : "デフォルトブランチの指定フォルダ直下を読み書きします。";
    };
    kindInput.addEventListener("change", updateKind);
    updateKind();
    section.append(field("名前", labelInput), field("保存先", kindInput), githubFields, field("フォルダパス", folderInput), hint);

    const remove = element("button", "secondary", "登録を外す");
    remove.type = "button";
    let removed = false;
    remove.addEventListener("click", () => {
      removed = true;
      section.remove();
    });
    section.append(remove);
    editors.append(section);
    readDrafts.push(() => ({
      id: removed ? "" : draft.id,
      label: labelInput.value.trim(),
      kind: kindInput.value === "local" ? "local" : "github",
      token: tokenInput.value.trim() || draft.token,
      owner: ownerInput.value.trim(),
      repo: repoInput.value.trim(),
      folder: kindInput.value === "local" ? folderInput.value.trim() : normalizeFolder(folderInput.value),
    }));
  }

  const add = (): void => {
    const draft: Workspace = { id: crypto.randomUUID(), label: "", kind: "local", token: "", owner: "", repo: "", folder: "" };
    if (!activeId) activeId = draft.id;

    appendEditor(draft);
  };
  for (const draft of drafts) {
    appendEditor(draft);
  }
  if (drafts.length === 0) add();

  const addButton = element("button", "secondary", "＋ ワークスペースを追加");
  addButton.type = "button";
  addButton.addEventListener("click", add);
  form.append(editors, addButton);
  const widthInput = input("columnWidth", "number", String(columnWidth));
  widthInput.min = "160";
  widthInput.max = "800";
  widthInput.step = "1";
  form.append(field(`PC の列幅（px、160〜800、初期値 ${DEFAULT_COLUMN_WIDTH}）`, widthInput));
  form.append(element("p", "workspace-hint", "画面幅768px以上に適用。スマホは2列表示。マウスは押して移動、タッチは長押しでドラッグできます。"));
  const tuningInputs = tuningSection(form, dragTuning);
  const message = element("p", "form-message");
  message.setAttribute("role", "alert");
  const submit = element("button", "primary", "保存");
  submit.type = "submit";
  form.append(message, submit);

  if (settings !== null && isWorkspaceComplete(settings)) {
    const cancel = element("button", "secondary", "キャンセル");
    cancel.type = "button";
    cancel.addEventListener("click", () => {
      showMain();
      void refresh();
    });
    form.append(cancel);
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const workspaces = readDrafts.map((read) => read()).filter((workspace) => workspace.id !== "");
    const parsedTuning = parseDragTuning(tuningInputsValues(tuningInputs));
    const nextWidth = parseColumnWidth(widthInput.value);
    if (nextWidth === null) {
      message.textContent = "PC の列幅は160〜800pxの整数にしてください";
      return;
    }

    if (workspaces.length === 0 || workspaces.some((workspace) => !isWorkspaceComplete(workspace))) {
      message.textContent = "ワークスペースを1つ以上登録し、名前と保存先に必要な項目を入力してください";
      return;
    }

    if (parsedTuning.tuning === null) {
      message.textContent = parsedTuning.errors.join("\n");
      return;
    }

    const next = { workspaces, activeId: workspaces.some((workspace) => workspace.id === activeId) ? activeId : workspaces[0].id };
    try {
      saveColumnWidth(nextWidth);
      saveDragTuning(parsedTuning.tuning);
      saveWorkspaces(next);
    } catch (error) {
      console.error("[numa-pocket] 設定を保存できませんでした", error);
      message.textContent = "設定を保存できませんでした。ブラウザの保存領域を確認してください";
      return;
    }

    workspaceSettings = next;
    settings = workspaces.find((workspace) => workspace.id === next.activeId) ?? null;
    dragTuning = parsedTuning.tuning;
    columnWidth = nextWidth;
    showMain();
    void refresh();
  });

  app.replaceChildren(form);
}

// 実機で操作感を詰めるための数値。保存ボタンで設定と一緒に保存する（仕様 未決 #6）。
function tuningSection(form: HTMLFormElement, current: DragTuning): Record<keyof DragTuning, HTMLInputElement> {
  const section = element("fieldset", "tuning");
  section.append(element("legend", "tuning-legend", "操作の調整"));

  const inputs = {} as Record<keyof DragTuning, HTMLInputElement>;
  for (const tuningField of DRAG_TUNING_FIELDS) {
    const control = input(tuningField.key, "number", String(current[tuningField.key]));
    control.inputMode = "numeric";
    control.min = String(tuningField.min);
    control.max = String(tuningField.max);
    control.step = "1";

    const label = `${tuningField.label}（${tuningField.unit}、初期値 ${DEFAULT_DRAG_TUNING[tuningField.key]}）`;
    section.append(field(label, control));
    inputs[tuningField.key] = control;
  }

  const reset = element("button", "secondary", "初期値に戻す");
  reset.type = "button";
  reset.addEventListener("click", () => {
    for (const tuningField of DRAG_TUNING_FIELDS) {
      inputs[tuningField.key].value = String(DEFAULT_DRAG_TUNING[tuningField.key]);
    }
  });

  section.append(reset);
  form.append(section);
  return inputs;
}

function tuningInputsValues(inputs: Record<keyof DragTuning, HTMLInputElement>): Record<keyof DragTuning, string> {
  return {
    longPressMs: inputs.longPressMs.value,
    moveTolerancePx: inputs.moveTolerancePx.value,
    edgeZonePx: inputs.edgeZonePx.value,
    edgeDwellMs: inputs.edgeDwellMs.value,
  };
}

// 引っ張って更新の判定には、タッチした場所で実際に縦スクロールする要素を使う。
function scrollerOf(touchTarget: EventTarget | null): HTMLElement | null {
  if (!(touchTarget instanceof Element)) return null;

  const cards = touchTarget.closest(".column")?.querySelector<HTMLElement>(".cards");
  return cards ?? touchTarget.closest<HTMLElement>(".gantt-scroll") ?? touchTarget.closest<HTMLElement>(".content");
}

function pullIndicator(container: HTMLElement, label: HTMLElement): PullIndicator {
  return {
    update(distance, reachedThreshold) {
      container.style.height = `${distance}px`;
      label.textContent = reachedThreshold ? "離して更新" : "引っ張って更新";
    },
    reset() {
      container.style.height = "0px";
      label.textContent = "";
    },
  };
}

function field(label: string, control: HTMLInputElement | HTMLSelectElement): HTMLLabelElement {
  const wrapper = element("label", "field");
  wrapper.append(element("span", "field-label", label), control);
  return wrapper;
}

function input(name: string, type: string, value: string): HTMLInputElement {
  const control = element("input", "field-input");
  control.name = name;
  control.type = type;
  control.value = value;
  control.autocapitalize = "off";
  control.spellcheck = false;
  return control;
}
