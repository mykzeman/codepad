import type * as ast from "./ast";
import { Binder, calledName, dottedName, unlabeled, type Cast, type LambdaUse, type Origin, type Scope, type Use } from "./binder";
import { parseKotlin } from "./parser";
import { isSameSymbol, isStatic, isType, type Project } from "./project";
import { plainName, readSourceFile, readType, type FileOptions, type KotlinSymbol, type ParameterInfo, type SourceFile, type TypePath, type TypeRef } from "./symbols";
import { Types, variableKey, withNull, type Bindings, type FunctionType, type Type } from "./types";

export interface Resolution {
  readonly symbols: readonly KotlinSymbol[];
  /** False if these are only things with the right name, as when the type before a dot isn't known. */
  readonly isCertain: boolean;
}

/** What comes before a dot. */
export type Target =
  | { readonly kind: "instance"; readonly type: Type }
  | { readonly kind: "static"; readonly symbol: KotlinSymbol }
  | { readonly kind: "package"; readonly name: string };

const NOTHING: Resolution = { symbols: [], isCertain: true };
/** Enough for real code, and stops a variable whose value depends on itself. */
const MAX_TYPE_DEPTH = 60;

const OPERATOR_FUNCTIONS: Readonly<Record<string, string>> = {
  "+": "plus", "-": "minus", "*": "times", "/": "div", "%": "rem", "..": "rangeTo", "..<": "rangeUntil",
};
const BOOLEAN_OPERATORS = new Set(["==", "!=", "===", "!==", "<", ">", "<=", ">=", "&&", "||", "in", "!in"]);

/** A function as one call uses it. */
export interface Call {
  readonly symbol: KotlinSymbol;
  readonly receiver?: Type;
  readonly arguments: readonly ast.Argument[];
  readonly typeArguments: readonly (Type | undefined)[];
  /** Whether it's skipped if the receiver is null. */
  readonly isSafe?: boolean;
  /** Where the arguments' parameter can't be told from their order. */
  readonly trailing?: ast.Argument;
}

export interface Signature {
  readonly symbol: KotlinSymbol;
  readonly parameter?: number;
  /** Whether the arguments so far suit it. */
  readonly isFitting: boolean;
}

/** How deep one question about types has led, across all files. */
let depth = 0;

/** One file's names, and what each means given the rest of the project. */
export class FileModel {
  readonly tree: ast.KotlinFile;
  readonly hasSyntaxErrors: boolean;
  readonly file: SourceFile;
  readonly types: Types;
  private readonly binder: Binder;
  private readonly targets = new Map<ast.Node, Target | undefined>();
  private readonly symbolTypes = new Map<KotlinSymbol, Type | undefined>();
  private readonly lambdaTypes = new Map<ast.LambdaExpression, FunctionType | undefined>();
  /** Set when a type was given up on for depending on itself, so that it isn't remembered. */
  private isCutShort = false;

  constructor(
    readonly project: Project,
    uri: string,
    readonly source: string,
    options: FileOptions = {},
  ) {
    const { file, errors } = parseKotlin(source, options);
    this.tree = file;
    this.hasSyntaxErrors = errors.length > 0;
    this.file = readSourceFile(uri, source, this.tree, options);
    this.types = new Types(project);
    this.binder = new Binder(this.tree, this.file, source);
  }

  get uses(): readonly Use[] {
    return this.binder.uses;
  }

  /** Everything the file declares, including local variables. */
  get declared(): readonly KotlinSymbol[] {
    return this.binder.declared;
  }

  /** Every call of something with a name, outer ones first. */
  get calls(): readonly ast.CallExpression[] {
    return [...this.binder.callsByCallee.values()];
  }

  useAt(offset: number): Use | undefined {
    return this.uses.find((u) => u.start <= offset && offset <= u.end);
  }

  useStartingAt(offset: number): Use | undefined {
    return this.binder.usesByStart.get(offset);
  }

  declarationAt(offset: number): KotlinSymbol | undefined {
    return this.declared.find((s) => s.nameStart <= offset && offset <= s.nameEnd);
  }

