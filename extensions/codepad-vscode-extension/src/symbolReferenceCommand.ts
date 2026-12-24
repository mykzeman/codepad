import * as vscode from "vscode";
import type { Local } from "@codepad/kotlin-language-server";
import { referenceCandidates, type FileSymbol } from "@codepad/symbol-maker";
import { kotlinLocalsInScope } from "./kotlinLanguageClient";
import { symbolRegistrySearch } from "./symbolMakerCommand";

export async function insertSymbolReferenceCommand(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    void vscode.window.showWarningMessage("Codepad: open a file first.");
    return;
  }

  const { document, selection } = editor;
  const [symbols, locals] = await Promise.all([fileSymbols(document), kotlinLocalsInScope(document, selection.start)]);
  // With real scopes to go by, a wizard-created symbol of this file that the
  // server doesn't list is out of scope or deleted.
  const registered = symbolRegistrySearch(document.languageId).filter((s) => !locals || s.scope !== document.uri.fsPath);
  const candidates = referenceCandidates(symbols, registered, locals?.map(toLocalSymbol));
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

function toLocalSymbol(local: Local): FileSymbol {
  const kind = local.kind === "variable" || local.kind === "function" || local.kind === "class" ? `Local ${local.kind}` : local.kind;
  return { ...local, kind: kind[0].toUpperCase() + kind.slice(1) };
}

function toFileSymbol(symbol: vscode.DocumentSymbol): FileSymbol {
  return {
    name: symbol.name,
    kind: vscode.SymbolKind[symbol.kind],
    detail: symbol.detail,
    children: symbol.children?.map(toFileSymbol),
  };
}
