import type { RegisteredSymbol } from "./registry";

/** A symbol a language server found in the open file. Structurally compatible with a mapped vscode.DocumentSymbol. */
export interface FileSymbol {
  readonly name: string;
  /** Display name of the kind, e.g. "Function". */
  readonly kind: string;
  readonly detail?: string;
  /** The line its name is on, counting from 0. */
  readonly line?: number;
  readonly children?: readonly FileSymbol[];
}

export interface ReferenceCandidate {
  /** The text to insert. */
  readonly name: string;
  readonly kind: string;
  readonly detail?: string;
  /** Name of the enclosing symbol, for telling apart members that share a name. */
  readonly container?: string;
}

/**
 * Everything the reference picker offers: what's in scope at the cursor in
 * the order given (nearest first), then the file's real symbols in source
 * order, then wizard-created ones the language server didn't report (in
 * other files, or no language server at all).
 *
 * Entries that would insert the same text for the same thing, such as
 * overloads, are listed once: every extra row costs the user a scan step.
 */
export function referenceCandidates(
  fileSymbols: readonly FileSymbol[],
  registered: readonly RegisteredSymbol[],
  locals: readonly FileSymbol[] = [],
): ReferenceCandidate[] {
  const candidates: ReferenceCandidate[] = locals.map(({ name, kind, detail }) => ({ name, kind, detail }));
  const localNames = new Set(locals.map((l) => l.name));
  const seen = new Set<string>();

  const visit = (symbols: readonly FileSymbol[], container?: string): void => {
    for (const symbol of symbols) {
      const name = insertableName(symbol.name);
      const key = JSON.stringify([name, symbol.kind, container]);
      // A constructor is called by its class's name, which is already listed.
      const isShadowed = !container && localNames.has(name);
      if (name && !isShadowed && symbol.kind !== "Constructor" && !seen.has(key)) {
        seen.add(key);
        candidates.push({ name, kind: symbol.kind, detail: symbol.detail || undefined, container });
      }
      visit(symbol.children ?? [], name);
    }
  };
  visit(fileSymbols);

  const names = new Set(candidates.map((c) => c.name));
  for (const symbol of registered) {
    if (!names.has(symbol.name)) {
      names.add(symbol.name);
      candidates.push({ name: symbol.name, kind: symbol.kindId, detail: symbol.type });
    }
  }
  return candidates;
}

/** Some servers (Java's) name methods "greet(String)"; only "greet" can be inserted. Backticked Kotlin names are kept whole. */
function insertableName(name: string): string {
  return name.startsWith("`") ? name : name.split("(")[0].trim();
}
