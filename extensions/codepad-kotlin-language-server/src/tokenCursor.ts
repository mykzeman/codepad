import { tokenize, type Token } from "./lexer";

const MODIFIERS = new Set([
  "abstract", "actual", "annotation", "companion", "const", "crossinline", "data", "enum", "expect", "external",
  "final", "infix", "inline", "inner", "internal", "lateinit", "noinline", "open", "operator", "override",
  "private", "protected", "public", "sealed", "suspend", "tailrec", "value", "vararg",
]);

const DECLARATION_KEYWORDS = new Set(["class", "interface", "object", "fun", "val", "var", "typealias"]);

const CLOSERS = new Map([["(", ")"], ["[", "]"], ["{", "}"]]);

/** A line ending in one of these carries on to the next line. */
const CONTINUES_AFTER = new Set([
  "=", "->", ".", "?.", "?:", "::", ":", ",", "&&", "||", "==", "!=", "===", "!==", "<", "<=", "+", "-", "*", "/",
  "%", "+=", "-=", "*=", "/=", "%=", "..", "..<", "!", "&", "as", "in", "is", "else", "return", "throw", "do", "try",
]);

/** A line starting with one of these carries on from the previous line. */
const CONTINUES_BEFORE = new Set([".", "?.", "?:", "&&", "||", "as", "else", "catch", "finally"]);

const HEADER_CONTINUES_BEFORE = new Set([":", "=", "{", "where", "."]);

export interface Parameter {
  readonly name: Token;
  /** The type as written, including its colon. */
  readonly detail?: string;
  /** Declared with `val` or `var`, making it a property of the class. */
  readonly isProperty: boolean;
  /** Token range including modifiers and default value, end exclusive. */
  readonly from: number;
  readonly to: number;
}

/**
 * A position in a Kotlin file's tokens, and the means to read or step over
 * the constructs there. Everything here tolerates incomplete code.
 */
export abstract class TokenCursor {
  protected readonly tokens: readonly Token[];
  protected pos = 0;

  constructor(protected readonly source: string) {
    this.tokens = tokenize(source);
  }

  /** At `get`/`set`, optionally with modifiers, as in `private set`. */
  protected atAccessor(): boolean {
    const resume = this.pos;
    this.skipModifiers();
    const keyword = this.text();
    const next = this.tokens[this.pos + 1];
    const bare = !next || next.newlineBefore || next.text === ";" || next.text === "}";
    const result = (keyword === "get" || keyword === "set") && (bare || next.text === "(");
    this.pos = resume;
    return result;
  }

  // --- Headers ---

  /**
   * Skips everything between a class's name and its body: type parameters,
   * primary constructor and supertypes. Returns the constructor's parameters.
   */
  protected skipClassHeader(): Parameter[] {
    this.skipTypeArguments();
    // The constructor may be spelled out, as in `@Inject internal constructor(...)`.
    const start = this.pos;
    this.skipModifiers();
    if (this.at("constructor")) {
      this.pos++;
    } else {
      this.pos = start;
    }
    let parameters: Parameter[] = [];
    if (this.at("(") && (this.pos !== start || !this.tokens[this.pos].newlineBefore)) {
      const open = this.pos;
      this.skipGroup();
      parameters = this.readParameters(open, this.pos);
    }
    this.skipHeader();
    return parameters;
  }

  /**
   * Reads the parameter list in the token range [open, end), where `open` is
   * at its "(". Also reads destructuring patterns, which look the same.
   * Leaves the position unchanged.
   */
  protected readParameters(open: number, end: number): Parameter[] {
    const resume = this.pos;
    const parameters: Parameter[] = [];
    this.pos = open + 1;
    while (this.pos < end && !this.at(")")) {
      const from = this.pos;
      this.skipModifiers();
      const isProperty = this.at("val") || this.at("var");
      if (isProperty) {
        this.pos++;
      }
      const name = this.pos < end && this.tokens[this.pos].kind === "identifier" ? this.tokens[this.pos++] : undefined;
      const detailStart = this.pos;
      while (this.pos < end && !this.at(",") && !this.at(")") && !this.at("=")) {
        if (this.at("<")) {
          this.skipTypeArguments();
        } else {
          this.skipOne();
        }
      }
      const detail = this.textBetween(detailStart, Math.min(this.pos, end));
      while (this.pos < end && !this.at(",") && !this.at(")")) {
        this.skipOne();
      }
      if (name && name.text !== "_") {
        parameters.push({ name, detail, isProperty, from, to: Math.min(this.pos, end) });
      }
      if (this.at(",") || this.pos === from) {
        this.pos++;
      }
    }
    this.pos = resume;
    return parameters;
  }

