import type * as ast from "./ast";
import { SymbolReader, plainName, readType, type KotlinSymbol, type SourceFile, type TypePath, type TypeRef } from "./symbols";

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
  readonly receiver?: TypeRef;
  /** For an extension or class, what `this@label` calls it. */
  readonly label?: string;
  /** For the body of a lambda, which may have a `this` of its own. */
  readonly lambda?: ast.LambdaExpression;
  casts?: Cast[];
}

/** Something known to have a more specific type here, after a check such as `if (x is String)`. */
export interface Cast {
  /** `x`, or `a.b` for something longer. */
  readonly name: string;
  /** Absent if it's only known not to be null. */
  readonly type?: TypeRef;
  readonly offset: number;
  readonly visibleFrom: number;
}

/** Where the type of something declared without one comes from. */
export type Origin =
  | { readonly kind: "value" | "delegate" | "element"; readonly node: ast.Expression }
  | { readonly kind: "type"; readonly type?: TypeRef; readonly scope: Scope; readonly offset: number }
  | { readonly kind: "component"; readonly of: Origin; readonly index: number }
  | { readonly kind: "lambdaParameter"; readonly lambda: ast.LambdaExpression; readonly index: number };

/** What decides the type of a lambda: the function it's passed to, or a declared type. */
export type LambdaUse =
  | { readonly call: ast.CallExpression; readonly argument: ast.Argument; readonly scope: Scope }
  | { readonly type?: TypeRef; readonly scope: Scope };

/** Goes through a file's tree once, and lists what it declares, every name it uses, and where each is looked up. */
export class Binder {
  readonly uses: Use[] = [];
  readonly usesByStart = new Map<number, Use>();
  /** Everything the file declares, including local variables. */
  readonly declared: KotlinSymbol[] = [];
  /** The same, by where the name starts. */
  readonly members = new Map<number, KotlinSymbol>();
  readonly scopes = new Map<KotlinSymbol, Scope>();
  /** By where the name starts. */
  readonly origins = new Map<number, Origin>();
  /** By where each `this` or `super` starts. */
  readonly thisScopes = new Map<number, Scope>();
  /** By where the name of what's called starts. */
  readonly callsByCallee = new Map<number, ast.CallExpression>();
  /** `a.b` by where `b` starts. */
  readonly membersByName = new Map<number, ast.MemberExpression>();
  /** Infix calls and operators, by what's on the right. */
  readonly infixes = new Map<ast.Expression, ast.BinaryExpression>();
  readonly lambdaUses = new Map<ast.LambdaExpression, LambdaUse>();
  readonly lambdaScopes = new Map<ast.LambdaExpression, Scope>();
  /** Classes and objects by where they start, for object expressions. */
  readonly containers = new Map<number, KotlinSymbol>();
  private readonly reader: SymbolReader;

  constructor(
    private readonly tree: ast.KotlinFile,
    file: SourceFile,
    private readonly source: string,
  ) {
    this.reader = new SymbolReader(source, file);
    file.symbols.forEach((s) => this.addMember(s));
    this.walkFile();
  }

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

