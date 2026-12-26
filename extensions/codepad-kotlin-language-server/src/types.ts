import { isSameSymbol, type Project } from "./project";
import type { KotlinSymbol, TypePath, TypeRef } from "./symbols";

/** What a value is, with names looked up and type parameters filled in as far as they're known. */
export type Type = ClassType | FunctionType | VariableType;

export interface ClassType {
  readonly kind: "class";
  readonly symbol: KotlinSymbol;
  /** Undefined where it isn't known. */
  readonly arguments: readonly (Type | undefined)[];
  readonly isNullable: boolean;
}

export interface FunctionType {
  readonly kind: "function";
  readonly receiver?: Type;
  readonly parameters: readonly (Type | undefined)[];
  readonly returns?: Type;
  readonly isNullable: boolean;
}

/** A type parameter, such as the T of `List<T>`. */
export interface VariableType {
  readonly kind: "variable";
  /** Tells it from others of the same name. */
  readonly key: string;
  readonly name: string;
  readonly bound?: Type;
  readonly isNullable: boolean;
}

export type Bindings = Map<string, Type | undefined>;

const PRIMITIVE_ARRAY = /^(U?(?:Byte|Short|Int|Long)|Char|Float|Double|Boolean)Array$/;
/** Deeper than this it's a type that contains itself. */
const MAX_DEPTH = 12;

export const variableKey = (symbol: KotlinSymbol, nameStart = symbol.nameStart) => `${symbol.file.uri}#${nameStart}`;

export const withNull = <T extends Type | undefined>(type: T, isNullable: boolean): T => (type && type.isNullable !== isNullable ? { ...type, isNullable } : type);

/** Reasoning about types, given what the project declares. */
export class Types {
  constructor(private readonly project: Project) {}

  /** A class of the `kotlin` package. */
  builtin(name: string, ...args: (Type | undefined)[]): ClassType | undefined {
    const symbol = this.project.libraryClass(name);
    return symbol && { kind: "class", symbol, arguments: args, isNullable: false };
  }

  /** A type written in the declaration of `owner`. */
  declared(ref: TypeRef | undefined, owner: KotlinSymbol, depth = 0): Type | undefined {
    return this.read(
      ref,
      ([name, ...rest]) => {
        for (let scope: KotlinSymbol | undefined = owner; scope && rest.length === 0; scope = scope.parent) {
          const parameter = scope.typeParameters.find((p) => p.name === name);
          if (parameter) {
            const bound = depth < 2 ? this.declared(parameter.bound, owner, depth + 1) : undefined;
            return { kind: "variable", key: variableKey(scope, parameter.nameStart), name, bound, isNullable: false };
          }
        }
        return this.project.resolveType([name, ...rest], owner.file, owner.parent);
      },
      depth,
    );
  }

  /** Looks up the names of a type with `find`. */
  read(ref: TypeRef | undefined, find: (path: TypePath) => KotlinSymbol | VariableType | undefined, depth = 0): Type | undefined {
    if (!ref || depth > MAX_DEPTH) {
      return undefined;
    }
    const inner = (r: TypeRef | undefined) => this.read(r, find, depth + 1);
    const { isNullable } = ref;
    if (ref.function) {
      const { receiver, parameters, returns } = ref.function;
      return { kind: "function", receiver: inner(receiver), parameters: parameters.map(inner), returns: inner(returns), isNullable };
    }
    const found = find(ref.path);
    if (!found) {
      return undefined;
    }
    if (!("file" in found)) {
      return { ...found, isNullable };
    }
    return this.expand({ kind: "class", symbol: found, arguments: ref.arguments.map(inner), isNullable }, depth);
  }

  /** What a type alias stands for. */
  private expand(type: ClassType, depth: number): Type | undefined {
    const { symbol, isNullable } = type;
    if (symbol.kind !== "typealias") {
      return type;
    }
    const target = this.declared(symbol.supertypes[0], symbol, depth + 1);
    const expanded = this.substitute(target, this.argumentsOf(type));
    return expanded && withNull(expanded, isNullable || expanded.isNullable);
  }

