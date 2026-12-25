import * as vscode from "vscode";
import { isScannableLanguage, scanSymbols, type FileSymbol } from "@codepad/symbol-maker";

/** Asks whichever language server handles the document, so this isn't limited to Kotlin. Empty if there is none. */
export async function fileSymbols(document: vscode.TextDocument): Promise<FileSymbol[]> {
  try {
    const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[] | undefined>(
      "vscode.executeDocumentSymbolProvider",
      document.uri,
    );
    return (symbols ?? []).map(toFileSymbol);
  } catch (error) {
    // Callers have other sources to fall back on.
    console.error("Codepad: reading document symbols failed", error);
    return [];
  }
}

/** Like fileSymbols(), but reads the file itself when no language server answers for them. */
export async function fileSymbolsOrScan(document: vscode.TextDocument): Promise<FileSymbol[]> {
  const symbols = await fileSymbols(document);
  const language = document.languageId;
  return symbols.length === 0 && isScannableLanguage(language) ? scanSymbols(document.getText(), language) : symbols;
}

function toFileSymbol(symbol: vscode.DocumentSymbol): FileSymbol {
  return {
    name: symbol.name,
    kind: vscode.SymbolKind[symbol.kind],
    detail: symbol.detail,
    children: symbol.children?.map(toFileSymbol),
  };
}
