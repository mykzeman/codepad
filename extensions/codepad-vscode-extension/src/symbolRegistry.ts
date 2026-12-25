import * as vscode from "vscode";
import { SymbolRegistry, type CollectedSymbol, type NewSymbol, type RegisteredSymbol } from "@codepad/symbol-maker";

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
  registry.collectFile({ scope: document.uri.fsPath, languageId: symbolLanguage(document) }, symbols, document.getText());
  save();
}

/** Every symbol listed for the project that code in `document` could use. */
export function projectSymbols(document: vscode.TextDocument): RegisteredSymbol[] {
  return registry.search({ languageId: symbolLanguage(document) }, Infinity);
}

/** VS Code opens .h files as C++, but their symbols are for the project's C files. */
export function symbolLanguage(document: vscode.TextDocument): string {
  return document.uri.path.toLowerCase().endsWith(".h") ? "c" : document.languageId;
}

function save(): void {
  storage?.update(STORAGE_KEY, registry.all()).then(undefined, (error: unknown) => {
    console.error("Codepad: saving the project's symbols failed", error);
  });
}
