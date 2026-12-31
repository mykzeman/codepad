import { blanked, countBreaks } from "./lines";
import type { FileSymbol } from "./references";

/** Python writes these the same way. */
const LITERAL_OR_COMMENT = /#[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'/g;
/** @export var ..., @export_range(0, 10) var ... */
const ANNOTATIONS = /^(?:@\w+[ \t]*(?:\((?:[^()]|\([^()]*\))*\))?[ \t]*)+/;
const DECLARATION = /^(?:static[ \t]+)?(class_name|class|func|var|const|signal|enum)\b[ \t]*([\p{L}_][\p{L}\p{N}_]*)?(.*)/u;
const KINDS: Readonly<Record<string, string>> = {
  class_name: "Class",
  class: "Class",
  func: "Function",
  var: "Variable",
  const: "Constant",
  signal: "Signal",
  enum: "Enum",
};

/** Finds what a GDScript file declares, using indentation to tell members of inner classes from function bodies. */
export function scanGdscript(text: string): FileSymbol[] {
  const symbols: FileSymbol[] = [];
  const classes: { indent: number; children: FileSymbol[] }[] = [];
  /** Lines deeper than this are the body of something that isn't a class. */
  let bodyOf = Infinity;

  for (const { code, indent, line } of joinedLines(text)) {
    if (code === "" || indent > bodyOf) {
      continue;
    }
    while (classes.length > 0 && classes[classes.length - 1].indent >= indent) {
      classes.pop();
    }
    bodyOf = indent;

    const declaration = DECLARATION.exec(code.replace(ANNOTATIONS, ""));
    if (!declaration) {
      continue;
    }
    const [, keyword, name, rest] = declaration;
    const scope = classes.at(-1)?.children ?? symbols;

    if (keyword === "enum") {
      const constants = [...(/\{(.*)\}/.exec(rest)?.[1] ?? "").matchAll(/(?:^|,)\s*([\p{L}_][\p{L}\p{N}_]*)/gu)];
      const members = constants.map((match) => ({
        name: match[1],
        kind: "EnumMember",
        line: line + countBreaks(rest.slice(0, rest.indexOf("{") + 1 + match.index + match[0].length)),
      }));
      // The constants of an unnamed enum are used on their own.
      scope.push(...(name ? [{ name, kind: "Enum", line, children: members }] : members));
    } else if (name) {
      const symbol: FileSymbol = { name, kind: name === "_init" ? "Constructor" : KINDS[keyword], line };
      if (keyword === "class") {
        const children: FileSymbol[] = [];
        scope.push({ ...symbol, children });
        classes.push({ indent, children });
        bodyOf = Infinity;
      } else {
        scope.push(symbol);
      }
    }
  }
  return symbols;
}

/** A line of code, or several that brackets or a backslash make one. */
export interface JoinedLine {
  /** Without its indentation, comments and what's in its strings. */
  readonly code: string;
  readonly indent: number;
  /** Where it starts, counting from 0. */
  readonly line: number;
}

const CONTINUATION = "\x01";

export function joinedLines(text: string): JoinedLine[] {
  const code = text
    .replace(/\r/g, "")
    .replace(LITERAL_OR_COMMENT, (match) => (match.startsWith("#") ? "" : blanked(match, "0")))
    .replace(/\\\n/g, CONTINUATION);
  const result: JoinedLine[] = [];
  let depth = 0;
  let joined = "";
  let start = 0;
  let line = 0;
  const finish = () => result.push({ code: joined.trim(), indent: joined.length - joined.trimStart().length, line: start });

  for (const char of code) {
    if ("([{".includes(char)) {
      depth++;
    } else if (")]}".includes(char)) {
      depth = Math.max(0, depth - 1);
    }
    if (char === "\n" || char === "\v" || char === CONTINUATION) {
      line++;
    }
    if (char === "\n" && depth === 0) {
      finish();
      joined = "";
      start = line;
    } else {
      joined += char === "\n" ? "\v" : char === CONTINUATION ? " " : char === "\v" && depth === 0 ? "" : char;
    }
  }
  finish();
  return result;
}
