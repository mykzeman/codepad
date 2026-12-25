import * as vscode from "vscode";
import type { Local } from "@codepad/kotlin-language-server";
import { referenceCandidates, type FileSymbol } from "@codepad/symbol-maker";
import { fileSymbols } from "./fileSymbols";
import { kotlinLocalsInScope } from "./kotlinLanguageClient";
import { currentTextEditor } from "./symbolMakerPanel";
import { projectSymbols } from "./symbolRegistry";

export async function insertSymbolReferenceCommand(): Promise<void> {
  const editor = currentTextEditor();
  if (!editor) {
    void vscode.window.showWarningMessage("Codepad: open a file first.");
    return;
  }

  const { document, selection } = editor;
  const [symbols, locals] = await Promise.all([fileSymbols(document), kotlinLocalsInScope(document, selection.start)]);
  // With real scopes to go by, a listed symbol of this file that the server
  // doesn't report is out of scope or deleted.
  const registered = projectSymbols(document).filter((s) => !locals || s.scope !== document.uri.fsPath);
  const candidates = referenceCandidates(symbols, registered, locals?.map(toLocalSymbol));
  if (candidates.length === 0) {
    void vscode.window.showInformationMessage("Codepad: no symbols found in this file or the project's list yet.");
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

function toLocalSymbol(local: Local): FileSymbol {
  const kind = local.kind === "variable" || local.kind === "function" || local.kind === "class" ? `Local ${local.kind}` : local.kind;
  return { ...local, kind: kind[0].toUpperCase() + kind.slice(1) };
}
