import type * as ast from "./ast";
import { calledName, dottedName, type Use } from "./binder";
import type { Call, FileModel } from "./fileModel";
import { missingImportsAt } from "./navigation";
import { isSameSymbol, isType, type Project } from "./project";
import { plainName, type KotlinSymbol } from "./symbols";
import { isNothing, type Type } from "./types";

export interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export interface Fix {
  readonly title: string;
  readonly edits: readonly TextEdit[];
}

export interface Problem {
  readonly message: string;
  readonly start: number;
  readonly end: number;
  /** "unused" isn't wrong, and is only shown faded. */
  readonly severity: "error" | "unused";
  readonly fixes: readonly Fix[];
}

export interface ProblemOptions {
  /** False for a file opened by itself, which may use others that haven't been read. */
  readonly isWholeProject?: boolean;
}

/**
 * Mistakes other than syntax errors, for a file that has none of those.
 * Code that does compile must never be reported, so anything that depends on
 * something unknown, such as a library's class, is given the benefit of the
 * doubt.
 */
export function problemsIn(model: FileModel, options: ProblemOptions = {}): Problem[] {
  // Without the standard library, everything would look unknown.
  return model.project.libraryClass("Any") && !model.file.isScript && !model.hasSyntaxErrors ? new Checker(model, options).run() : [];
}

/** Classes that the compiler or build tools write, which are nowhere to be seen before a build. */
const GENERATED = /^(K?(Suspend)?Function\d+|R|BR|BuildConfig|Res|Dagger.*|Hilt_.*|.*(Binding|Impl|Directions|Args|JsonAdapter|_.*))$/;
/** Called through a symbol or by the compiler, so that the name is never seen. */
const OPERATORS =
  /^(getValue|setValue|provideDelegate|(plus|minus|times|div|rem)(Assign)?|unary(Plus|Minus)|not|inc|dec|invoke|get|set|contains|iterator|next|hasNext|compareTo|equals|range(To|Until)|component\d+)$/;
/** Types that a value either has or hasn't, with nothing in between. */
const BASIC = new Set(["Int", "Long", "Short", "Byte", "Double", "Float", "UInt", "ULong", "Boolean", "Char", "String"]);
const WHOLE_NUMBERS = new Set(["Int", "Long", "Short", "Byte", "UInt", "ULong"]);
const NUMBERS = new Set(["Int", "Long", "Short", "Byte", "Double", "Float"]);
const WORKS_ON_NULL = new Set(["toString", "hashCode", "equals"]);

type TreeNode = ast.Node & { readonly kind?: string };

class Checker {
  private readonly project: Project;
  private readonly source: string;
  private readonly problems: Problem[] = [];
  /** Declarations of variables and properties, by where the name starts. */
  private readonly properties = new Map<number, ast.PropertyDeclaration>();
  /** Outermost functions, and whatever else has code in it. */
  private readonly bodies: ast.Node[] = [];

  constructor(
    private readonly model: FileModel,
    private readonly options: ProblemOptions,
  ) {
    this.project = model.project;
    this.source = model.source;
  }

  run(): Problem[] {
    this.collect(this.model.tree);
    this.checkImports();
    this.model.uses.forEach((use) => this.checkUse(use));
    this.model.calls.forEach((call) => this.checkCall(call));
    this.visit(this.model.tree, undefined);
    this.checkUnusedVariables();
    return this.problems.sort((a, b) => a.start - b.start);
  }

  private report(message: string, { start, end }: ast.Node, fixes: readonly Fix[] = [], severity: Problem["severity"] = "error"): void {
    this.problems.push({ message, start, end, severity, fixes });
  }

  private collect(node: TreeNode, isInBody = false): void {
    if (node.kind === "property") {
      const property = node as ast.PropertyDeclaration;
      if (property.variable.name) {
        this.properties.set(property.variable.name.start, property);
      }
    }
    const hasCode = ["function", "property", "initializer", "constructor"].includes(node.kind ?? "");
    if (hasCode && !isInBody) {
      this.bodies.push(node);
    }
    childrenOf(node).forEach((child) => this.collect(child, isInBody || hasCode));
  }

  // --- Names ---

