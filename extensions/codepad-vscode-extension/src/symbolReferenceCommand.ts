import * as vscode from "vscode";
import { referenceCandidates, type FileSymbol } from "@codepad/symbol-maker";
import { symbolRegistrySearch } from "./symbolMakerCommand";

export async function insertSymbolReferenceCommand(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    void vscode.window.showWarningMessage("Codepad: open a file first.");
    return;
  }

  const candidates = referenceCandidates(
    await fileSymbols(editor.document),
    symbolRegistrySearch(editor.document.languageId),
  );
  if (candidates.length === 0) {
    void vscode.window.showInformationMessage("Codepad: no symbols found in this file yet.");
    return;
  }

  const picked = await vscode.window.showQuickPick(
    candidates.map((c) => ({
      label: c.name,
      description: c.container ? `${c.kind} in ${c.container}` : c.kind,
      detail: c.detail,
    })),
    { placeHolder: "Insert reference to...", matchOnDescription: true },
  );
  if (!picked) {
    return;
  }

  await editor.edit((editBuilder) => {
    for (const selection of editor.selections) {
      editBuilder.replace(selection, picked.label);
    }
  });
}

/** Asks whichever language server handles the document, so this isn't limited to Kotlin. Empty if there is none. */
async function fileSymbols(document: vscode.TextDocument): Promise<FileSymbol[]> {
  try {
    const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[] | undefined>(
      "vscode.executeDocumentSymbolProvider",
      document.uri,
    );
    return (symbols ?? []).map(toFileSymbol);
  } catch (error) {
    // Wizard-created symbols can still be offered.
    console.error("Codepad: reading document symbols failed", error);
    return [];
  }
}

function toFileSymbol(symbol: vscode.DocumentSymbol): FileSymbol {
  return {
    name: symbol.name,
    kind: vscode.SymbolKind[symbol.kind],
    detail: symbol.detail,
    children: symbol.children?.map(toFileSymbol),
  };
}
