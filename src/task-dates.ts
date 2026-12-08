import { readTaskProperty, withMarkdownBody, withTaskProperty } from "./frontmatter";

export const DAY_MS = 86_400_000;
const JST_OFFSET_MS = 9 * 60 * 60 * 1_000;

export interface TaskDates {
  created: string | null;
  start: string;
  due: string;
}

/** 日本時間の日付を、calendarDay と同じ日番号にする。 */
export function japanCalendarDay(time: number): number {
  return Math.floor((time + JST_OFFSET_MS) / DAY_MS);
}

/** 次に日本時間の日付が変わる時刻までのミリ秒を返す。 */
export function untilJapanMidnight(time: number): number {
  return (japanCalendarDay(time) + 1) * DAY_MS - JST_OFFSET_MS - time;
}

/** YYYY-MM-DD を UTC の日番号にする。暦に存在しない日付は null。 */
export function calendarDay(value: string): number | null {
  if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return null;

  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value) return null;

  return time / DAY_MS;
}

/** タスクの作成日時と、日付入力欄に表示できる開始日・締切日を読む。 */
export function readTaskDates(text: string): TaskDates {
  const start = readTaskProperty(text, "start") ?? "";
  const due = readTaskProperty(text, "due") ?? "";

  return {
    created: readTaskProperty(text, "created") || null,
    start: calendarDay(start) === null ? "" : start,
    due: calendarDay(due) === null ? "" : due,
  };
}

/** 開始日と締切日の入力を確認し、本文と変更したプロパティだけを更新する。 */
export function editTaskMarkdown(text: string, body: string, start: string, due: string): { content: string } | { error: string } {
  if ((start && calendarDay(start) === null) || (due && calendarDay(due) === null)) {
    return { error: "日付は YYYY-MM-DD で入力してください" };
  }

  const current = readTaskDates(text);
  if ((current.start !== start || current.due !== due) && start && due && start > due) {
    return { error: "締切日は開始日以降にしてください" };
  }

  let content = text;
  if (current.start !== start) {
    content = withTaskProperty(content, "start", start);
  }
  if (current.due !== due) {
    content = withTaskProperty(content, "due", due);
  }

  return { content: withMarkdownBody(content, body) };
}