  private checkUse(use: Use): void {
    if (use.role === "import" || use.role === "argumentName" || (use.prefix?.length ?? 0) > 0) {
      return;
    }
    const { symbols, isCertain } = this.model.resolve(use);
    if (symbols.length > 0 && isCertain) {
      if (use.receiver) {
        this.checkNull(use, use.receiver, symbols);
      }
    } else if (!this.isExcused(use)) {
      if (use.receiver) {
        this.checkMember(use, use.receiver);
      } else {
        this.checkName(use);
      }
    }
  }

  private isExcused(use: Use): boolean {
    const isImported = this.model.file.imports.some((i) => !i.isWildcard && i.name === use.name);
    return isImported || this.model.isOpenEnded(use.scope, use.start);
  }

  private checkName(use: Use): void {
    const { name, start, end, scope, role } = use;
    const isForeign = this.isForeign(name) && (/^\p{Lu}/u.test(name) || this.model.thisTypes(scope, start).some((t) => this.inheritsMore(t)));
    if (name === "field" || this.project.isPackage(name) || isForeign) {
      return;
    }
    const names = [...this.model.levels(scope, start)].flatMap((level) => level ?? []).filter((s) => (role === "type" ? isType(s) : role !== "call" || s.kind !== "typeParameter"));
    const isPath = this.source[end] === "." && /^\p{Ll}/u.test(name);
    this.reportUnknown(use, names, isPath || !this.options.isWholeProject ? undefined : `Nothing called '${name}' can be found here.`);
  }

  private checkMember(use: Use, receiver: ast.Expression): void {
    const { name } = use;
    const target = this.model.typeOf(receiver);
    const isFunction = use.role === "call" && [...this.model.levels(use.scope, use.start, name)].some((level) => !level || level.length > 0);
    // Something like `it.block()` may call a variable that holds a function.
    if (!target || target.kind === "package" || use.isReference || isFunction || !this.isSure(receiver)) {
      return;
    }
    if (target.kind === "static") {
      const { symbol } = target;
      const isKnown = this.project.hierarchy(symbol).types.concat(this.model.membersOf(target).filter(isType)).every((t) => this.project.isFullyKnown(t));
      if (isKnown && !this.isForeign(name) && symbol.kind !== "typealias") {
        this.reportUnknown(use, this.model.membersOf(target), symbol.file.isLibrary ? undefined : `${symbol.name} has nothing called '${name}'.`);
      }
      return;
    }
    const { type } = target;
    const symbol = this.model.types.classOf(type);
    if (!symbol || !this.model.isFullyKnown(type) || isNothing(type) || this.model.hasUnknownCast(receiver, use) || this.mayBeChecked(type, symbol, name)) {
      return;
    }
    const inheritsMore = this.inheritsMore(type);
    if (inheritsMore && this.isForeign(name)) {
      return;
    }
    const members = [...this.model.membersOf(target), ...this.model.extensionsOf(type, undefined, use).filter((s) => this.project.isVisible(s, this.model.file))];
    const shown = this.model.types.show(type);
    this.reportUnknown(use, members, inheritsMore || type.kind === "variable" ? undefined : `${shown ? capitalized(withArticle(shown)) : "This"} has nothing called '${name}'.`);
  }

  /** Whether it inherits from a library's class, which may have more to it than is listed. */
  private inheritsMore(type: Type): boolean {
    const symbol = this.model.types.classOf(type);
    return !symbol || this.project.hierarchy(symbol).types.some((t) => t.file.isLibrary && t.name !== "Any" && t.name !== "Enum");
  }

