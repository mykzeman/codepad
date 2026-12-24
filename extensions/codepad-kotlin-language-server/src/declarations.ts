import { tokenize, type Token } from "./lexer";

export type DeclarationKind =
  | "class"
  | "interface"
  | "object"
  | "enum"
  | "enumEntry"
  | "function"
  | "constructor"
  | "property"
  | "typealias";

export interface Declaration {
  /** As written in the source, so a backticked name keeps its backticks and can be inserted as a reference. */
  readonly name: string;
  readonly kind: DeclarationKind;
  /** The part of the signature after the name, e.g. "(a: Int): String" or ": Int". */
  readonly detail?: string;
  /** Offsets of the whole declaration including modifiers and body, end exclusive. */
  readonly start: number;
  readonly end: number;
  readonly nameStart: number;
  readonly nameEnd: number;
  readonly children: readonly Declaration[];
}

/**
 * Finds the declarations in a Kotlin file: top-level ones, and class
 * members nested under their class. Function bodies and initializers are
 * skipped over, so locals are not reported.
 *
 * This is not a full Kotlin parser and does not report syntax errors.
 * Anything it doesn't recognise is stepped over.
 */
export function parseDeclarations(source: string): Declaration[] {
  return new Parser(tokenize(source)).parseFile();
}

const MODIFIERS = new Set([
  "abstract", "actual", "annotation", "companion", "const", "crossinline", "data", "enum", "expect", "external",
  "final", "infix", "inline", "inner", "internal", "lateinit", "noinline", "open", "operator", "override",
  "private", "protected", "public", "sealed", "suspend", "tailrec", "value", "vararg",
]);

const CLOSERS = new Map([["(", ")"], ["[", "]"], ["{", "}"]]);

/** A line ending in one of these carries on to the next line. */
const CONTINUES_AFTER = new Set([
  "=", "->", ".", "?.", "?:", "::", ":", ",", "&&", "||", "==", "!=", "===", "!==", "<", "<=", "+", "-", "*", "/",
  "%", "+=", "-=", "*=", "/=", "%=", "..", "..<", "!", "&", "as", "in", "is", "else", "return", "throw", "do", "try",
]);

/** A line starting with one of these carries on from the previous line. */
const CONTINUES_BEFORE = new Set([".", "?.", "?:", "&&", "||", "as", "else", "catch", "finally"]);

const HEADER_CONTINUES_BEFORE = new Set([":", "=", "{", "where", "."]);

class Parser {
  private pos = 0;

  constructor(private readonly tokens: readonly Token[]) {}

  parseFile(): Declaration[] {
    const declarations: Declaration[] = [];
    while (this.pos < this.tokens.length) {
      this.parseMembers(declarations);
      this.pos++; // A stray "}".
    }
    return declarations;
  }

  /** Parses declarations into `out` up to, not including, an unmatched "}" or the end of the file. */
  private parseMembers(out: Declaration[]): void {
    while (this.pos < this.tokens.length && !this.at("}")) {
      const start = this.pos;
      const modifiers = this.skipModifiers();
      if (!this.parseDeclaration(start, modifiers, out) && this.pos === start) {
        this.skipOne();
      }
    }
  }

  /** Returns false, having consumed nothing, if there is no declaration here. */
  private parseDeclaration(start: number, modifiers: ReadonlySet<string>, out: Declaration[]): boolean {
    switch (this.text()) {
      case "package":
      case "import":
        this.pos++;
        while (this.pos < this.tokens.length && !this.tokens[this.pos].newlineBefore && !this.at(";")) {
          this.pos++;
        }
        return true;
      case "class":
      case "interface":
        this.parseClass(start, modifiers, out);
        return true;
      case "object":
        this.parseObject(start, modifiers, out);
        return true;
      case "fun":
        if (this.text(1) === "interface") {
          this.pos++;
          this.parseClass(start, modifiers, out);
        } else {
          this.parseFunction(start, out);
        }
        return true;
      case "val":
      case "var":
        this.parseProperty(start, out);
        return true;
      case "typealias":
        this.parseTypeAlias(start, out);
        return true;
      case "constructor":
        if (this.text(1) !== "(") {
          return false;
        }
        this.parseConstructor(start, out);
        return true;
      default:
        return false;
    }
  }

