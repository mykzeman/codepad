import type * as ast from "./ast";
import { parseKotlin } from "./parser";
import { isSameSymbol, isStatic, isType, type Project } from "./project";
import { SymbolReader, plainName, readSourceFile, typePath, type FileOptions, type KotlinSymbol, type SourceFile, type TypePath } from "./symbols";

/** A name being used, rather than declared. */
export interface Use {
  /** Without backticks. */
  readonly name: string;
  readonly start: number;
  readonly end: number;
  readonly scope: Scope;
  readonly role: "value" | "call" | "type" | "import" | "argumentName" | "infix";
  /** What comes before the dot. */
  readonly receiver?: ast.Expression;
  /** For a type or import, the parts before this one. */
  readonly prefix?: TypePath;
  /** For a call. */
  readonly argumentCount?: number;
  /** After "::", which gives members without needing an instance. */
  readonly isReference?: boolean;
  /** For an argument's name, the function being called. */
  readonly callee?: ast.Expression;
}

/** Where names are looked up, from the inside out. */
export interface Scope {
  readonly parent?: Scope;
  readonly locals: { readonly symbol: KotlinSymbol; readonly visibleFrom: number }[];
  /** For the body of a class or object. */
  readonly container?: KotlinSymbol;
  /** For an extension, the type it extends. */
  readonly receiver?: TypePath;
  /** For an extension or class, what `this@label` calls it. */
  readonly label?: string;
}

export interface Resolution {
  readonly symbols: readonly KotlinSymbol[];
  /** False if these are only things with the right name, as when the type before a dot isn't known. */
  readonly isCertain: boolean;
}

/** What comes before a dot. */
export type Target =
  | { readonly kind: "instance" | "static"; readonly type: KotlinSymbol }
  | { readonly kind: "package"; readonly name: string };

const NOTHING: Resolution = { symbols: [], isCertain: true };
/** Enough for real code, and stops a variable whose value depends on itself. */
const MAX_TYPE_DEPTH = 30;

/** One file's names, and what each means given the rest of the project. */
export class FileModel {
  readonly tree: ast.KotlinFile;
  readonly file: SourceFile;
  readonly uses: Use[] = [];
  /** Everything the file declares, including local variables. */
  readonly declared: KotlinSymbol[] = [];

  private readonly reader: SymbolReader;
  private readonly usesByStart = new Map<number, Use>();
  /** Symbols of the file's classes and their members, by where the name starts. */
  private readonly members = new Map<number, KotlinSymbol>();
  private readonly initializers = new Map<KotlinSymbol, ast.Expression>();
  private typeDepth = 0;

  constructor(
    readonly project: Project,
    uri: string,
    readonly source: string,
    options: FileOptions = {},
  ) {
    this.tree = parseKotlin(source, options).file;
    this.file = readSourceFile(uri, source, this.tree, options);
    this.reader = new SymbolReader(source, this.file);
    this.file.symbols.forEach((s) => this.addMember(s));
    this.walkFile();
  }

  useAt(offset: number): Use | undefined {
    return this.uses.find((u) => u.start <= offset && offset <= u.end);
  }

  declarationAt(offset: number): KotlinSymbol | undefined {
    return this.declared.find((s) => s.nameStart <= offset && offset <= s.nameEnd);
  }

  // --- Meaning ---

  resolve(use: Use): Resolution {
    switch (use.role) {
      case "import":
        return certain(this.project.find([...use.prefix!, use.name], this.file));
      case "type":
        return use.prefix!.length > 0
          ? certain(optional(this.typeInScope([...use.prefix!, use.name], use.scope, use.start)))
          : this.unqualified(use);
      case "argumentName":
        return this.argumentName(use);
      case "infix":
        return this.byNameOnly(use);
      default:
        return use.receiver ? this.qualified(use, use.receiver) : this.unqualified(use);
    }
  }

  private unqualified(use: Use): Resolution {
    const functionsOnly: KotlinSymbol[] = [];
    for (const level of this.levels(use.scope, use.start, use.name)) {
      if (!level) {
        return NOTHING; // Imported from a library we don't know.
      }
      const found = this.pick(level, use);
      if (found.length > 0) {
        return certain(found);
      }
      functionsOnly.push(...level.filter((s) => s.kind === "function"));
    }
    if (use.role === "type") {
      return NOTHING;
    }
    if (functionsOnly.length > 0) {
      return certain(functionsOnly); // Its parentheses are perhaps still to come.
    }
    if (this.project.isPackage(use.name)) {
      return NOTHING;
    }
    // Something inherited from a class we don't know, or a member of what a lambda works on.
    return this.byNameOnly(use);
  }

