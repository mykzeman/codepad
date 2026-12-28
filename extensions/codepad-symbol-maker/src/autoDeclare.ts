/** What a rule set says about filling in declarations while they're typed: see language-rules.schema.json. */
export interface RuleSetAutoDeclare {
  /** Words that can come before a keyword, such as "private". */
  readonly modifiers?: readonly string[];
  readonly declarations: readonly RuleSetDeclaration[];
}

export interface RuleSetDeclaration {
  readonly keywords: readonly string[];
  /** The snippet that goes after the keyword and its space. */
  readonly template: string;
  /** Used instead of `template` directly inside a class. */
  readonly memberTemplate?: string;
}

const STRINGS = String.raw`"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'`;
const SLASH_COMMENTS = new RegExp(String.raw`//[^\n]*|/\*[\s\S]*?(?:\*/|(?<open>$))|"""[\s\S]*?(?:"""|(?<text>$))|${STRINGS}`, "g");
const HASH_COMMENTS = new RegExp(String.raw`#[^\n]*|(?<quotes>"""|''')[\s\S]*?(?:\k<quotes>|(?<open>$))|${STRINGS}`, "g");
const LUA_COMMENTS = new RegExp(String.raw`(?:--)?\[(?<level>=*)\[[\s\S]*?(?:\]\k<level>\]|(?<open>$))|--[^\n]*|${STRINGS}`, "g");

/**
 * The snippet that finishes the declaration whose keyword and space were just
 * typed, or undefined if it isn't one. `before` is everything in the file up
 * to the cursor.
 */
export function declarationFor(rules: RuleSetAutoDeclare | undefined, languageId: string, before: string): string | undefined {
  const line = before.slice(before.lastIndexOf("\n") + 1);
  if (!rules || !/^\s*[\p{L}_@].* $/u.test(line) || /\s{2}$/.test(line)) {
    return undefined;
  }
  let words = line.trim();
  for (let modifier; (modifier = rules.modifiers?.find((m) => words.startsWith(`${m} `))); ) {
    words = words.slice(modifier.length + 1).trimStart();
  }
  const declaration = rules.declarations.find(({ keywords }) => keywords.includes(words));
  if (!declaration || isInsideCommentOrString(languageId, before)) {
    return undefined;
  }
  return declaration.memberTemplate !== undefined && isDirectlyInClass(before) ? declaration.memberTemplate : declaration.template;
}

/** Whether a comment or string that spans lines is still open at the end of the text. */
function isInsideCommentOrString(languageId: string, before: string): boolean {
  const pattern = languageId === "lua" ? LUA_COMMENTS : languageId === "python" || languageId === "gdscript" ? HASH_COMMENTS : SLASH_COMMENTS;
  return [...before.matchAll(pattern)].some(({ groups }) => groups?.open !== undefined || groups?.text !== undefined);
}

/** For languages that go by indentation. */
function isDirectlyInClass(before: string): boolean {
  const lines = before.split("\n");
  const indentOf = (line: string) => line.length - line.trimStart().length;
  const indent = indentOf(lines.pop() ?? "");
  const owner = lines.reverse().find((line) => line.trim() !== "" && indentOf(line) < indent);
  return owner !== undefined && /^\s*class\b/.test(owner);
}

/**
 * How much of what was filled in after the cursor to take away, now that the
 * user typed `typed` in front of it. People who type a declaration in full
 * must end up with just what they typed.
 */
export function filledInToRemove(rest: string, typed: string, lineBefore: string): number {
  let same = 0;
  while (same < typed.length && same < rest.length && typed[same] === rest[same]) {
    same++;
  }
  if (same === typed.length) {
    return same;
  }
  const next = typed[same];
  const left = rest.slice(same);
  const all = rest.length;
  if (left.trim() === ";") {
    return next === "(" || next === "{" ? all : same; // A function or property after all.
  }
  if (/^ ?=/.test(left)) {
    const isName = left.startsWith(" ") && /[\p{L}\p{N}_$]/u.test(next);
    return isName ? same : all; // Such as "var x: Int" or "val x by lazy".
  }
  if (/^\s*\{/.test(left) && /[=;]/.test(next) && !hasOpenBracket(lineBefore)) {
    return all; // "fun f() = 1" and "void f();" have no body.
  }
  return same;
}

function hasOpenBracket(line: string): boolean {
  return (line.match(/[([]/g)?.length ?? 0) > (line.match(/[)\]]/g)?.length ?? 0);
}
