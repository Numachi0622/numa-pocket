import { element } from "./dom";
import type { Columns, Task } from "./parse";
import { calendarDay, DAY_MS, japanCalendarDay, readTaskDates, untilJapanMidnight } from "./task-dates";

interface ScheduledTask {
  task: Task;
  column: "idea" | "today";
  start: number;
  due: number;
}

/** ガント表示の対象を選び、開始日・締切日の順に並べる。 */
export function scheduledTasks(columns: Columns): ScheduledTask[] {
  const rows: ScheduledTask[] = [];

  for (const column of ["idea", "today"] as const) {
    for (const task of columns[column]) {
      if (task.text === null) continue;

      const dates = readTaskDates(task.text);
      const start = calendarDay(dates.start);
      const due = calendarDay(dates.due);
      if (start === null || due === null || start > due) continue;

      rows.push({ task, column, start, due });
    }
  }

  return rows.sort((a, b) => a.start - b.start || a.due - b.due);
}

interface Tick {
  day: number;
  label: string;
}

interface Timeline {
  start: number;
  days: number;
  dayWidth: number;
  step: number | null;
  ticks: Tick[];
}

const DAY_WIDTH = 32;
const WEEK_DAYS = 7;

function mondayOf(day: number): number {
  const weekday = new Date(day * DAY_MS).getUTCDay();
  return day - (weekday + 6) % WEEK_DAYS;
}

function timelineOf(first: number, last: number): Timeline {
  const ticks: Tick[] = [];
  const span = last - first + 1;

  if (span <= 730) {
    const step = span <= 120 ? 1 : WEEK_DAYS;
    const start = mondayOf(first - 28);
    const end = mondayOf(last + 42) + WEEK_DAYS;
    for (let day = start; day < end; day += step) {
      const date = new Date(day * DAY_MS);
      const label = step === 1 ? String(date.getUTCDate()) : `${date.getUTCMonth() + 1}/${date.getUTCDate()}`;
      ticks.push({ day, label });
    }

    return { start, days: end - start, dayWidth: step === 1 ? DAY_WIDTH : 72 / WEEK_DAYS, step, ticks };
  }

  const date = new Date(first * DAY_MS);
  if (span <= 3650) {
    date.setUTCDate(1);
    while (date.getTime() / DAY_MS <= last) {
      ticks.push({ day: date.getTime() / DAY_MS, label: `${date.getUTCFullYear()}/${date.getUTCMonth() + 1}` });
      date.setUTCMonth(date.getUTCMonth() + 1);
    }

    return { start: ticks[0].day, days: date.getTime() / DAY_MS - ticks[0].day, dayWidth: 3, step: null, ticks };
  }

  const year = date.getUTCFullYear();
  const lastYear = new Date(last * DAY_MS).getUTCFullYear();
  const step = Math.max(1, Math.ceil((lastYear - year + 1) / 16));
  date.setUTCMonth(0, 1);
  while (date.getUTCFullYear() <= lastYear) {
    ticks.push({ day: date.getTime() / DAY_MS, label: String(date.getUTCFullYear()) });
    date.setUTCFullYear(date.getUTCFullYear() + step);
  }

  const days = date.getTime() / DAY_MS - ticks[0].day;
  return { start: ticks[0].day, days, dayWidth: ticks.length * 100 / days, step: null, ticks };
}

function placeAt(node: HTMLElement, day: number, timeline: Timeline): void {
  node.style.insetInlineStart = `${(day - timeline.start) * timeline.dayWidth}px`;
}

function isoDate(day: number): string {
  return new Date(day * DAY_MS).toISOString().split("T")[0];
}