  private qualified(use: Use, receiver: ast.Expression): Resolution {
    const target = this.typeOf(receiver);
    if (!target) {
      return this.byNameOnly(use);
    }
    if (target.kind === "package") {
      return certain(this.pick(this.project.inPackage(target.name, this.file, use.name), use));
    }
    const named = (symbols: readonly KotlinSymbol[]) => this.pick(symbols.filter((s) => s.name === use.name), use);
    const members = named([...this.membersOf(target), ...(use.isReference ? this.project.instanceMembers(target.type) : [])]);
    if (members.length > 0) {
      return certain(this.nearest(members));
    }
    const names = typeNames(this.project.hierarchy(target.type).types);
    const extensions = this.project.membersNamed(use.name).concat(this.file.symbols);
    const usable = named(extensions.filter((s) => s.receiver && names.has(s.receiver) && !s.parent && this.project.isVisible(s, this.file)));
    // Failing that, it may have been checked to be something more specific.
    return usable.length > 0 ? certain(usable) : this.byNameOnly(use);
  }

  /** An override hides what it overrides. */
  private nearest(members: readonly KotlinSymbol[]): KotlinSymbol[] {
    return members.filter((m) => m.parent === members[0].parent);
  }

  private byNameOnly(use: Use): Resolution {
    const own = this.file.symbols.filter((s) => s.receiver);
    const others = this.project.membersNamed(use.name).filter((s) => s.file.uri !== this.file.uri);
    const local = [...this.members.values()].filter((s) => s.parent);
    const candidates = [...own, ...local, ...others].filter(
      (s) => s.name === use.name && (s.file.uri === this.file.uri || !s.modifiers.includes("private")) && this.project.isVisible(s, this.file),
    );
    return { symbols: this.pick(candidates, use), isCertain: false };
  }

  private argumentName(use: Use): Resolution {
    const callee = calledName(use.callee!);
    const calleeUse = callee && this.usesByStart.get(callee.start);
    if (!calleeUse) {
      return NOTHING;
    }
    const { symbols, isCertain } = this.resolve(calleeUse);
    return { symbols: symbols.flatMap((s) => parameterSymbols(s)).filter((s) => s.name === use.name), isCertain };
  }

  /** Those of `symbols` that suit how the name is used. */
  private pick(symbols: readonly KotlinSymbol[], { role, argumentCount, receiver }: Use): KotlinSymbol[] {
    if (role === "type") {
      return symbols.filter(isType);
    }
    if (role === "value") {
      return symbols.filter((s) => s.kind !== "function");
    }
    let functions = symbols.filter((s) => s.kind === "function" && (role === "call" || s.parameters?.length === 1));
    if (role === "infix") {
      return functions;
    }
    if (!receiver && functions.some((s) => !s.receiver)) {
      functions = functions.filter((s) => !s.receiver);
    }
    const fitting = functions.filter((s) => argumentCount === undefined || takes(s, argumentCount));
    const callable = [...(fitting.length > 0 ? fitting : functions), ...symbols.filter((s) => isType(s) && s.kind !== "typeParameter")];
    return callable.length > 0 ? callable : [...symbols];
  }

  /** Names usable on their own, nearest first. An undefined level hides everything after it. */
  *levels(scope: Scope | undefined, offset: number, name?: string): Generator<KotlinSymbol[] | undefined> {
    const named = (symbols: KotlinSymbol[]) => (name === undefined ? symbols : symbols.filter((s) => s.name === name));
    let hasInstance = true;
    for (; scope; scope = scope.parent) {
      const { locals, receiver, container } = scope;
      if (locals.length > 0) {
        yield named(locals.filter((l) => l.visibleFrom <= offset).map((l) => l.symbol).reverse());
      }
      const extended = receiver && this.typeInScope(receiver, scope, offset);
      if (extended) {
        yield named(this.project.instanceMembers(extended));
      }
      if (container) {
        if (hasInstance || container.kind === "object") {
          yield named(this.project.instanceMembers(container));
        }
        yield named(this.project.hierarchy(container).types.flatMap((t) => this.project.statics(t)));
        // A nested class has no outer instance to take members from.
        hasInstance &&= !container.parent || container.modifiers.includes("inner");
      }
    }
    yield* this.project.visibleFrom(this.file, name);
  }