  /** The type arguments of a class, by the parameters they're for. */
  argumentsOf({ symbol, arguments: args }: ClassType): Bindings {
    return new Map(symbol.typeParameters.map((p, i) => [variableKey(symbol, p.nameStart), args[i]]));
  }

  substitute(type: Type | undefined, bindings: Bindings): Type | undefined {
    if (!type || bindings.size === 0) {
      return type;
    }
    const inner = (t: Type | undefined) => this.substitute(t, bindings);
    switch (type.kind) {
      case "variable": {
        const bound = bindings.get(type.key);
        return bindings.has(type.key) ? bound && withNull(bound, bound.isNullable || type.isNullable) : type;
      }
      case "function":
        return { ...type, receiver: inner(type.receiver), parameters: type.parameters.map(inner), returns: inner(type.returns) };
      default:
        return type.arguments.length > 0 ? { ...type, arguments: type.arguments.map(inner) } : type;
    }
  }

  /** The class whose members a type has. */
  classOf(type: Type | undefined): KotlinSymbol | undefined {
    switch (type?.kind) {
      case "class":
        return type.symbol;
      case "function":
        return this.project.libraryClass("Function");
      case "variable":
        return this.classOf(type.bound) ?? this.project.libraryClass("Any");
      default:
        return undefined;
    }
  }

  private supertypes(type: ClassType): ClassType[] {
    const { symbol } = type;
    if (symbol.kind === "enumEntry") {
      return symbol.parent ? [{ kind: "class", symbol: symbol.parent, arguments: [], isNullable: false }] : [];
    }
    const bindings = this.argumentsOf(type);
    return symbol.supertypes.map((ref) => this.substitute(this.declared(ref, symbol), bindings)).filter((t) => t?.kind === "class");
  }

  /** The type and everything it inherits from, nearest first. */
  hierarchy(type: Type): ClassType[] {
    if (type.kind === "variable") {
      return type.bound ? this.hierarchy(type.bound) : [];
    }
    if (type.kind === "function") {
      return [];
    }
    const found: ClassType[] = [withNull(type, false)];
    for (let i = 0; i < found.length; i++) {
      found.push(...this.supertypes(found[i]).filter((s) => !found.some((f) => isSameSymbol(f.symbol, s.symbol))));
    }
    const element = PRIMITIVE_ARRAY.exec(type.symbol.name)?.[1];
    const array = element && type.symbol.file.isLibrary ? this.builtin("Array", this.builtin(element)) : undefined;
    return array ? [...found, array] : found; // Not a subtype, but it has all the same extensions.
  }

  /** `List<Int>` seen as an `Iterable`: `Iterable<Int>`. */
  asSuper(type: Type, symbol: KotlinSymbol): ClassType | undefined {
    if (type.kind === "class" && isSameSymbol(type.symbol, symbol)) {
      return type;
    }
    return this.hierarchy(type).find((t) => isSameSymbol(t.symbol, symbol));
  }

  /** Works out `bindings`, which has a key for each type parameter wanted, from a declared type and what's there instead. */
  bind(declared: Type | undefined, actual: Type | undefined, bindings: Bindings): void {
    if (!declared || !actual) {
      return;
    }
    if (declared.kind === "variable") {
      if (bindings.has(declared.key)) {
        const found = declared.isNullable ? withNull(actual, false) : actual;
        const known = bindings.get(declared.key);
        bindings.set(declared.key, known ? (this.join(known, found) ?? known) : found);
      }
    } else if (declared.kind === "function") {
      if (actual.kind === "function") {
        // `T.() -> R` and `(T) -> R` can stand in for each other.
        const parameters = (f: FunctionType) => (f.receiver ? [f.receiver, ...f.parameters] : f.parameters);
        const given = parameters(actual);
        parameters(declared).forEach((p, i) => this.bind(p, given[i], bindings));
        this.bind(declared.returns, actual.returns, bindings);
      }
    } else {
      const seen = this.asSuper(actual, declared.symbol);
      declared.arguments.forEach((a, i) => this.bind(a, seen?.arguments[i], bindings));
    }
  }

