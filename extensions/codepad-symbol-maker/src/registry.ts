/**
 * Per-project symbol registry: the "reference later without retyping"
 * half of the feature. This is the hand-rolled fallback the plan calls
 * for — once the extension host and real language servers exist, lookups
 * should prefer resolving against the LSP's own symbol index where a
 * language has one, and fall back to this registry where it doesn't (or
 * for symbols the wizard created that the language server hasn't
 * reanalyzed yet).
 */

export interface RegisteredSymbol {
  readonly id: string;
  readonly name: string;
  readonly kindId: string;
  readonly languageId: string;
  /** Its type, or the signature a language server gave for it. */
  readonly type?: string;
  /** Declaring file path, or a project-wide scope identifier for symbols not tied to one file. */
  readonly scope: string;
  /** The text the wizard inserted. Absent on symbols collected from a file. */
  readonly declaration?: string;
  readonly createdAt: number;
}

export type NewSymbol = Omit<RegisteredSymbol, "id" | "createdAt">;

export type CollectedSymbol = Pick<NewSymbol, "name" | "kindId" | "type">;

export interface CollectedFile extends Pick<NewSymbol, "scope" | "languageId"> {
  readonly symbols: readonly CollectedSymbol[];
  readonly text: string;
}

export interface SymbolQuery {
  readonly languageId?: string;
  readonly kindId?: string;
  readonly scope?: string;
  /** Case-insensitive substring match against the symbol's name. */
  readonly text?: string;
}

function generateId(): string {
  const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoObj?.randomUUID) {
    return cryptoObj.randomUUID();
  }
  return `sym_${Date.now()}_${Math.random().toString(36).slice(2)}`;
}

export class SymbolRegistry {
  private symbols: RegisteredSymbol[];

  /** `initial` restores what a previous session's all() returned. */
  constructor(
    private readonly now: () => number = Date.now,
    initial: readonly RegisteredSymbol[] = [],
  ) {
    this.symbols = initial.slice();
  }

  register(symbol: NewSymbol): RegisteredSymbol {
    const registered: RegisteredSymbol = { ...symbol, id: generateId(), createdAt: this.now() };
    this.symbols.push(registered);
    return registered;
  }

  /**
   * Records every symbol found in a file, replacing what was collected from
   * it before so renamed and deleted ones don't linger. Symbols the wizard
   * made there stay while `text` still mentions them: they may be locals,
   * which aren't collected.
   */
  collectFile(file: Pick<NewSymbol, "scope" | "languageId">, symbols: readonly CollectedSymbol[], text: string): void {
    this.collectFiles([{ ...file, symbols, text }]);
  }

  /** collectFile() for many files at once. */
  collectFiles(files: readonly CollectedFile[]): void {
    const byScope = new Map(files.map((file) => [file.scope, { text: file.text, names: new Set(file.symbols.map((s) => s.name)) }]));
    const createdAt = this.now();
    this.symbols = this.symbols.filter((s) => {
      const file = byScope.get(s.scope);
      return !file || (s.declaration !== undefined && !file.names.has(s.name) && file.text.includes(s.name));
    });
    for (const { scope, languageId, symbols } of files) {
      for (const { name, kindId, type } of symbols) {
        this.symbols.push({ name, kindId, type, scope, languageId, id: generateId(), createdAt });
      }
    }
  }

  all(): readonly RegisteredSymbol[] {
    return this.symbols.slice();
  }

  /** Filtered by kind/scope/language and a name substring, most recently created first. */
  search(query: SymbolQuery = {}, limit = 20): RegisteredSymbol[] {
    const lowerText = query.text?.toLowerCase();

    return this.symbols
      .filter((s) => (query.languageId ? s.languageId === query.languageId : true))
      .filter((s) => (query.kindId ? s.kindId === query.kindId : true))
      .filter((s) => (query.scope ? s.scope === query.scope : true))
      .filter((s) => (lowerText ? s.name.toLowerCase().includes(lowerText) : true))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  }
}