  /** Names of the types that `this` is known to have at a scope. */
  receiverTypes(scope: Scope | undefined, offset: number): Set<string> {
    const names = new Set<string>();
    for (; scope; scope = scope.parent) {
      const type = scope.container ?? (scope.receiver && this.typeInScope(scope.receiver, scope, offset));
      if (type) {
        typeNames(this.project.hierarchy(type).types).forEach((n) => names.add(n));
      } else if (scope.receiver) {
        names.add(scope.receiver[scope.receiver.length - 1]).add("Any");
      }
    }
    return names;
  }

  /** Members that can follow a dot, other than extensions. */
  membersOf(target: Exclude<Target, { kind: "package" }>): KotlinSymbol[] {
    if (target.kind === "static") {
      return this.project.statics(target.type);
    }
    const { type } = target;
    const nested = type.kind === "object" ? this.project.statics(type).filter(isStatic) : [];
    return [...this.project.instanceMembers(type), ...nested];
  }

  /** What an expression is, as far as that can be told without working out generic types. */
  typeOf(node: ast.Expression): Target | undefined {
    if (this.typeDepth > MAX_TYPE_DEPTH) {
      return undefined;
    }
    this.typeDepth++;
    try {
      return this.computeType(node);
    } finally {
      this.typeDepth--;
    }
  }

  private computeType(node: ast.Expression): Target | undefined {
    switch (node.kind) {
      case "parenthesized":
        return this.typeOf(node.expression);
      case "unary":
        return node.operator === "!!" ? this.typeOf(node.operand) : undefined;
      case "typeCheck":
        return node.operator === "as" || node.operator === "as?" ? this.instanceAt(node.type) : undefined;
      case "string":
        return instance(this.project.find(["kotlin", "String"], this.file)[0]);
      case "this":
      case "super":
        return this.typeOfThis(node);
      case "call": {
        const callee = calledName(node.callee);
        return callee && this.typeOfUse(callee.start, true);
      }
      case "name":
        return this.typeOfUse(node.start) ?? this.packageAt(node);
      case "member":
        return (node.name && this.typeOfUse(node.name.start)) ?? this.packageAt(node);
      default:
        return undefined;
    }
  }

  private typeOfUse(start: number, isCall = false): Target | undefined {
    const use = this.usesByStart.get(start);
    const { symbols, isCertain } = use ? this.resolve(use) : NOTHING;
    const [symbol] = symbols;
    if (!symbol || !isCertain) {
      return undefined;
    }
    if (symbol.kind === "object" || symbol.kind === "enumEntry") {
      return instance(symbol);
    }
    if (isType(symbol)) {
      return symbol.kind === "typeParameter" ? undefined : { kind: isCall ? "instance" : "static", type: symbol };
    }
    if (isCall && symbol.kind !== "function") {
      return undefined; // Calls a value, which has a function type.
    }
    return this.typeOfValue(symbol);
  }

  /** The type of a variable, or of what a function returns. */
  private typeOfValue(symbol: KotlinSymbol): Target | undefined {
    const { type, calls, file, parent } = symbol;
    const initializer = this.initializers.get(symbol);
    if (type) {
      const scope = this.scopes.get(symbol);
      return instance(scope ? this.typeInScope(type, scope, symbol.nameStart) : this.project.resolveType(type, file, parent));
    }
    if (initializer) {
      const target = this.typeOf(initializer);
      return target?.kind === "instance" ? target : undefined;
    }
    const called = calls && this.project.resolvePath(calls, file, parent, (s) => isType(s) || (s.kind === "function" && !s.receiver));
    if (!called || this.typeDepth > MAX_TYPE_DEPTH) {
      return undefined;
    }
    if (isType(called)) {
      return instance(called);
    }
    this.typeDepth++;
    try {
      return this.typeOfValue(called);
    } finally {
      this.typeDepth--;
    }
  }