  /** Whether a value can go where a type is declared. True if there's no telling. */
  accepts(declared: Type | undefined, actual: Type | undefined): boolean {
    if (!declared || !actual || isNothing(actual)) {
      return !actual?.isNullable || !declared || declared.isNullable || declared.kind === "variable";
    }
    if (declared.kind === "variable") {
      return !declared.bound || this.accepts(withNull(declared.bound, true), actual);
    }
    if (actual.isNullable && !declared.isNullable) {
      return false;
    }
    if (declared.kind === "function") {
      return actual.kind === "function" && (!declared.returns || isUnit(declared.returns) || this.accepts(declared.returns, actual.returns));
    }
    if (declared.symbol.name === "Any") {
      return true;
    }
    if (actual.kind === "function") {
      // Perhaps an interface with one function, such as Runnable.
      return declared.symbol.kind === "interface";
    }
    if (actual.kind === "variable" && !actual.bound) {
      return false;
    }
    const seen = this.asSuper(actual, declared.symbol);
    return seen !== undefined && declared.arguments.every((a, i) => !a || !seen.arguments[i] || this.accepts(withNull(a, true), seen.arguments[i]));
  }

  /** The nearest type that covers both. */
  join(a: Type | undefined, b: Type | undefined, depth = 0): Type | undefined {
    if (!a || !b || depth > 2) {
      return undefined;
    }
    const isNullable = a.isNullable || b.isNullable;
    if (isNothing(a) || isNothing(b)) {
      return withNull(isNothing(a) ? b : a, isNullable);
    }
    if (a.kind !== "class" || b.kind !== "class") {
      return a.kind === "variable" && b.kind === "variable" && a.key === b.key ? withNull(a, isNullable) : a.kind === "function" && b.kind === "function" ? a : undefined;
    }
    for (const candidate of this.hierarchy(a)) {
      const other = this.asSuper(b, candidate.symbol);
      if (other) {
        // Something comparable to a number and something comparable to text can't be compared to anything.
        const joined = (x: Type | undefined, y: Type | undefined) => (candidate.symbol.name === "Comparable" ? undefined : this.join(x, y, depth + 1));
        const args = candidate.arguments.map((x, i) => (this.show(x) === this.show(other.arguments[i]) ? x : joined(x, other.arguments[i])));
        return { ...candidate, arguments: args, isNullable };
      }
    }
    return withNull(this.builtin("Any"), isNullable);
  }

  /** As Kotlin would write it. Undefined if no part of it is known. */
  show(type: Type | undefined): string | undefined {
    if (!type) {
      return undefined;
    }
    const part = (t: Type | undefined) => this.show(t) ?? "*";
    const mark = type.isNullable ? "?" : "";
    switch (type.kind) {
      case "variable":
        return type.name + mark;
      case "function": {
        const receiver = type.receiver ? `${part(type.receiver)}.` : "";
        const text = `${receiver}(${type.parameters.map(part).join(", ")}) -> ${part(type.returns)}`;
        return mark ? `(${text})?` : text;
      }
      default: {
        const { symbol, arguments: args } = type;
        const outer = symbol.kind === "enumEntry" || (symbol.parent && symbol.name === "Entry") ? `${symbol.parent!.name}.` : "";
        if (symbol.name === "") {
          return this.show(this.supertypes(type)[0]);
        }
        const shown = symbol.kind === "enumEntry" ? symbol.parent!.name : outer + symbol.name;
        return shown + (args.length > 0 ? `<${args.map(part).join(", ")}>` : "") + mark;
      }
    }
  }
}

const isLibraryClass = (type: Type, name: string) => type.kind === "class" && type.symbol.name === name && type.symbol.file.packageName === "kotlin";
export const isNothing = (type: Type) => isLibraryClass(type, "Nothing");
export const isUnit = (type: Type) => isLibraryClass(type, "Unit");
