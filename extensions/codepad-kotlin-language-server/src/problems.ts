import type * as ast from "./ast";
import { calledName, dottedName, type Use } from "./binder";
import type { Call, FileModel } from "./fileModel";
import { missingImportsAt } from "./navigation";
import { isSameSymbol, isType, type Project } from "./project";
import { plainName, type KotlinSymbol } from "./symbols";
import { isNothing, isUnit, type ClassType, type Type } from "./types";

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

/** One of the things that a `when` has to deal with. */
interface Case {
  readonly literal?: string;
  readonly symbol?: KotlinSymbol;
}

type TreeNode = ast.Node & { readonly kind?: string };

class Checker {
  private readonly project: Project;
  private readonly source: string;
  private readonly problems: Problem[] = [];
  /** Declarations of variables and properties, by where the name starts. */
  private readonly properties = new Map<number, ast.PropertyDeclaration>();
  /** Outermost functions, and whatever else has code in it. */
  private readonly bodies: ast.Node[] = [];
  private subclasses?: Map<string, KotlinSymbol[]>;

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
    const calls = this.model.callables(node);
    const name = calledName(node.callee)!;
    if (!calls || !calls.every((c) => this.isPlain(c.symbol)) || (node.callee.kind === "member" && !this.isExactly(node.callee.receiver))) {
      return;
    }
    // The likes of String.take() and CharSequence.take() are called in the same way.
    if (new Set(calls.map((c) => argumentsOf(c.symbol))).size > 1) {
      return this.checkOverloads(node, name, calls);
    }
    const [call] = calls;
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

  /** For when there are several versions of a function: whether any of them suits. */
  private checkOverloads(node: ast.CallExpression, name: ast.Name, calls: readonly Call[]): void {
    if (node.arguments.some((a) => this.source[a.start] === "*" || this.source[a.value.start] === "*")) {
      return;
    }
    const fitting = calls.filter((call) => {
      const given = node.arguments.map((a) => this.model.parameterOf(a, call));
      return given.every((p) => p) && (call.symbol.parameters ?? []).every((p) => p.isOptional || p.isVararg || given.includes(p));
    });
    if (fitting.length === 0) {
      const versions = [...new Set(calls.map((c) => argumentsOf(c.symbol)))];
      const shown = versions.slice(0, 3).join(", ") + (versions.length > 3 ? ` and ${versions.length - 3} more` : "");
      return this.report(`${name.text} can't be called with ${node.arguments.length === 0 ? "nothing" : node.arguments.length === 1 ? "just this" : "these"}. There's ${shown}.`, name);
    }
    for (const argument of node.arguments) {
      const wanted = fitting.map((call) => this.model.parameterType(argument, call));
      const wrong = wanted.map((type, i) => (this.model.parameterOf(argument, fitting[i])?.isVararg ? undefined : this.typeProblem(argument.value, type, "")));
      if (wrong.every((p) => p !== undefined)) {
        const { types } = this.model;
        const names = [...new Set(wanted.map((t) => withArticle(types.show(t))))];
        const type = argument.value.kind === "literal" && argument.value.type === "null" ? "null" : withArticle(types.show(this.model.valueType(argument.value)));
        const fixes = wrong.flatMap((p) => p.fixes).filter((f, i, all) => all.findIndex((other) => other.title === f.title) === i);
        return this.report(`This is ${type}, but ${name.text} takes ${orList(names)} here.`, argument.value, fixes.slice(0, 2));
      }
    }
  }

  /** Whether the type of something can be trusted, and no check has made it more specific. */
  private isExactly(node: ast.Expression): boolean {
    return this.isSure(node) && !this.mayBeNarrowed(node);
  }

