/*
 * Bold and coloured parts of a text box. The text itself stays a plain string;
 * styles are character ranges on top of it, so an older board (or an older
 * version of the app) still reads the words.
 */

export type TextRun = { start: number; end: number; bold?: boolean; color?: string };
type CharStyle = { bold?: boolean; color?: string } | undefined;
export type RichSegment = { text: string; bold: boolean; color?: string };

const sameStyle = (a: CharStyle, b: CharStyle) =>
  Boolean(a?.bold) === Boolean(b?.bold) && (a?.color ?? null) === (b?.color ?? null);

/** Accepts only well-formed runs (they arrive from the other device too). */
export function cleanRuns(value: unknown, length: number): TextRun[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (run): run is TextRun =>
        Boolean(run) && Number.isFinite(run.start) && Number.isFinite(run.end),
    )
    .map((run) => ({
      start: Math.max(0, Math.min(length, Math.floor(run.start))),
      end: Math.max(0, Math.min(length, Math.floor(run.end))),
      bold: run.bold === true ? true : undefined,
      color: typeof run.color === "string" && /^#[0-9a-f]{3,8}$/i.test(run.color) ? run.color : undefined,
    }))
    .filter((run) => run.end > run.start && (run.bold || run.color));
}

function expand(length: number, runs: unknown): CharStyle[] {
  const chars: CharStyle[] = new Array(length).fill(undefined);
  cleanRuns(runs, length).forEach((run) => {
    for (let index = run.start; index < run.end; index += 1) {
      chars[index] = { bold: run.bold || chars[index]?.bold, color: run.color ?? chars[index]?.color };
    }
  });
  return chars;
}

function compress(chars: CharStyle[]): TextRun[] | undefined {
  const runs: TextRun[] = [];
  chars.forEach((style, index) => {
    if (!style || (!style.bold && !style.color)) return;
    const last = runs[runs.length - 1];
    if (last && last.end === index && sameStyle(last, style)) {
      last.end = index + 1;
      return;
    }
    runs.push({ start: index, end: index + 1, ...(style.bold ? { bold: true } : {}), ...(style.color ? { color: style.color } : {}) });
  });
  return runs.length ? runs : undefined;
}

/**
 * Carries styles across an edit. Kept characters keep their style; new ones
 * take the style around them only when typed inside a styled stretch.
 */
export function remapRuns(oldText: string, newText: string, runs: unknown): TextRun[] | undefined {
  const old = expand(oldText.length, runs);
  if (!old.some(Boolean) || oldText === newText) return compress(old.slice(0, newText.length));
  let prefix = 0;
  const shortest = Math.min(oldText.length, newText.length);
  while (prefix < shortest && oldText[prefix] === newText[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < shortest - prefix &&
    oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]
  ) suffix += 1;

  const a = oldText.slice(prefix, oldText.length - suffix);
  const b = newText.slice(prefix, newText.length - suffix);
  // For each character of b, the character of a it came from (or -1).
  const from = new Array<number>(b.length).fill(-1);
  if (a.length && b.length && a.length * b.length <= 250_000) {
    const width = b.length + 1;
    const table = new Uint16Array((a.length + 1) * width);
    for (let i = a.length - 1; i >= 0; i -= 1) {
      for (let j = b.length - 1; j >= 0; j -= 1) {
        table[i * width + j] =
          a[i] === b[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
      }
    }
    for (let i = 0, j = 0; i < a.length && j < b.length; ) {
      if (a[i] === b[j]) {
        from[j] = i;
        i += 1;
        j += 1;
      } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) i += 1;
      else j += 1;
    }
  }

  const middle: CharStyle[] = from.map((index) => (index >= 0 ? old[prefix + index] : undefined));
  const chars = [...old.slice(0, prefix), ...middle, ...old.slice(oldText.length - suffix)];
  const kept = [...new Array(prefix).fill(true), ...from.map((index) => index >= 0), ...new Array(suffix).fill(true)];
  chars.forEach((_, index) => {
    if (kept[index]) return;
    let next = index + 1;
    while (next < chars.length && !kept[next]) next += 1;
    const before = index > 0 ? chars[index - 1] : undefined;
    const after = next < chars.length ? chars[next] : undefined;
    chars[index] = before && sameStyle(before, after) ? before : undefined;
  });
  return compress(chars);
}

/** Sets bold and/or colour on part of the text (null removes it). */
export function styleRange(
  text: string,
  runs: unknown,
  start: number,
  end: number,
  patch: { bold?: boolean | null; color?: string | null },
): TextRun[] | undefined {
  const chars = expand(text.length, runs);
  for (let index = Math.max(0, start); index < Math.min(text.length, end); index += 1) {
    const current = chars[index] ?? {};
    chars[index] = {
      bold: patch.bold === undefined ? current.bold : patch.bold || undefined,
      color: patch.color === undefined ? current.color : patch.color ?? undefined,
    };
  }
  return compress(chars);
}

export function allBold(text: string, runs: unknown, start: number, end: number) {
  const chars = expand(text.length, runs);
  for (let index = start; index < end; index += 1) if (!chars[index]?.bold) return false;
  return end > start;
}

/** Removes one kind of style everywhere, for whole-box changes. */
export function dropStyle(text: string, runs: unknown, kind: "bold" | "color") {
  return styleRange(text, runs, 0, text.length, kind === "bold" ? { bold: null } : { color: null });
}

/** Removes characters (given as sorted indices) and their styles. */
export function removeChars(text: string, runs: unknown, indices: number[]) {
  const drop = new Set(indices);
  const chars = expand(text.length, runs).filter((_, index) => !drop.has(index));
  return {
    text: [...text].length === text.length
      ? text.split("").filter((_, index) => !drop.has(index)).join("")
      : Array.from({ length: text.length }, (_, index) => (drop.has(index) ? "" : text[index])).join(""),
    runs: compress(chars),
  };
}

export function richSegments(text: string, runs: unknown, boxBold = false): RichSegment[] {
  const chars = expand(text.length, runs);
  const segments: RichSegment[] = [];
  chars.forEach((style, index) => {
    const bold = boxBold || Boolean(style?.bold);
    const last = segments[segments.length - 1];
    if (last && last.bold === bold && last.color === style?.color) last.text += text[index];
    else segments.push({ text: text[index], bold, color: style?.color });
  });
  return segments;
}