  private parseClass(start: number, modifiers: ReadonlySet<string>, out: Declaration[]): void {
    const isInterface = this.at("interface");
    this.pos++;
    const name = this.takeName();
    if (!name) {
      return;
    }
    const children: Declaration[] = [];
    const detailStart = this.pos;
    this.skipTypeArguments();

    // Primary constructor, possibly `@Inject internal constructor(...)`.
    const beforeConstructor = this.pos;
    this.skipModifiers();
    if (this.at("constructor")) {
      this.pos++;
    } else {
      this.pos = beforeConstructor;
    }
    if (this.at("(") && (this.pos !== beforeConstructor || !this.tokens[this.pos].newlineBefore)) {
      const open = this.pos;
      this.skipGroup();
      this.parseConstructorProperties(open + 1, this.pos, children);
    }

    this.skipHeader();
    const detail = this.textBetween(detailStart, this.pos);
    this.parseClassBody(modifiers.has("enum"), children);
    const kind = isInterface ? "interface" : modifiers.has("enum") ? "enum" : "class";
    out.push(this.declaration(kind, name, start, detail, children));
  }

  private parseObject(start: number, modifiers: ReadonlySet<string>, out: Declaration[]): void {
    const keyword = this.tokens[this.pos++];
    const name = this.takeName();
    const detailStart = this.pos;
    this.skipHeader();
    const detail = this.textBetween(detailStart, this.pos);
    const children: Declaration[] = [];
    this.parseClassBody(false, children);

    if (name) {
      out.push(this.declaration("object", name, start, detail, children));
    } else if (modifiers.has("companion")) {
      out.push({ ...this.declaration("object", keyword, start, detail, children), name: "Companion" });
    }
    // Otherwise it's an anonymous object expression, which declares nothing.
  }

  private parseClassBody(isEnum: boolean, out: Declaration[]): void {
    if (!this.at("{")) {
      return;
    }
    this.pos++;
    if (isEnum) {
      this.parseEnumEntries(out);
    }
    this.parseMembers(out);
    if (this.at("}")) {
      this.pos++;
    }
  }

  private parseEnumEntries(out: Declaration[]): void {
    while (this.pos < this.tokens.length) {
      const start = this.pos;
      while (this.at("@")) {
        this.skipAnnotation();
      }
      if (this.tokens[this.pos]?.kind !== "identifier" || !this.looksLikeEnumEntry()) {
        this.pos = start;
        return;
      }
      const name = this.tokens[this.pos++];
      const detailStart = this.pos;
      if (this.at("(")) {
        this.skipGroup();
      }
      const detail = this.textBetween(detailStart, this.pos);
      const children: Declaration[] = [];
      this.parseClassBody(false, children);
      out.push(this.declaration("enumEntry", name, start, detail, children));
      if (!this.at(",")) {
        return;
      }
      this.pos++;
    }
  }

  /** Tells the entry `A` from a member such as `private val x` when the ";" between them is missing. */
  private looksLikeEnumEntry(): boolean {
    const next = this.tokens[this.pos + 1];
    return !next || next.newlineBefore || [",", ";", "(", "{", "}"].includes(next.text);
  }

  /** `val`/`var` parameters of a primary constructor are properties of the class. */
  private parseConstructorProperties(from: number, to: number, out: Declaration[]): void {
    const resume = this.pos;
    this.pos = from;
    while (this.pos < to && !this.at(")")) {
      const start = this.pos;
      this.skipModifiers();
      const isProperty = this.at("val") || this.at("var");
      if (isProperty) {
        this.pos++;
      }
      const name = this.tokens[this.pos]?.kind === "identifier" && this.pos < to ? this.tokens[this.pos++] : undefined;
      const detailStart = this.pos;
      while (this.pos < to && !this.at(",") && !this.at(")") && !this.at("=")) {
        if (this.at("<")) {
          this.skipTypeArguments();
        } else {
          this.skipOne();
        }
      }
      const detail = this.textBetween(detailStart, Math.min(this.pos, to));
      while (this.pos < to && !this.at(",") && !this.at(")")) {
        this.skipOne();
      }
      if (isProperty && name) {
        out.push(this.declaration("property", name, start, detail, []));
      }
      if (this.at(",") || this.pos === start) {
        this.pos++;
      }
    }
    this.pos = resume;
  }

  private parseConstructor(start: number, out: Declaration[]): void {
    const keyword = this.tokens[this.pos++];
    const detailStart = this.pos;
    this.skipGroup();
    const detail = this.textBetween(detailStart, this.pos);
    this.skipHeader(); // `: this(...)` or `: super(...)`
    if (this.at("{")) {
      this.skipGroup();
    }
    out.push(this.declaration("constructor", keyword, start, detail, []));
  }

  private parseFunction(start: number, out: Declaration[]): void {
    this.pos++;
    this.skipTypeArguments();
    const name = this.takeCallableName();
    const detailStart = this.pos;
    if (this.at("(")) {
      this.skipGroup();
    }
    this.skipHeader();
    const detail = this.textBetween(detailStart, this.pos);
    this.skipBody();
    if (name) {
      out.push(this.declaration("function", name, start, detail, []));
    }
  }