  /**
   * Whether the type of something can be trusted. It can't if it depends on
   * which of several functions is called, or on Java, whose types say less.
   */
  private isSure(node: ast.Expression): boolean {
    const { model } = this;
    switch (node.kind) {
      case "literal":
      case "string":
      case "this":
        return true;
      case "parenthesized":
        return this.isSure(node.expression);
      case "unary":
        return this.isSure(node.operand);
      case "binary":
        return this.isSure(node.left) && this.isSure(node.right);
      case "call": {
        const name = calledName(node.callee);
        const called = name ? model.called(name.start) : [];
        const types = new Set([...called, ...this.otherwise(node)].map((s) => (isType(s) ? "" : (model.types.show(model.typeOfSymbol(s)) ?? "?"))));
        const target = node.callee.kind === "member" ? model.typeOf(node.callee.receiver) : undefined;
        if (name && target?.kind === "instance" && this.isForeign(plainName(name)) && this.inheritsMore(target.type)) {
          return false; // It may be a method of Java's that isn't listed.
        }
        const isBare = node.callee.kind !== "member";
        const use = name && model.useStartingAt(name.start);
        return called.length > 0 && !(isBare && use && model.isOpenEnded(use.scope, use.start)) && types.size === 1 && !types.has("?") && called.every((s) => this.isPlainlyTyped(s)) && (isBare || this.isSure((node.callee as ast.MemberExpression).receiver));
      }
      case "name":
      case "member": {
        const symbol = this.declarationOf(node);
        return symbol !== undefined && this.isPlainlyTyped(symbol) && (node.kind === "name" || isType(symbol) || this.isSure(node.receiver)) && this.isDeclaredSurely(symbol);
      }
      default:
        return false;
    }
  }

  /** Functions of the project that a call might mean, if we have its types wrong. */
  private otherwise({ callee }: ast.CallExpression): KotlinSymbol[] {
    const name = calledName(callee);
    return name ? this.project.membersNamed(plainName(name)).filter((s) => !s.file.isLibrary && s.receiver) : [];
  }

  private isPlainlyTyped(symbol: KotlinSymbol): boolean {
    return !/^java\b/.test(symbol.file.packageName) || isType(symbol) || BASIC.has(symbol.type?.path?.[0] ?? "");
  }

  private isDeclaredSurely(symbol: KotlinSymbol): boolean {
    if (symbol.type || isType(symbol) || symbol.kind === "enumEntry") {
      return true;
    }
    if (symbol.file.uri !== this.model.file.uri) {
      return false;
    }
    const origin = this.model.originOf(symbol);
    if (origin?.kind === "lambdaParameter") {
      const call = this.model.callAround(origin.lambda);
      const name = call && calledName(call.callee);
      if (!call || !name) {
        return false;
      }
      const called = [...this.model.called(name.start), ...this.otherwise(call)];
      const isAlone = called.every((s) => s.file.isLibrary || isSameSymbol(s, called[0]));
      return isAlone && this.isSure(call.callee.kind === "member" ? call.callee.receiver : call.callee);
    }
    return origin?.kind === "type" || (origin?.kind === "value" && this.isSure(origin.node));
  }

  /** Whether something of the same name exists that a check we don't follow could have made available. */
  private mayBeChecked(type: Type, symbol: KotlinSymbol, name: string): boolean {
    return this.project.membersNamed(name).some((m) => {
      if (m.receiver) {
        return this.project.isVisible(m, this.model.file) && (m.receiver === "Any" || type.kind === "variable" || this.isRelated(symbol, m.receiver));
      }
      return m.parent && (m.parent.kind === "interface" || this.project.hierarchy(m.parent).types.some((t) => isSameSymbol(t, symbol)));
    });
  }

  /** Whether a type of that name is one that `symbol` inherits from, or that inherits from it. */
  private isRelated(symbol: KotlinSymbol, name: string): boolean {
    return (
      this.project.hierarchy(symbol).types.some((t) => t.name === name) ||
      [...this.project.all].some((f) => f.symbols.some((s) => s.name === name && isType(s) && this.project.hierarchy(s).types.some((t) => isSameSymbol(t, symbol))))
    );
  }

  private isForeign(name: string): boolean {
    return this.project.foreignNames.has(name) || GENERATED.test(name);
  }

  /** With `otherwise`, says so even if there's nothing better to suggest. */
  private reportUnknown(use: Use, known: readonly KotlinSymbol[], otherwise: string | undefined): void {
    const { name } = use;
    const imports = missingImportsAt(this.model, use.start);
    const similar = closest(name, known.map((s) => s.name));
    const fixes = [
      ...imports.map(({ path, edit }) => ({ title: `Import ${path}`, edits: [{ start: edit.offset, end: edit.offset, text: edit.text }] })),
      ...similar.map((other) => ({ title: `Change to '${other}'`, edits: [{ start: use.start, end: use.end, text: other }] })),
    ];
    if (imports.length > 0) {
      this.report(`'${name}' has to be imported before it can be used.`, use, fixes);
    } else if (similar.length > 0) {
      this.report(`Nothing called '${name}' can be found here. Did you mean '${similar[0]}'?`, use, fixes);
    } else if (otherwise) {
      this.report(otherwise, use);
    }
  }

