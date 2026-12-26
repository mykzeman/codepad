import type { FileModel } from "./fileModel";
import type { KotlinSymbol, SourceFile, SymbolKind, TypePath } from "./symbols";

/** Kotlin on the JVM imports these into every file. */
const DEFAULT_IMPORTS = [
  "kotlin", "kotlin.annotation", "kotlin.collections", "kotlin.comparisons", "kotlin.io", "kotlin.ranges", "kotlin.sequences",
  "kotlin.text", "java.lang", "kotlin.jvm",
];

const TYPE_KINDS = new Set<SymbolKind>(["class", "interface", "object", "enum", "typealias", "typeParameter"]);

export const isType = (symbol: KotlinSymbol) => TYPE_KINDS.has(symbol.kind);

/** Usable through the class's name, without an instance. */
export function isStatic({ kind, modifiers }: KotlinSymbol): boolean {
  return kind === "enumEntry" || modifiers.includes("static") || (TYPE_KINDS.has(kind) && !modifiers.includes("inner"));
}

/** What can follow the class's name, minus anything inherited, which can't be found without this. */
function ownStatics({ kind, members }: KotlinSymbol): KotlinSymbol[] {
  return members.flatMap((m) => (m.modifiers.includes("companion") ? [m, ...m.members] : isStatic(m) || kind === "object" ? [m] : []));
}

export function isSameSymbol(a: KotlinSymbol, b: KotlinSymbol): boolean {
  return a.nameStart === b.nameStart && a.nameEnd === b.nameEnd && a.name === b.name && a.file.uri === b.file.uri;
}

/** What every file of a project, and the libraries it uses, declares. */
export class Project {
  private readonly files = new Map<string, SourceFile>();
  /** Top-level symbols by package, then name. */
  private readonly packages = new Map<string, Map<string, KotlinSymbol[]>>();
  private readonly searched = new Set<KotlinSymbol>();
  private aliasNames?: Set<string>;
  private membersByName: Map<string, KotlinSymbol[]> | undefined;
  private readonly models = new Map<string, FileModel | undefined>();

  /** Names that are known to exist, but not what they are, such as those of classes in Java files. */
  readonly foreignNames = new Set<string>();

  /** `load` reads another file in full, for when its declared types aren't enough. */
  constructor(private readonly load: (project: Project, uri: string) => FileModel | undefined = () => undefined) {}

  model(uri: string): FileModel | undefined {
    if (!this.models.has(uri)) {
      this.models.set(uri, undefined); // In case it needs itself.
      this.models.set(uri, this.load(this, uri));
    }
    return this.models.get(uri);
  }

  get all(): Iterable<SourceFile> {
    return this.files.values();
  }

  get(uri: string): SourceFile | undefined {
    return this.files.get(uri);
  }

  /** Adds a file, or replaces what was known about it. */
  set(file: SourceFile): void {
    this.delete(file.uri);
    this.files.set(file.uri, file);
    this.models.clear();
    this.membersByName = undefined;
    this.aliasNames = undefined;
    if (file.isScript) {
      return;
    }
    const names = this.packages.get(file.packageName) ?? new Map<string, KotlinSymbol[]>();
    this.packages.set(file.packageName, names);
    for (const symbol of file.symbols) {
      const same = names.get(symbol.name);
      if (same) {
        same.push(symbol);
      } else {
        names.set(symbol.name, [symbol]);
      }
    }
  }

  delete(uri: string): void {
    const file = this.files.get(uri);
    if (!file) {
      return;
    }
    this.files.delete(uri);
    this.membersByName = undefined;
    this.aliasNames = undefined;
    this.models.clear();
    const names = this.packages.get(file.packageName);
    for (const { name } of file.symbols) {
      const others = names?.get(name)?.filter((s) => s.file.uri !== uri) ?? [];
      if (others.length > 0) {
        names!.set(name, others);
      } else {
        names?.delete(name);
      }
    }
    if (names?.size === 0) {
      this.packages.delete(file.packageName);
    }
  }

  /** A class of the `kotlin` package. */
  libraryClass(name: string): KotlinSymbol | undefined {
    return this.packages.get("kotlin")?.get(name)?.find((s) => isType(s) && s.file.isLibrary);
  }

  isPackage(name: string): boolean {
    return this.packages.has(name) || [...this.packages.keys()].some((p) => p.startsWith(`${name}.`));
  }

  /** Whether anything known is directly in the package. */
  hasPackage(name: string): boolean {
    return this.packages.has(name);
  }