  /** Notes where the types of a variable's values come from, by where each name starts. */
  private setOrigin({ name, type, components }: ast.Variable, origin: Origin | undefined, scope: Scope): void {
    const known: Origin | undefined = type ? { kind: "type", type: readType(type), scope, offset: type.start } : origin;
    if (name && known) {
      this.origins.set(name.start, known);
    }
    components?.forEach((c, index) => known && this.setOrigin(c, { kind: "component", of: known, index }, scope));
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
        this.walk(node.operand, scope);
        return node.operator === "!!" ? this.addCast(node.operand, scope, node.end) : undefined;
      case "binary":
        this.walk(node.left, scope);
        if (/^[\p{L}_`]/u.test(node.operator) && node.operator !== "in") {
          const start = this.source.indexOf(node.operator, node.left.end);
          this.addUse({ text: node.operator, start, end: start + node.operator.length }, { scope, role: "infix", receiver: node.left });
        }
        if (node.operator === "&&" || node.operator === "||") {
          const casts = castsWhen(node.operator === "&&", node.left);
          return this.walk(node.right, { parent: scope, locals: [], casts: castsFrom(casts, 0) });
        }
        this.infixes.set(node.right, node);
        return this.walk(node.right, scope);
      case "typeCheck":
        this.walk(node.expression, scope);
        this.walkType(node.type, scope);
        return node.operator === "as" ? this.addCast(node.expression, scope, node.end, node.type) : undefined;
      case "member":
        this.walk(node.receiver, scope);
        if (node.name) {
          this.membersByName.set(node.name.start, node);
          this.addUse(node.name, { scope, role: argumentCount === undefined ? "value" : "call", argumentCount, receiver: node.receiver });
        }
        return;
      case "call":
        this.walk(node.callee, scope, node.arguments.length);
        this.callsByCallee.set(calledName(node.callee)?.start ?? -1, node);
        node.arguments.forEach((argument) => {
          const value = unlabeled(argument.value);
          if (value.kind === "lambda") {
            this.lambdaUses.set(value, { call: node, argument, scope });
          }
        });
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
        this.lambdaScopes.set(node, scope);
        const inner: Scope = { parent: scope, locals: [], lambda: node };
        node.parameters?.forEach((parameter, index) => {
          this.walkVariableType(parameter, scope);
          this.setOrigin(parameter, { kind: "lambdaParameter", lambda: node, index }, scope);
          this.declare(this.reader.variables(parameter, "parameter"), inner, 0);
        });
        if (!node.parameters) {
          // Declared by the opening brace, so to speak.
          const [it] = this.reader.variables({ name: { text: "it", start: node.start, end: node.start }, start: node.start, end: node.start }, "parameter");
          this.origins.set(node.start, { kind: "lambdaParameter", lambda: node, index: 0 });
          inner.locals.push({ symbol: it, visibleFrom: 0 });
        }
        return this.walkAll(node.statements, inner);
      }
      case "block":
        return this.walkAll(node.statements, { parent: scope, locals: [] });
      case "if":
        this.walk(node.condition, scope);
        this.walk(node.thenBranch, { parent: scope, locals: [], casts: castsFrom(castsWhen(true, node.condition), 0) });
        this.walk(node.elseBranch, { parent: scope, locals: [], casts: castsFrom(castsWhen(false, node.condition), 0) });
        if (!node.elseBranch && node.thenBranch && alwaysLeaves(node.thenBranch)) {
          (scope.casts ??= []).push(...castsFrom(castsWhen(false, node.condition), node.end)); // As in `if (x == null) return`.
        }
        return;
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
        this.setOrigin(node.variable, { kind: "element", node: node.iterable }, scope);
        this.declare(this.reader.variables(node.variable, "variable"), inner, 0);
        return this.walk(node.body, inner);
      }
      case "while":
        this.walk(node.condition, scope);
        return this.walk(node.body, { parent: scope, locals: [], casts: castsFrom(castsWhen(true, node.condition), 0) });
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
    this.containers.set(node.start, symbol);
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
      receiver: readType(node.receiver),
      label: node.name && plainName(node.name),
    });
    this.walkType(node.returnType, outer);
    this.walk(node.body, inner);
    if (node.name && node.body && node.body.kind !== "block") {
      this.origins.set(node.name.start, { kind: "value", node: node.body });
      this.expectLambda(node.body, node.returnType, outer);
    }
  }

  private expectLambda(value: ast.Expression, type: ast.TypeNode | undefined, scope: Scope): void {
    if (type && value.kind === "lambda") {
      this.lambdaUses.set(value, { type: readType(type), scope });
    }
  }

  private walkProperty(node: ast.PropertyDeclaration, scope: Scope, initial = scope): void {
    this.walkAnnotations(node.annotations, scope);
    const outer: Scope = { parent: scope, locals: [], receiver: readType(node.receiver), label: node.variable.name && plainName(node.variable.name) };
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
    const symbols = known ? [known] : this.reader.variables(node.variable, "variable", { start: node.start, modifiers: node.modifiers, isMutable: node.isMutable });
    if (!known && (!node.variable.components || !this.members.has(node.variable.components[0]?.name?.start ?? -1))) {
      this.declare(symbols, scope, node.end);
    }
    const getter = node.accessors.find((a) => a.name.text === "get")?.body;
    const value = node.initializer ?? (getter?.kind === "block" ? undefined : getter);
    this.setOrigin(node.variable, value ? { kind: "value", node: value } : node.delegate && { kind: "delegate", node: node.delegate }, outer);
    if (node.initializer) {
      this.expectLambda(node.initializer, node.variable.type, outer);
    }
  }

  private walkWhen({ subject, entries }: ast.WhenExpression, scope: Scope): void {
    const inner: Scope = { parent: scope, locals: [] };
    this.walk(subject, inner);
    const subjectName = subject?.kind === "property" ? subject.variable.name?.text : subject && dottedName(subject as ast.Expression);
    for (const { conditions, guard, body } of entries) {
      for (const condition of conditions) {
        if ("type" in condition) {
          this.walkType(condition.type, inner);
        } else {
          this.walk(condition.expression, inner);
        }
      }
      const [only] = conditions;
      const casts: ConditionCast[] = [];
      if (conditions.length === 1 && only.kind === "is" && subjectName) {
        casts.push({ name: subjectName, type: only.type });
      } else if (conditions.length === 1 && only.kind === "expression" && !subject) {
        casts.push(...castsWhen(true, only.expression));
      }
      const branch: Scope = { parent: inner, locals: [], casts: castsFrom(casts, 0) };
      this.walk(guard, branch);
      this.walk(body, branch);
      // Whatever got past this branch isn't what it was for.
      const isNull = (c: ast.WhenCondition) => c.kind === "expression" && c.expression.kind === "literal" && c.expression.type === "null";
      const ruledOut = subject
        ? subjectName && !guard && conditions.some(isNull) ? [{ name: subjectName }] : []
        : conditions.flatMap((c) => (c.kind === "expression" ? castsWhen(false, c.expression) : []));
      (inner.casts ??= []).push(...castsFrom(ruledOut, body?.end ?? 0));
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

  /** After `x as Circle`, `x` is known to be one, and after `x!!`, it's known not to be null. */
  private addCast(node: ast.Expression, scope: Scope, visibleFrom: number, type?: ast.TypeNode): void {
    const name = dottedName(node);
    if (name) {
      (scope.casts ??= []).push(...castsFrom([{ name, type }], visibleFrom));
    }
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

/** The name that decides what `a.b(...)` or `b(...)` calls. */
export function calledName(callee: ast.Expression): ast.Name | undefined {
  return callee.kind === "name" ? callee : callee.kind === "member" ? callee.name : undefined;
}

export function unlabeled(node: ast.Expression): ast.Expression {
  return node.kind === "labeled" ? unlabeled(node.expression) : node;
}

/** `a.b` for that expression, `this.a` included. Undefined for anything that isn't just names. */
export function dottedName(node: ast.Expression): string | undefined {
  if (node.kind === "name") {
    return node.text;
  }
  const receiver = node.kind === "member" && node.name ? dottedName(node.receiver) : undefined;
  return node.kind === "this" ? "this" : receiver && `${receiver}.${(node as ast.MemberExpression).name!.text}`;
}

interface ConditionCast {
  readonly name: string;
  readonly type?: ast.TypeNode;
}

function castsFrom(casts: readonly ConditionCast[], visibleFrom: number): Cast[] {
  return casts.map(({ name, type }) => ({ name, type: readType(type), offset: type?.start ?? 0, visibleFrom }));
}

/** What's known once a condition has turned out to be `outcome`. */
function castsWhen(outcome: boolean, node: ast.Expression): ConditionCast[] {
  switch (node.kind) {
    case "parenthesized":
      return castsWhen(outcome, node.expression);
    case "unary":
      return node.operator === "!" ? castsWhen(!outcome, node.operand) : [];
    case "typeCheck": {
      const name = dottedName(node.expression);
      return name && node.operator === (outcome ? "is" : "!is") ? [{ name, type: node.type }] : [];
    }
    case "binary": {
      const { operator, left, right } = node;
      if (operator === (outcome ? "&&" : "||")) {
        return [...castsWhen(outcome, left), ...castsWhen(outcome, right)];
      }
      const isNull = (n: ast.Expression) => n.kind === "literal" && n.type === "null";
      const name = isNull(right) ? dottedName(left) : isNull(left) ? dottedName(right) : undefined;
      return name && operator === (outcome ? "!=" : "==") ? [{ name }] : [];
    }
    default:
      return [];
  }
}

function alwaysLeaves(node: ast.Statement): boolean {
  const last = node.kind === "block" ? node.statements[node.statements.length - 1] : undefined;
  return ["return", "throw", "break", "continue"].includes(node.kind) || (last !== undefined && alwaysLeaves(last));
}