  // --- What names refer to ---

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
      const found = this.pick(this.applicable(level, use), use);
      if (found.length > 0) {
        return certain(this.fitting(found, use));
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

  /** Without the extensions of anything that isn't "this" here, unless that leaves nothing. */
  private applicable(symbols: KotlinSymbol[], { scope, start }: Use): KotlinSymbol[] {
    if (!symbols.some((s) => s.receiver)) {
      return symbols;
    }
    const ranks = this.thisTypes(scope, start).map((t) => this.extensionRank(t));
    const rank = (s: KotlinSymbol) => (s.receiver === undefined ? 0 : Math.min(...ranks.map((rankOf) => rankOf(s) ?? Infinity)));
    const found = symbols.filter((s) => rank(s) < Infinity).sort((a, b) => rank(a) - rank(b));
    return found.length > 0 ? found : symbols;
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
    // After "::", a class's name gives its members too.
    const type = target.kind === "instance" ? target.type : use.isReference ? this.instanceOf(target.symbol) : undefined;
    const members = named([...this.membersOf(target), ...(target.kind === "static" && type ? this.membersOf({ kind: "instance", type }) : [])]);
    if (members.length > 0) {
      return certain(this.fitting(nearest(members), use));
    }
    const extensions = type ? named(this.extensionsOf(type, use.name, use)) : [];
    // Failing that, it may have been checked to be something more specific.
    return extensions.length > 0 ? certain(this.fitting(extensions, use, type)) : this.byNameOnly(use);
  }

  /** Tells which extensions can be used on something of this type, and how specific they are: lower is more so. */
  extensionRank(type: Type): (symbol: KotlinSymbol) => number | undefined {
    const ranks = new Map<string, number>([["Any", 1000]]);
    [...this.types.hierarchy(type).map((t) => t.symbol.name), ...(type.kind === "function" ? ["Function"] : [])].forEach((n, i) => ranks.set(n, ranks.get(n) ?? i));
    return (s) => {
      const alias = s.receiver !== undefined && this.project.isAlias(s.receiver) ? this.types.classOf(this.types.declared(s.receiverType, s))?.name : undefined;
      const rank = s.receiver === undefined ? undefined : ranks.get(alias ?? s.receiver);
      return rank !== undefined && this.types.accepts(withNull(this.types.declared(s.receiverType, s), true), type) ? rank : undefined;
    };
  }

  /** Extensions that a value of this type has, those for the most specific type first. Without a name, also those that need an import. */
  extensionsOf(type: Type, name?: string, use?: Use): KotlinSymbol[] {
    const rankOf = this.extensionRank(type);
    const candidates =
      name === undefined
        ? this.project.extensions(this.file)
        : [...this.file.symbols, ...this.project.membersNamed(name).filter((s) => s.file.uri !== this.file.uri)].filter((s) => s.name === name && this.project.isVisible(s, this.file));
    // Extensions may be members of something that's "this" where they're used.
    const scoped = use ? this.thisTypes(use.scope, use.start).flatMap((t) => this.membersOf({ kind: "instance", type: t })) : [];
    return [...scoped.filter((s) => name === undefined || s.name === name), ...candidates.filter((s) => !s.parent)]
      .flatMap((symbol) => {
        const rank = rankOf(symbol);
        return rank === undefined ? [] : [{ symbol, rank }];
      })
      .sort((a, b) => a.rank - b.rank)
      .map((c) => c.symbol);
  }

  private byNameOnly(use: Use): Resolution {
    const own = this.file.symbols.filter((s) => s.receiver);
    const others = this.project.membersNamed(use.name).filter((s) => s.file.uri !== this.file.uri);
    const local = [...this.binder.members.values()].filter((s) => s.parent);
    const candidates = [...own, ...local, ...others].filter(
      (s) => s.name === use.name && (s.file.uri === this.file.uri || !s.modifiers.includes("private")) && this.project.isVisible(s, this.file),
    );
    return { symbols: this.pick(candidates, use), isCertain: false };
  }

  private argumentName(use: Use): Resolution {
    const callee = calledName(use.callee!);
    const calleeUse = callee && this.useStartingAt(callee.start);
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

  /** Of overloads, those whose parameters suit the arguments, and extend the most specific type. */
  private fitting(symbols: KotlinSymbol[], use: Use, receiver?: Type): KotlinSymbol[] {
    if (symbols.length < 2 || (use.role !== "infix" && (use.role !== "call" || use.argumentCount === undefined))) {
      return symbols;
    }
    const nearestReceiver = receiver ? symbols.filter((s) => s.receiver === symbols[0].receiver) : symbols;
    const args = use.role === "infix" ? this.infixArguments(use) : this.binder.callsByCallee.get(use.start)?.arguments;
    if (!args) {
      return nearestReceiver;
    }
    // Lambdas are left out, as what they give depends on which function it is.
    const suits = (s: KotlinSymbol) => this.matches({ symbol: s, receiver, arguments: args, typeArguments: [], trailing: this.trailingOf(use.start) }, false);
    const found = symbols.filter(suits);
    return found.length > 0 ? found.filter((s) => s.receiver === found[0].receiver) : nearestReceiver;
  }

  private infixArguments(use: Use): ast.Argument[] {
    const node = [...this.binder.infixes.values()].find((n) => n.left === use.receiver);
    return node ? [{ value: node.right, start: node.right.start, end: node.right.end }] : [];
  }

  /** Names usable on their own, nearest first. An undefined level hides everything after it. */
  *levels(scope: Scope | undefined, offset: number, name?: string): Generator<KotlinSymbol[] | undefined> {
    const named = (symbols: KotlinSymbol[]) => (name === undefined ? symbols : symbols.filter((s) => s.name === name));
    let hasInstance = true;
    for (; scope; scope = scope.parent) {
      const { locals, container } = scope;
      if (locals.length > 0) {
        const visible = named(locals.filter((l) => l.visibleFrom <= offset).map((l) => l.symbol).reverse());
        yield visible.filter((s) => !isImplicit(s) || this.lambdaTakesOne(scope!));
      }
      for (const cast of this.thisCastsIn(scope, offset)) {
        const symbol = this.types.classOf(cast);
        yield symbol ? named(this.project.instanceMembers(symbol)) : [];
      }
      const extended = this.types.classOf(this.receiverOf(scope, offset));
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

  /** Whether a name used here could come from something this knows nothing about, such as a library's class. */
  isOpenEnded(scope: Scope | undefined, offset: number): boolean {
    for (; scope; scope = scope.parent) {
      const { lambda, receiver, container } = scope;
      const type = lambda ? this.lambdaType(lambda) : undefined;
      const extended = receiver ? this.receiverOf(scope, offset) : type?.receiver;
      const use = lambda && this.binder.lambdaUses.get(lambda);
      const hasUnknownThis = (lambda && (!type || (!type.receiver && this.hasThis(lambda)))) || (receiver && !extended) || (use && "call" in use && !this.isSettled(use.call));
      const casts = this.thisCastsIn(scope, offset);
      if (hasUnknownThis || casts.some((t) => !t || !this.isFullyKnown(t)) || (extended && !this.isFullyKnown(extended)) || (container && ![container, ...this.companionsOf(container)].every((s) => this.project.isFullyKnown(s)))) {
        return true;
      }
    }
    return this.file.imports.some((i) => i.isWildcard && !this.project.hasPackage(i.path.join(".")) && !this.project.find(i.path, this.file).some((s) => this.project.isFullyKnown(s)));
  }

  private companionsOf(container: KotlinSymbol): KotlinSymbol[] {
    return this.project.hierarchy(container).types.flatMap((t) => t.members.filter((m) => m.modifiers.includes("companion")));
  }

  /** Whether a check says that `node` is of some class that isn't known. */
  hasUnknownCast(node: ast.Expression, use: Use): boolean {
    const name = dottedName(node);
    for (let scope: Scope | undefined = use.scope; name && scope; scope = scope.parent) {
      const { parent } = scope;
      if (scope.casts?.some((c) => c.name === name && c.type && !this.typeAt(c.type, parent, c.offset))) {
        return true;
      }
    }
    return false;
  }

  /** Whether everything that a type inherits from is known. */
  isFullyKnown(type: Type): boolean {
    const symbol = this.types.classOf(type);
    return symbol !== undefined && type.kind !== "function" && this.project.isFullyKnown(symbol);
  }

  /** Whether a lambda is one that gets a "this", known or not. */
  private hasThis(lambda: ast.LambdaExpression): boolean {
    const use = this.binder.lambdaUses.get(lambda);
    if (!use || !("call" in use)) {
      return use?.type?.function?.receiver !== undefined;
    }
    const call = this.callOf(use.call, false);
    return call !== undefined && this.parameterOf(use.argument, call)?.type?.function?.receiver !== undefined;
  }

  /** Whether all the functions a call could mean give their lambdas the same "this". */
  private isSettled(call: ast.CallExpression): boolean {
    const hasReceiver = (s: KotlinSymbol) => s.parameters?.[s.parameters.length - 1]?.type?.function?.receiver !== undefined;
    const all = this.called(calledName(call.callee)?.start ?? -1);
    return all.length > 0 && all.every((s) => hasReceiver(s) === hasReceiver(all[0]));
  }

  /** Whether a lambda has an `it`. */
  private lambdaTakesOne({ lambda }: Scope): boolean {
    const type = lambda && this.lambdaType(lambda);
    return !type || type.parameters.length === 1;
  }

  /** What `this` is in the body of an extension, or of a lambda such as that of `apply`. */
  private receiverOf({ receiver, lambda, parent }: Scope, offset: number): Type | undefined {
    return receiver ? this.typeAt(receiver, parent, offset) : lambda && this.lambdaType(lambda)?.receiver;
  }

  /** Every `this` there is at a scope, innermost first. */
  thisTypes(scope: Scope | undefined, offset: number): Type[] {
    const found: Type[] = [];
    for (; scope; scope = scope.parent) {
      found.push(...this.thisCastsIn(scope, offset).flatMap((t) => t ?? []));
      const type = scope.container ? this.instanceOf(scope.container) : this.receiverOf(scope, offset);
      if (type) {
        found.push(type);
      }
    }
    return found;
  }

  /** An object expression, or a companion without a name, by where it starts. */
  containerAt(start: number): KotlinSymbol | undefined {
    return this.binder.containers.get(start);
  }

  /** A type from the declaration of something `inheritor` inherits, with the type arguments it inherits it with. */
  asMemberOf(type: Type | undefined, member: KotlinSymbol, inheritor: KotlinSymbol): Type | undefined {
    return this.types.substitute(type, this.classBindings(member, this.instanceOf(inheritor)));
  }

  /** Where the type of something in this file comes from, if it isn't written down. */
  originOf(symbol: KotlinSymbol): Origin | undefined {
    return this.binder.origins.get(symbol.nameStart);
  }

  /** The call that a lambda is passed to. */
  callAround(lambda: ast.LambdaExpression): ast.CallExpression | undefined {
    const use = this.binder.lambdaUses.get(lambda);
    return use && "call" in use ? use.call : undefined;
  }

  /** What a check such as `if (this is Circle)` says about `this`. Undefined for a class that isn't known. */
  private thisCastsIn(scope: Scope, offset: number): (Type | undefined)[] {
    const casts = scope.casts?.filter((c) => c.name === "this" && c.type && c.visibleFrom <= offset) ?? [];
    return casts.map((c) => this.typeAt(c.type, scope.parent, c.offset));
  }

  /** Members that can follow a dot, other than extensions. */
  membersOf(target: Exclude<Target, { kind: "package" }>): KotlinSymbol[] {
    if (target.kind === "static") {
      return this.project.statics(target.symbol);
    }
    const symbol = this.types.classOf(target.type);
    if (!symbol) {
      return [];
    }
    const nested = symbol.kind === "object" ? this.project.statics(symbol).filter(isStatic) : [];
    return [...this.project.instanceMembers(symbol), ...nested];
  }

  /** Every function or class that a call could mean, going by name alone. */
  called(calleeStart: number): readonly KotlinSymbol[] {
    const use = this.useStartingAt(calleeStart);
    const { symbols, isCertain } = use ? this.unnarrowed({ ...use, argumentCount: undefined }) : NOTHING;
    return isCertain ? symbols : [];
  }

  private unnarrowed(use: Use): Resolution {
    const target = use.receiver && this.typeOf(use.receiver);
    if (target?.kind !== "instance") {
      return this.resolve(use);
    }
    const members = this.membersOf(target).filter((s) => s.name === use.name && s.kind === "function");
    return certain(members.length > 0 ? members : this.extensionsOf(target.type, use.name, use).filter((s) => s.kind === "function"));
  }

  // --- Types ---

  /** What an expression is. Undefined if that can't be told. */
  typeOf(node: ast.Expression): Target | undefined {
    return this.once(this.targets, node, () => this.computeTarget(node));
  }

  /** The type of an expression that is a value. */
  valueType(node: ast.Statement | undefined): Type | undefined {
    if (!node || node.kind === "assignment" || isDeclaration(node)) {
      return node && this.types.builtin("Unit");
    }
    const target = this.typeOf(node);
    if (target?.kind === "static") {
      return undefined;
    }
    return target?.kind === "instance" ? target.type : undefined;
  }

  /** Remembers answers, and gives up on questions that depend on their own answer. */
  private once<K, V>(known: Map<K, V | undefined>, key: K, compute: () => V | undefined): V | undefined {
    if (known.has(key)) {
      return known.get(key);
    }
    if (depth >= MAX_TYPE_DEPTH) {
      this.isCutShort = true;
      return undefined;
    }
    known.set(key, undefined);
    depth++;
    try {
      const found = compute();
      if (this.isCutShort) {
        known.delete(key);
      } else {
        known.set(key, found);
      }
      return found;
    } finally {
      depth--;
      if (depth === 0) {
        this.isCutShort = false;
      }
    }
  }

  private computeTarget(node: ast.Expression): Target | undefined {
    switch (node.kind) {
      case "parenthesized":
        return this.typeOf(node.expression);
      case "labeled":
        return this.typeOf(node.expression);
      case "name":
        return this.typeOfUse(node.start, node) ?? this.packageAt(node);
      case "member":
        return (node.name && this.typeOfUse(node.name.start, node)) ?? this.packageAt(node);
      default:
        return instance(this.computeType(node));
    }
  }

  private computeType(node: ast.Expression): Type | undefined {
    const { types } = this;
    switch (node.kind) {
      case "literal":
        return this.literalType(node);
      case "string":
        return types.builtin("String");
      case "unary": {
        const operand = this.valueType(node.operand);
        return node.operator === "!" ? types.builtin("Boolean") : node.operator === "!!" ? withNull(operand, false) : operand;
      }
      case "typeCheck": {
        if (node.operator === "is" || node.operator === "!is") {
          return types.builtin("Boolean");
        }
        const type = this.typeAt(readType(node.type), this.useStartingAt(node.type.start)?.scope, node.type.start);
        return withNull(type, node.operator === "as?" || type?.isNullable === true);
      }
      case "this":
      case "super":
        return this.typeOfThis(node);
      case "binary":
        return this.binaryType(node);
      case "call":
        return this.callType(node);
      case "index": {
        const receiver = this.valueType(node.receiver);
        return receiver && this.memberCall(receiver, "get", node.indices);
      }
      case "lambda": {
        const expected = this.lambdaType(node);
        const parameters = node.parameters?.map((p) => (p.name ? this.originType(this.binder.origins.get(p.name.start)) : undefined)) ?? expected?.parameters ?? [];
        return { kind: "function", receiver: expected?.receiver, parameters, returns: this.lastValue(node.statements), isNullable: false };
      }
      case "block":
        return this.lastValue(node.statements);
      case "if":
        return node.elseBranch ? types.join(this.valueType(node.thenBranch), this.valueType(node.elseBranch)) : types.builtin("Unit");
      case "when":
        return this.joinAll(node.entries.map((e) => this.valueType(e.body)));
      case "try":
        return this.joinAll([node.body, ...node.catches.map((c) => c.body)].map((b) => this.valueType(b)));
      case "return":
      case "throw":
      case "break":
      case "continue":
        return types.builtin("Nothing");
      case "object": {
        const symbol = this.binder.containers.get(node.start);
        return symbol && { kind: "class", symbol, arguments: [], isNullable: false };
      }
      case "reference":
        return this.referenceType(node);
      default:
        return undefined;
    }
  }

  private joinAll(found: readonly (Type | undefined)[]): Type | undefined {
    // There's nothing to join in a "when" that has only been started.
    return found.length > 0 ? found.reduce((a, b) => this.types.join(a, b)) : undefined;
  }

  private lastValue(statements: readonly ast.Statement[]): Type | undefined {
    return statements.length > 0 ? this.valueType(statements[statements.length - 1]) : this.types.builtin("Unit");
  }

  private literalType({ type, start, end }: ast.LiteralExpression): Type | undefined {
    const text = this.source.slice(start, end);
    switch (type) {
      case "char":
        return this.types.builtin("Char");
      case "boolean":
        return this.types.builtin("Boolean");
      case "null":
        return withNull(this.types.builtin("Nothing"), true);
      default: {
        const isHex = /^0[xX]/.test(text);
        const isUnsigned = /[uU]L?$/.test(text);
        const isLong = text.endsWith("L") || (!isHex && Number(text.replace(/[_uU]/g, "")) > (isUnsigned ? 0xffffffff : 0x7fffffff));
        const whole = `${isUnsigned ? "U" : ""}${isLong ? "Long" : "Int"}`;
        const isFraction = !isHex && !/^0[bB]/.test(text) && /[.eEfF]/.test(text);
        return this.types.builtin(!isFraction ? whole : /[fF]$/.test(text) ? "Float" : "Double");
      }
    }
  }

  private binaryType({ operator, left, right }: ast.BinaryExpression): Type | undefined {
    if (BOOLEAN_OPERATORS.has(operator)) {
      return this.types.builtin("Boolean");
    }
    const receiver = this.valueType(left);
    if (operator === "?:") {
      const other = this.valueType(right);
      return receiver && other ? withNull(this.types.join(withNull(receiver, false), other), other.isNullable) : receiver && withNull(receiver, false);
    }
    const name = OPERATOR_FUNCTIONS[operator] ?? operator;
    return receiver && this.memberCall(receiver, name.replaceAll("`", ""), [right]);
  }

  /** The type of `receiver.name(...)`, for calls that aren't written that way. */
  private memberCall(receiver: Type, name: string, values: readonly ast.Expression[]): Type | undefined {
    const args = values.map((value) => ({ value, start: value.start, end: value.end }));
    const members = this.membersOf({ kind: "instance", type: receiver }).filter((s) => s.name === name && s.kind === "function");
    const candidates = [...nearest(members), ...this.extensionsOf(receiver, name)].filter((s) => s.kind === "function" && takes(s, args.length));
    const calls = candidates.map((symbol): Call => ({ symbol, receiver, arguments: args, typeArguments: [] }));
    const call = calls.find((c) => this.matches(c, true)) ?? calls[0];
    return call && this.resultOf(call);
  }

  private typeOfUse(start: number, node: ast.Expression): Target | undefined {
    const use = this.useStartingAt(start);
    const { symbols, isCertain } = use ? this.resolve(use) : NOTHING;
    const [symbol] = symbols;
    if (!use || !symbol || !isCertain) {
      return use && instance(this.castOf(node, use, undefined));
    }
    if (symbol.kind === "object" || symbol.kind === "enumEntry") {
      return instance(this.instanceOf(symbol));
    }
    if (isType(symbol)) {
      const companion = symbol.members.find((m) => m.modifiers.includes("companion"));
      return symbol.kind === "typeParameter" ? undefined : { kind: "static", symbol: companion && use.isReference ? companion : symbol };
    }
    if (symbol.kind === "function") {
      return undefined;
    }
    const type = this.typeAsMember(symbol, use);
    return instance(this.castOf(node, use, type));
  }

  /** The type of a property or function result, given what it's used on. */
  private typeAsMember(symbol: KotlinSymbol, use: Use): Type | undefined {
    const type = this.typeOfSymbol(symbol);
    const target = use.receiver && this.typeOf(use.receiver);
    const receiver = target?.kind === "instance" ? target.type : this.implicitReceiver(symbol, use);
    const isSafe = target?.kind === "instance" && target.type.isNullable && !this.isPlainDot(use);
    const found = this.inReceiver(type, symbol, receiver);
    return isSafe ? withNull(found, true) : found;
  }

  /** Whether there's no `?.` before the name. */
  private isPlainDot({ start }: Use): boolean {
    return !this.source.slice(0, start).trimEnd().endsWith("?.");
  }

  /** Fills in the type parameters of the class a member is in, and those of an extension. */
  private inReceiver(type: Type | undefined, symbol: KotlinSymbol, receiver: Type | undefined): Type | undefined {
    if (!receiver || !type) {
      return type;
    }
    const bindings = this.classBindings(symbol, receiver);
    if (symbol.receiverType && symbol.typeParameters.length > 0) {
      symbol.typeParameters.forEach((p) => bindings.set(variableKey(symbol, p.nameStart), undefined));
      this.types.bind(this.types.declared(symbol.receiverType, symbol), receiver, bindings);
    }
    return this.types.substitute(type, bindings);
  }

  private classBindings({ parent }: KotlinSymbol, receiver: Type | undefined): Bindings {
    const seen = parent && receiver && this.types.asSuper(receiver, parent);
    return seen ? this.types.argumentsOf(seen) : new Map();
  }

  /** The `this` that a name used on its own belongs to. */
  private implicitReceiver(symbol: KotlinSymbol, { scope, start }: Use): Type | undefined {
    if (!symbol.parent && !symbol.receiverType) {
      return undefined;
    }
    const wanted = symbol.receiverType && withNull(this.types.declared(symbol.receiverType, symbol), true);
    return this.thisTypes(scope, start).find((t) => (wanted ? this.types.accepts(wanted, t) : symbol.parent && this.types.asSuper(t, symbol.parent) !== undefined));
  }

  /** `type`, or something more specific if a check around the name says so. */
  private castOf(node: ast.Expression, use: Use, type: Type | undefined): Type | undefined {
    const name = dottedName(node);
    const first = name?.split(".")[0];
    let found = type;
    for (let scope: Scope | undefined = use.scope; name && scope; scope = scope.parent) {
      const cast: Cast | undefined = scope.casts?.findLast((c) => c.name === name && c.visibleFrom <= use.start);
      if (cast) {
        return cast.type ? (this.narrowed(this.typeAt(cast.type, scope.parent, cast.offset), type) ?? found) : withNull(found, false);
      }
      if (scope.locals.some((l) => l.symbol.name === first && l.visibleFrom <= use.start)) {
        break; // Checks further out are about something else of that name.
      }
      found = type;
    }
    return found;
  }

  /** `is Some` leaves out the type arguments that follow from what it was before: an `Option<Int>` is then a `Some<Int>`. */
  private narrowed(to: Type | undefined, from: Type | undefined): Type | undefined {
    const inner = to?.kind === "class" && to.arguments.length < to.symbol.typeParameters.length ? this.instanceOf(to.symbol) : undefined;
    const seen = inner && from?.kind === "class" && this.types.asSuper(inner, from.symbol);
    if (to?.kind !== "class" || !seen) {
      return to;
    }
    const bindings: Bindings = new Map(to.symbol.typeParameters.map((p) => [variableKey(to.symbol, p.nameStart), undefined]));
    this.types.bind(seen, from, bindings);
    return this.types.substitute(inner, bindings);
  }

  /** The type of a variable, or of what a function returns, as its declaration has it. */
  typeOfSymbol(symbol: KotlinSymbol): Type | undefined {
    if (symbol.file.uri !== this.file.uri) {
      return symbol.type ? this.types.declared(symbol.type, symbol) : this.typeInItsFile(symbol);
    }
    return this.once(this.symbolTypes, symbol, () => {
      const scope = this.binder.scopes.get(symbol);
      if (symbol.type) {
        return scope ? this.typeAt(symbol.type, scope, symbol.nameStart) : this.types.declared(symbol.type, symbol);
      }
      return this.originType(this.binder.origins.get(symbol.nameStart));
    });
  }

  private typeInItsFile(symbol: KotlinSymbol): Type | undefined {
    const model = depth < MAX_TYPE_DEPTH ? this.project.model(symbol.file.uri) : undefined;
    const same = model?.binder.members.get(symbol.nameStart);
    return same?.name === symbol.name ? model!.typeOfSymbol(same) : undefined;
  }

  private originType(origin: Origin | undefined): Type | undefined {
    switch (origin?.kind) {
      case "value":
        return this.valueType(origin.node);
      case "type":
        return this.typeAt(origin.type, origin.scope, origin.offset);
      case "element": {
        const iterator = this.valueType(origin.node);
        const found = iterator && this.memberCall(iterator, "iterator", []);
        return found && this.memberCall(found, "next", []);
      }
      case "delegate": {
        const type = this.valueType(origin.node);
        const holder = type && this.types.hierarchy(type).find((t) => ["Lazy", "ReadOnlyProperty", "ReadWriteProperty"].includes(t.symbol.name));
        return holder?.arguments[holder.arguments.length - 1];
      }
      case "component":
        return this.componentType(this.originType(origin.of), origin.index);
      case "lambdaParameter": {
        const type = this.lambdaType(origin.lambda);
        return type?.parameters[origin.index];
      }
      default:
        return undefined;
    }
  }

  private componentType(type: Type | undefined, index: number): Type | undefined {
    const parameter = type?.kind === "class" && type.symbol.modifiers.includes("data") ? type.symbol.parameters?.[index] : undefined;
    if (type?.kind === "class" && parameter) {
      return this.types.substitute(this.types.declared(parameter.type, inside(type.symbol)), this.types.argumentsOf(type));
    }
    return type && this.memberCall(type, `component${index + 1}`, []);
  }

  private typeOfThis({ kind, start, label }: ast.ThisExpression): Type | undefined {
    let scope: Scope | undefined = this.binder.thisScopes.get(start);
    for (; scope; scope = scope.parent) {
      const type = scope.container ? this.instanceOf(scope.container) : this.receiverOf(scope, start);
      if (type && (!label || this.labelOf(scope) === plainName(label))) {
        const supertype = kind === "super" && type.kind === "class" ? this.types.hierarchy(type)[1] : type;
        const casts = scope === this.binder.thisScopes.get(start) || kind === "super" || label ? undefined : this.binder.thisScopes.get(start);
        const cast = this.thisCast(casts, scope, start);
        return cast ?? supertype;
      }
    }
    return undefined;
  }

  /** As in `if (this is Circle)`. */
  private thisCast(from: Scope | undefined, to: Scope, offset: number): Type | undefined {
    for (let scope = from; scope && scope !== to; scope = scope.parent) {
      const cast = scope.casts?.findLast((c) => c.name === "this" && c.type && c.visibleFrom <= offset);
      if (cast) {
        return this.typeAt(cast.type, scope.parent, cast.offset);
      }
    }
    return undefined;
  }

  private labelOf({ label, lambda }: Scope): string | undefined {
    const use = lambda && this.binder.lambdaUses.get(lambda);
    const callee = use && "call" in use ? calledName(use.call.callee) : undefined;
    return label ?? (callee && plainName(callee));
  }

  private packageAt(node: ast.Expression): Target | undefined {
    const name = dottedName(node)?.replaceAll("`", "");
    return name && this.project.isPackage(name) ? { kind: "package", name } : undefined;
  }

  /** A class as seen from inside: its type arguments are its own parameters. */
  private instanceOf(symbol: KotlinSymbol): Type | undefined {
    const args = symbol.typeParameters.map((p) => this.types.declared({ path: [p.name], arguments: [], isNullable: false }, inside(symbol)));
    return { kind: "class", symbol, arguments: args, isNullable: false };
  }

  /** The class a path means, minding local classes and type parameters. */
  typeInScope(path: TypePath, scope: Scope | undefined, offset: number): KotlinSymbol | undefined {
    const [first, ...rest] = path;
    for (const level of this.levels(scope, offset, first)) {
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

  /** A type as written at some place in this file. */
  typeAt(ref: TypeRef | undefined, scope: Scope | undefined, offset: number, level = 0): Type | undefined {
    return this.types.read(ref, (path) => {
      const symbol = this.typeInScope(path, scope, offset);
      if (symbol?.kind !== "typeParameter") {
        return symbol;
      }
      const bound = level < 2 ? this.typeAt(symbol.supertypes[0], scope, offset, level + 1) : undefined;
      return { kind: "variable", key: variableKey(symbol), name: symbol.name, bound, isNullable: false };
    });
  }

  // --- Calls ---

  private callType(node: ast.CallExpression): Type | undefined {
    const call = this.callOf(node, true);
    if (call) {
      const result = this.resultOf(call);
      return call.isSafe ? withNull(result, true) : result;
    }
    // Perhaps a value that holds a function.
    const callee = this.valueType(node.callee);
    return callee?.kind === "function" ? callee.returns : callee && this.memberCall(callee, "invoke", node.arguments.map((a) => a.value));
  }

  /** What a call calls. With `isFinal`, lambdas help to choose between overloads. */
  private callOf(node: ast.CallExpression, isFinal: boolean): Call | undefined {
    const name = calledName(node.callee);
    const use = name && this.useStartingAt(name.start);
    const { symbols, isCertain } = use ? this.resolve(use) : NOTHING;
    if (!use || !isCertain) {
      return undefined;
    }
    const calls = this.callsTo(symbols, node, use);
    return (calls.length > 1 && isFinal ? calls.find((c) => this.matches(c, true)) : undefined) ?? calls[0];
  }

  private callsTo(symbols: readonly KotlinSymbol[], node: ast.CallExpression, use: Use): Call[] {
    const target = use.receiver && this.typeOf(use.receiver);
    const isSafe = target?.kind === "instance" && target.type.isNullable && !this.isPlainDot(use);
    const receiver = target?.kind === "instance" ? (isSafe ? withNull(target.type, false) : target.type) : undefined;
    return symbols
      .map((s) => (s.kind === "typealias" ? (this.types.classOf(this.types.declared(s.supertypes[0], s)) ?? s) : s))
      .filter((s) => s.kind === "function" || s.kind === "class" || s.kind === "enum" || s.kind === "interface")
      .map((symbol): Call => ({
        symbol,
        isSafe,
        receiver: receiver ?? (symbol.kind === "function" ? this.implicitReceiver(symbol, use) : undefined),
        arguments: node.arguments,
        typeArguments: node.typeArguments.map((a) => a.type && this.typeAt(readType(a.type), use.scope, a.start)),
        trailing: this.trailingOf(use.start),
      }));
  }

  /** Every function that a call could turn out to mean, with the parameter that `argument` is for in each. */
  signatures(node: ast.CallExpression, argument: ast.Argument | undefined): Signature[] {
    const name = calledName(node.callee);
    const use = name && this.useStartingAt(name.start);
    if (!use) {
      return [];
    }
    return this.callsTo(this.called(use.start), node, use).map((call) => {
      const suits = (a: ast.Argument) => this.parameterOf(a, call) !== undefined && this.types.accepts(this.parameterType(a, call), this.valueType(a.value));
      const parameter = argument && this.parameterOf(argument, call);
      return { symbol: call.symbol, parameter: parameter && call.symbol.parameters?.indexOf(parameter), isFitting: node.arguments.every(suits) };
    });
  }

  /** Every function and class that a call could mean by its name. Undefined if there may be others that aren't known. */
  callables(node: ast.CallExpression): Call[] | undefined {
    const name = calledName(node.callee);
    const use = name && this.useStartingAt(name.start);
    if (!use || this.isOpenEnded(use.scope, use.start)) {
      return undefined;
    }
    const target = use.receiver && this.typeOf(use.receiver);
    const found: KotlinSymbol[] = [];
    if (!use.receiver) {
      for (const level of this.levels(use.scope, use.start, use.name)) {
        if (!level) {
          return undefined;
        }
        found.push(...level);
      }
    } else if (target?.kind === "static") {
      found.push(...this.membersOf(target).filter((s) => s.name === use.name));
    } else if (target?.kind === "instance" && this.isFullyKnown(target.type)) {
      found.push(...this.membersOf(target).filter((s) => s.name === use.name), ...this.extensionsOf(target.type, use.name, use));
    }
    const symbols = distinct(found);
    const calls = this.callsTo(symbols, node, use);
    // Anything else may be a variable that holds a function.
    return calls.length > 0 && calls.length === symbols.length ? calls : undefined;
  }

  /** The type of what a name refers to, as used there. */
  typeAtUse(use: Use): Type | undefined {
    const node = use.receiver ? this.binder.membersByName.get(use.start) : ({ kind: "name", text: use.name, start: use.start, end: use.end } as ast.Expression);
    return node && this.valueType(node);
  }

  /** The lambda after a call's parentheses, or in place of them. */
  private trailingOf(calleeStart: number): ast.Argument | undefined {
    const node = this.binder.callsByCallee.get(calleeStart);
    const last = node?.arguments[node.arguments.length - 1];
    if (!node || !last || last.name || unlabeled(last.value).kind !== "lambda") {
      return undefined;
    }
    const previous = node.arguments[node.arguments.length - 2]?.end ?? node.typeArguments[node.typeArguments.length - 1]?.end ?? node.callee.end;
    return /[(,]\s*$/.test(this.source.slice(previous, last.start)) ? undefined : last;
  }

  parameterOf(argument: ast.Argument, { symbol, arguments: args, trailing }: Call): ParameterInfo | undefined {
    const parameters = symbol.parameters ?? [];
    if (argument.name) {
      return parameters.find((p) => p.name === plainName(argument.name!));
    }
    if (argument === trailing) {
      return parameters[parameters.length - 1];
    }
    const index = args.indexOf(argument);
    const vararg = parameters.findIndex((p) => p.isVararg && !args.some((a) => a.name && plainName(a.name) === p.name));
    return vararg !== -1 && index >= vararg ? parameters[vararg] : parameters[index];
  }

  parameterType(argument: ast.Argument, call: Call): Type | undefined {
    const parameter = this.parameterOf(argument, call);
    const owner = call.symbol.kind === "function" ? call.symbol : inside(call.symbol);
    return parameter && this.types.substitute(this.types.declared(parameter.type, owner), this.classBindings(call.symbol, call.receiver));
  }

  /** Whether the arguments suit the parameters, as far as their types are known. */
  private matches(call: Call, withLambdas: boolean): boolean {
    if (!takes(call.symbol, call.arguments.length)) {
      return false;
    }
    const bindings = withLambdas ? this.bindingsOf(call) : undefined;
    return call.arguments.every((a) => {
      const isFunction = unlabeled(a.value).kind === "lambda";
      if (isFunction && !withLambdas) {
        return this.parameterOf(a, call)?.takesFunction !== false || !call.symbol.file.isLibrary;
      }
      const declared = this.parameterType(a, call);
      return this.types.accepts(bindings ? this.types.substitute(declared, known(bindings)) : declared, this.valueType(a.value));
    });
  }

  /** What a call's type parameters stand for, going by everything before `until`. */
  private bindingsOf(call: Call, until?: ast.LambdaExpression): Bindings {
    const { symbol, receiver, typeArguments } = call;
    const bindings: Bindings = new Map(symbol.typeParameters.map((p, i) => [variableKey(symbol, p.nameStart), typeArguments[i]]));
    if (bindings.size === 0 || typeArguments.length > 0) {
      return bindings;
    }
    if (symbol.receiverType) {
      this.types.bind(this.types.declared(symbol.receiverType, symbol), receiver, bindings);
    }
    const isLambda = (a: ast.Argument) => unlabeled(a.value).kind === "lambda";
    for (const argument of [...call.arguments.filter((a) => !isLambda(a)), ...call.arguments.filter(isLambda)]) {
      if (until && unlabeled(argument.value) === until) {
        break;
      }
      this.types.bind(this.parameterType(argument, call), this.valueType(argument.value), bindings);
    }
    return bindings;
  }

  private resultOf(call: Call): Type | undefined {
    const { symbol, receiver } = call;
    const bindings = this.bindingsOf(call);
    if (symbol.kind !== "function") {
      return { kind: "class", symbol, arguments: symbol.typeParameters.map((p) => bindings.get(variableKey(symbol, p.nameStart))), isNullable: false };
    }
    const declared = this.types.substitute(this.typeOfSymbol(symbol), this.classBindings(symbol, receiver));
    return this.types.substitute(declared, bindings);
  }

  /** What a lambda is given and has to return, according to where it's used. */
  private lambdaType(lambda: ast.LambdaExpression): FunctionType | undefined {
    return this.once(this.lambdaTypes, lambda, () => {
      const use: LambdaUse | undefined = this.binder.lambdaUses.get(lambda);
      if (!use) {
        return undefined;
      }
      if (!("call" in use)) {
        const type = this.typeAt(use.type, use.scope, lambda.start);
        return type?.kind === "function" ? type : undefined;
      }
      const call = this.callOf(use.call, false);
      const type = call && this.types.substitute(this.parameterType(use.argument, call), this.bindingsOf(call, lambda));
      return type?.kind === "function" ? type : undefined;
    });
  }

  /** `Customer::name` as a function from a customer. */
  private referenceType({ receiver, name }: ast.CallableReference): Type | undefined {
    const target = receiver && this.typeOf(receiver);
    if (name?.text === "class") {
      const type = target?.kind === "static" ? this.instanceOf(target.symbol) : target?.kind === "instance" ? target.type : undefined;
      const symbol = this.project.find(["kotlin", "reflect", "KClass"], this.file)[0];
      return symbol && { kind: "class", symbol, arguments: [type], isNullable: false };
    }
    const use = name && this.useStartingAt(name.start);
    const { symbols, isCertain } = use ? this.resolve(use) : NOTHING;
    const [symbol] = symbols;
    if (!symbol || !isCertain) {
      return undefined;
    }
    const self = target?.kind === "static" && !isStatic(symbol) && !isType(symbol) ? this.instanceOf(target.symbol) : undefined;
    const owner = symbol.kind === "function" ? symbol : inside(symbol);
    const parameters = (symbol.parameters ?? []).map((p) => this.types.declared(p.type, owner));
    const returns = isType(symbol) ? this.instanceOf(symbol) : this.typeOfSymbol(symbol);
    return { kind: "function", parameters: [...(self ? [self] : []), ...parameters], returns, isNullable: false };
  }
}

/** Something declared in a class, for reading types the way its members do. */
const inside = (symbol: KotlinSymbol): KotlinSymbol => ({ ...symbol, typeParameters: [], parent: symbol });

/** Only the type parameters that something is known about. */
const known = (bindings: Bindings): Bindings => new Map([...bindings].filter(([, type]) => type !== undefined));

/** An `it`, which isn't written anywhere. */
const isImplicit = ({ name, nameStart, nameEnd }: KotlinSymbol) => name === "it" && nameStart === nameEnd;

const isDeclaration = (node: ast.Statement): node is ast.ClassDeclaration | ast.PropertyDeclaration | ast.TypeAliasDeclaration | ast.ConstructorDeclaration | ast.InitializerDeclaration =>
  ["class", "property", "typeAlias", "constructor", "initializer"].includes(node.kind);

/** An override hides what it overrides. */
const nearest = (members: readonly KotlinSymbol[]) => members.filter((m) => m.parent === members[0].parent);

const certain = (symbols: readonly KotlinSymbol[]): Resolution => ({ symbols: distinct(symbols), isCertain: true });

const optional = (symbol: KotlinSymbol | undefined) => (symbol ? [symbol] : []);

const instance = (type: Type | undefined): Target | undefined => type && { kind: "instance", type };

export function distinct(symbols: readonly KotlinSymbol[]): KotlinSymbol[] {
  return symbols.filter((s, i) => symbols.findIndex((other) => isSameSymbol(s, other)) === i);
}

/** The parameters of a function or constructor as symbols, or the properties they declare. */
function parameterSymbols(owner: KotlinSymbol): KotlinSymbol[] {
  return (owner.parameters ?? []).map(
    (p) =>
      owner.members.find((m) => m.nameStart === p.nameStart) ?? {
        name: p.name, kind: "parameter", file: owner.file, nameStart: p.nameStart, nameEnd: p.nameEnd, start: p.nameStart, modifiers: [], detail: p.detail, type: p.type, typeParameters: [], supertypes: [], members: [], parent: undefined,
      },
  );
}

function takes({ parameters = [] }: KotlinSymbol, count: number): boolean {
  return count >= parameters.filter((p) => !p.isOptional && !p.isVararg).length && (count <= parameters.length || parameters.some((p) => p.isVararg));
}
