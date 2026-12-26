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
  /** Where the declaration starts, before any modifiers. */
  readonly start: number;
  /** Offsets of the name. Equal if it isn't written out, as in `companion object { }`. */
  readonly nameStart: number;
  readonly nameEnd: number;
  readonly modifiers: readonly string[];
  /** The part of the signature after the name, e.g. "(a: Int): String". */
  readonly detail?: string;
  /** Of a function, or a class's primary constructor. */
  readonly parameters?: readonly ParameterInfo[];
  readonly typeParameters: readonly TypeParameterInfo[];
  /** The type an extension extends, by its last name. "Any" for a type parameter without a bound. */
  readonly receiver?: string;
  readonly receiverType?: TypeRef;
  /** Declared type of a value, or what a function returns. */
  readonly type?: TypeRef;
  /** Of a class. For a type alias, the one type it stands for. */
  readonly supertypes: readonly TypeRef[];
  /** For a `var`. */
  readonly isMutable?: boolean;
  /** For a class that can be made in more ways than `parameters` says. */
  readonly hasOtherConstructors?: boolean;
  /** For a member that a class has to override, as there's no code for it here. */
  readonly isAbstract?: boolean;
  /** For a class that leaves some of its members to another object, with `by`. */
  readonly delegates?: boolean;
  /** The class or object this is declared in. */
  readonly parent?: KotlinSymbol;
  /** Including properties declared in the constructor, and enum entries. */
  readonly members: readonly KotlinSymbol[];
}

/** `["Map", "Entry"]`, without type arguments. */
export type TypePath = readonly string[];

/** A type as written, whose names are still to be looked up. */
export interface TypeRef {
  /** `["Function"]` for a function type. */
  readonly path: TypePath;
  /** Undefined for `*`. */
  readonly arguments: readonly (TypeRef | undefined)[];
  readonly isNullable: boolean;
  readonly function?: {
    readonly receiver?: TypeRef;
    readonly parameters: readonly (TypeRef | undefined)[];
    readonly returns?: TypeRef;
  };
}

export interface TypeParameterInfo {
  readonly name: string;
  readonly nameStart: number;
  readonly bound?: TypeRef;
}

