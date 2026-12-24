import * as vscode from "vscode";
import { registerKeyboardPanel, openKeyboardPanel } from "./keyboardPanel";
import { newSymbolCommand } from "./symbolMakerCommand";
import { insertSymbolReferenceCommand } from "./symbolReferenceCommand";
import { startKotlinLanguageClient, stopKotlinLanguageClient } from "./kotlinLanguageClient";
import { insertModuleImportCommand } from "./moduleReferenceCommand";
import {
  blankFileCommand,
  newWorkspaceWithGitAndWizardCommand,
  newWorkspaceWithGitCommand,
  newWorkspaceWizardCommand,
  openWorkspaceCommand,
  openWorkspaceWithWizardCommand,
} from "./newWorkspaceWizardCommand";

export function activate(context: vscode.ExtensionContext): void {
  registerKeyboardPanel(context);
  startKotlinLanguageClient(context);

  context.subscriptions.push(
    vscode.commands.registerCommand("codepad.openKeyboard", () => openKeyboardPanel(context)),
    vscode.commands.registerCommand("codepad.newSymbol", () => void newSymbolCommand()),
    vscode.commands.registerCommand("codepad.insertModuleImport", () => void insertModuleImportCommand()),
    vscode.commands.registerCommand("codepad.insertSymbolReference", () => void insertSymbolReferenceCommand()),
    vscode.commands.registerCommand("codepad.blankFile", () => void blankFileCommand()),
    vscode.commands.registerCommand("codepad.newWorkspaceWizard", () => void newWorkspaceWizardCommand()),
    vscode.commands.registerCommand("codepad.newWorkspaceWithGitAndWizard", () => void newWorkspaceWithGitAndWizardCommand()),
    vscode.commands.registerCommand("codepad.newWorkspaceWithGit", () => void newWorkspaceWithGitCommand()),
    vscode.commands.registerCommand("codepad.openWorkspace", () => void openWorkspaceCommand()),
    vscode.commands.registerCommand("codepad.openWorkspaceWithWizard", () => void openWorkspaceWithWizardCommand()),
  );
}

export function deactivate(): Promise<void> {
  return stopKotlinLanguageClient();
}
