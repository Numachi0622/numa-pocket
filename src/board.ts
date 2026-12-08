import { element } from "./dom";
import { COLUMN_ORDER, type ColumnKey, type Columns, type Task } from "./parse";

const TAP_TOLERANCE_PX = 10;

const COLUMN_LABELS: Record<ColumnKey, string> = {
  idea: "Idea",
  today: "Today",
  done: "Done",
};

/**
 * 追加フォーム・編集欄から送られたタイトルを受け取った結果。
 * done なら追加フォームは入力欄を空にし、編集欄は閉じる。そうでなければ reason（null なら何も出さない）を入力欄の下に出して文字を残す。
 */
export interface SubmitResult {
  done: boolean;
  reason: string | null;
}

/** ボードの外から受け取る処理。 */
export interface BoardOptions {
  onAdd(column: ColumnKey, title: string, start: string, due: string): SubmitResult;
  onOpen(name: string): void;
}

/**
 * 描画したボード。element を DOM に入れた後で showColumn を呼ぶと、その列が画面の左側の列になる（右端の列はスクロールの端で止まる）。
 * 状態が変わったら update でカード一覧と件数だけを差し替える。ボード・列・追加フォームは作り直さないので、横位置・縦スクロール位置・入力中の文字が残る。
 */
export interface BoardView {
  element: HTMLElement;
  showColumn(key: ColumnKey): void;
  currentColumn(): ColumnKey;
  /**
   * 左右どちらかに 1 列分スライドする。それ以上スライドできない方向なら何もせず false を返す。
   */
  slide(direction: -1 | 1): boolean;
  /**
   * 各列のカードと件数を差し替える。カードには data-name にファイル名を持たせ、saving に含まれるカードには保存中の印を付ける。
   */
  update(columns: Columns, saving: ReadonlySet<string>): void;
  /**
   * document に付けたイベントを外す。ボードを捨てるときに呼ぶ。
   */
  destroy(): void;
}

interface ColumnParts {
  element: HTMLElement;
  count: HTMLElement;
  cards: HTMLElement;
  add: AddForm;
}

interface AddForm {
  element: HTMLElement;
  open(): void;
  close(): void;
  contains(target: Node): boolean;
}

/**
 * 3 列のボードを作る。列は横スクロール（scroll-snap）で 1 画面 2 列、カードはタイトルのみ。各列の下に「+」から開く追加フォームを置く。
 * カードをタップすると詳細を開く。追加フォームは同時に 1 つだけ開く。
 */
export function createBoard(options: BoardOptions): BoardView {
  const board = document.createElement("div");
  board.className = "board";

  let openColumn: ColumnKey | null = null;
  const openAddForm = (key: ColumnKey) => {
    if (openColumn !== null && openColumn !== key) {
      columnParts.get(openColumn)?.add.close();
    }

    openColumn = key;
    columnParts.get(key)?.add.open();
  };

  const closeAddForm = () => {
    if (openColumn === null) return;

    columnParts.get(openColumn)?.add.close();
    openColumn = null;
  };

  const columnParts = new Map<ColumnKey, ColumnParts>();
  for (const key of COLUMN_ORDER) {
    const parts = createColumn(key, {
      open: () => openAddForm(key),
      close: closeAddForm,
      submit: (title, start, due) => options.onAdd(key, title, start, due),
    });
    columnParts.set(key, parts);
    board.append(parts.element);
  }

  // 外を「タップ」したときだけ閉じる。スクロール・横スワイプ・引っ張って更新の始まりでは閉じない（入力中の文字を捨てないため。仕様 R22）。
  // 閉じるだけで、そのタップ自体は止めない。
  let outsideTap: { pointerId: number; x: number; y: number } | null = null;

  const onPointerDown = (event: PointerEvent) => {
    outsideTap = null;
    if (!(event.target instanceof Node)) return;
    if (openColumn === null || columnParts.get(openColumn)?.add.contains(event.target)) return;

    outsideTap = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
  };

  const onPointerMove = (event: PointerEvent) => {
    if (outsideTap === null || event.pointerId !== outsideTap.pointerId) return;

    if (Math.hypot(event.clientX - outsideTap.x, event.clientY - outsideTap.y) > TAP_TOLERANCE_PX) {
      outsideTap = null;
    }
  };

  const onPointerUp = (event: PointerEvent) => {
    if (outsideTap === null || event.pointerId !== outsideTap.pointerId) return;

    outsideTap = null;
    closeAddForm();
  };

  const onPointerCancel = () => {
    outsideTap = null;
  };

  const documentListeners = [
    ["pointerdown", onPointerDown],
    ["pointermove", onPointerMove],
    ["pointerup", onPointerUp],
    ["pointercancel", onPointerCancel],
  ] as const;
  for (const [type, listener] of documentListeners) {
    document.addEventListener(type, listener, true);
  }

  // 長押しが成立しなかったタップでは click が来る（ドラッグの後は drag.ts が click を止める）。
  board.addEventListener("click", (event) => {
    const card = event.target instanceof Element ? event.target.closest<HTMLElement>(".card[data-name]") : null;
    if (card === null || !board.contains(card)) return;

    closeAddForm();
    options.onOpen(card.dataset.name ?? "");
  });

  const scrollLeftOf = (key: ColumnKey): number | null => {
    const column = columnParts.get(key)?.element;
    if (column === undefined) return null;

    return column.offsetLeft - board.offsetLeft - leftPadding(board);
  };

  const showColumn = (key: ColumnKey) => {
    const left = scrollLeftOf(key);
    if (left === null) return;

    board.scrollLeft = left;
  };

  const currentColumn = (): ColumnKey => {
    const left = board.scrollLeft + board.offsetLeft + leftPadding(board);

    let nearest: ColumnKey = "today";
    let nearestDistance = Number.POSITIVE_INFINITY;
    for (const [key, parts] of columnParts) {
      const distance = Math.abs(parts.element.offsetLeft - left);
      if (distance < nearestDistance) {
        nearest = key;
        nearestDistance = distance;
      }
    }

    return nearest;
  };

  // 1 画面 2 列なので、左側に来られるのは右端の列を除いた列だけ。
  const slide = (direction: -1 | 1): boolean => {
    const index = COLUMN_ORDER.indexOf(currentColumn()) + direction;
    if (index < 0 || index > COLUMN_ORDER.length - 2) return false;

    const left = scrollLeftOf(COLUMN_ORDER[index]);
    if (left === null) return false;

    board.scrollTo({ left, behavior: "smooth" });
    return true;
  };

  const update = (columns: Columns, saving: ReadonlySet<string>) => {
    for (const [key, parts] of columnParts) {
      parts.count.textContent = String(columns[key].length);
      parts.cards.replaceChildren(...columns[key].map((task) => renderCard(task, saving)));
    }
  };

  const destroy = () => {
    for (const [type, listener] of documentListeners) {
      document.removeEventListener(type, listener, true);
    }
  };

  return { element: board, showColumn, currentColumn, slide, update, destroy };
}

