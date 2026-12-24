import { TokenCursor, type Parameter } from "./tokenCursor";

export type LocalKind = "variable" | "parameter" | "function" | "class" | "property";

export interface Local {
  /** As written in the source, including any backticks. */
  readonly name: string;
  readonly kind: LocalKind;
  /** The part of the signature after the name, e.g. ": Int". */
  readonly detail?: string;
}

/**
 * The names usable at an offset that parseDeclarations() doesn't report:
 * local variables and functions, and parameters of functions, lambdas,
 * loops and so on. Nearest first; shadowed names are left out.
 *
 * The implicit lambda parameter `it` is not included, because whether it
 * exists depends on types.
 */
export function localsInScope(source: string, offset: number): Local[] {
  const names = new Set<string>();
  return new LocalFinder(source)
    .run()
    .filter((l) => l.after < offset && offset <= l.until && !l.except.some(([from, to]) => from <= offset && offset <= to))
    .sort((a, b) => b.after - a.after)
    .filter((l) => !names.has(l.name) && names.add(l.name))
    .map(({ name, kind, detail }) => ({ name, kind, detail }));
}

type OffsetRange = readonly [from: number, to: number];

interface ScopedLocal extends Local {
  /** Visible at offsets in (after, until], other than those in `except`. */
  readonly after: number;
  readonly until: number;
  readonly except: readonly OffsetRange[];
}

/** What a stretch of tokens is, which decides what a declaration there means. */
type Scope =
  /** Statements. A variable is visible from after its declaration to the end. */
  | { readonly kind: "code"; readonly until: number }
  /**
   * A class body, or the top level of a file. Members see each other
   * regardless of order, and are only reported for classes inside functions,
   * as parseDeclarations() covers the rest.
   */
  | {
      readonly kind: "members";
      readonly report: boolean;
      readonly after: number;
      readonly until: number;
      /** Where this body's primary constructor parameters can't be seen: collects its functions and nested classes. */
      readonly functions: OffsetRange[];
      inEnumEntries: boolean;
    }
  /** Somewhere no declaration can be, though there may be lambdas, e.g. a default argument. */
  | { readonly kind: "expression" };

const EXPRESSION: Scope = { kind: "expression" };

class LocalFinder extends TokenCursor {
  private readonly found: ScopedLocal[] = [];

  run(): ScopedLocal[] {
    this.walk(this.tokens.length, this.members({ report: false, after: 0, until: this.source.length }));
    return this.found;
  }

  /** Walks from the current position to the token index `end`. */
  private walk(end: number, scope: Scope): void {
    while (this.pos < end) {
      this.step(scope);
    }
    // Unbalanced brackets can carry a step past the end.
    this.pos = end;
  }

  private walkRange(from: number, end: number, scope: Scope): void {
    this.pos = from;
    this.walk(Math.max(from, end), scope);
  }

  /** Handles the construct at the current position, always moving forward. */
  private step(scope: Scope): void {
    const token = this.tokens[this.pos];
    const calls = this.text(1) === "(";

    if (scope.kind === "members" && scope.inEnumEntries && this.stepEnumEntries(scope)) {
      return;
    }
    if (token.text === "{") {
      this.walkBlock();
    } else if ((token.text === "val" || token.text === "var") && scope.kind !== "expression") {
      this.walkVariable(scope);
    } else if (token.text === "fun" && this.text(1) !== "interface") {
      this.walkFunction(scope);
    } else if (["class", "interface", "object"].includes(token.text) && this.text(-1) !== "::") {
      this.walkClass(scope);
    } else if (token.text === "when") {
      this.walkWhen();
    } else if (token.text === "for" && calls) {
      this.walkFor();
    } else if (token.text === "catch" && calls) {
      this.pos++;
      this.walkCallable("parameter");
    } else if (scope.kind === "members" && calls && (token.text === "constructor" || this.startsAccessor())) {
      const start = token.start;
      this.pos++;
      this.walkCallable("parameter");
      scope.functions.push([start, this.endOffset()]);
    } else {
      this.pos++;
    }
  }