  private typeOfThis({ kind, start, label }: ast.ThisExpression): Target | undefined {
    let scope: Scope | undefined = this.thisScopes.get(start);
    while (scope && !(scope.container || scope.receiver) || (scope && label && scope.label !== plainName(label))) {
      scope = scope.parent;
    }
    const type = scope?.container ?? (scope?.receiver && this.typeInScope(scope.receiver, scope, start));
    if (!type) {
      return undefined;
    }
    return instance(kind === "this" ? type : this.project.supertypesOf(type)[0]);
  }

  private packageAt(node: ast.Expression): Target | undefined {
    const parts: string[] = [];
    let part: ast.Expression = node;
    for (; part.kind === "member" && part.name; part = part.receiver) {
      parts.unshift(plainName(part.name));
    }
    if (part.kind !== "name") {
      return undefined;
    }
    const name = [plainName(part), ...parts].join(".");
    return this.project.isPackage(name) ? { kind: "package", name } : undefined;
  }

  private instanceAt(type: ast.TypeNode): Target | undefined {
    const path = typePath(type);
    const first = type.kind === "nullableType" ? undefined : this.usesByStart.get(type.start);
    return path && instance(first ? this.typeInScope(path, first.scope, type.start) : this.project.resolveType(path, this.file));
  }

  /** The type a path means, minding local classes and type parameters. */
  typeInScope(path: TypePath, scope: Scope | undefined, offset: number): KotlinSymbol | undefined {
    const [first, ...rest] = path;
    for (const level of this.levels(scope?.receiver === path ? scope.parent : scope, offset, first)) {
      if (!level) {
        return undefined;
      }
      const found = rest.reduce<KotlinSymbol[]>(
        (symbols, name) => symbols.flatMap((s) => this.project.statics(s)).filter((s) => s.name === name && isType(s)),
        level.filter(isType),
      );
      if (found.length > 0) {
        return found[0];
      }
    }
    return rest.length > 0 ? this.project.find(path, this.file).find(isType) : undefined;
  }

  /** Every function or class that a call could mean, going by name alone. */
  called(callee: ast.Expression): readonly KotlinSymbol[] {
    const name = calledName(callee);
    const use = name && this.usesByStart.get(name.start);
    const { symbols, isCertain } = use ? this.resolve({ ...use, argumentCount: undefined }) : NOTHING;
    return isCertain ? symbols : [];
  }

  // --- Reading the tree ---

  private readonly scopes = new Map<KotlinSymbol, Scope>();
  /** By where each `this` or `super` starts. */
  private readonly thisScopes = new Map<number, Scope>();

  private addMember(symbol: KotlinSymbol): void {
    if (symbol.nameEnd > symbol.nameStart) {
      this.members.set(symbol.nameStart, symbol);
      this.declared.push(symbol);
    }
    symbol.members.forEach((m) => this.addMember(m));
  }

  private walkFile(): void {
    const { annotations, imports, statements } = this.tree;
    const scope: Scope = { locals: [] };
    this.walkAnnotations(annotations, scope);
    for (const { path } of imports) {
      this.addPath(path, "import", scope);
    }
    for (const statement of statements) {
      this.walk(statement, scope);
    }
  }

  private addUse(name: ast.Name, use: Omit<Use, "name" | "start" | "end">): void {
    const added = { ...use, name: plainName(name), start: name.start, end: name.end };
    this.uses.push(added);
    this.usesByStart.set(name.start, added);
  }

  private addPath(path: readonly ast.Name[], role: "type" | "import", scope: Scope): void {
    path.forEach((name, i) => this.addUse(name, { role, scope, prefix: path.slice(0, i).map(plainName) }));
  }

  private declare(symbols: readonly KotlinSymbol[], scope: Scope, visibleFrom: number): void {
    for (const symbol of symbols) {
      scope.locals.push({ symbol, visibleFrom });
      this.scopes.set(symbol, scope);
      if (!this.members.has(symbol.nameStart)) {
        this.addMember(symbol);
      }
    }
  }

  private walkAll(nodes: readonly ast.Statement[], scope: Scope): void {
    nodes.forEach((n) => this.walk(n, scope));
  }

