import * as vscode from "vscode";
import { searchStdlib, planImportInsertion, parseImportPath, importInsertLine, type RuleSetImportEntry } from "@codepad/module-reference";
import { ruleSetForLanguage } from "./ruleSets";
import { currentTextEditor } from "./symbolMakerPanel";

export async function insertModuleImportCommand(): Promise<void> {
  const editor = currentTextEditor();
  if (!editor) {
    void vscode.window.showWarningMessage("Codepad: open a file first.");
    return;
  }

  const ruleSet = ruleSetForLanguage(editor.document.languageId);
  if (!ruleSet) {
    void vscode.window.showWarningMessage(`Codepad: no rule set for language "${editor.document.languageId}".`);
    return;
  }

  if (ruleSet.imports.stdlib.length === 0) {
    void vscode.window.showInformationMessage(`Codepad: ${ruleSet.displayName} needs no imports, its built-in classes are always available.`);
    return;
  }

  const path = await pickStdlibPath(ruleSet.imports.stdlib);
  if (!path) {
    return;
  }

  const document = editor.document;
  const lines = Array.from({ length: document.lineCount }, (_, i) => document.lineAt(i).text);

  const plan = planImportInsertion(
    ruleSet.imports,
    lines.filter((text) => parseImportPath(ruleSet.imports, text) !== undefined),
    path,
  );

  if (plan.alreadyPresent) {
    void vscode.window.showInformationMessage(`Codepad: "${path}" is already imported.`);
    return;
  }

  const insertLine = importInsertLine(ruleSet.imports, lines);

  await editor.edit((editBuilder) => {
    // Past the last line there's no line to push down, so the import needs a new one.
    const isPastEnd = insertLine >= document.lineCount;
    editBuilder.insert(new vscode.Position(insertLine, 0), isPastEnd ? "\n" + plan.statement : plan.statement + "\n");
  });
}

function pickStdlibPath(entries: readonly RuleSetImportEntry[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    const qp = vscode.window.createQuickPick();
    const toItems = (query: string) =>
      searchStdlib(entries, query, 30).map((e) => ({ label: e.label, description: e.path, detail: e.description }));
    qp.items = toItems("");
    qp.placeholder = "Search modules to import";
    qp.onDidChangeValue((value) => {
      qp.items = toItems(value);
    });
    qp.onDidAccept(() => {
      const item = qp.selectedItems[0];
      qp.hide();
      resolve(item?.description);
    });
    qp.onDidHide(() => qp.dispose());
    qp.show();
  });
}
