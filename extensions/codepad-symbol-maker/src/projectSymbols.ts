import type { FileSymbol } from "./references";

export type SymbolGroup = "functions" | "types" | "variables" | "other";

/** A symbol found somewhere in the project, for looking through and jumping to. */
export interface ProjectSymbol {
  readonly name: string;
  readonly kind: string;
  readonly group: SymbolGroup;
  /** Name of the enclosing symbol. */
  readonly container?: string;
  /** Path to show, relative to the project. */
  readonly file: string;
  /** Counting from 0, if known. */
  readonly line?: number;
}

export interface SymbolSearch {
  /** Case-insensitive part of the name. */
  readonly text?: string;
  readonly group?: SymbolGroup;
}

export interface SymbolSearchResult<T> {
  /** Names that start with the text first, then alphabetical. */
  readonly matches: readonly T[];
  readonly total: number;
  /** How many of each group have the text in their name. */
  readonly counts: Readonly<Record<SymbolGroup, number>>;
  /** Lowercase characters that can follow the text and still find something. */
  readonly next: readonly string[];
}

const GROUPS: Readonly<Record<string, SymbolGroup>> = {
  Function: "functions", Method: "functions", Constructor: "functions", Operator: "functions",
  Class: "types", Struct: "types", Interface: "types", Enum: "types", Type: "types", Object: "types", Delegate: "types", TypeParameter: "types",
  Variable: "variables", Constant: "variables", Field: "variables", Property: "variables", EnumMember: "variables", Event: "variables",
  Signal: "variables", Macro: "variables", Table: "variables",
  // How language servers report a variable's value.
  String: "variables", Number: "variables", Boolean: "variables", Array: "variables",
};

/** Lists a file's symbols with their members, but not what's declared inside functions. */
export function listProjectSymbols(symbols: readonly FileSymbol[], file: string): ProjectSymbol[] {
  const result: ProjectSymbol[] = [];
  const visit = (level: readonly FileSymbol[], container?: string): void => {
    for (const { name, kind, line, children } of level) {
      const group = GROUPS[kind] ?? "other";
      // TypeScript's server also lists functions without a name of their own.
      const isUnnamed = name === "" || name.startsWith("<") || name.endsWith(" callback");
      if (!isUnnamed) {
        result.push({ name, kind, group, container, file, line });
      }
      if (group !== "functions") {
        visit(children ?? [], isUnnamed ? container : name);
      }
    }
  };
  visit(symbols);
  return result;
}

export function searchProjectSymbols<T extends ProjectSymbol>(
  symbols: readonly T[],
  { text = "", group }: SymbolSearch,
  limit: number,
): SymbolSearchResult<T> {
  const query = text.toLowerCase();
  const counts: Record<SymbolGroup, number> = { functions: 0, types: 0, variables: 0, other: 0 };
  const next = new Set<string>();
  const found: { symbol: T; name: string; startsWith: boolean }[] = [];

  for (const symbol of symbols) {
    const name = symbol.name.toLowerCase();
    let at = name.indexOf(query);
    if (at < 0) {
      continue;
    }
    counts[symbol.group]++;
    if (group && symbol.group !== group) {
      continue;
    }
    found.push({ symbol, name, startsWith: at === 0 });
    for (; at >= 0 && at + query.length < name.length; at = name.indexOf(query, at + 1)) {
      next.add(name[at + query.length]);
    }
  }

  found.sort((a, b) => Number(b.startsWith) - Number(a.startsWith) || compare(a.name, b.name) || compare(a.symbol.file, b.symbol.file));
  return { matches: found.slice(0, limit).map(({ symbol }) => symbol), total: found.length, counts, next: [...next] };
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Finds a symbol's name in its file, which may have been edited since it was
 * found: the match closest to where it was. Undefined if it's gone.
 */
export function locateName(lines: readonly string[], name: string, line = 0): { line: number; character: number } | undefined {
  // Java's server names methods "greet(String)", and only the first part is in the file.
  const written = name.startsWith("`") ? name : name.split("(")[0].trim() || name;
  const isPart = (char: string | undefined) => char !== undefined && /[\p{L}\p{N}_$]/u.test(char);
  let best: { line: number; character: number } | undefined;
  lines.forEach((text, index) => {
    if (best && Math.abs(index - line) >= Math.abs(best.line - line)) {
      return;
    }
    for (let at = text.indexOf(written); at >= 0; at = text.indexOf(written, at + 1)) {
      if (!isPart(text[at - 1]) && !isPart(text[at + written.length])) {
        best = { line: index, character: at };
        return;
      }
    }
  });
  return best;
}