  /** Returns false once past the entries. */
  private stepEnumEntries(scope: Scope & { kind: "members" }): boolean {
    if (this.at("(")) {
      const open = this.pos;
      this.skipGroup();
      this.walkRange(open + 1, this.pos, EXPRESSION);
      return true;
    }
    if (this.at("{")) {
      this.walkMembers({ report: false, isEnum: false });
      return true;
    }
    if (this.at(";") || this.tokens[this.pos].kind === "keyword") {
      scope.inEnumEntries = false;
    }
    return false;
  }

  /** `{ ... }` holding statements: a function body, branch, lambda, ... */
  private walkBlock(): void {
    const isDoBody = this.text(-1) === "do";
    const open = this.pos;
    this.skipGroup();
    const end = this.pos;
    let until = this.groupUntil(open, end);
    if (isDoBody && this.at("while") && this.text(1) === "(") {
      // The condition can use the body's variables.
      const condition = ++this.pos;
      this.skipGroup();
      until = this.groupUntil(condition, this.pos);
    }
    this.pos = open + 1;
    const parameters = this.lambdaParameters();
    this.addAll(parameters, "parameter", this.tokens[open].start, until);
    this.walkRange(open + 1, end, { kind: "code", until });
  }

  /** Reads `a, (b, c): Pair<X, Y> ->` at the current position; empty if that isn't what's here. */
  private lambdaParameters(): Pick<Parameter, "name" | "detail">[] {
    const parameters: Pick<Parameter, "name" | "detail">[] = [];
    for (;;) {
      this.skipModifiers();
      let name;
      if (this.at("(")) {
        const open = this.pos;
        this.skipGroup();
        parameters.push(...this.readParameters(open, this.pos));
      } else if (this.tokens[this.pos]?.kind === "identifier") {
        name = this.tokens[this.pos++];
      } else {
        return [];
      }
      const detailStart = this.pos;
      if (this.at(":")) {
        this.pos++;
        this.skipLambdaParameterType();
      }
      if (name && name.text !== "_") {
        parameters.push({ name, detail: this.textBetween(detailStart, this.pos) });
      }
      if (this.at("->")) {
        return parameters;
      }
      if (!this.at(",")) {
        return [];
      }
      this.pos++;
    }
  }

  private skipLambdaParameterType(): void {
    while (this.pos < this.tokens.length && ![",", "->", "}", "{", ";", "="].includes(this.text())) {
      if (this.at("<")) {
        this.skipTypeArguments();
      } else {
        const isGroup = this.at("(");
        this.skipOne();
        // `(Int) -> Unit` is part of the type, unlike the arrow after it.
        if (isGroup && this.at("->")) {
          this.pos++;
        }
      }
    }
  }

  private walkVariable(scope: Scope & { kind: "code" | "members" }): void {
    this.pos++;
    this.skipTypeArguments();
    let declared: Pick<Parameter, "name" | "detail">[] = [];
    if (this.at("(")) {
      const open = this.pos;
      this.skipGroup();
      declared = this.readParameters(open, this.pos);
    } else {
      const name = this.takeCallableName();
      const detailStart = this.pos;
      this.skipHeader(() => this.at("by") || this.atAccessor());
      if (name) {
        declared = [{ name, detail: this.textBetween(detailStart, this.pos) }];
      }
    }
    const initializer = this.pos;
    if (scope.kind === "code") {
      // Not visible in its own initializer.
      this.skipInitializer();
      this.addAll(declared, "variable", this.statementUntil(), scope.until);
    } else if (scope.report) {
      this.addAll(declared, "property", scope.after, scope.until);
    }
    this.pos = initializer;
  }

