import * as vscode from "vscode";
import { referenceCandidates } from "@codepad/symbol-maker";
import { fileSymbolsOrScan, readSymbols } from "./fileSymbols";
import { currentTextEditor } from "./symbolMakerPanel";
import { collectFileSymbols } from "./symbolRegistry";

/** Keeps the project's list up to date with every file that's saved, so new symbols can be used in other files. */
export function collectSavedSymbols(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((document) => {
      const symbols = vscode.workspace.getWorkspaceFolder(document.uri) && readSymbols(document.getText(), document.languageId);
      if (symbols) {
        collectFileSymbols(
          document,
          referenceCandidates(symbols, []).map(({ name, kind, detail }) => ({ name, kindId: kind, type: detail })),
        );
      }
    }),
  );
}

/** Adds every symbol the open file declares to the project's list, so other files can reference them. */
export async function collectFileSymbolsCommand(): Promise<void> {
  const document = currentTextEditor()?.document;
  if (!document) {
    void vscode.window.showWarningMessage("Codepad: open a file first.");
    return;
  }

  const fileName = vscode.workspace.asRelativePath(document.uri);
  const symbols = referenceCandidates(await fileSymbolsOrScan(document), []);
  if (symbols.length === 0) {
    // Not recorded: it can also mean the language server is missing or still starting.
    void vscode.window.showInformationMessage(`Codepad: no symbols found in ${fileName}.`);
    return;
  }

  collectFileSymbols(
    document,
    symbols.map(({ name, kind, detail }) => ({ name, kindId: kind, type: detail })),
  );
  const count = symbols.length === 1 ? "1 symbol" : `${symbols.length} symbols`;
  void vscode.window.showInformationMessage(`Codepad: ${count} from ${fileName} added to the project's list.`);
}
