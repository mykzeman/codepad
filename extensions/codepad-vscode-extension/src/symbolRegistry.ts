import * as vscode from "vscode";
import { SymbolRegistry, type CollectedFile, type CollectedSymbol, type NewSymbol, type RegisteredSymbol } from "@codepad/symbol-maker";

const STORAGE_KEY = "codepad.symbols";

let registry = new SymbolRegistry();
let storage: vscode.Memento | undefined;

/** Loads this project's symbol list, which is kept between sessions. */
export function loadSymbolRegistry(context: vscode.ExtensionContext): void {
  storage = context.workspaceState;
  registry = new SymbolRegistry(Date.now, storage.get<RegisteredSymbol[]>(STORAGE_KEY));
}

export function registerSymbol(symbol: NewSymbol): void {
  registry.register(symbol);
  save();
}

export function collectFileSymbols(document: vscode.TextDocument, symbols: readonly CollectedSymbol[]): void {
  registry.collectFile({ scope: document.uri.fsPath, languageId: document.languageId }, symbols, document.getText());
  save();
}

/** Records what a whole project's files declare, and forgets files that were deleted. */
export async function collectProjectSymbols(files: readonly CollectedFile[]): Promise<void> {
  const read = new Set(files.map((file) => file.scope));
  const others = new Map(registry.all().filter((s) => !read.has(s.scope)).map((s) => [s.scope, s.languageId]));
  const deleted: CollectedFile[] = [];
  for (const [scope, languageId] of others) {
    const isGone = await vscode.workspace.fs.stat(vscode.Uri.file(scope)).then(
      () => false,
      (error: unknown) => error instanceof vscode.FileSystemError && error.code === "FileNotFound",
    );
    if (isGone) {
      deleted.push({ scope, languageId, symbols: [], text: "" });
    }
  }
  registry.collectFiles([...files, ...deleted]);
  save();
}

/** Every symbol listed for the project that code in `document` could use. */
export function projectSymbols(document: vscode.TextDocument): RegisteredSymbol[] {
  const { languageId } = document;
  return registry
    .search({}, Infinity)
    .filter(
      (s) =>
        s.languageId === languageId ||
        // C and C++ files share headers, and VS Code opens those as C++ either way.
        (isCFamily(s.languageId) && isCFamily(languageId) && (isHeader(s.scope) || isHeader(document.uri.path))),
    );
}

function isCFamily(languageId: string): boolean {
  return languageId === "c" || languageId === "cpp";
}

function isHeader(path: string): boolean {
  return path.toLowerCase().endsWith(".h");
}

function save(): void {
  storage?.update(STORAGE_KEY, registry.all()).then(undefined, (error: unknown) => {
    console.error("Codepad: saving the project's symbols failed", error);
  });
}