  private walkFunction(scope: Scope): void {
    const start = this.tokens[this.pos].start;
    this.pos++;
    this.skipTypeArguments();
    const name = this.takeCallableName();
    const detailStart = this.pos;
    if (this.at("(")) {
      this.walkCallable("parameter");
    }
    if (scope.kind === "members") {
      scope.functions.push([start, this.endOffset()]);
    }
    if (name && (scope.kind === "code" || (scope.kind === "members" && scope.report))) {
      const end = this.pos;
      this.pos = detailStart;
      if (this.at("(")) {
        this.skipGroup();
      }
      this.skipHeader();
      const detail = this.textBetween(detailStart, this.pos);
      this.pos = end;
      this.addAll([{ name, detail }], "function", scope.kind === "code" ? name.end : scope.after, scope.until);
    }
  }

  /** From the "(" of a parameter list through the end of the body, if there is one. */
  private walkCallable(kind: LocalKind): void {
    const open = this.pos;
    this.skipGroup();
    const close = this.pos;
    this.skipHeader();
    const body = this.pos;
    let until: number;
    if (this.at("{")) {
      this.skipGroup();
      until = this.groupUntil(body, this.pos);
    } else {
      this.skipInitializer();
      until = this.statementUntil();
    }
    const end = this.pos;
    for (const parameter of this.readParameters(open, close)) {
      this.addAll([parameter], kind, this.parameterEnd(parameter), until);
    }
    this.walkRange(open + 1, body, EXPRESSION);
    this.walkBody(body, end, until);
  }

  /** Walks a body that is either a block or, after "=" or a loop header, a bare statement. */
  private walkBody(from: number, end: number, until: number): void {
    this.pos = from;
    if (this.at("{") && from < end) {
      this.walkBlock();
    }
    this.walk(end, { kind: "code", until });
  }

  private walkWhen(): void {
    this.pos++;
    if (this.at("(")) {
      const open = this.pos;
      this.skipGroup();
      const close = this.pos;
      if (this.at("{")) {
        this.skipGroup();
      }
      const until = this.groupUntil(close, this.pos);
      // `when (val x = f())` declares x for the branches only.
      const subject = this.readParameters(open, close).filter((p) => p.isProperty);
      this.addAll(subject, "variable", this.tokens[close - 1].start, until);
      this.walkRange(open + 1, close, EXPRESSION);
    }
    if (this.at("{")) {
      // Not walkBlock(): `{ a -> ...` here is a branch, not a lambda parameter.
      const open = this.pos;
      this.skipGroup();
      this.walkRange(open + 1, this.pos, { kind: "code", until: this.groupUntil(open, this.pos) });
    }
  }

  private walkFor(): void {
    const open = ++this.pos;
    this.skipGroup();
    const body = this.pos;
    let until: number;
    if (this.at("{")) {
      this.skipGroup();
      until = this.groupUntil(body, this.pos);
    } else {
      this.skipStatement();
      until = this.statementUntil();
    }
    const end = this.pos;

    this.pos = open + 1;
    this.skipModifiers();
    let declared: Pick<Parameter, "name" | "detail">[] = [];
    if (this.at("(")) {
      const pattern = this.pos;
      this.skipGroup();
      declared = this.readParameters(pattern, this.pos);
    } else {
      const name = this.takeName();
      const detailStart = this.pos;
      while (name && this.pos < body && !this.at("in")) {
        this.pos++;
      }
      declared = name ? [{ name, detail: this.textBetween(detailStart, Math.min(this.pos, body - 1)) }] : [];
    }
    this.addAll(declared, "variable", this.tokens[body - 1].start, until);
    this.walkRange(open + 1, body, EXPRESSION);
    this.walkBody(body, end, until);
  }

