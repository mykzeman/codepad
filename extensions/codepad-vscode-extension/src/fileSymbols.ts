import * as vscode from "vscode";
import { parseDeclarations, type Declaration } from "@codepad/kotlin-language-server";
import { isScannableLanguage, listProjectSymbols, scanSymbols, type FileSymbol, type ProjectSymbol } from "@codepad/symbol-maker";

const KOTLIN_KINDS: Readonly<Record<Declaration["kind"], string>> = {
  class: "Class",
  interface: "Interface",
  object: "Object",
  enum: "Enum",
  enumEntry: "EnumMember",
  function: "Function",
  constructor: "Constructor",
  property: "Property",
  typealias: "Type",
};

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

/** What Codepad can find in a file by itself, without a language server. Undefined if it doesn't know the language. */
export function readSymbols(text: string, languageId: string): FileSymbol[] | undefined {
  if (languageId === "kotlin") {
    const lineStarts = [0, ...[...text.matchAll(/\n/g)].map((match) => match.index + 1)];
    return fromKotlin(parseDeclarations(text), lineStarts);
  }
  return isScannableLanguage(languageId) ? scanSymbols(text, languageId) : undefined;
}

let lastRead: { readonly document: vscode.TextDocument; readonly version: number; readonly symbols: readonly ProjectSymbol[] } | undefined;

/** What the document being typed in declares. `text` is as much of it as should be read. */
export function ownSymbols(document: vscode.TextDocument, text: string): readonly ProjectSymbol[] {
  if (lastRead?.document !== document || lastRead.version !== document.version) {
    lastRead = { document, version: document.version, symbols: listProjectSymbols(readSymbols(text, document.languageId) ?? [], "") };
  }
  return lastRead.symbols;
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
    // Some servers answer in an older form, without a selectionRange.
    line: (symbol.selectionRange ?? symbol.range)?.start.line,
    children: symbol.children?.map(toFileSymbol),
  };
}

function fromKotlin(declarations: readonly Declaration[], lineStarts: readonly number[], isMember = false): FileSymbol[] {
  return declarations.map(({ name, kind, detail, nameStart, children }) => ({
    name,
    kind: isMember && kind === "function" ? "Method" : KOTLIN_KINDS[kind],
    detail,
    line: lineAt(lineStarts, nameStart),
    children: fromKotlin(children, lineStarts, true),
  }));
}

function lineAt(lineStarts: readonly number[], offset: number): number {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (lineStarts[middle] <= offset) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return low;
}