  private parseProperty(start: number, out: Declaration[]): void {
    this.pos++;
    this.skipTypeArguments();

    // Destructuring, which is legal at the top level of a .kts script.
    if (this.at("(")) {
      const open = this.pos;
      this.skipGroup();
      const close = this.pos;
      this.skipInitializer();
      for (let i = open + 1; i < close; i++) {
        const isName = this.tokens[i].kind === "identifier" && ["(", ","].includes(this.tokens[i - 1].text);
        if (isName && this.tokens[i].text !== "_") {
          out.push(this.declaration("property", this.tokens[i], i, undefined, []));
        }
      }
      return;
    }

    const name = this.takeCallableName();
    if (!name) {
      return;
    }
    const detailStart = this.pos;
    this.skipHeader(() => this.at("by") || this.atAccessor());
    const detail = this.textBetween(detailStart, this.pos);
    this.skipInitializer();
    while (this.atAccessor()) {
      this.skipModifiers();
      this.pos++;
      if (this.at("(")) {
        this.skipGroup();
        this.skipHeader();
        this.skipBody();
      }
    }
    out.push(this.declaration("property", name, start, detail, []));
  }

  private parseTypeAlias(start: number, out: Declaration[]): void {
    this.pos++;
    const name = this.takeName();
    if (!name) {
      return;
    }
    const detailStart = this.pos;
    this.skipTypeArguments();
    if (this.at("=")) {
      this.pos++;
      this.skipHeader();
    }
    out.push(this.declaration("typealias", name, start, this.textBetween(detailStart, this.pos), []));
  }

  /** At `get`/`set`, optionally with modifiers, as in `private set`. */
  private atAccessor(): boolean {
    const resume = this.pos;
    this.skipModifiers();
    const keyword = this.text();
    const next = this.tokens[this.pos + 1];
    const bare = !next || next.newlineBefore || next.text === ";" || next.text === "}";
    const result = (keyword === "get" || keyword === "set") && (bare || next.text === "(");
    this.pos = resume;
    return result;
  }

  // --- Names ---

  private takeName(): Token | undefined {
    const token = this.tokens[this.pos];
    if (token?.kind !== "identifier" || token.newlineBefore) {
      return undefined;
    }
    this.pos++;
    return token;
  }

  /** Reads `name`, or the name after a receiver as in `Map<K, V>?.name` and `(() -> Unit).name`. */
  private takeCallableName(): Token | undefined {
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
  private skipModifiers(): Set<string> {
    const seen = new Set<string>();
    for (;;) {
      if (this.at("@")) {
        this.skipAnnotation();
      } else if (MODIFIERS.has(this.text())) {
        seen.add(this.text());
        this.pos++;
      } else {
        return seen;
      }
    }
  }

  private skipAnnotation(): void {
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

  private skipTypeArguments(): void {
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
  private skipHeader(stop: () => boolean = () => false): void {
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

  private skipBody(): void {
    if (this.at("{")) {
      this.skipGroup();
    } else {
      this.skipInitializer();
    }
  }

  private skipInitializer(): void {
    if (this.at("=") || this.at("by")) {
      this.skipExpression();
    }
  }

  /** Skips the "=" or `by` we are at, and the expression after it. */
  private skipExpression(): void {
    this.pos++;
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

  private continuesLine(continuesBefore: ReadonlySet<string>): boolean {
    return continuesBefore.has(this.text()) || CONTINUES_AFTER.has(this.text(-1)) || this.text(-1) === "by";
  }

  /**
   * At something that can only be a declaration, not an expression like
   * `object : Foo {}` or `fun(x) = x`. `val` is ambiguous inside
   * parentheses, where it may be a constructor parameter.
   */
  private atNamedDeclaration({ orProperty }: { orProperty: boolean }): boolean {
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

  private skipOne(): void {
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
  private skipGroup(): void {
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

  private text(offset = 0): string {
    return this.tokens[this.pos + offset]?.text ?? "";
  }

  private at(text: string): boolean {
    return this.text() === text;
  }

  /** Source text of a token range with comments dropped and whitespace collapsed. */
  private textBetween(from: number, to: number): string | undefined {
    let result = "";
    for (let i = from; i < to; i++) {
      const gap = i > from && this.tokens[i].start > this.tokens[i - 1].end;
      result += (gap ? " " : "") + this.tokens[i].text;
    }
    return result || undefined;
  }

  private declaration(
    kind: DeclarationKind,
    name: Token,
    start: number,
    detail: string | undefined,
    children: readonly Declaration[],
  ): Declaration {
    return {
      name: name.text,
      kind,
      detail,
      start: this.tokens[start].start,
      end: this.tokens[this.pos - 1].end,
      nameStart: name.start,
      nameEnd: name.end,
      children,
    };
  }
}
