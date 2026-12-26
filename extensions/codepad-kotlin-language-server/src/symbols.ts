import type * as ast from "./ast";

export type SymbolKind =
  | "class" | "interface" | "object" | "enum" | "enumEntry" | "typealias" | "typeParameter"
  | "function" | "property" | "variable" | "parameter";

/** Something with a name that code can refer to, described without its syntax tree so that a whole project's worth fits in memory. */
export interface KotlinSymbol {
  /** Without backticks. Empty for an object expression. */
  readonly name: string;
  readonly kind: SymbolKind;
  readonly file: SourceFile;
  /** Offsets of the name. Equal if it isn't written out, as in `companion object { }`. */
  readonly nameStart: number;
  readonly nameEnd: number;
  readonly modifiers: readonly string[];
  /** The part of the signature after the name, e.g. "(a: Int): String". */
  readonly detail?: string;
  /** Of a function, or a class's primary constructor. */
  readonly parameters?: readonly ParameterInfo[];
  /** The type an extension extends, by its last name. "Any" for a type parameter without a bound. */
  readonly receiver?: string;
  /** Declared type of a value, or what a function returns. */
  readonly type?: TypePath;
  /** What the initial value calls, if there's no declared type: `Customer` for `val c = Customer()`. */
  readonly calls?: TypePath;
  /** Of a class. For a type alias, the one type it stands for. */
  readonly supertypes: readonly TypePath[];
  /** The class or object this is declared in. */
  readonly parent?: KotlinSymbol;
  /** Including properties declared in the constructor, and enum entries. */
  readonly members: readonly KotlinSymbol[];
}

/** `["Map", "Entry"]`, without type arguments. */
export type TypePath = readonly string[];

export interface ParameterInfo {
  readonly name: string;
  readonly nameStart: number;
  readonly nameEnd: number;
  readonly detail?: string;
  readonly isOptional: boolean;
  readonly isVararg: boolean;
  readonly takesFunction: boolean;
}

export interface SourceFile {
  readonly uri: string;
  readonly packageName: string;
  readonly imports: readonly ImportInfo[];
  /** Top-level declarations. */
  readonly symbols: readonly KotlinSymbol[];
  /** Other files can't see what a script declares. */
  readonly isScript: boolean;
  /** Part of a library: signatures only, and not the user's to change. */
  readonly isLibrary: boolean;
}

export interface ImportInfo {
  readonly path: TypePath;
  readonly isWildcard: boolean;
  /** What it's called in this file. */
  readonly name: string;
}

export interface FileOptions {
  readonly isScript?: boolean;
  readonly isLibrary?: boolean;
}

export function readSourceFile(uri: string, source: string, tree: ast.KotlinFile, options: FileOptions = {}): SourceFile {
  const symbols: KotlinSymbol[] = [];
  const file: SourceFile = {
    uri,
    packageName: tree.packageName.map(plainName).join("."),
    imports: tree.imports.map(({ path, isWildcard, alias }) => ({
      path: path.map(plainName),
      isWildcard,
      name: alias ? plainName(alias) : path.length > 0 ? plainName(path[path.length - 1]) : "",
    })),
    symbols,
    isScript: options.isScript ?? false,
    isLibrary: options.isLibrary ?? false,
  };
  const reader = new SymbolReader(source, file);
  symbols.push(...tree.statements.flatMap((s) => reader.read(s)));
  return file;
}

export function plainName({ text }: ast.Name): string {
  return text.startsWith("`") ? text.slice(1, text.endsWith("`") ? -1 : undefined) : text;
}

/** Undefined for a function type and the like, which has no name. */
export function typePath(type: ast.TypeNode | undefined): TypePath | undefined {
  return type?.kind === "nullableType" ? typePath(type.type) : type?.kind === "userType" ? type.parts.map((p) => plainName(p.name)) : undefined;
}

export class SymbolReader {
  constructor(
    private readonly source: string,
    private readonly file: SourceFile,
  ) {}

  /** What a statement declares. Several for `val (a, b) = pair`, none for an expression. */
  read(node: ast.Statement, parent?: KotlinSymbol): KotlinSymbol[] {
    switch (node.kind) {
      case "class":
        return node.name ? [this.classSymbol(node, parent)] : [];
      case "object":
        return node.name || node.modifiers.includes("companion") ? [this.objectSymbol(node, parent)] : [];
      case "function": {
        if (!node.name) {
          return [];
        }
        const detail = this.parameterList(node.parameters) + (this.typeDetail(node.returnType) ?? "");
        const symbol = this.symbol(node.name, "function", node.modifiers, {
          parent,
          detail,
          parameters: this.parameters(node.parameters),
          receiver: receiverName(node),
          type: typePath(node.returnType),
          calls: node.returnType || node.body?.kind === "block" ? undefined : calledPath(node.body),
        });
        return [symbol];
      }
      case "property":
        return this.variables(node.variable, "property", {
          parent,
          modifiers: node.modifiers,
          receiver: receiverName(node),
          calls: calledPath(node.initializer),
        });
      case "typeAlias": {
        const target = typePath(node.type);
        return node.name
          ? [this.symbol(node.name, "typealias", node.modifiers, { parent, detail: node.type && ` = ${this.text(node.type)}`, supertypes: target ? [target] : [] })]
          : [];
      }
      default:
        return [];
    }
  }