  private walkClass(scope: Scope): void {
    const start = this.tokens[this.pos].start;
    const isEnum = this.text(-1) === "enum";
    const isObject = this.at("object");
    const isCompanion = this.text(-1) === "companion";
    this.pos++;
    const name = this.takeName();
    if (!name && !isObject) {
      return;
    }
    const header = this.pos;
    let parameters: Parameter[] = [];
    if (isObject) {
      this.skipHeader();
    } else {
      parameters = this.skipClassHeader();
    }
    const body = this.pos;
    const detail = this.textBetween(header, body);
    const isLocal = scope.kind !== "members" || scope.report;

    this.walkRange(header, body, EXPRESSION);
    const functions = this.at("{") ? this.walkMembers({ report: isLocal || (isObject && !name && !isCompanion), isEnum }) : [];
    const until = this.pos > body ? this.groupUntil(body, this.pos) : this.statementUntil();
    for (const parameter of parameters) {
      const after = this.parameterEnd(parameter);
      if (!parameter.isProperty) {
        this.addAll([parameter], "parameter", after, until, functions);
      } else if (isLocal) {
        this.addAll([parameter], "property", after, until);
      }
    }
    if (name && scope.kind === "code") {
      this.addAll([{ name, detail }], "class", name.end, scope.until);
    }
    // An anonymous object is an expression, so it does see the constructor's parameters.
    if (scope.kind === "members" && (name || isCompanion)) {
      scope.functions.push([start, this.endOffset()]);
    }
  }

  /** Walks the class body we are at, returning the ranges of its functions and nested classes. */
  private walkMembers({ report, isEnum }: { report: boolean; isEnum: boolean }): OffsetRange[] {
    const open = this.pos;
    this.skipGroup();
    const scope = this.members({ report, after: this.tokens[open].start, until: this.groupUntil(open, this.pos) }, isEnum);
    this.walkRange(open + 1, this.pos, scope);
    return scope.functions;
  }

  private members(range: { report: boolean; after: number; until: number }, inEnumEntries = false) {
    return { kind: "members" as const, ...range, functions: [] as OffsetRange[], inEnumEntries };
  }

  /** At the `get` or `set` of a property, rather than a call to a function of that name. */
  private startsAccessor(): boolean {
    const previous = this.tokens[this.pos - 1];
    return (
      this.atAccessor() &&
      previous !== undefined &&
      (this.tokens[this.pos].newlineBefore || previous.kind === "identifier" || [">", "?", ";"].includes(previous.text))
    );
  }

  // --- Offsets ---

  /** Start of the "," or ")" after a parameter. Later parameters' defaults can use it, but its own can't. */
  private parameterEnd(parameter: Parameter): number {
    return this.tokens[parameter.to]?.start ?? this.source.length;
  }

  private endOffset(): number {
    return this.tokens[this.pos - 1].end;
  }

  /** Last offset inside the brackets in the token range [open, end). */
  private groupUntil(open: number, end: number): number {
    const last = this.tokens[end - 1];
    const isClosed = end - 1 > open && (last.text === "}" || last.text === ")");
    return isClosed ? last.start : (this.tokens[end]?.start ?? this.source.length);
  }

  /**
   * Last offset belonging to the statement that ends before the current
   * position. That includes the rest of its line, and for something like
   * `fun f(a: Int) =` everything up to the next token: the cursor sits there
   * when the value is about to be filled in.
   */
  private statementUntil(): number {
    const next = this.tokens[this.pos]?.start ?? this.source.length;
    if (this.pos > 0 && this.isUnfinished()) {
      return next;
    }
    const newline = this.source.slice(this.endOffset(), next).search(/[\r\n]/);
    return newline === -1 ? next : this.endOffset() + newline;
  }

  private addAll(
    declared: readonly Pick<Parameter, "name" | "detail">[],
    kind: LocalKind,
    after: number,
    until: number,
    except: readonly OffsetRange[] = [],
  ): void {
    for (const { name, detail } of declared) {
      this.found.push({ name: name.text, kind, detail, after, until, except });
    }
  }
}