  /** The next part of each package that starts with `parent`, or the first part of all of them. */
  subpackages(parent: string): string[] {
    const prefix = parent && `${parent}.`;
    return [...new Set([...this.packages.keys()].filter((p) => p.startsWith(prefix) && p !== "").map((p) => p.slice(prefix.length).split(".")[0]))];
  }

  /** What a package declares, as seen from a file. */
  inPackage(packageName: string, from: SourceFile, name?: string): KotlinSymbol[] {
    const names = this.packages.get(packageName);
    const symbols = name === undefined ? [...(names?.values() ?? [])].flat() : (names?.get(name) ?? []);
    const own = packageName === from.packageName ? from.symbols.filter((s) => name === undefined || s.name === name) : [];
    // `from` may be newer than the version of it in here.
    return [...own, ...symbols.filter((s) => s.file.uri !== from.uri && !s.modifiers.includes("private"))];
  }

  /** What a full name such as `kotlin.math.PI` or `kotlin.collections.Map.Entry` stands for. */
  find(path: TypePath, from: SourceFile): KotlinSymbol[] {
    for (let i = path.length - 1; i >= 0; i--) {
      const symbols = this.inPackage(path.slice(0, i).join("."), from, path[i]);
      if (symbols.length > 0) {
        return this.nested(symbols, path.slice(i + 1));
      }
    }
    return [];
  }

  private nested(symbols: readonly KotlinSymbol[], path: TypePath): KotlinSymbol[] {
    return path.reduce<KotlinSymbol[]>((found, name) => found.flatMap(ownStatics).filter((s) => s.name === name), [...symbols]);
  }

  /**
   * Top-level names a file can use as they are, in the order Kotlin looks
   * for them. Undefined for a name that is imported from somewhere unknown,
   * which hides anything after it.
   */
  *visibleFrom(file: SourceFile, name?: string): Generator<KotlinSymbol[] | undefined> {
    const explicit = file.imports.filter((i) => !i.isWildcard && i.path.length > 0 && (name === undefined || i.name === name));
    if (explicit.length > 0) {
      const found = explicit.flatMap((i) => this.find(i.path, file));
      yield found;
      if (found.length === 0 && name !== undefined) {
        yield undefined;
        return;
      }
    }
    yield this.inPackage(file.packageName, file, name);
    for (const { path } of file.imports.filter((i) => i.isWildcard)) {
      const inPackage = this.inPackage(path.join("."), file, name);
      yield inPackage.length > 0 ? inPackage : this.find(path, file).flatMap((s) => this.statics(s)).filter((s) => name === undefined || s.name === name);
    }
    for (const packageName of DEFAULT_IMPORTS) {
      yield this.inPackage(packageName, file, name);
    }
  }

  /** Whether a top-level symbol can be used in a file without importing it. */
  isVisible({ name, file, parent }: KotlinSymbol, from: SourceFile): boolean {
    return (
      parent !== undefined ||
      file.packageName === from.packageName ||
      DEFAULT_IMPORTS.includes(file.packageName) ||
      from.imports.some(({ path, isWildcard }) =>
        isWildcard ? path.join(".") === file.packageName : path[path.length - 1] === name && path.slice(0, -1).join(".") === file.packageName,
      )
    );
  }

  /** The type a path means where it's written: in `file`, perhaps inside a class. */
  resolveType(path: TypePath, file: SourceFile, inside?: KotlinSymbol): KotlinSymbol | undefined {
    return this.resolvePath(path, file, inside, isType);
  }

  resolvePath(path: TypePath, file: SourceFile, inside: KotlinSymbol | undefined, accept: (s: KotlinSymbol) => boolean): KotlinSymbol | undefined {
    const [first, ...rest] = path;
    const last = (symbols: readonly KotlinSymbol[]) => (rest.length > 0 ? this.nested(symbols.filter(isType), rest) : symbols).find(accept);
    for (let scope = inside; scope; scope = scope.parent) {
      const found = last(scope.members.concat(ownStatics(scope)).filter((s) => s.name === first));
      if (found) {
        return found;
      }
    }
    for (const symbols of this.visibleFrom(file, first)) {
      if (!symbols) {
        return undefined;
      }
      const found = last(symbols);
      if (found) {
        return found;
      }
    }
    return (rest.length > 0 ? this.find(path, file).find(accept) : undefined) ?? this.inheritedPath(path, inside, accept);
  }

