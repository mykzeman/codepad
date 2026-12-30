import * as vscode from "vscode";
import { registerKeyboardPanel, openKeyboardPanel } from "./keyboardPanel";
import { registerSymbolMakerPanel, openSymbolMakerPanel } from "./symbolMakerPanel";
import { loadSymbolRegistry } from "./symbolRegistry";
import { collectFileSymbolsCommand, collectSavedSymbols } from "./collectSymbolsCommand";
import { warnAboutDevelopmentBuild } from "./developmentBuild";
import { registerAutoDeclare } from "./autoDeclare";
import { registerLiveBrowser } from "./liveBrowser";
import { registerSymbolsView } from "./symbolsView";
import { insertSymbolReferenceCommand } from "./symbolReferenceCommand";
import { startKotlinLanguageClient, stopKotlinLanguageClient } from "./kotlinLanguageClient";
import { insertModuleImportCommand } from "./moduleReferenceCommand";
import { chooseGameEnginesCommand } from "./gameEnginesCommand";
import { newWorkspaceWithGitAndWizardCommand, newWorkspaceWizardCommand } from "./newWorkspaceWizardCommand";

export function activate(context: vscode.ExtensionContext): void {
  warnAboutDevelopmentBuild(context);
  loadSymbolRegistry(context);
  registerKeyboardPanel(context);
  registerSymbolMakerPanel(context);
  registerSymbolsView(context);
  registerAutoDeclare(context);
  collectSavedSymbols(context);
  registerLiveBrowser(context);
  startKotlinLanguageClient(context);

  context.subscriptions.push(
    vscode.commands.registerCommand("codepad.openKeyboard", () => openKeyboardPanel()),
    vscode.commands.registerCommand("codepad.newSymbol", () => openSymbolMakerPanel(context)),
    vscode.commands.registerCommand("codepad.insertModuleImport", () => void insertModuleImportCommand()),
    vscode.commands.registerCommand("codepad.insertSymbolReference", () => void insertSymbolReferenceCommand()),
    vscode.commands.registerCommand("codepad.collectFileSymbols", () => void collectFileSymbolsCommand()),
    vscode.commands.registerCommand("codepad.chooseGameEngines", () => void chooseGameEnginesCommand()),
    vscode.commands.registerCommand("codepad.newWorkspaceWizard", () => void newWorkspaceWizardCommand()),
    vscode.commands.registerCommand("codepad.newWorkspaceWithGitAndWizard", () => void newWorkspaceWithGitAndWizardCommand()),
    vscode.commands.registerCommand("codepad.showCredits", () =>
      vscode.commands.executeCommand("markdown.showPreview", vscode.Uri.file(context.asAbsolutePath("CREDITS.md"))),
    ),
  );
}

export function deactivate(): Promise<void> {
  return stopKotlinLanguageClient();
}