  /** Whether an earlier check may have told more about something. */
  private mayBeNarrowed(node: ast.Expression): boolean {
    const name = dottedName(node)?.split(".").pop();
    const body = this.bodies.find((b) => b.start <= node.start && node.end <= b.end);
    return name !== undefined && [...this.mentions(name, body?.start ?? 0, node.start)].some((at) => /^\s*\)?\s*(!?is\b|as\b|[!=]=|\)\s*\{)/.test(this.source.slice(at + name.length, at + name.length + 40)));
  }

  /** Whether the declaration says all there is to know about calling it. */
  private isPlain({ kind, file, modifiers, hasOtherConstructors, members, name }: KotlinSymbol): boolean {
    if (file.isLibrary && (kind !== "function" || this.isForeign(name) || /^java\b/.test(file.packageName))) {
      return false;
    }
    if (modifiers.some((m) => m === "expect" || m === "actual" || m === "override")) {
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
        this.checkIsComplete(initializer);
        break;
      }
      case "function": {
        const { name, returnType, body } = node as ast.FunctionDeclaration;
        const symbol = name && this.model.declarationAt(name.start);
        const type = symbol && returnType ? this.model.typeOfSymbol(symbol) : undefined;
        if (body && body.kind !== "block") {
          this.checkType(body, type, `what '${symbol?.name}' returns`, returnType);
          if (!returnType || (type && !isUnit(type))) {
            this.checkIsComplete(body);
          }
        }
        return childrenOf(node).forEach((c) => this.visit(c, { type }));
      }
      case "class":
      case "object":
        this.checkOverrides(node as ast.ClassDeclaration | ast.ObjectDeclaration);
        returns = undefined;
        break;
      case "lambda":
        returns = undefined;
        break;
      case "when":
        this.checkCases(node as ast.WhenExpression);
        break;
      case "return": {
        const { value, label } = node as ast.JumpExpression;
        if (value && !label) {
          this.checkType(value, returns?.type, "what this function returns");
          if (returns?.type && !isUnit(returns.type)) {
            this.checkIsComplete(value);
          }
        }
        break;
      }
      case "assignment":
        this.checkAssignment((node as ast.Assignment).target, (node as ast.Assignment).operator, node);
        this.checkIsComplete((node as ast.Assignment).value);
        break;
      case "unary":
        if (["++", "--"].includes((node as ast.UnaryExpression).operator)) {
          this.checkAssignment((node as ast.UnaryExpression).operand, "++", node);
        }
        break;
    }
    childrenOf(node).forEach((c) => this.visit(c, returns));
  }

  private checkType(value: ast.Expression, declared: Type | undefined, where: string, written?: ast.TypeNode): void {
    const problem = this.typeProblem(value, declared, where, written);
    if (problem) {
      this.report(problem.message, value, problem.fixes);
    }
  }

  /** `declared` is the type of `where`, and `written` is where that's written, if it could be changed. */
  private typeProblem(value: ast.Expression, declared: Type | undefined, where: string, written?: ast.TypeNode): Pick<Problem, "message" | "fixes"> | undefined {
    const { types } = this.model;
    if (declared?.kind !== "class") {
      return undefined;
    }
    const wanted = withArticle(types.show(declared));
    if (value.kind === "literal" && value.type === "null") {
      const fix = written && { title: "Allow null with ?", edits: [{ start: written.end, end: written.end, text: "?" }] };
      return declared.isNullable ? undefined : { message: `This can't be null, as ${where} is ${wanted}.`, fixes: fix ? [fix] : [] };
    }
    const type = this.model.valueType(value);
    if (type?.kind !== "class" || types.accepts(declared, type) || !this.model.isFullyKnown(type) || !this.model.isFullyKnown(declared) || !this.isSure(value)) {
      return undefined;
    }
    const isBasic = (t: Type) => t.kind === "class" && t.symbol.file.isLibrary && t.symbol.file.packageName === "kotlin" && BASIC.has(t.symbol.name);
    const [from, to] = [type.symbol.name, declared.symbol.name];
    if (isSameSymbol(type.symbol, declared.symbol)) {
      const isProblem = type.isNullable && !declared.isNullable && isBasic(type) && !this.mayBeSafe(value);
      const fix = { title: "Say it's never null with !!", edits: [{ start: value.end, end: value.end, text: "!!" }] };
      return isProblem ? { message: `This may be null, but ${where} is ${wanted}, which can't be.`, fixes: [fix] } : undefined;
    }
    // Whole numbers fit any size of whole number, if they're written out.
    if (!(isBasic(type) || isBasic(declared)) || (WHOLE_NUMBERS.has(from) && WHOLE_NUMBERS.has(to) && isWritten(value)) || this.mayBeCast(value)) {
      return undefined;
    }
    return { message: `This is ${withArticle(types.show(type))}, but ${where} is ${wanted}.`, fixes: type.isNullable ? [] : this.conversion(value, from, to) };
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

  // --- Leaving things out ---

  /** For an `if` or `when` whose value is used, which it then always has to have. */
  private checkIsComplete(node: ast.Expression | undefined): void {
    if (node?.kind === "if" && !node.elseBranch) {
      this.report("This 'if' needs an 'else', as its value is used.", { start: node.start, end: node.start + 2 }, [
        { title: "Add an else", edits: [{ start: node.end, end: node.end, text: " else TODO()" }] },
      ]);
    } else if (node?.kind === "when" && !node.entries.some((e) => e.isElse)) {
      const type = this.subjectType(node);
      if (!node.subject || (type && !this.casesOf(type))) {
        const fix = this.additionTo(node, ["else -> TODO()"]);
        this.report("This 'when' needs an 'else', as its value is used.", { start: node.start, end: node.start + 4 }, fix && [{ title: "Add an else", edits: [fix] }]);
      }
    }
  }

  /** The type of what a `when` is about, if there's no doubt about it. */
  private subjectType({ subject }: ast.WhenExpression): ClassType | undefined {
    const value = subject?.kind === "property" ? subject.initializer : (subject as ast.Expression | undefined);
    const type = value && (subject?.kind !== "property" || !subject.variable.type) && this.isExactly(value) ? this.model.valueType(value) : undefined;
    return type?.kind === "class" && this.model.isFullyKnown(type) && !isNothing(type) ? type : undefined;
  }

  /** What a value can be, if that's a limited number of things. */
  private casesOf({ symbol }: ClassType): readonly Case[] | undefined {
    if (symbol.name === "Boolean" && symbol.file.isLibrary) {
      return [{ literal: "true" }, { literal: "false" }];
    }
    if (symbol.kind === "enum") {
      return symbol.members.filter((m) => m.kind === "enumEntry").map((m) => ({ symbol: m }));
    }
    return symbol.modifiers.includes("sealed") ? this.subclassesOf(symbol).map((s) => ({ symbol: s })) : undefined;
  }

  private checkCases(node: ast.WhenExpression): void {
    const type = node.subject && !node.entries.some((e) => e.isElse) ? this.subjectType(node) : undefined;
    const cases = type && this.casesOf(type);
    if (!type || !cases || cases.length === 0) {
      return;
    }
    const literals = new Set<string>();
    const symbols: KotlinSymbol[] = [];
    for (const { conditions, guard } of node.entries) {
      for (const condition of conditions) {
        const covered = this.coveredBy(condition);
        if (covered === undefined) {
          return;
        }
        // With a guard, it isn't for all of them.
        if (guard === undefined) {
          typeof covered === "string" ? literals.add(covered) : symbols.push(covered);
        }
      }
    }
    const isCovered = (symbol: KotlinSymbol): boolean => {
      const supertypes = this.project.hierarchy(symbol).types;
      const inner = symbol.kind === "enum" || symbol.modifiers.includes("sealed") ? this.casesOf({ kind: "class", symbol, arguments: [], isNullable: false }) : undefined;
      return symbols.some((s) => supertypes.some((t) => isSameSymbol(s, t))) || (inner !== undefined && inner.every((c) => c.symbol && isCovered(c.symbol)));
    };
    const missing = cases.filter((c) => (c.literal ? !literals.has(c.literal) : !isCovered(c.symbol!)));
    const subject = node.subject?.kind === "property" ? node.subject.initializer! : (node.subject as ast.Expression);
    if (type.isNullable && !literals.has("null") && !this.mayBeSafe(subject)) {
      missing.push({ literal: "null" });
    }
    if (missing.length === 0) {
      return;
    }
    const names = missing.map((c) => c.literal ?? c.symbol!.name);
    const lines = missing.map(({ literal, symbol }) => `${literal ?? (symbol!.kind === "enumEntry" || symbol!.kind === "object" ? "" : "is ") + pathOf(symbol!)} -> TODO()`);
    const addAll = this.additionTo(node, lines);
    const addElse = this.additionTo(node, ["else -> TODO()"]);
    this.report(`This 'when' doesn't say what to do for ${andList(names)}.`, { start: node.start, end: node.start + 4 }, [
      ...(addAll ? [{ title: "Add the missing cases", edits: [addAll] }] : []),
      ...(addElse ? [{ title: "Add an else", edits: [addElse] }] : []),
    ]);
  }

  /** A literal, or the class or object that a condition is about. Undefined if there's no telling. */
  private coveredBy(condition: ast.WhenCondition): string | KotlinSymbol | undefined {
    if (condition.kind === "is") {
      const { type } = condition;
      const last = type.kind === "userType" ? type.parts[type.parts.length - 1].name : undefined;
      const use = last && this.model.useStartingAt(last.start);
      const { symbols, isCertain } = use ? this.model.resolve(use) : { symbols: [], isCertain: false };
      const [symbol] = symbols;
      return isCertain && symbol ? (symbol.kind === "typealias" ? this.model.types.classOf(this.model.types.declared(symbol.supertypes[0], symbol)) : symbol) : undefined;
    }
    if (condition.kind !== "expression") {
      return undefined;
    }
    const { expression } = condition;
    return expression.kind === "literal" ? this.source.slice(expression.start, expression.end) : this.declarationOf(expression);
  }

  /** The classes and objects that directly inherit from a sealed one. */
  private subclassesOf(symbol: KotlinSymbol): KotlinSymbol[] {
    if (!this.subclasses) {
      const byName = new Map<string, KotlinSymbol[]>();
      const add = (s: KotlinSymbol) => {
        if (isType(s) && s.kind !== "typealias") {
          s.supertypes.forEach(({ path }) => byName.set(path[path.length - 1], [...(byName.get(path[path.length - 1]) ?? []), s]));
        }
        s.members.forEach(add);
      };
      const { file } = this.model;
      const others = [...this.project.all].filter((f) => !f.isLibrary && f.uri !== file.uri);
      [file, ...others].forEach((f) => f.symbols.forEach(add));
      this.subclasses = byName;
    }
    return (this.subclasses.get(symbol.name) ?? []).filter((s) => this.project.supertypesOf(s).some((t) => t && isSameSymbol(t, symbol)));
  }

  /** For a class or object that can be used as it is: whether it has everything it inherits the name of. */
  private checkOverrides(node: ast.ClassDeclaration | ast.ObjectDeclaration): void {
    const { model, project } = this;
    const symbol = node.name ? model.declarationAt(node.name.start) : model.containerAt(node.start);
    if (!symbol || symbol.kind === "interface" || node.supertypes.length === 0 || node.modifiers.some((m) => ["abstract", "sealed", "expect", "actual", "annotation"].includes(m))) {
      return;
    }
    const { types } = project.hierarchy(symbol);
    const mayDoSoElsewhere = types.some((t) => t.delegates) || (node.kind === "class" && node.entries.some((e) => e.members.length > 0));
    if (!project.isFullyKnown(symbol) || mayDoSoElsewhere) {
      return;
    }
    const members = types.flatMap((t) => t.members);
    // Java's getX() may be overridden as that or as a property.
    const nameOf = (m: KotlinSymbol) => (/^(get|is)\p{Lu}/u.test(m.name) && m.kind === "function" ? m.name.replace(/^get(.)/, (_, c: string) => c.toLowerCase()) : m.name);
    const isSame = (a: KotlinSymbol, b: KotlinSymbol) => nameOf(a) === nameOf(b) && (a.parameters?.length ?? 0) === (b.parameters?.length ?? 0) && (a.receiver === undefined) === (b.receiver === undefined);
    const missing = members.filter((m, i) => m.isAbstract && !WORKS_ON_NULL.has(m.name) && !members.some((other) => !other.isAbstract && isSame(m, other)) && members.findIndex((other) => isSame(m, other)) === i);
    if (missing.length === 0) {
      return;
    }
    const owners = [...new Set(missing.map((m) => m.parent!.name))];
    const what = missing.map((m) => (m.kind === "function" ? `${m.name}()` : m.name));
    const at = node.name ?? { start: node.start, end: node.start + "object".length };
    const lines = missing.map((m) => this.overrideOf(m, symbol));
    const fix = lines.every((line) => line !== undefined) ? this.additionTo(node, lines) : undefined;
    this.report(`${symbol.name || "This object"} has to say what ${andList(what)} ${what.length > 1 ? "do" : missing[0].kind === "function" ? "does" : "is"}, as ${andList(owners)} ${owners.length > 1 ? "don't" : "doesn't"}.`, at, fix && [
      { title: "Add what's missing", edits: [fix] },
    ]);
  }

  /** The start of an override. Undefined if it can't be told how it should go. */
  private overrideOf(member: KotlinSymbol, symbol: KotlinSymbol): string | undefined {
    const { model } = this;
    const isJava = /^java\b/.test(member.file.packageName);
    if (member.typeParameters.length > 0 || member.receiverType || (isJava && ![member.type, ...(member.parameters ?? []).map((p) => p.type)].every((t) => t && ["Unit", ...BASIC].includes(t.path[t.path.length - 1])))) {
      return undefined;
    }
    const show = (type: Type | undefined) => model.types.show(model.asMemberOf(type, member, symbol));
    const type = show(model.typeOfSymbol(member));
    const parameters = (member.parameters ?? []).map((p) => {
      const shown = show(model.types.declared(p.type, member));
      return shown && `${p.isVararg ? "vararg " : ""}${p.name}: ${shown}`;
    });
    if (!type || type.includes("*") || parameters.some((p) => !p || p.includes("*"))) {
      return undefined;
    }
    const start = `override ${member.modifiers.includes("suspend") ? "suspend " : ""}`;
    return member.kind === "function"
      ? `${start}fun ${member.name}(${parameters.join(", ")})${type === "Unit" ? "" : `: ${type}`} = TODO()`
      : `${start}${member.isMutable ? "var" : "val"} ${member.name}: ${type}${member.isMutable ? " = TODO()" : " get() = TODO()"}`;
  }

  /** Adds lines at the end of the braces of a class or `when`. */
  private additionTo(node: ast.Node & { readonly kind: string; readonly bodyStart?: number }, lines: readonly string[]): TextEdit | undefined {
    const newline = this.source.includes("\r\n") ? "\r\n" : "\n";
    const indent = /^[ \t]*/.exec(this.source.slice(this.source.lastIndexOf("\n", node.start - 1) + 1))![0];
    const added = lines.map((line) => `${newline}${indent}${indent.includes("\t") ? "\t" : "    "}${line}`).join("") + newline + indent;
    if (node.kind !== "when" && node.bodyStart === undefined) {
      return { start: node.end, end: node.end, text: ` {${added}}` };
    }
    const close = node.end - 1;
    const start = this.source.slice(0, close).trimEnd().length;
    return this.source[close] === "}" ? { start, end: close, text: added } : undefined;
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

/** `take(n: Int)` */
const argumentsOf = ({ name, parameters = [] }: KotlinSymbol) =>
  `${name}(${parameters.map((p) => (p.isVararg ? "vararg " : "") + p.name + (p.detail ?? "") + (p.isOptional ? " = ..." : "")).join(", ")})`;

/** `Shape.Circle` for a class inside another. */
const pathOf = ({ name, parent }: KotlinSymbol): string => (parent ? `${pathOf(parent)}.${name}` : name);

const MAX_LISTED = 4;
const andList = (all: readonly string[]): string => {
  const items = all.length > MAX_LISTED ? [...all.slice(0, MAX_LISTED - 1), `${all.length - MAX_LISTED + 1} more`] : all;
  return items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}` : items[0];
};
const orList = (items: readonly string[]) => (items.length > 1 ? `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}` : items[0]);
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
