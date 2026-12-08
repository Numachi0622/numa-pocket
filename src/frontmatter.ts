const FRONTMATTER_DELIMITER = "---";
const BOM = "﻿";

type TaskProperty = "status" | "created" | "start" | "due";

/**
 * 改行で分けた行（改行文字を含まない）から、frontmatter の閉じの `---` の行番号を返す。
 * 1 行目が `---` で、2 行目以降に閉じの `---` があるときだけ frontmatter とみなす。無ければ null。
 */
export function findFrontmatterEnd(lines: readonly string[]): number | null {
  if (lines[0]?.trimEnd() !== FRONTMATTER_DELIMITER) return null;

  const closingIndex = lines.findIndex((line, index) => index > 0 && line.trimEnd() === FRONTMATTER_DELIMITER);
  return closingIndex < 0 ? null : closingIndex;
}

/**
 * 本文の `status` だけを next に変えた本文を返す。status 以外の行・改行コード・BOM は変えない。
 * frontmatter が無ければ先頭に足し、`status` が無ければ閉じの `---` の直前に足す。
 * 既存の `status` 行は値だけを置き換え、行末コメントは残し、引用符は付けない。
 */
export function withStatus(text: string, next: string): string {
  return withTaskProperty(text, "status", next);
}

/** トップレベルにあるタスクのプロパティを、引用符と行末コメントを除いて読む。 */
export function readTaskProperty(text: string, key: TaskProperty): string | null {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const closingIndex = findFrontmatterEnd(lines);
  if (closingIndex === null) return null;

  const line = lines.slice(1, closingIndex).find((candidate) => candidate.startsWith(`${key}:`));
  if (line === undefined) return null;

  const value = line.slice(key.length + 1).trim();
  const quote = value[0];
  if (quote === '"' || quote === "'") {
    const closing = value.indexOf(quote, 1);
    return closing < 0 ? value : value.slice(1, closing);
  }

  return value.replace(/(^|\s)#.*$/, "").trim();
}

/** 指定したプロパティの値だけを書き換える。空文字列で値をクリアする。 */
export function withTaskProperty(text: string, key: TaskProperty, value: string): string {
  const bom = text.startsWith(BOM) ? BOM : "";
  const body = text.slice(bom.length);
  const newline = newlineOf(body);

  // 偶数番目が行、奇数番目がその行の後ろの改行。行ごとの改行コードをそのまま残すために分けて持つ。
  const parts = body.split(/(\r?\n)/);
  const lines = parts.filter((_, index) => index % 2 === 0);

  const closingIndex = findFrontmatterEnd(lines);
  const property = value ? `${key}: ${value}` : `${key}:`;
  if (closingIndex === null) {
    return `${bom}${FRONTMATTER_DELIMITER}${newline}${property}${newline}${FRONTMATTER_DELIMITER}${newline}${body}`;
  }

  for (let index = 1; index < closingIndex; index++) {
    if (!lines[index].startsWith(`${key}:`)) continue;

    parts[index * 2] = property + trailingComment(lines[index].slice(key.length + 1));
    return bom + parts.join("");
  }

  parts.splice(closingIndex * 2, 0, property, newline);
  return bom + parts.join("");
}

/** frontmatter とその直後の改行を本文から分ける。BOM は先頭に残す。 */
export function splitMarkdown(text: string): { prefix: string; body: string } {
  const bom = text.startsWith(BOM) ? BOM : "";
  const parts = text.slice(bom.length).split(/(\r?\n)/);
  const closingIndex = findFrontmatterEnd(parts.filter((_, index) => index % 2 === 0));
  const bodyIndex = closingIndex === null ? 0 : (closingIndex + 1) * 2;

  return { prefix: bom + parts.slice(0, bodyIndex).join(""), body: parts.slice(bodyIndex).join("") };
}

/** 本文を差し替え、既存の frontmatter と改行形式を保つ。 */
export function withMarkdownBody(text: string, body: string): string {
  const original = splitMarkdown(text);
  if (original.body.replace(/\r\n?/g, "\n") === body) return text;

  const newline = newlineOf(text);
  let prefix = original.prefix;
  if (prefix === "" || prefix === BOM) {
    if (findFrontmatterEnd(body.split("\n")) !== null) {
      prefix += `---${newline}---${newline}`;
    }
  } else if (!prefix.endsWith("\n") && body !== "") {
    prefix += newline;
  }

  return prefix + body.replace(/\n/g, newline);
}

// 最初の改行が CRLF なら CRLF、それ以外（LF・改行なし）は LF とみなす。
function newlineOf(body: string): "\r\n" | "\n" {
  const index = body.indexOf("\n");
  return index > 0 && body[index - 1] === "\r" ? "\r\n" : "\n";
}

// 値の後ろの行末コメント（前の空白を含む）を返す。無ければ空文字列。
function trailingComment(raw: string): string {
  const value = raw.trimStart();
  const quote = value[0];

  if (quote === '"' || quote === "'") {
    const closing = value.indexOf(quote, 1);
    if (closing < 0) return "";

    const rest = value.slice(closing + 1);
    return /^\s+#/.test(rest) ? rest : "";
  }

  return /\s+#.*$/.exec(value)?.[0] ?? "";
}