function renderTimelineHeading(heading: HTMLElement, timeline: Timeline, today: number): void {
  const axis = element("div", "gantt-axis");
  axis.setAttribute("aria-hidden", "true");
  heading.append(axis);

  if (timeline.step === 1) {
    const months = element("div", "gantt-months");
    months.setAttribute("aria-hidden", "true");
    const monthStarts = timeline.ticks.filter((tick, index) => index === 0 || new Date(tick.day * DAY_MS).getUTCDate() === 1);
    for (const [index, tick] of monthStarts.entries()) {
      const date = new Date(tick.day * DAY_MS);
      const nextMonth = monthStarts[index + 1]?.day ?? timeline.start + timeline.days;
      const month = element("div", "gantt-month");
      month.append(element("span", "gantt-month-label", `${date.getUTCFullYear()}年${date.getUTCMonth() + 1}月`));
      placeAt(month, tick.day, timeline);
      month.style.width = `${(nextMonth - tick.day) * timeline.dayWidth}px`;
      months.append(month);
    }
    heading.prepend(months);
  }

  for (const tick of timeline.ticks) {
    const label = element("span", "gantt-tick", tick.label);
    if (timeline.step === 1 && tick.day === today) {
      label.classList.add("gantt-tick--today");
    }
    placeAt(label, tick.day, timeline);
    axis.append(label);
  }
}

function renderTable(rows: ScheduledTask[], timeline: Timeline, today: number, saving: ReadonlySet<string>, onOpen: (name: string) => void): HTMLTableElement {
  const table = element("table", "gantt-table");
  table.setAttribute("aria-label", "タスクの予定");
  table.style.setProperty("--timeline-width", `${timeline.days * timeline.dayWidth}px`);
  table.style.setProperty("--today-offset", `${(today - timeline.start + 0.5) * timeline.dayWidth}px`);
  if (timeline.step !== null) {
    table.classList.add("gantt-table--regular");
    table.style.setProperty("--tick-width", `${timeline.step * timeline.dayWidth}px`);
  }
  if (timeline.step === 1) {
    table.classList.add("gantt-table--daily");
  }

  const header = table.createTHead().insertRow();
  const taskHeading = element("th", "gantt-task", "タスク");
  const timelineHeading = element("th", "gantt-ticks");
  taskHeading.scope = "col";
  timelineHeading.scope = "col";
  timelineHeading.setAttribute("aria-label", `予定期間（今日 ${isoDate(today)}）`);
  renderTimelineHeading(timelineHeading, timeline, today);
  header.append(taskHeading, timelineHeading);

  const body = table.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    const heading = element("th", "gantt-task");
    heading.scope = "row";
    const title = element("button", "gantt-title", row.task.title);
    title.type = "button";
    title.dataset.openTask = row.task.name;
    title.disabled = saving.has(row.task.name);
    title.addEventListener("click", () => onOpen(row.task.name));
    const status = element("span", `gantt-status gantt-status--${row.column}`, row.column === "idea" ? "Idea" : "Today");
    const dates = element("span", "gantt-dates");
    dates.append(element("span", "gantt-date-value", isoDate(row.start)));
    if (row.start !== row.due) {
      dates.append(" 〜 ", element("span", "gantt-date-value", isoDate(row.due)));
    }
    heading.append(title, status, dates);

    const lane = element("td", "gantt-lane");
    if (timeline.step === null) {
      for (const tick of timeline.ticks.slice(1)) {
        const gridLine = element("span", "gantt-grid-line");
        gridLine.setAttribute("aria-hidden", "true");
        placeAt(gridLine, tick.day, timeline);
        lane.append(gridLine);
      }
    }

    const bar = element("span", `gantt-bar gantt-bar--${row.column}`);
    bar.title = dates.textContent ?? "";
    bar.setAttribute("aria-hidden", "true");
    placeAt(bar, row.start, timeline);
    bar.style.width = `${(row.due - row.start + 1) * timeline.dayWidth}px`;
    lane.append(bar);
    tr.append(heading, lane);
  }

  return table;
}

