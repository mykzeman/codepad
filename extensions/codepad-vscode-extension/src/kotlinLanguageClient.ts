import * as vscode from "vscode";
import type { Local, ServerOptions } from "@codepad/kotlin-language-server";
import { LanguageClient, TransportKind } from "vscode-languageclient/node";
import { ruleSetForLanguage } from "./ruleSets";

let client: LanguageClient | undefined;

export function startKotlinLanguageClient(context: vscode.ExtensionContext): void {
  const initializationOptions: ServerOptions = {
    blocks: ruleSetForLanguage("kotlin")?.blocks,
    library: context.asAbsolutePath("dist/kotlin-stdlib"),
  };
  const files = vscode.workspace.createFileSystemWatcher("**/*.{kt,kts}");
  // A folder that's added or removed whole may be the only thing reported.
  const folders = vscode.workspace.createFileSystemWatcher("**/*", false, true);
  context.subscriptions.push(files, folders);
  client = new LanguageClient(
    "codepad.kotlin",
    "Codepad Kotlin",
    { module: context.asAbsolutePath("dist/kotlinServer.js"), transport: TransportKind.ipc },
    {
      documentSelector: [{ language: "kotlin" }],
      initializationOptions,
      synchronize: { fileEvents: [files, folders] },
    },
  );
  client.start().catch((error: unknown) => {
    // The rest of Codepad works without it, so don't fail activation.
    void vscode.window.showErrorMessage(`Codepad: Kotlin language server failed to start: ${String(error)}`);
  });
}

/** Variables, parameters and so on visible at a position, nearest first. Undefined if there's no server to ask. */
export async function kotlinLocalsInScope(
  document: vscode.TextDocument,
  position: vscode.Position,
): Promise<Local[] | undefined> {
  if (!client || document.languageId !== "kotlin") {
    return undefined;
  }
  try {
    return await client.sendRequest<Local[]>("codepad/localsInScope", {
      textDocument: client.code2ProtocolConverter.asTextDocumentIdentifier(document),
      position: client.code2ProtocolConverter.asPosition(position),
    });
  } catch (error) {
    console.error("Codepad: reading locals failed", error);
    return undefined;
  }
}

export async function stopKotlinLanguageClient(): Promise<void> {
  // stop() rejects if the client never started, which was already reported.
  if (client?.isRunning()) {
    await client.stop();
  }
}