export interface ParameterInfo {
  readonly name: string;
  readonly nameStart: number;
  readonly nameEnd: number;
  readonly detail?: string;
  readonly type?: TypeRef;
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

const NOT_NULL = { arguments: [], isNullable: false } as const;
const UNIT: TypeRef = { ...NOT_NULL, path: ["kotlin", "Unit"] };
const VALUE_OF_PARAMETERS: readonly ParameterInfo[] = [
  { name: "value", nameStart: 0, nameEnd: 0, detail: ": String", type: { ...NOT_NULL, path: ["kotlin", "String"] }, isOptional: false, isVararg: false, takesFunction: false },
];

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

export function readType(type: ast.TypeNode | undefined): TypeRef | undefined {
  switch (type?.kind) {
    case "userType": {
      const { typeArguments } = type.parts[type.parts.length - 1];
      return { path: type.parts.map((p) => plainName(p.name)), arguments: typeArguments.map((a) => readType(a.type)), isNullable: false };
    }
    case "nullableType": {
      const inner = readType(type.type);
      return inner && { ...inner, isNullable: true };
    }
    case "functionType":
      return {
        path: ["Function"],
        arguments: [],
        isNullable: false,
        function: { receiver: readType(type.receiver), parameters: type.parameters.map((p) => readType(p.type)), returns: readType(type.returnType) },
      };
    case "intersectionType":
      return readType(type.left);
    default:
      return undefined;
  }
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
        const symbol = this.symbol(node.name, "function", node, {
          parent,
          detail,
          parameters: this.parameters(node.parameters),
          isAbstract: isAbstract(node, parent, node.body !== undefined),
          ...receiverOf(node),
          type: node.returnType || !node.body || node.body.kind === "block" ? (readType(node.returnType) ?? UNIT) : undefined,
        });
        return [symbol];
      }
      case "property":
        return this.variables(node.variable, "property", {
          parent,
          start: node.start,
          modifiers: node.modifiers,
          isMutable: node.isMutable,
          isAbstract: isAbstract(node, parent, node.delegate !== undefined || node.accessors.some((a) => a.body)),
          typeParameters: node.typeParameters.map(typeParameterInfo),
          ...receiverOf(node),
        });
      case "typeAlias": {
        const target = readType(node.type);
        return node.name
          ? [this.symbol(node.name, "typealias", node, { parent, detail: node.type && ` = ${this.text(node.type)}`, supertypes: target ? [target] : [] })]
          : [];
      }
      default:
        return [];
    }
  }

  variables(variable: ast.Variable, kind: SymbolKind, extra: Partial<KotlinSymbol> = {}): KotlinSymbol[] {
    if (variable.components) {
      return variable.components.flatMap((c) => this.variables(c, kind, extra));
    }
    return variable.name && variable.name.text !== "_"
      ? [this.symbol(variable.name, kind, variable, { ...extra, detail: this.typeDetail(variable.type), type: readType(variable.type) })]
      : [];
  }

  parameter(node: ast.Parameter, kind: SymbolKind, parent?: KotlinSymbol): KotlinSymbol[] {
    // A vararg is an array of the type that's written.
    const element = readType(node.type);
    const type = node.modifiers.includes("vararg") ? { path: ["kotlin", "Array"], arguments: [element], isNullable: false } : element;
    return node.name && node.name.text !== "_"
      ? [this.symbol(node.name, kind, node, { parent, isMutable: node.isMutable, detail: this.typeDetail(node.type), type })]
      : [];
  }

  typeParameters(nodes: readonly ast.TypeParameter[]): KotlinSymbol[] {
    return nodes.map((node) => {
      const bound = readType(node.bound);
      return this.symbol(node.name, "typeParameter", node, { supertypes: bound ? [bound] : [] });
    });
  }

  /** Also reads an object expression, as a symbol without a name. */
  objectSymbol(node: ast.ObjectDeclaration, parent?: KotlinSymbol): KotlinSymbol {
    const unnamed = { text: node.modifiers.includes("companion") ? "Companion" : "", start: node.start, end: node.start };
    const members: KotlinSymbol[] = [];
    const symbol = this.symbol(node.name ?? unnamed, "object", node, { parent, members, delegates: node.supertypes.some((s) => s.delegate), supertypes: supertypeRefs(node.supertypes) });
    members.push(...node.members.flatMap((m) => this.read(m, symbol)));
    return symbol;
  }

  private classSymbol(node: ast.ClassDeclaration, parent?: KotlinSymbol): KotlinSymbol {
    const isEnum = node.modifiers.includes("enum");
    const members: KotlinSymbol[] = [];
    const self: TypeRef = { ...NOT_NULL, path: [plainName(node.name!)], arguments: node.typeParameters.map((p) => ({ ...NOT_NULL, path: [plainName(p.name)] })) };
    const kind = node.isInterface ? "interface" : isEnum ? "enum" : "class";
    const symbol = this.symbol(node.name!, kind, node, {
      parent,
      members,
      detail: kind === "class" ? this.parameterList(node.parameters ?? []) : undefined,
      parameters: this.parameters(node.parameters ?? []),
      delegates: node.supertypes.some((s) => s.delegate),
      hasOtherConstructors: node.members.some((m) => m.kind === "constructor"),
      supertypes: [...supertypeRefs(node.supertypes), ...(isEnum ? [{ ...NOT_NULL, path: ["kotlin", "Enum"], arguments: [self] }] : [])],
    });
    // These have no code of their own, so they point at the class.
    const implied = (name: string, extra: Partial<KotlinSymbol>): KotlinSymbol =>
      this.symbol({ text: name, start: symbol.nameStart, end: symbol.nameStart }, "function", node, { parent: symbol, parameters: [], modifiers: [], ...extra });
    members.push(
      ...(node.parameters ?? []).filter((p) => p.isProperty).flatMap((p) => this.parameter(p, "property", symbol)),
      ...node.entries.map((e) => this.enumEntry(e, symbol)),
      ...node.members.flatMap((m) => this.read(m, symbol)),
    );
    if (node.modifiers.includes("data")) {
      const parameters = this.parameters(node.parameters ?? []).map((p) => ({ ...p, isOptional: true }));
      members.push(implied("copy", { type: self, parameters, detail: `${this.parameterList(node.parameters ?? [])}: ${symbol.name}` }));
    }
    if (isEnum && !this.file.isLibrary) {
      const modifiers = ["static"];
      members.push(
        implied("entries", { kind: "property", modifiers, parameters: undefined, type: { ...NOT_NULL, path: ["kotlin", "enums", "EnumEntries"], arguments: [self] }, detail: `: EnumEntries<${symbol.name}>` }),
        implied("valueOf", { modifiers, type: self, parameters: VALUE_OF_PARAMETERS, detail: `(value: String): ${symbol.name}` }),
        implied("values", { modifiers, type: { ...NOT_NULL, path: ["kotlin", "Array"], arguments: [self] }, detail: `(): Array<${symbol.name}>` }),
      );
    }
    return symbol;
  }

  private enumEntry(node: ast.EnumEntry, parent: KotlinSymbol): KotlinSymbol {
    const members: KotlinSymbol[] = [];
    const symbol = this.symbol(node.name, "enumEntry", node, { parent, members });
    members.push(...node.members.flatMap((m) => this.read(m, symbol)));
    return symbol;
  }

  private symbol(name: ast.Name, kind: SymbolKind, node: ast.Node & { modifiers?: readonly string[]; typeParameters?: readonly ast.TypeParameter[] }, extra: Partial<KotlinSymbol>): KotlinSymbol {
    return {
      supertypes: [],
      members: [],
      modifiers: node.modifiers ?? [],
      start: node.start,
      typeParameters: (node.typeParameters ?? []).map(typeParameterInfo),
      ...extra,
      name: plainName(name),
      kind: extra.kind ?? kind,
      file: this.file,
      nameStart: name.start,
      nameEnd: name.end,
    };
  }

  private parameters(nodes: readonly ast.Parameter[]): ParameterInfo[] {
    return nodes
      .filter((p) => p.name)
      .map((p) => ({
        name: plainName(p.name!),
        nameStart: p.name!.start,
        nameEnd: p.name!.end,
        detail: this.typeDetail(p.type),
        type: readType(p.type),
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

/** A library's interfaces have no code at all, so there, `open` says that a member needn't be overridden. */
function isAbstract({ modifiers }: { readonly modifiers: readonly string[] }, parent: KotlinSymbol | undefined, hasCode: boolean): boolean {
  return modifiers.includes("abstract") || (parent?.kind === "interface" && !hasCode && !(parent.file.isLibrary && modifiers.includes("open")));
}

function supertypeRefs(supertypes: readonly ast.Supertype[]): TypeRef[] {
  return supertypes.map((s) => readType(s.type)).filter((t) => t !== undefined);
}

function typeParameterInfo({ name, bound }: ast.TypeParameter): TypeParameterInfo {
  return { name: plainName(name), nameStart: name.start, bound: readType(bound) };
}

function receiverOf({ receiver, typeParameters }: ast.FunctionDeclaration | ast.PropertyDeclaration): Pick<KotlinSymbol, "receiver" | "receiverType"> {
  const receiverType = readType(receiver);
  if (!receiver || !receiverType) {
    return {};
  }
  const name = receiverType.path[receiverType.path.length - 1];
  const parameter = typeParameters.find((p) => plainName(p.name) === name);
  return { receiverType, receiver: parameter ? (readType(parameter.bound)?.path.at(-1) ?? "Any") : name };
}

function isFunctionType(type: ast.TypeNode | undefined): boolean {
  return type?.kind === "functionType" || (type?.kind === "nullableType" && isFunctionType(type.type));
}
