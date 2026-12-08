import { describe, expect, it } from "vitest";
import { splitMarkdown } from "./frontmatter";
import { scheduledTasks } from "./gantt";
import { groupByColumn, toTasks } from "./parse";
import { calendarDay, DAY_MS, editTaskMarkdown, japanCalendarDay, readTaskDates, untilJapanMidnight } from "./task-dates";

it("ガントの今日が日本時間の午前0時に切り替わる", () => {
  const midnight = Date.parse("2026-12-08T15:00:00Z");

  expect(japanCalendarDay(midnight - 1)).toBe(calendarDay("2026-12-08"));
  expect(japanCalendarDay(midnight)).toBe(calendarDay("2026-12-09"));
  expect(untilJapanMidnight(midnight - 1)).toBe(1);
  expect(untilJapanMidnight(midnight)).toBe(DAY_MS);
});

describe("Markdown の日付と本文の編集", () => {
  it("本文はそのまま、指定した日付と行末コメント以外のメタデータを保持する", () => {
    const text = '\uFEFF---\r\ncreated: 2026-10-01\r\nstatus: today\r\ntags: [a]\r\nstart: "2026-12-08" # 着手予定\r\n---\r\n# 本文\n詳しい内容\r\n';
    const result = editTaskMarkdown(text, "# 本文\n詳しい内容\n", "", "2026-12-11");

    expect(result).toEqual({ content: '\uFEFF---\r\ncreated: 2026-10-01\r\nstatus: today\r\ntags: [a]\r\nstart: # 着手予定\r\ndue: 2026-12-11\r\n---\r\n# 本文\n詳しい内容\r\n' });
    if ("content" in result) {
      expect(readTaskDates(result.content)).toEqual({ created: "2026-10-01", start: "", due: "2026-12-11" });
    }
  });

  it("frontmatter のないファイルでも日付を書ける", () => {
    expect(editTaskMarkdown("前の本文", "新しい本文", "2026-12-08", "")).toEqual({
      content: "---\nstart: 2026-12-08\n---\n新しい本文",
    });
  });

  it("本文に書いた区切り線を frontmatter として読み込まない", () => {
    const body = "---\nstatus: done\n---\n本文";
    const result = editTaskMarkdown("前の本文", body, "", "");

    expect(result).toEqual({ content: "---\n---\n" + body });
    if ("content" in result) {
      expect(splitMarkdown(result.content).body).toBe(body);
    }
  });

  it("閉じの区切りに改行がないファイルでも本文を書ける", () => {
    expect(editTaskMarkdown("---\r\nstatus: today\r\n---", "本文\n次の行", "", "")).toEqual({
      content: "---\r\nstatus: today\r\n---\r\n本文\r\n次の行",
    });
  });

  it("存在しない日付と、開始日より前の締切日を拒否する", () => {
    expect(calendarDay("2026-02-29")).toBeNull();
    expect(calendarDay("2028-02-29")).not.toBeNull();
    expect(editTaskMarkdown("", "", "2026-12-08", "2026-12-07")).toHaveProperty("error");
  });
});

describe("ガントチャート", () => {
  it("Idea と Today の有効な日付範囲だけを表示する", () => {
    const entries = [
      { name: "計画.md", status: "idea", start: "2026-12-09", due: "2026-12-12" },
      { name: "当日.md", status: "today", start: "2026-12-08", due: "2026-12-08" },
      { name: "日付なし.md", status: "today", start: "", due: "" },
      { name: "締切だけ.md", status: "idea", start: "", due: "2026-12-09" },
      { name: "完了済み.md", status: "done", start: "2026-12-09", due: "2026-12-12" },
      { name: "逆順.md", status: "today", start: "2026-12-12", due: "2026-12-09" },
      { name: "不正な日付.md", status: "idea", start: "2026-02-30", due: "2026-12-09" },
    ].map(({ name, status, start, due }) => ({
      type: "blob",
      name,
      oid: "sha",
      text: `---\nstatus: ${status}\nstart: ${start}\ndue: ${due}\n---\n`,
    }));

    const rows = scheduledTasks(groupByColumn(toTasks(entries, "tasks")));
    expect(rows.map((row) => [row.task.title, row.column])).toEqual([["当日", "today"], ["計画", "idea"]]);
    expect(rows[0].due - rows[0].start).toBe(0);
  });
});