  // --- Names ---

  protected takeName(): Token | undefined {
    const token = this.tokens[this.pos];
    if (token?.kind !== "identifier" || token.newlineBefore) {
      return undefined;
    }
    this.pos++;
    return token;
  }

  /** Reads `name`, or the name after a receiver as in `Map<K, V>?.name` and `(() -> Unit).name`. */
  protected takeCallableName(): Token | undefined {
    while (this.at("@")) {
      this.skipAnnotation();
    }
    for (;;) {
      let name: Token | undefined;
      if (this.at("(")) {
        const open = this.pos;
        this.skipGroup();
        if (!this.at(".") && !this.at("?.") && !this.at("?")) {
          this.pos = open; // Parameters of an anonymous function, not a receiver.
          return undefined;
        }
      } else {
        name = this.takeName();
        if (!name) {
          return undefined;
        }
      }
      this.skipTypeArguments();
      while (this.at("?")) {
        this.pos++;
      }
      if (!this.at(".") && !this.at("?.")) {
        return name;
      }
      this.pos++;
    }
  }

  // --- Skipping ---

  /** Skips modifiers and annotations, returning the modifiers seen. */
  protected skipModifiers(): Set<string> {
    const seen = new Set<string>();
    for (;;) {
      if (this.at("@")) {
        this.skipAnnotation();
      } else if (this.atModifier()) {
        seen.add(this.text());
        this.pos++;
      } else {
        return seen;
      }
    }
  }

  /** Modifiers are legal names too: `value` is one in `value class A`, but not in `set(value)` or `value in xs`. */
  private atModifier(): boolean {
    const next = this.tokens[this.pos + 1];
    return (
      MODIFIERS.has(this.text()) &&
      next !== undefined &&
      (next.kind === "identifier" || next.text === "@" || DECLARATION_KEYWORDS.has(next.text))
    );
  }

  protected skipAnnotation(): void {
    this.pos++;
    // Use-site target: `@get:Rule`, `@file:[A B]`.
    if (this.text(1) === ":") {
      this.pos += 2;
    }
    if (this.at("[")) {
      this.skipGroup();
      return;
    }
    while (this.takeName() && this.at(".")) {
      this.pos++;
    }
    this.skipTypeArguments();
    // `@A (x)` with a space annotates a parenthesised type; `@A(x)` has arguments.
    if (this.at("(") && this.tokens[this.pos].start === this.tokens[this.pos - 1].end) {
      this.skipGroup();
    }
  }

  protected skipTypeArguments(): void {
    if (!this.at("<")) {
      return;
    }
    let depth = 0;
    while (this.pos < this.tokens.length) {
      const { text, kind } = this.tokens[this.pos];
      if (text === "(" || text === "[") {
        this.skipGroup();
        continue;
      }
      if (text === "{" || text === "}" || text === ")" || text === ";" || text === "=" || (kind === "keyword" && text !== "in")) {
        return; // Never closed.
      }
      this.pos++;
      if (text === "<") {
        depth++;
      } else if (text === ">" && --depth === 0) {
        return;
      }
    }
  }

  /** Skips return types, supertypes and `where` clauses, up to a body, "=", or the end of the declaration. */
  protected skipHeader(stop: () => boolean = () => false): void {
    const first = this.pos;
    while (this.pos < this.tokens.length) {
      const token = this.tokens[this.pos];
      if (["{", "}", "=", ";", ",", ")"].includes(token.text) && !(token.text === "," && this.pos > first)) {
        return;
      }
      if (stop()) {
        return;
      }
      if (
        token.newlineBefore &&
        (!this.continuesLine(HEADER_CONTINUES_BEFORE) || this.atNamedDeclaration({ orProperty: true }))
      ) {
        return;
      }
      if (token.text === "<") {
        this.skipTypeArguments();
      } else {
        this.skipOne();
      }
    }
  }

  protected skipBody(): void {
    if (this.at("{")) {
      this.skipGroup();
    } else {
      this.skipInitializer();
    }
  }

