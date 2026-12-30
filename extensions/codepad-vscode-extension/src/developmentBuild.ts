import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as vscode from "vscode";

const WARNED_KEY = "codepad.developmentBuildWarned";
const DETAILS =
  "This is a development build of Codepad. It's for testing, so things may be unfinished or broken. Keep a copy of anything important.";

interface Product {
  readonly version?: string;
  /** Set in build/product.json. The build turns it off for a release. */
  readonly codepadDevelopmentBuild?: boolean;
  readonly reportIssueUrl?: string;
}

/**
 * Warns that this isn't a release: once for each version in a notice, and all
 * the time in the status bar.
 */
export function warnAboutDevelopmentBuild(context: vscode.ExtensionContext): void {
  const product = readProduct();
  if (!product?.codepadDevelopmentBuild) {
    return;
  }

  const warn = async () => {
    const report = "Report a Problem";
    const answer = await vscode.window.showWarningMessage(DETAILS, "OK", ...(product.reportIssueUrl ? [report] : []));
    if (answer === report) {
      await vscode.env.openExternal(vscode.Uri.parse(product.reportIssueUrl!));
    }
  };

  const item = vscode.window.createStatusBarItem("codepad.developmentBuild", vscode.StatusBarAlignment.Left, 1000);
  item.name = "Development Build";
  item.text = "$(warning) Development build";
  item.tooltip = DETAILS;
  item.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
  item.command = "codepad.aboutDevelopmentBuild";
  item.show();
  context.subscriptions.push(item, vscode.commands.registerCommand("codepad.aboutDevelopmentBuild", warn));

  const version = product.version ?? vscode.version;
  if (context.globalState.get(WARNED_KEY) !== version) {
    void context.globalState.update(WARNED_KEY, version);
    void warn();
  }
}

function readProduct(): Product | undefined {
  try {
    return JSON.parse(readFileSync(join(vscode.env.appRoot, "product.json"), "utf8")) as Product;
  } catch {
    return undefined; // not in a packaged app
  }
}