  /** Something nested in a class that one of the classes around it inherits from. */
  private inheritedPath([first, ...rest]: TypePath, inside: KotlinSymbol | undefined, accept: (s: KotlinSymbol) => boolean): KotlinSymbol | undefined {
    for (let scope = inside; scope; scope = scope.parent) {
      // Finding out what it inherits from can lead right back here.
      if (!this.searched.has(scope)) {
        this.searched.add(scope);
        const inherited = this.hierarchy(scope).types.slice(1).flatMap(ownStatics).filter((s) => s.name === first);
        this.searched.delete(scope);
        const found = this.nested(inherited, rest).find(accept);
        if (found) {
          return found;
        }
      }
    }
    return undefined;
  }

  /** What a class inherits from directly, and a type alias's target. Undefined where that isn't known. */
  supertypesOf(symbol: KotlinSymbol): (KotlinSymbol | undefined)[] {
    if (symbol.kind === "enumEntry") {
      return [symbol.parent];
    }
    return symbol.supertypes.map(({ path }) => {
      const found = this.resolveType(path, symbol.file, symbol.parent);
      return found && isSameSymbol(found, symbol) ? undefined : found;
    });
  }

  /** The class and everything it inherits from, nearest first. */
  hierarchy(symbol: KotlinSymbol): { types: KotlinSymbol[]; isComplete: boolean } {
    const types = [symbol];
    let isComplete = true;
    for (let i = 0; i < types.length; i++) {
      for (const supertype of this.supertypesOf(types[i])) {
        if (!supertype) {
          isComplete = false;
        } else if (!types.some((t) => isSameSymbol(t, supertype))) {
          types.push(supertype);
        }
      }
    }
    return { types, isComplete };
  }

  /** Whether everything the class inherits from is known. One that's declared once for each platform may have more than is seen here. */
  isFullyKnown(symbol: KotlinSymbol): boolean {
    const { types, isComplete } = this.hierarchy(symbol);
    return isComplete && !types.some((t) => t.modifiers.includes("expect") || t.modifiers.includes("actual"));
  }

  /** Whether there's a type alias of this name. */
  isAlias(name: string): boolean {
    this.aliasNames ??= new Set([...this.files.values()].flatMap((f) => f.symbols.filter((s) => s.kind === "typealias").map((s) => s.name)));
    return this.aliasNames.has(name);
  }

  /** Members that need an instance, including inherited ones. */
  instanceMembers(symbol: KotlinSymbol): KotlinSymbol[] {
    return this.hierarchy(symbol).types.flatMap((t) => t.members.filter((m) => !isStatic(m) && (t === symbol || !m.modifiers.includes("private"))));
  }

  /** What can follow the class's name and a dot. */
  statics(symbol: KotlinSymbol): KotlinSymbol[] {
    const target = symbol.kind === "typealias" ? (this.hierarchy(symbol).types.find((t) => t.kind !== "typealias") ?? symbol) : symbol;
    const companions = target.members.filter((m) => m.modifiers.includes("companion"));
    return [...target.members.filter((m) => isStatic(m) || target.kind === "object"), ...companions.flatMap((c) => this.instanceMembers(c))];
  }

  /** Every class member and extension with this name, for when what it's used on isn't known. */
  membersNamed(name: string): readonly KotlinSymbol[] {
    if (!this.membersByName) {
      const byName = new Map<string, KotlinSymbol[]>();
      const add = (symbol: KotlinSymbol) => {
        if (symbol.parent || symbol.receiver) {
          const same = byName.get(symbol.name);
          if (same) {
            same.push(symbol);
          } else {
            byName.set(symbol.name, [symbol]);
          }
        }
        symbol.members.forEach(add);
      };
      for (const file of this.files.values()) {
        file.symbols.forEach(add);
      }
      this.membersByName = byName;
    }
    return this.membersByName.get(name) ?? [];
  }

  /** Extensions of any of these types. */
  extensions(from: SourceFile): KotlinSymbol[] {
    return [...this.packages.keys()].flatMap((p) => this.inPackage(p, from).filter((s) => s.receiver !== undefined));
  }

  /** Top-level symbols a file would have to import before using them. */
  importable(from: SourceFile, name?: string): KotlinSymbol[] {
    const isElsewhere = (p: string) => p !== "" && p !== from.packageName && !DEFAULT_IMPORTS.includes(p);
    return [...this.packages.keys()].filter(isElsewhere).flatMap((p) => this.inPackage(p, from, name).filter((s) => !this.isVisible(s, from)));
  }
}
