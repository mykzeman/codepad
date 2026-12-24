/**
 * Kotlin lexer. Never throws: it runs on every edit, so half-typed code is
 * the normal case rather than the exception. Comments and whitespace are
 * dropped; whether a newline preceded a token is kept, because Kotlin uses
 * newlines to end statements.
 */

export type TokenKind = "identifier" | "keyword" | "number" | "string" | "char" | "operator";

export interface Token {
  readonly kind: TokenKind;
  readonly text: string;
  /** Offsets into the source, end exclusive. */
  readonly start: number;
  readonly end: number;
  readonly newlineBefore: boolean;
}

/**
 * Hard keywords only. Soft keywords and modifiers (`data`, `by`, `get`,
 * `constructor`, ...) are legal names, so they lex as identifiers and the
 * parser decides from context.
 */
const HARD_KEYWORDS = new Set([
  "as", "break", "class", "continue", "do", "else", "false", "for", "fun", "if", "in", "interface", "is",
  "null", "object", "package", "return", "super", "this", "throw", "true", "try", "typealias", "typeof",
  "val", "var", "when", "while",
]);

/**
 * Longest first. `>=` and `>>` are deliberately absent: `val x: List<Int>= y`
 * needs the `>` on its own to close the type arguments.
 */
const OPERATORS = [
  "===", "!==", "..<",
  "->", "?.", "?:", "::", "&&", "||", "==", "!=", "<=", "++", "--", "+=", "-=", "*=", "/=", "%=", "..", "!!",
];

const IDENTIFIER = /[\p{L}\p{Nl}_][\p{L}\p{Nl}\p{Nd}_]*/uy;
const QUOTED_IDENTIFIER = /`[^`\r\n]+`/y;
const NUMBER = /0[xX][\da-fA-F_]+[uU]?L?|0[bB][01_]+[uU]?L?|(?:\d[\d_]*)?\.?\d[\d_]*(?:[eE][+-]?\d[\d_]*)?(?:[fF]|[uU]?L?)/y;
const CHAR = /'(?:\\u[\da-fA-F]{4}|\\.|[^'\\\r\n])*'?/y;

/** Strings nested inside string templates deeper than this are treated as unterminated, to bound recursion. */
const MAX_TEMPLATE_DEPTH = 64;

export function tokenize(source: string): Token[] {
  return new Lexer(source).run();
}

class Lexer {
  /** String start -> end. Recovery can revisit a nested string, and without this that is exponential. */
  private readonly stringEnds = new Map<number, number>();

  constructor(private readonly source: string) {}

  run(): Token[] {
    const { source } = this;
    const tokens: Token[] = [];
    let newlineBefore = false;
    let pos = source.startsWith("#!") ? this.lineEnd(0) : 0;

    while (pos < source.length) {
      const afterTrivia = this.skipTrivia(pos);
      if (afterTrivia > pos) {
        newlineBefore ||= /[\r\n]/.test(source.slice(pos, afterTrivia));
        pos = afterTrivia;
        continue;
      }

      const [kind, end] = this.scan(pos);
      tokens.push({ kind, text: source.slice(pos, end), start: pos, end, newlineBefore });
      newlineBefore = false;
      pos = end;
    }
    return tokens;
  }

  private scan(pos: number): [TokenKind, number] {
    const c = this.source[pos];
    if (c === '"') {
      return ["string", this.stringEnd(pos, 0)];
    }
    if (c === "'") {
      return ["char", this.match(CHAR, pos) ?? pos + 1];
    }
    if (c === "`") {
      const end = this.match(QUOTED_IDENTIFIER, pos);
      return end === undefined ? ["operator", pos + 1] : ["identifier", end];
    }
    if (/\d/.test(c) || (c === "." && /\d/.test(this.source[pos + 1] ?? ""))) {
      return ["number", this.match(NUMBER, pos) ?? pos + 1];
    }
    const identifierEnd = this.match(IDENTIFIER, pos);
    if (identifierEnd !== undefined) {
      return [HARD_KEYWORDS.has(this.source.slice(pos, identifierEnd)) ? "keyword" : "identifier", identifierEnd];
    }
    const operator = OPERATORS.find((op) => this.source.startsWith(op, pos));
    return ["operator", pos + (operator?.length ?? 1)];
  }

  /** Skips one run of whitespace or one comment; returns pos unchanged if there is neither. */
  private skipTrivia(pos: number): number {
    const { source } = this;
    if (source.startsWith("//", pos)) {
      return this.lineEnd(pos);
    }
    if (source.startsWith("/*", pos)) {
      // Kotlin block comments nest, unlike Java's.
      let depth = 1;
      let i = pos + 2;
      while (i < source.length && depth > 0) {
        if (source.startsWith("/*", i)) {
          depth++;
          i += 2;
        } else if (source.startsWith("*/", i)) {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      return Math.min(i, source.length);
    }
    while (pos < source.length && /[\s\uFEFF]/.test(source[pos])) {
      pos++;
    }
    return pos;
  }

  private stringEnd(start: number, depth: number): number {
    const known = this.stringEnds.get(start);
    if (known !== undefined) {
      return known;
    }
    const end = this.source.startsWith('"""', start) ? this.rawStringEnd(start, depth) : this.lineStringEnd(start, depth);
    this.stringEnds.set(start, end);
    return end;
  }

  private lineStringEnd(start: number, depth: number): number {
    const { source } = this;
    let i = start + 1;
    while (i < source.length && source[i] !== "\n" && source[i] !== "\r") {
      if (source[i] === '"') {
        return i + 1;
      }
      if (source[i] === "\\") {
        // A trailing backslash doesn't escape the newline.
        i += /[\r\n]/.test(source[i + 1] ?? "") ? 1 : 2;
      } else if (source.startsWith("${", i)) {
        const end = this.templateEnd(i, depth);
        if (end === undefined) {
          break;
        }
        i = end;
      } else {
        i++;
      }
    }
    // Unterminated. End at the line the string began on, so that a
    // half-typed `"${` can't swallow the rest of the file.
    return this.lineEnd(start);
  }

  private rawStringEnd(start: number, depth: number): number {
    const { source } = this;
    let i = start + 3;
    while (i < source.length) {
      if (source.startsWith('"""', i)) {
        i += 3;
        // `""""` at the end is a quote followed by the terminator.
        while (source[i] === '"') {
          i++;
        }
        return i;
      }
      i = (source.startsWith("${", i) ? this.templateEnd(i, depth) : undefined) ?? i + 1;
    }
    return source.length;
  }

  /** End of the `${...}` starting at pos, or undefined if it never closes. */
  private templateEnd(pos: number, depth: number): number | undefined {
    if (depth >= MAX_TEMPLATE_DEPTH) {
      return undefined;
    }
    let braces = 1;
    let i = pos + 2;
    while (i < this.source.length) {
      const afterTrivia = this.skipTrivia(i);
      if (afterTrivia > i) {
        i = afterTrivia;
        continue;
      }
      if (this.source[i] === '"') {
        i = this.stringEnd(i, depth + 1);
        continue;
      }
      if (this.source[i] === "{") {
        braces++;
      } else if (this.source[i] === "}" && --braces === 0) {
        return i + 1;
      }
      i = this.scan(i)[1];
    }
    return undefined;
  }

  private lineEnd(pos: number): number {
    while (pos < this.source.length && this.source[pos] !== "\n" && this.source[pos] !== "\r") {
      pos++;
    }
    return pos;
  }

  private match(pattern: RegExp, pos: number): number | undefined {
    pattern.lastIndex = pos;
    return pattern.test(this.source) ? pattern.lastIndex : undefined;
  }
}
