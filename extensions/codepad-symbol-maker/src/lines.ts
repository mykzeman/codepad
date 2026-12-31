/**
 * What a line break inside a comment or literal becomes when the scanners
 * blank it out. It's whitespace to them, but still counts as a line.
 */
const HIDDEN_BREAK = "\v";

/** What to put in place of `text` so that everything after it stays on its line. */
export function blanked(text: string, replacement: string): string {
  return replacement + HIDDEN_BREAK.repeat(text.split("\n").length - 1);
}

/** Splits code into tokens, and says which line each is on, counting from 0. */
export function tokenize(code: string, pattern: RegExp): { tokens: string[]; lines: number[] } {
  const tokens: string[] = [];
  const lines: number[] = [];
  let line = 0;
  let end = 0;
  for (const match of code.matchAll(pattern)) {
    line += countBreaks(code.slice(end, match.index));
    end = match.index;
    tokens.push(match[0]);
    lines.push(line);
  }
  return { tokens, lines };
}

export function countBreaks(code: string): number {
  return code.match(/[\n\v]/g)?.length ?? 0;
}