function createTitleInput(): HTMLInputElement {
  const input = document.createElement("input");
  input.className = "add-input";
  input.type = "text";
  input.name = "title";
  input.placeholder = "タイトル";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.enterKeyHint = "enter";

  // 日本語入力の変換を確定する Enter で、変換途中のタイトルを送らない。
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.isComposing || event.keyCode === 229)) {
      event.preventDefault();
    }
  });

  return input;
}

function keepFocusOnPress(button: HTMLButtonElement): void {
  for (const type of ["pointerdown", "mousedown"] as const) {
    button.addEventListener(type, (event) => event.preventDefault());
  }
}

function leftPadding(element: HTMLElement): number {
  return Number.parseFloat(getComputedStyle(element).paddingLeft) || 0;
}

// タイトルは textContent で入れる（ファイル名を HTML として解釈させないため）。
function renderCard(task: Task, saving: ReadonlySet<string>): HTMLElement {
  const card = document.createElement("li");
  card.className = saving.has(task.name) ? "card card--saving" : "card";
  card.dataset.name = task.name;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "card-open";
  button.textContent = task.title;
  card.append(button);
  return card;
}

interface AddFormHandlers {
  open(): void;
  close(): void;
  submit(title: string, start: string, due: string): SubmitResult;
}

function createColumn(key: ColumnKey, handlers: AddFormHandlers): ColumnParts {
  const column = document.createElement("section");
  column.className = "column";
  column.dataset.column = key;

  const heading = document.createElement("h2");
  heading.className = "column-heading";

  const label = document.createElement("span");
  label.textContent = COLUMN_LABELS[key];

  const count = document.createElement("span");
  count.className = "column-count";

  heading.append(label, count);

  const cards = document.createElement("ul");
  cards.className = "cards";

  const add = createAddForm(COLUMN_LABELS[key], handlers);

  column.append(heading, cards, add.element);
  return { element: column, count, cards, add };
}

function createAddForm(columnLabel: string, handlers: AddFormHandlers): AddForm {
  const container = document.createElement("div");
  container.className = "column-add";

  const openButton = document.createElement("button");
  openButton.type = "button";
  openButton.className = "add-open";
  openButton.textContent = "+";
  openButton.setAttribute("aria-label", `${columnLabel} にタスクを追加`);

  const form = document.createElement("form");
  form.className = "add-form";
  form.hidden = true;

  const input = createTitleInput();

  const dates = element("div", "add-dates");
  const start = element("input", "field-input");
  const due = element("input", "field-input");
  for (const [control, label] of [[start, "開始日（任意）"], [due, "締切日（任意）"]] as const) {
    control.type = "date";
    const field = element("label", "field");
    field.append(element("span", "field-label", label), control);
    dates.append(field);
  }

  const message = document.createElement("p");
  message.className = "add-message";
  message.setAttribute("role", "status");

  const submit = document.createElement("button");
  submit.type = "submit";
  submit.className = "primary add-submit";
  submit.textContent = "追加";

  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "secondary add-cancel";
  cancel.textContent = "やめる";

  const actions = document.createElement("div");
  actions.className = "add-actions";
  actions.append(submit, cancel);

  form.append(input, dates, message, actions);
  container.append(openButton, form);

  // 「追加」を押しても入力欄から focus を移さず、キーボードを閉じない（続けて入れるため。仕様 R22）。
  keepFocusOnPress(submit);

  form.addEventListener("submit", (event) => {
    event.preventDefault();

    const result = handlers.submit(input.value, start.value, due.value);
    if (result.done) {
      form.reset();
    }

    message.textContent = result.reason ?? "";
    input.focus();
  });

  openButton.addEventListener("click", handlers.open);
  cancel.addEventListener("click", handlers.close);

  return {
    element: container,
    open() {
      openButton.hidden = true;
      form.hidden = false;
      input.focus();
    },
    close() {
      input.blur();
      form.reset();
      message.textContent = "";
      form.hidden = true;
      openButton.hidden = false;
    },
    contains: (target) => container.contains(target),
  };
}