  private walk(node: ast.Statement | undefined, scope: Scope, argumentCount?: number): void {
    switch (node?.kind) {
      case undefined:
      case "error":
      case "literal":
        return;
      case "class":
      case "object":
        return this.walkContainer(node, scope);
      case "function":
        return this.walkFunction(node, scope);
      case "property":
        return this.walkProperty(node, scope);
      case "typeAlias": {
        this.walkAnnotations(node.annotations, scope);
        this.declareLocally(node, scope);
        const inner: Scope = { parent: scope, locals: [] };
        this.declare(this.reader.typeParameters(node.typeParameters), inner, 0);
        return this.walkType(node.type, inner);
      }
      case "constructor": {
        this.walkAnnotations(node.annotations, scope);
        const inner = this.parameterScope(node.parameters, { parent: scope, locals: [] });
        node.delegateArguments.forEach((a) => this.walk(a.value, inner));
        return this.walk(node.body, inner);
      }
      case "initializer":
        return this.walk(node.body, scope);
      case "assignment":
        this.walk(node.target, scope);
        return this.walk(node.value, scope);
      case "name":
        return this.addUse(node, { scope, role: argumentCount === undefined ? "value" : "call", argumentCount });
      case "string":
        return this.walkAll(node.templates, scope);
      case "this":
      case "super":
        this.thisScopes.set(node.start, scope);
        return;
      case "parenthesized":
        return this.walk(node.expression, scope);
      case "collection":
        return this.walkAll(node.elements, scope);
      case "unary":
        return this.walk(node.operand, scope);
      case "binary":
        this.walk(node.left, scope);
        if (/^[\p{L}_`]/u.test(node.operator) && node.operator !== "in") {
          const start = this.source.indexOf(node.operator, node.left.end);
          this.addUse({ text: node.operator, start, end: start + node.operator.length }, { scope, role: "infix", receiver: node.left });
        }
        return this.walk(node.right, scope);
      case "typeCheck":
        this.walk(node.expression, scope);
        return this.walkType(node.type, scope);
      case "member":
        this.walk(node.receiver, scope);
        if (node.name) {
          this.addUse(node.name, { scope, role: argumentCount === undefined ? "value" : "call", argumentCount, receiver: node.receiver });
        }
        return;
      case "call":
        this.walk(node.callee, scope, node.arguments.length);
        node.typeArguments.forEach((a) => this.walkType(a.type, scope));
        for (const { name, value } of node.arguments) {
          if (name) {
            this.addUse(name, { scope, role: "argumentName", callee: node.callee });
          }
          this.walk(value, scope);
        }
        return;
      case "index":
        this.walk(node.receiver, scope);
        return this.walkAll(node.indices, scope);
      case "reference":
        this.walk(node.receiver, scope);
        if (node.name && node.name.text !== "class") {
          this.addUse(node.name, { scope, role: "call", receiver: node.receiver, isReference: true });
        }
        return;
      case "lambda": {
        const inner: Scope = { parent: scope, locals: [] };
        for (const parameter of node.parameters ?? []) {
          this.walkVariableType(parameter, scope);
          this.declare(this.reader.variables(parameter, "parameter"), inner, 0);
        }
        return this.walkAll(node.statements, inner);
      }
      case "block":
        return this.walkAll(node.statements, { parent: scope, locals: [] });
      case "if":
        this.walk(node.condition, scope);
        this.walk(node.thenBranch, scope);
        return this.walk(node.elseBranch, scope);
      case "when":
        return this.walkWhen(node, scope);
      case "try":
        this.walk(node.body, scope);
        for (const { parameter, body } of node.catches) {
          this.walk(body, this.parameterScope(parameter ? [parameter] : [], { parent: scope, locals: [] }));
        }
        return this.walk(node.finallyBody, scope);
      case "for": {
        this.walk(node.iterable, scope);
        this.walkVariableType(node.variable, scope);
        const inner: Scope = { parent: scope, locals: [] };
        this.declare(this.reader.variables(node.variable, "variable"), inner, 0);
        return this.walk(node.body, inner);
      }
      case "while":
        this.walk(node.condition, scope);
        return this.walk(node.body, scope);
      case "doWhile": {
        // The condition can use what the body declares.
        const inner: Scope = { parent: scope, locals: [] };
        this.walkAll(node.body?.kind === "block" ? node.body.statements : node.body ? [node.body] : [], inner);
        return this.walk(node.condition, inner);
      }
      case "labeled":
        return this.walk(node.expression, scope);
      default:
        return this.walk((node as ast.JumpExpression).value, scope);
    }
  }

  /** The symbol of a declaration in a class or file, or of one made here for a local declaration. */
  private declareLocally(node: ast.Declaration, scope: Scope): KotlinSymbol | undefined {
    const name = node.kind === "class" || node.kind === "object" || node.kind === "function" || node.kind === "typeAlias" ? node.name : undefined;
    const known = name && this.members.get(name.start);
    if (known || !name) {
      return known;
    }
    const symbols = this.reader.read(node);
    this.declare(symbols, scope, node.start);
    return symbols[0];
  }

  private walkContainer(node: ast.ClassDeclaration | ast.ObjectDeclaration, scope: Scope): void {
    this.walkAnnotations(node.annotations, scope);
    const symbol =
      this.declareLocally(node, scope) ??
      scope.container?.members.find((m) => m.nameStart === node.start && m.kind === "object") ??
      this.reader.objectSymbol(node as ast.ObjectDeclaration);
    if (!this.members.has(symbol.nameStart)) {
      symbol.members.forEach((m) => this.addMember(m)); // Of an object expression.
    }
    const outer: Scope = { parent: scope, locals: [] };
    if (node.kind === "class") {
      this.walkTypeParameters(node.typeParameters, outer);
    }
    const body: Scope = { parent: outer, locals: [], container: symbol, label: symbol.name };
    // Constructor parameters are for initial values only, not for the functions.
    const constructor: Scope = { parent: body, locals: [] };
    if (node.kind === "class") {
      this.parameterScope(node.parameters ?? [], constructor);
    }
    for (const { type, arguments: args, delegate } of node.supertypes) {
      this.walkType(type, outer);
      args?.forEach((a) => this.walkArgument(a, constructor));
      this.walk(delegate, constructor);
    }
    for (const entry of node.kind === "class" ? node.entries : []) {
      entry.arguments.forEach((a) => this.walkArgument(a, body));
      const container = this.members.get(entry.name.start);
      this.walkMembers(entry.members, { parent: body, locals: [], container }, { parent: body, locals: [], container });
    }
    this.walkMembers(node.members, body, constructor);
  }

  private walkArgument({ value }: ast.Argument, scope: Scope): void {
    this.walk(value, scope);
  }

  private walkMembers(members: readonly ast.Statement[], body: Scope, constructor: Scope): void {
    for (const member of members) {
      if (member.kind === "property") {
        this.walkProperty(member, body, constructor);
      } else {
        this.walk(member, member.kind === "initializer" ? constructor : body);
      }
    }
  }

  private walkFunction(node: ast.FunctionDeclaration, scope: Scope): void {
    this.walkAnnotations(node.annotations, scope);
    this.declareLocally(node, scope);
    const outer: Scope = { parent: scope, locals: [] };
    this.walkTypeParameters(node.typeParameters, outer);
    this.walkType(node.receiver, outer);
    const inner = this.parameterScope(node.parameters, {
      parent: outer,
      locals: [],
      receiver: typePath(node.receiver),
      label: node.name && plainName(node.name),
    });
    this.walkType(node.returnType, outer);
    this.walk(node.body, inner);
  }

  private walkProperty(node: ast.PropertyDeclaration, scope: Scope, initial = scope): void {
    this.walkAnnotations(node.annotations, scope);
    const outer: Scope = { parent: scope, locals: [], receiver: typePath(node.receiver), label: node.variable.name && plainName(node.variable.name) };
    this.walkTypeParameters(node.typeParameters, outer);
    this.walkType(node.receiver, outer);
    this.walkVariableType(node.variable, outer);
    this.walk(node.initializer, initial);
    this.walk(node.delegate, initial);
    for (const { annotations, parameters, body } of node.accessors) {
      this.walkAnnotations(annotations, outer);
      this.walk(body, this.parameterScope(parameters, { parent: outer, locals: [] }));
    }
    const { name } = node.variable;
    const known = name && this.members.get(name.start);
    const symbols = known ? [known] : this.reader.variables(node.variable, "variable");
    if (!known && (!node.variable.components || !this.members.has(node.variable.components[0]?.name?.start ?? -1))) {
      this.declare(symbols, scope, node.end);
    }
    if (node.initializer && !node.variable.components && symbols.length > 0) {
      this.initializers.set(symbols[0], node.initializer);
    }
  }

  private walkWhen({ subject, entries }: ast.WhenExpression, scope: Scope): void {
    const inner: Scope = { parent: scope, locals: [] };
    this.walk(subject, inner);
    for (const { conditions, guard, body } of entries) {
      for (const condition of conditions) {
        if ("type" in condition) {
          this.walkType(condition.type, inner);
        } else {
          this.walk(condition.expression, inner);
        }
      }
      this.walk(guard, inner);
      this.walk(body, inner);
    }
  }

  private parameterScope(parameters: readonly ast.Parameter[], scope: Scope): Scope {
    for (const parameter of parameters) {
      this.walkAnnotations(parameter.annotations, scope);
      this.walkType(parameter.type, scope);
      this.walk(parameter.defaultValue, scope);
      const known = parameter.name && this.members.get(parameter.name.start);
      this.declare(known ? [known] : this.reader.parameter(parameter, "parameter"), scope, 0);
    }
    return scope;
  }

  private walkTypeParameters(nodes: readonly ast.TypeParameter[], scope: Scope): void {
    this.declare(this.reader.typeParameters(nodes), scope, 0);
    nodes.forEach((n) => this.walkType(n.bound, scope));
  }

  private walkVariableType({ type, components }: ast.Variable, scope: Scope): void {
    this.walkType(type, scope);
    components?.forEach((c) => this.walkVariableType(c, scope));
  }

  private walkAnnotations(annotations: readonly ast.Annotation[], scope: Scope): void {
    for (const { path, arguments: args } of annotations) {
      this.addPath(path, "type", scope);
      args.forEach((a) => this.walk(a.value, scope));
    }
  }

  private walkType(type: ast.TypeNode | undefined, scope: Scope): void {
    switch (type?.kind) {
      case "userType":
        this.addPath(type.parts.map((p) => p.name), "type", scope);
        type.parts.forEach((p) => p.typeArguments.forEach((a) => this.walkType(a.type, scope)));
        return;
      case "functionType":
        this.walkType(type.receiver, scope);
        type.parameters.forEach((p) => this.walkType(p.type, scope));
        return this.walkType(type.returnType, scope);
      case "nullableType":
        return this.walkType(type.type, scope);
      case "intersectionType":
        this.walkType(type.left, scope);
        return this.walkType(type.right, scope);
      default:
        return;
    }
  }
}

const certain = (symbols: readonly KotlinSymbol[]): Resolution => ({ symbols: distinct(symbols), isCertain: true });

const optional = (symbol: KotlinSymbol | undefined) => (symbol ? [symbol] : []);

const instance = (type: KotlinSymbol | undefined): Target | undefined => type && { kind: "instance", type };

/** The name that decides what `a.b(...)` or `b(...)` calls. */
function calledName(callee: ast.Expression): ast.Name | undefined {
  return callee.kind === "name" ? callee : callee.kind === "member" ? callee.name : undefined;
}

/** Everything is an `Any`, even if it doesn't say so. */
export function typeNames(types: readonly KotlinSymbol[]): Set<string> {
  return new Set([...types.map((t) => t.name), "Any"]);
}

export function distinct(symbols: readonly KotlinSymbol[]): KotlinSymbol[] {
  return symbols.filter((s, i) => symbols.findIndex((other) => isSameSymbol(s, other)) === i);
}

/** The parameters of a function or constructor as symbols, or the properties they declare. */
function parameterSymbols(owner: KotlinSymbol): KotlinSymbol[] {
  return (owner.parameters ?? []).map(
    (p) =>
      owner.members.find((m) => m.nameStart === p.nameStart) ?? {
        name: p.name, kind: "parameter", file: owner.file, nameStart: p.nameStart, nameEnd: p.nameEnd, modifiers: [], detail: p.detail, supertypes: [], members: [],
      },
  );
}

function takes({ parameters = [] }: KotlinSymbol, count: number): boolean {
  return count >= parameters.filter((p) => !p.isOptional && !p.isVararg).length && (count <= parameters.length || parameters.some((p) => p.isVararg));
}