  private checkImports(): void {
    const { imports } = this.model.tree;
    const lastImport = imports[imports.length - 1]?.end ?? 0;
    const words = new Set(this.source.slice(lastImport).match(/[\p{L}\p{N}_]+/gu));
    for (const { path, alias, start, end, isWildcard } of imports) {
      const last = path[path.length - 1];
      if (!last || isWildcard) {
        continue;
      }
      const name = plainName(alias ?? last);
      if (!words.has(name) && !OPERATORS.test(name) && /^[\p{L}\p{N}_]+$/u.test(name)) {
        const newline = /^[ \t]*;?[ \t]*\r?\n/.exec(this.source.slice(end))?.[0].length ?? 0;
        this.report("This import isn't used.", { start, end }, [{ title: "Remove unused import", edits: [{ start, end: end + newline, text: "" }] }], "unused");
      }
      const names = path.map(plainName);
      const packageName = names.slice(0, -1).join(".");
      if (this.project.find(names, this.model.file).length > 0 || this.isForeign(plainName(last))) {
        continue;
      }
      const siblings = this.project.inPackage(packageName, this.model.file).filter((s) => !s.file.isLibrary);
      const similar = closest(plainName(last), siblings.map((s) => s.name));
      if (similar.length > 0) {
        const fixes = similar.map((other) => ({ title: `Change to '${other}'`, edits: [{ start: last.start, end: last.end, text: other }] }));
        this.report(`${packageName} has nothing called '${plainName(last)}'. Did you mean '${similar[0]}'?`, last, fixes);
      }
    }
  }

  private checkUnusedVariables(): void {
    for (const { name, kind, nameStart, nameEnd } of this.model.declared) {
      const isLocal = kind === "variable" && this.properties.has(nameStart);
      if (isLocal && name !== "_" && [...this.mentions(name, 0, this.source.length)].length === 1) {
        this.report(`'${name}' is never used.`, { start: nameStart, end: nameEnd }, [], "unused");
      }
    }
  }

  // --- Null ---

  private checkNull(use: Use, receiver: ast.Expression, symbols: readonly KotlinSymbol[]): void {
    const { model } = this;
    const dot = this.source.slice(0, use.start).trimEnd().length - 1;
    if (use.isReference || use.role === "infix" || this.source[dot] !== "." || this.source[dot - 1] === "?" || WORKS_ON_NULL.has(use.name)) {
      return;
    }
    const target = model.typeOf(receiver);
    if (target?.kind !== "instance" || !target.type.isNullable || isNothing(target.type) || !this.isSure(receiver) || this.mayBeSafe(receiver)) {
      return;
    }
    if ([...symbols, ...model.extensionsOf(target.type, use.name, use)].some((s) => s.receiverType && model.types.accepts(model.types.declared(s.receiverType, s), target.type))) {
      return;
    }
    const what = dottedName(receiver);
    this.report(`${what && what !== "this" ? `'${what}'` : "This"} may be null, so '.${use.name}' might fail. Use '?.' to skip it then.`, use, [
      { title: "Use ?. instead", edits: [{ start: dot, end: dot, text: "?" }] },
      { title: "Say it's never null with !!", edits: [{ start: receiver.end, end: receiver.end, text: "!!" }] },
    ]);
  }

  /**
   * Whether there may have been a check for null that we don't follow. There
   * are many ways to do that, but all of them mention the name first.
   */
  private mayBeSafe(node: ast.Expression): boolean {
    if (node.kind === "parenthesized" || node.kind === "labeled") {
      return this.mayBeSafe(node.expression);
    }
    const path = dottedName(node);
    if (!path) {
      return false;
    }
    const name = path.split(".").pop()!;
    const declaration = this.declarationOf(node);
    const property = declaration && this.properties.get(declaration.nameStart);
    if (property?.variable.type && property.initializer && !this.model.valueType(property.initializer)?.isNullable) {
      return true; // As in `var name: String? = "Ann"`.
    }
    if (property?.initializer && !property.variable.type && dottedName(property.initializer) && this.mayBeSafe(property.initializer)) {
      return true;
    }
    const body = this.bodies.find((b) => b.start <= node.start && node.end <= b.end);
    for (const at of this.mentions(name, body?.start ?? 0, node.end - name.length)) {
      if (at !== declaration?.nameStart) {
        return true;
      }
    }
    return false;
  }

