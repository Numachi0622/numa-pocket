import type { SubmitResult } from "./board";
import { element } from "./dom";
import { splitMarkdown } from "./frontmatter";
import type { Task } from "./parse";
import { editTaskMarkdown, readTaskDates } from "./task-dates";

type EditResult = { task: Task } | { error: string };

interface DetailOptions {
  onSave(task: Task, content: string): Promise<EditResult>;
  onRename(task: Task, title: string): SubmitResult;
  onDelete(task: Task): void;
  onClose(name: string): void;
}

const CREATED_FORMAT = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  dateStyle: "medium",
  timeStyle: "medium",
});

function displayCreated(value: string | null): string {
  if (value === null) return "未記録";
  if (!/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) return value;

  return `${CREATED_FORMAT.format(new Date(value))} JST`;
}

function button(text: string, className = "secondary"): HTMLButtonElement {
  const control = element("button", className, text);
  control.type = "button";
  return control;
}

function field(label: string, control: HTMLElement): HTMLLabelElement {
  const wrapper = element("label", "field");
  wrapper.append(element("span", "field-label", label), control);
  return wrapper;
}

/** PC では右側に、スマホではモーダルのボトムシートに詳細を表示する。 */
export function createTaskDetail(options: DetailOptions) {
  const dialog = element("dialog", "task-detail");
  const heading = element("h2", "detail-title");
  heading.id = "task-detail-title";
  dialog.setAttribute("aria-labelledby", heading.id);

  const closeButton = button("閉じる", "detail-close secondary");
  closeButton.autofocus = true;
  const header = element("header", "detail-header");
  header.append(heading, closeButton);

  const form = element("form", "detail-form");
  const dates = element("div", "detail-dates");
  const created = element("div", "detail-created");
  const createdValue = element("span", "detail-created-value");
  created.append(element("span", "field-label", "作成日時"), createdValue);
  const start = element("input", "field-input");
  start.type = "date";
  const due = element("input", "field-input");
  due.type = "date";
  dates.append(field("開始日", start), field("締切日", due));

  const body = element("textarea", "field-input detail-editor");
  body.placeholder = "Markdown で入力";
  body.spellcheck = false;
  const editor = field("Markdown 本文", body);
  editor.classList.add("detail-body");

  const message = element("p", "detail-message");
  message.setAttribute("role", "status");
  const reload = button("最新の内容を開く");
  const save = button("保存", "primary");
  save.type = "submit";
  form.append(created, dates, editor, message, reload, save);

  const rename = button("名前を変更");
  const remove = button("削除", "detail-delete secondary");
  const actions = element("div", "detail-actions");
  actions.append(rename, remove);

  const renameForm = element("form", "detail-rename");
  const title = element("input", "field-input");
  title.type = "text";
  title.autocomplete = "off";
  title.spellcheck = false;
  const confirmRename = button("変更", "primary");
  confirmRename.type = "submit";
  const cancelRename = button("キャンセル");
  const renameActions = element("div", "detail-actions");
  renameActions.append(confirmRename, cancelRename);
  renameForm.append(field("新しいタスク名", title), renameActions);
  const scroll = element("div", "detail-scroll");
  scroll.append(form, actions, renameForm);
  dialog.append(header, scroll);

  const desktop = window.matchMedia("(min-width: 768px)");
  let task: Task | null = null;
  let latest: Task | null = null;
  let externalSave = false;
  let submitting = false;
  let armed = false;
  let editingName = false;
  let savedBody = "";
  let savedStart = "";
  let savedDue = "";
  let feedback = "";

  const contentDirty = () => body.value !== savedBody || start.value !== savedStart || due.value !== savedDue;
  const hasDraft = () => task !== null && (contentDirty() || (editingName && title.value !== task.title));
  const changedOutside = () => task?.sha !== latest?.sha || task?.writable !== latest?.writable;
  const busy = () => submitting || externalSave;
  const editable = () => task?.writable === true && task.text !== null;
  const beforeUnload = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = true;
  };

  function updateControls(): void {
    const stale = changedOutside();
    const disabled = busy() || !editable();
    const contentDisabled = disabled || editingName;
    const actionDisabled = disabled || stale || contentDirty();
    closeButton.disabled = submitting;
    start.disabled = contentDisabled;
    due.disabled = contentDisabled;
    body.readOnly = contentDisabled;
    save.disabled = contentDisabled || stale || !contentDirty();
    save.textContent = submitting ? "保存中…" : "保存";
    rename.disabled = actionDisabled;
    remove.disabled = actionDisabled;
    if (actionDisabled) {
      armed = false;
    }
    remove.textContent = armed ? "本当に削除" : "削除";
    remove.classList.toggle("delete--armed", armed);
    renameForm.hidden = !editingName;
    actions.hidden = editingName;
    title.disabled = confirmRename.disabled = actionDisabled;
    reload.hidden = !stale || busy() || latest === null;

    message.textContent = stale
      ? (latest === null ? "元のファイルが見つかりません。入力した内容はこの画面で確認できます。" : "ファイルが更新されています。保存するには最新の内容を開いてください。")
      : feedback || (editable() ? "" : "このファイルの本文を書き戻せないため、表示のみできます。");

    if (task !== null && hasDraft()) {
      window.addEventListener("beforeunload", beforeUnload);
    } else {
      window.removeEventListener("beforeunload", beforeUnload);
    }
  }

  function load(next: Task): void {
    task = latest = next;
    heading.textContent = next.title;
    const dates = readTaskDates(next.text ?? "");
    createdValue.textContent = displayCreated(dates.created);
    start.value = savedStart = dates.start;
    due.value = savedDue = dates.due;
    body.value = splitMarkdown(next.text ?? "").body;
    savedBody = body.value;
    title.value = next.title;
    editingName = armed = false;
    feedback = "";
    updateControls();
  }

  function showDialog(): void {
    if (desktop.matches) {
      dialog.show();
    } else {
      dialog.showModal();
    }
  }

  function resize(): void {
    dialog.close();
    showDialog();
  }

  function close(restoreFocus = true): void {
    if (task === null) return;

    const name = task.name;
    task = latest = null;
    externalSave = false;
    desktop.removeEventListener("change", resize);
    window.removeEventListener("beforeunload", beforeUnload);
    dialog.close();
    if (restoreFocus) {
      options.onClose(name);
    }
  }

  function discardConfirmed(): boolean {
    return !hasDraft() || window.confirm("保存していない変更を破棄しますか？");
  }

  function requestClose(restoreFocus = true): boolean {
    if (submitting || !discardConfirmed()) return false;

    close(restoreFocus);
    return true;
  }

  closeButton.addEventListener("click", () => requestClose());
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    requestClose();
  });
  dialog.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing || !desktop.matches) return;

    event.preventDefault();
    requestClose();
  });

  const onInput = () => {
    feedback = "";
    updateControls();
  };
  form.addEventListener("input", onInput);
  title.addEventListener("input", onInput);
  title.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.isComposing || event.keyCode === 229)) {
      event.preventDefault();
    }
  });

  reload.addEventListener("click", () => {
    if (latest === null || !discardConfirmed()) return;

    load(latest);
    closeButton.focus();
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (task?.text == null || save.disabled) return;

    const draft = editTaskMarkdown(task.text, body.value, start.value, due.value);
    if ("error" in draft) {
      feedback = draft.error;
      updateControls();
      return;
    }

    submitting = true;
    feedback = "";
    updateControls();
    const result = await options.onSave(task, draft.content);
    submitting = false;

    if ("task" in result) {
      load(result.task);
      feedback = "保存しました";
    } else {
      feedback = result.error;
    }

    updateControls();
  });

  rename.addEventListener("click", () => {
    editingName = true;
    armed = false;
    updateControls();
    title.focus();
    title.select();
  });

  cancelRename.addEventListener("click", () => {
    if (task === null) return;

    title.value = task.title;
    editingName = false;
    feedback = "";
    updateControls();
    rename.focus();
  });

  renameForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (task === null || confirmRename.disabled) return;

    const result = options.onRename(task, title.value);
    if (result.done) {
      close();
      return;
    }

    feedback = result.reason ?? "";
    updateControls();
  });

  remove.addEventListener("click", () => {
    if (task === null || remove.disabled) return;
    if (armed) {
      options.onDelete(task);
      close();
      return;
    }

    armed = true;
    updateControls();
  });

  return {
    element: dialog,
    selectedName: () => task?.name ?? null,
    hasDraft,
    requestClose,
    open(next: Task) {
      if (task?.name === next.name) {
        closeButton.focus();
        return;
      }
      if (!requestClose(false)) return;

      load(next);
      showDialog();
      desktop.addEventListener("change", resize);
      closeButton.focus({ preventScroll: true });
      scroll.scrollTop = 0;
    },
    update(next: Task | null, saving: boolean) {
      if (task === null) return;

      latest = next;
      externalSave = saving;
      if (!busy() && changedOutside() && !hasDraft()) {
        if (next !== null) {
          load(next);
        } else {
          close();
        }
        return;
      }

      updateControls();
    },
  };
}