  variables(variable: ast.Variable, kind: SymbolKind, extra: Partial<KotlinSymbol> = {}): KotlinSymbol[] {
    if (variable.components) {
      return variable.components.flatMap((c) => this.variables(c, kind, { ...extra, calls: undefined }));
    }
    return variable.name && variable.name.text !== "_"
      ? [this.symbol(variable.name, kind, extra.modifiers ?? [], { ...extra, detail: this.typeDetail(variable.type), type: typePath(variable.type) })]
      : [];
  }

  parameter(node: ast.Parameter, kind: SymbolKind, parent?: KotlinSymbol): KotlinSymbol[] {
    // A vararg is an array of the type that's written.
    const type = node.modifiers.includes("vararg") ? ["kotlin", "Array"] : typePath(node.type);
    return node.name && node.name.text !== "_"
      ? [this.symbol(node.name, kind, node.modifiers, { parent, detail: this.typeDetail(node.type), type })]
      : [];
  }

  typeParameters(nodes: readonly ast.TypeParameter[]): KotlinSymbol[] {
    return nodes.map(({ name, bound }) => {
      const path = typePath(bound);
      return this.symbol(name, "typeParameter", [], { supertypes: path ? [path] : [] });
    });
  }

  /** Also reads an object expression, as a symbol without a name. */
  objectSymbol(node: ast.ObjectDeclaration, parent?: KotlinSymbol): KotlinSymbol {
    const unnamed = { text: node.modifiers.includes("companion") ? "Companion" : "", start: node.start, end: node.start };
    const members: KotlinSymbol[] = [];
    const symbol = this.symbol(node.name ?? unnamed, "object", node.modifiers, { parent, members, supertypes: supertypePaths(node.supertypes) });
    members.push(...node.members.flatMap((m) => this.read(m, symbol)));
    return symbol;
  }

  private classSymbol(node: ast.ClassDeclaration, parent?: KotlinSymbol): KotlinSymbol {
    const isEnum = node.modifiers.includes("enum");
    const members: KotlinSymbol[] = [];
    const kind = node.isInterface ? "interface" : isEnum ? "enum" : "class";
    const symbol = this.symbol(node.name!, kind, node.modifiers, {
      parent,
      members,
      detail: kind === "class" ? this.parameterList(node.parameters ?? []) : undefined,
      parameters: this.parameters(node.parameters ?? []),
      supertypes: supertypePaths(node.supertypes),
    });
    members.push(
      ...(node.parameters ?? []).filter((p) => p.isProperty).flatMap((p) => this.parameter(p, "property", symbol)),
      ...node.entries.map((e) => this.enumEntry(e, symbol)),
      ...node.members.flatMap((m) => this.read(m, symbol)),
    );
    return symbol;
  }

  private enumEntry(node: ast.EnumEntry, parent: KotlinSymbol): KotlinSymbol {
    const members: KotlinSymbol[] = [];
    const symbol = this.symbol(node.name, "enumEntry", node.modifiers, { parent, members });
    members.push(...node.members.flatMap((m) => this.read(m, symbol)));
    return symbol;
  }

  private symbol(name: ast.Name, kind: SymbolKind, modifiers: readonly string[], extra: Partial<KotlinSymbol>): KotlinSymbol {
    return { supertypes: [], members: [], ...extra, name: plainName(name), kind, modifiers, file: this.file, nameStart: name.start, nameEnd: name.end };
  }

  private parameters(nodes: readonly ast.Parameter[]): ParameterInfo[] {
    return nodes
      .filter((p) => p.name)
      .map((p) => ({
        name: plainName(p.name!),
        nameStart: p.name!.start,
        nameEnd: p.name!.end,
        detail: this.typeDetail(p.type),
        isOptional: p.defaultValue !== undefined,
        isVararg: p.modifiers.includes("vararg"),
        takesFunction: isFunctionType(p.type),
      }));
  }

  private parameterList(nodes: readonly ast.Parameter[]): string {
    const list = nodes.map((p) => (p.modifiers.includes("vararg") ? "vararg " : "") + (p.name?.text ?? "_") + (this.typeDetail(p.type) ?? ""));
    return `(${list.join(", ")})`;
  }

  private typeDetail(type: ast.TypeNode | undefined): string | undefined {
    return type && type.kind !== "error" ? `: ${this.text(type)}` : undefined;
  }

  private text({ start, end }: ast.Node): string {
    return this.source.slice(start, end).replace(/\s+/g, " ");
  }
}

function supertypePaths(supertypes: readonly ast.Supertype[]): TypePath[] {
  return supertypes.map((s) => typePath(s.type)).filter((p) => p !== undefined);
}

function receiverName({ receiver, typeParameters }: ast.FunctionDeclaration | ast.PropertyDeclaration): string | undefined {
  const path = typePath(receiver);
  if (!path) {
    return receiver && "Function";
  }
  const name = path[path.length - 1];
  const parameter = typeParameters.find((p) => plainName(p.name) === name);
  return parameter ? (typePath(parameter.bound)?.slice(-1)[0] ?? "Any") : name;
}

function isFunctionType(type: ast.TypeNode | undefined): boolean {
  return type?.kind === "functionType" || (type?.kind === "nullableType" && isFunctionType(type.type));
}

/** `["a", "B"]` for the expression `a.B(...)`. */
function calledPath(value: ast.Expression | undefined): TypePath | undefined {
  return value?.kind === "call" ? namePath(value.callee) : undefined;
}

export function namePath(value: ast.Expression): TypePath | undefined {
  if (value.kind === "name") {
    return [plainName(value)];
  }
  const receiver = value.kind === "member" && !value.isSafe && value.name ? namePath(value.receiver) : undefined;
  return receiver && [...receiver, plainName((value as ast.MemberExpression).name!)];
}