  private declarationOf(node: ast.Expression): KotlinSymbol | undefined {
    const name = calledName(node);
    const use = name && this.model.useStartingAt(name.start);
    const { symbols, isCertain } = use ? this.model.resolve(use) : { symbols: [], isCertain: false };
    return isCertain && symbols.length === 1 ? symbols[0] : undefined;
  }

  private *mentions(name: string, from: number, to: number): Generator<number> {
    const isPart = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}_]/u.test(c);
    for (let at = this.source.indexOf(name, from); at !== -1 && at < to; at = this.source.indexOf(name, at + 1)) {
      if (!isPart(this.source[at - 1]) && !isPart(this.source[at + name.length])) {
        yield at;
      }
    }
  }

  // --- Calls ---

  private checkCall(node: ast.CallExpression): void {
    const call = this.model.onlyCallable(node);
    const name = calledName(node.callee)!;
    if (!call || !this.isPlain(call.symbol)) {
      return;
    }
    const { parameters = [] } = call.symbol;
    const given = new Set<unknown>();
    let isSpread = false;
    for (const argument of node.arguments) {
      const parameter = this.model.parameterOf(argument, call);
      isSpread ||= this.source[argument.start] === "*" || this.source[argument.value.start] === "*";
      if (parameter) {
        given.add(parameter);
        this.checkType(argument.value, parameter.isVararg ? undefined : this.model.parameterType(argument, call), `'${parameter.name}'`);
      } else if (argument.name) {
        const similar = closest(plainName(argument.name), parameters.map((p) => p.name));
        const { start, end } = argument.name;
        const fixes = similar.map((other) => ({ title: `Change to '${other}'`, edits: [{ start, end, text: other }] }));
        return this.report(`${call.symbol.name} has no parameter called '${plainName(argument.name)}'.`, argument.name, fixes);
      } else {
        const count = parameters.length === 0 ? "nothing" : `only ${parameters.length} thing${parameters.length === 1 ? "" : "s"}`;
        return this.report(`${call.symbol.name} takes ${count}, so this is one too many.`, argument);
      }
    }
    const missing = parameters.filter((p) => !given.has(p) && !p.isOptional && !p.isVararg);
    if (missing.length === 0 || isSpread) {
      return;
    }
    const list = missing.map((p) => p.name + (p.detail ?? "")).join(", ");
    const close = node.end - 1;
    const separator = node.arguments.length === 0 ? "" : /,\s*$/.test(this.source.slice(0, close)) ? " " : ", ";
    const text = separator + missing.map((p) => `${p.name} = TODO()`).join(", ");
    const canAdd = this.source[close] === ")" && !this.source.slice(node.callee.end, node.end).includes("\n");
    this.report(`${call.symbol.name} also needs ${list}.`, name, canAdd ? [{ title: "Add what's missing", edits: [{ start: close, end: close, text }] }] : []);
  }

  /** Whether the declaration says all there is to know about calling it. */
  private isPlain({ kind, file, modifiers, hasOtherConstructors, members, name }: KotlinSymbol): boolean {
    if (file.isLibrary || modifiers.some((m) => m === "expect" || m === "actual" || m === "override")) {
      return false;
    }
    const isInvokable = members.some((m) => m.modifiers.includes("companion") && m.members.some((x) => x.name === "invoke")) || this.project.membersNamed("invoke").some((s) => s.receiver === "Companion" || s.receiver === name);
    return kind === "function" || (kind === "class" && !hasOtherConstructors && !isInvokable);
  }

  // --- Types ---

  private visit(node: TreeNode, returns: { readonly type?: Type } | undefined): void {
    switch (node.kind) {
      case "property": {
        const { variable, initializer } = node as ast.PropertyDeclaration;
        const symbol = variable.name && this.model.declarationAt(variable.name.start);
        if (initializer && variable.type && symbol) {
          this.checkType(initializer, this.model.typeOfSymbol(symbol), `'${symbol.name}'`, variable.type);
        }
        break;
      }
      case "function": {
        const { name, returnType, body } = node as ast.FunctionDeclaration;
        const symbol = name && this.model.declarationAt(name.start);
        const type = symbol && returnType ? this.model.typeOfSymbol(symbol) : undefined;
        if (body && body.kind !== "block") {
          this.checkType(body, type, `what '${symbol?.name}' returns`, returnType);
        }
        return childrenOf(node).forEach((c) => this.visit(c, { type }));
      }
      case "class":
      case "object":
      case "lambda":
        returns = undefined;
        break;
      case "return": {
        const { value, label } = node as ast.JumpExpression;
        if (value && !label) {
          this.checkType(value, returns?.type, "what this function returns");
        }
        break;
      }
      case "assignment":
        this.checkAssignment((node as ast.Assignment).target, (node as ast.Assignment).operator, node);
        break;
      case "unary":
        if (["++", "--"].includes((node as ast.UnaryExpression).operator)) {
          this.checkAssignment((node as ast.UnaryExpression).operand, "++", node);
        }
        break;
    }
    childrenOf(node).forEach((c) => this.visit(c, returns));
  }

  /** `declared` is the type of `where`, and `written` is where that's written, if it could be changed. */
  private checkType(value: ast.Expression, declared: Type | undefined, where: string, written?: ast.TypeNode): void {
    const { types } = this.model;
    if (declared?.kind !== "class") {
      return;
    }
    if (value.kind === "literal" && value.type === "null") {
      if (!declared.isNullable) {
        const fix = written && { title: "Allow null with ?", edits: [{ start: written.end, end: written.end, text: "?" }] };
        this.report(`This can't be null, as ${where} is ${withArticle(types.show(declared))}.`, value, fix ? [fix] : []);
      }
      return;
    }
    const type = this.model.valueType(value);
    if (type?.kind !== "class" || types.accepts(declared, type) || !this.model.isFullyKnown(type) || !this.model.isFullyKnown(declared) || !this.isSure(value)) {
      return;
    }
    const isBasic = (t: Type) => t.kind === "class" && t.symbol.file.isLibrary && t.symbol.file.packageName === "kotlin" && BASIC.has(t.symbol.name);
    const [from, to] = [type.symbol.name, declared.symbol.name];
    if (isSameSymbol(type.symbol, declared.symbol)) {
      if (type.isNullable && !declared.isNullable && isBasic(type) && !this.mayBeSafe(value)) {
        this.report(`This may be null, but ${where} is ${withArticle(types.show(declared))}, which can't be.`, value, [
          { title: "Say it's never null with !!", edits: [{ start: value.end, end: value.end, text: "!!" }] },
        ]);
      }
      return;
    }
    // Whole numbers fit any size of whole number, if they're written out.
    if (!(isBasic(type) || isBasic(declared)) || (WHOLE_NUMBERS.has(from) && WHOLE_NUMBERS.has(to) && isWritten(value)) || this.mayBeCast(value)) {
      return;
    }
    this.report(`This is ${withArticle(types.show(type))}, but ${where} is ${withArticle(types.show(declared))}.`, value, type.isNullable ? [] : this.conversion(value, from, to));
  }

  /** As mayBeSafe(), for checks such as `is`. */
  private mayBeCast(value: ast.Expression): boolean {
    const type = this.model.valueType(value);
    return type?.kind === "class" && !BASIC.has(type.symbol.name) && this.mayBeSafe(value);
  }

  private conversion(value: ast.Expression, from: string, to: string): Fix[] {
    if (value.kind === "literal" && from === "Int" && to === "Double" && /^\d+$/.test(this.source.slice(value.start, value.end))) {
      return [{ title: "Add .0", edits: [{ start: value.end, end: value.end, text: ".0" }] }];
    }
    const converts = to === "String" || (from === "String" && (NUMBERS.has(to) || to === "Boolean")) || (NUMBERS.has(from) && NUMBERS.has(to));
    if (!converts || !BASIC.has(from)) {
      return [];
    }
    const needsBrackets = ["binary", "unary", "if", "when", "try", "typeCheck"].includes(value.kind);
    const edits = [
      ...(needsBrackets ? [{ start: value.start, end: value.start, text: "(" }] : []),
      { start: value.end, end: value.end, text: `${needsBrackets ? ")" : ""}.to${to}()` },
    ];
    return [{ title: `Convert with to${to}()`, edits }];
  }

  private checkAssignment(target: ast.Expression, operator: string, node: ast.Node): void {
    const symbol = target.kind === "name" || target.kind === "member" ? this.declarationOf(target) : undefined;
    if (!symbol || symbol.file.isLibrary) {
      return;
    }
    const type = this.model.valueType(target);
    if (operator !== "=" && !(type?.kind === "class" && type.symbol.file.isLibrary && BASIC.has(type.symbol.name))) {
      return; // `list += 1` may add to the list and leave the variable alone.
    }
    const { name, kind, isMutable, nameStart, start } = symbol;
    const at = { start: target.start, end: Math.max(target.end, node.start) };
    if (kind === "parameter") {
      return this.report(`'${name}' is a parameter, so it can't be changed. Copy it into a 'var' first.`, at);
    }
    if ((kind !== "variable" && kind !== "property") || isMutable !== false) {
      return;
    }
    const isHere = symbol.file.uri === this.model.file.uri;
    const property = isHere ? this.properties.get(nameStart) : undefined;
    if (property && !property.initializer && !property.delegate && property.accessors.length === 0) {
      return; // It may be getting its first value.
    }
    const keyword = isHere ? start + this.source.slice(start, nameStart).lastIndexOf("val") : -1;
    const fixes = isHere && this.source.startsWith("val", keyword) && !property?.accessors.length ? [{ title: "Change val to var", edits: [{ start: keyword, end: keyword + 3, text: "var" }] }] : [];
    this.report(`'${name}' is a 'val', so it can't be changed.`, at, fixes);
  }
}