  protected skipInitializer(): void {
    if (this.at("=") || this.at("by")) {
      this.skipExpression();
    }
  }

  /** Skips the "=" or `by` we are at, and the expression after it. */
  protected skipExpression(): void {
    this.pos++;
    this.skipStatement();
  }

  /** Skips an expression, or a statement that isn't a declaration, starting here or on the next line. */
  protected skipStatement(): void {
    // `= @Suppress("...")` with the expression itself on the next line.
    while (this.at("@") && !this.atNamedDeclaration({ orProperty: true })) {
      this.skipAnnotation();
    }
    let first = true;
    // `if (x)` and friends are followed by a statement that may be on the next line.
    let afterCondition = false;
    while (this.pos < this.tokens.length) {
      const token = this.tokens[this.pos];
      if (["}", ")", "]", ";"].includes(token.text)) {
        return;
      }
      if (token.newlineBefore) {
        if (this.atNamedDeclaration({ orProperty: true })) {
          return; // The value isn't finished yet, as in `val x =` or `val x = foo(1,`.
        }
        if (!first && !afterCondition && !this.continuesLine(CONTINUES_BEFORE)) {
          return;
        }
      }
      first = false;
      afterCondition = false;
      if (["if", "for", "while"].includes(token.text) && this.text(1) === "(") {
        this.pos++;
        this.skipGroup();
        afterCondition = true;
      } else {
        this.skipOne();
      }
    }
  }

  protected continuesLine(continuesBefore: ReadonlySet<string>): boolean {
    return continuesBefore.has(this.text()) || this.isUnfinished();
  }

  /** The previous token needs something after it, like "=" or "+". */
  protected isUnfinished(): boolean {
    return CONTINUES_AFTER.has(this.text(-1)) || this.text(-1) === "by";
  }

  /**
   * At something that can only be a declaration, not an expression like
   * `object : Foo {}` or `fun(x) = x`. `val` is ambiguous inside
   * parentheses, where it may be a constructor parameter.
   */
  protected atNamedDeclaration({ orProperty }: { orProperty: boolean }): boolean {
    const resume = this.pos;
    const isCompanion = this.skipModifiers().has("companion");
    const keyword = this.text();
    const next = this.tokens[this.pos + 1];
    this.pos = resume;
    if (keyword === "val" || keyword === "var") {
      return orProperty;
    }
    if (["class", "interface", "typealias"].includes(keyword)) {
      return true;
    }
    return (keyword === "fun" || keyword === "object") && (isCompanion || next?.kind === "identifier" || next?.text === "<");
  }

  protected skipOne(): void {
    if (CLOSERS.has(this.text())) {
      this.skipGroup();
    } else {
      this.pos++;
    }
  }

  /**
   * Skips the bracketed group we are at. When brackets don't match, "}" wins
   * over "(" and "[": braces delimit declarations, so losing track of one
   * does far more damage than an unclosed parenthesis.
   */
  protected skipGroup(): void {
    const closers: string[] = [];
    while (this.pos < this.tokens.length) {
      const { text, newlineBefore } = this.tokens[this.pos];
      const closer = CLOSERS.get(text);
      if (closer) {
        closers.push(closer);
      } else if (text === "}" || text === ")" || text === "]") {
        const match = closers.lastIndexOf(text);
        if (text === "}" && match === -1) {
          return; // Closes something outside this group, which was never closed.
        }
        if (match > closers.lastIndexOf("}") || text === "}") {
          closers.length = match;
        }
        if (closers.length === 0) {
          this.pos++;
          return;
        }
      } else if (newlineBefore && !closers.includes("}") && this.atNamedDeclaration({ orProperty: false })) {
        return; // `fun foo(` followed by the next declaration.
      }
      this.pos++;
    }
  }

  // --- Tokens ---

  protected text(offset = 0): string {
    return this.tokens[this.pos + offset]?.text ?? "";
  }

  protected at(text: string): boolean {
    return this.text() === text;
  }

  /** Source text of a token range with comments dropped and whitespace collapsed. */
  protected textBetween(from: number, to: number): string | undefined {
    let result = "";
    for (let i = from; i < to; i++) {
      const gap = i > from && this.tokens[i].start > this.tokens[i - 1].end;
      result += (gap ? " " : "") + this.tokens[i].text;
    }
    return result || undefined;
  }
}