/** タスク名を固定し、日付軸だけを横に移動できるガントチャートを作る。 */
export function createGantt(onOpen: (name: string) => void) {
  const container = element("section", "gantt");
  container.setAttribute("aria-label", "ガントチャート");

  const toolbar = element("div", "gantt-toolbar");
  const navigation = element("div", "gantt-navigation");
  const previous = element("button", "gantt-nav", "‹");
  const next = element("button", "gantt-nav", "›");
  previous.type = next.type = "button";
  previous.setAttribute("aria-label", "前の日付へ");
  next.setAttribute("aria-label", "次の日付へ");
  const range = element("span", "gantt-range");
  navigation.append(previous, range, next);
  const todayButton = element("button", "gantt-nav gantt-today", "今日");
  todayButton.type = "button";
  toolbar.append(navigation, todayButton);

  const scroller = element("div", "gantt-scroll");
  scroller.tabIndex = 0;
  scroller.setAttribute("role", "region");
  scroller.setAttribute("aria-label", "予定のタイムライン");
  const empty = element("p", "gantt-empty", "Idea または Today で開始日と締切日を設定すると、ここに表示されます。");
  container.append(toolbar, scroller, empty);

  let timeline: Timeline | null = null;
  let taskHeading: HTMLElement | null = null;
  let today = 0;
  let midnightTimer: number | undefined;

  function visibleTimelineWidth(): number {
    return Math.max(0, scroller.clientWidth - (taskHeading?.offsetWidth ?? 0));
  }

  function updateRange(): void {
    if (timeline === null || scroller.clientWidth === 0) return;

    const left = Math.max(0, scroller.scrollLeft);
    const first = Math.floor(left / timeline.dayWidth);
    const last = Math.max(first, Math.ceil((left + visibleTimelineWidth()) / timeline.dayWidth) - 1);
    range.textContent = `${isoDate(timeline.start + first)} 〜 ${isoDate(timeline.start + Math.min(timeline.days - 1, last))}`;
    previous.disabled = left < 1;
    next.disabled = scroller.scrollWidth - scroller.clientWidth - left < 1;
  }

  function page(direction: -1 | 1): void {
    if (timeline === null) return;

    const days = Math.max(1, Math.floor(visibleTimelineWidth() / timeline.dayWidth));
    scroller.scrollBy({ left: direction * days * timeline.dayWidth });
    updateRange();
  }

  function goToToday(): void {
    if (timeline === null) return;

    const daysBeforeToday = Math.floor(visibleTimelineWidth() / (3 * timeline.dayWidth));
    scroller.scrollLeft = (today - timeline.start - daysBeforeToday) * timeline.dayWidth;
    updateRange();
  }

  previous.addEventListener("click", () => page(-1));
  next.addEventListener("click", () => page(1));
  todayButton.addEventListener("click", goToToday);
  scroller.addEventListener("scroll", updateRange, { passive: true });
  const observer = new ResizeObserver(updateRange);
  observer.observe(scroller);

  function update(columns: Columns, saving: ReadonlySet<string>): void {
    window.clearTimeout(midnightTimer);
    const rows = scheduledTasks(columns);
    const showChart = rows.length > 0;
    toolbar.hidden = scroller.hidden = !showChart;
    empty.hidden = showChart;
    if (!showChart) {
      timeline = taskHeading = null;
      scroller.replaceChildren();
      return;
    }

    const now = Date.now();
    today = japanCalendarDay(now);
    const first = Math.min(rows[0].start, today);
    const last = rows.reduce((end, row) => Math.max(end, row.due), today);
    const leftDay = timeline === null ? null : timeline.start + scroller.scrollLeft / timeline.dayWidth;
    const top = scroller.scrollTop;
    timeline = timelineOf(first, last);
    const table = renderTable(rows, timeline, today, saving, onOpen);
    taskHeading = table.querySelector(".gantt-task");
    scroller.replaceChildren(table);
    scroller.scrollTop = top;
    if (leftDay === null) {
      goToToday();
    } else {
      scroller.scrollLeft = (leftDay - timeline.start) * timeline.dayWidth;
      updateRange();
    }

    midnightTimer = window.setTimeout(() => {
      if (!container.hidden) {
        update(columns, saving);
      }
    }, untilJapanMidnight(now));
  }

  return {
    element: container,
    update,
    destroy() {
      observer.disconnect();
      window.clearTimeout(midnightTimer);
    },
  };
}