/** Made of literals only, which adapt to where they go. */
function isWritten(node: ast.Statement | undefined): boolean {
  switch (node?.kind) {
    case "literal":
      return true;
    case "unary":
      return isWritten(node.operand);
    case "binary":
      return isWritten(node.left) && isWritten(node.right);
    case "parenthesized":
      return isWritten(node.expression);
    case "if":
      return isWritten(node.thenBranch) || isWritten(node.elseBranch);
    case "when":
      return node.entries.some((e) => isWritten(e.body));
    case "block":
      return isWritten(node.statements[node.statements.length - 1]);
    default:
      return false;
  }
}

function childrenOf(node: object): TreeNode[] {
  return Object.values(node).flatMap((value: unknown) =>
    Array.isArray(value) ? value.filter((v) => typeof v === "object" && v !== null) : typeof value === "object" && value !== null ? [value as TreeNode] : [],
  );
}

const withArticle = (name = "") => `${/^[AEIO]/.test(name) ? "an" : "a"} ${name}`;
const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

const MAX_SIMILAR = 2;

/** Names that `name` may be a misspelling of, likeliest first. */
export function closest(name: string, known: readonly string[]): string[] {
  const limit = name.length < 3 ? 0 : name.length < 6 ? 1 : 2;
  const found = [...new Set(known)]
    .filter((k) => k !== name && Math.abs(k.length - name.length) <= limit)
    .map((k) => ({ k, distance: k.toLowerCase() === name.toLowerCase() ? 0 : distance(name, k) }))
    .filter((f) => f.distance <= limit && f.k.length > 1);
  return found.sort((a, b) => a.distance - b.distance).filter((f) => f.distance === found[0].distance).slice(0, MAX_SIMILAR).map((f) => f.k);
}

/** How many letters to add, remove, change or swap with the next to get from one word to the other. */
function distance(a: string, b: string): number {
  const rows = [Array.from({ length: b.length + 1 }, (_, i) => i)];
  for (let i = 1; i <= a.length; i++) {
    rows.push([i]);
    for (let j = 1; j <= b.length; j++) {
      const change = rows[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1);
      const isSwap = i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1];
      rows[i].push(Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, change, isSwap ? rows[i - 2][j - 2] + 1 : Infinity));
    }
  }
  return rows[a.length][b.length];
}
