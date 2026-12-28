import { blanked, tokenize } from "./lines";
import type { FileSymbol } from "./references";

const LITERAL_OR_COMMENT =
  /--\[(?<comment>=*)\[[\s\S]*?\]\k<comment>\]|--[^\n]*|\[(?<string>=*)\[[\s\S]*?\]\k<string>\]|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`/g;
const TOKEN = /[A-Za-z_]\w*|\d[\w.]*|[=~<>]=|\.{2,3}|\S/g;
const NAME = /^[A-Za-z_]\w*$/;
const OPENERS: readonly string[] = ["function", "do", "if", "repeat", "(", "[", "{"];
const CLOSERS: readonly string[] = ["end", "until", ")", "]", "}"];
/** After one of these an "if" is Luau's expression form, which has no "end". */
const BEFORE_EXPRESSION = /^(?:[=(,{[+\-*/%^<>#]|[=~<>]=|\.\.|return|and|or|not)$/;

interface Entry {
  readonly name: string;
  readonly line: number;
  kind: string;
  readonly children: FileSymbol[];
}

/**
 * Finds the functions, variables and table members a Lua file declares
 * outside any function or block. `function Player:jump()` and
 * `Player.speed = 5` are listed as members of Player.
 */
export function scanLua(text: string): FileSymbol[] {
  const code = text.replace(LITERAL_OR_COMMENT, (match) => blanked(match, match.startsWith("--") ? " " : " 0 "));
  const { tokens, lines } = tokenize(code, TOKEN);
  const symbols: Entry[] = [];
  let depth = 0;

  const add = (path: readonly string[], kind: string, at: number): void => {
    const name = path[path.length - 1];
    const line = lines[at];
    let entry = symbols.find((s) => s.name === path[0]);
    if (path.length === 1) {
      if (!entry) {
        symbols.push({ name, line, kind, children: [] });
      }
      return;
    }
    if (!entry) {
      // Such as love in "function love.update(dt)", which this file doesn't declare.
      entry = { name: path[0], line, kind: "Table", children: [] };
      symbols.push(entry);
    }
    if (!entry.children.some((child) => child.name === name)) {
      entry.children.push({ name, line, kind });
    }
  };

  /** Reads "a", "a.b" or "a:b" and returns the names and where they end. */
  const readPath = (start: number): { path: string[]; end: number } => {
    const path: string[] = [];
    let end = start;
    while (NAME.test(tokens[end] ?? "")) {
      path.push(tokens[end++]);
      if ((tokens[end] !== "." && tokens[end] !== ":") || !NAME.test(tokens[end + 1] ?? "")) {
        break;
      }
      end++;
    }
    return { path, end };
  };

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const previous = tokens[i - 1] ?? "";

    if (depth === 0 && token === "function") {
      const { path } = readPath(i + 1);
      if (path.length > 0) {
        add(path, path.length > 1 ? "Method" : "Function", i + 1);
      }
    } else if (depth === 0 && token === "local" && tokens[i + 1] !== "function") {
      i = readLocals(tokens, i + 1, (name, at) => add([name], "Variable", at)) - 1;
      continue;
    } else if (depth === 0 && token === "type" && NAME.test(tokens[i + 1] ?? "") && /^[=<]$/.test(tokens[i + 2] ?? "")) {
      add([tokens[i + 1]], "Type", i + 1); // Luau: type Point = { ... }
      i++;
      continue;
    } else if (depth === 0 && NAME.test(token) && !OPENERS.includes(token) && !CLOSERS.includes(token)) {
      const { path, end } = readPath(i);
      if (tokens[end] === "=" && previous !== "for" && previous !== "," && previous !== "." && previous !== ":") {
        add(path, path.length > 1 ? "Field" : "Variable", i);
      }
      i = end - 1;
      continue;
    }

    if (OPENERS.includes(token) && !(token === "if" && BEFORE_EXPRESSION.test(previous))) {
      depth++;
    } else if (CLOSERS.includes(token)) {
      depth = Math.max(0, depth - 1);
    }
  }
  return symbols.map(({ children, ...symbol }) => (children.length > 0 ? { ...symbol, children } : symbol));
}

/** Reads the names in "local a <const>, b: number = ...", returning where they end. */
function readLocals(tokens: readonly string[], start: number, add: (name: string, at: number) => void): number {
  let i = start;
  while (NAME.test(tokens[i] ?? "")) {
    add(tokens[i], i);
    i++;
    if (tokens[i] === "<") {
      i += 3;
    }
    if (tokens[i] === ":") {
      i++;
      while (NAME.test(tokens[i] ?? "")) {
        i++;
        if (tokens[i] !== ".") {
          break;
        }
        i++;
      }
    }
    if (tokens[i] !== ",") {
      break;
    }
    i++;
  }
  return i;
}
