import * as vscode from "vscode";
import { LanguageClient, TransportKind } from "vscode-languageclient/node";

let client: LanguageClient | undefined;

export function startKotlinLanguageClient(context: vscode.ExtensionContext): void {
  client = new LanguageClient(
    "codepad.kotlin",
    "Codepad Kotlin",
    { module: context.asAbsolutePath("dist/kotlinServer.js"), transport: TransportKind.ipc },
    { documentSelector: [{ language: "kotlin" }] },
  );
  client.start().catch((error: unknown) => {
    // The rest of Codepad works without it, so don't fail activation.
    void vscode.window.showErrorMessage(`Codepad: Kotlin language server failed to start: ${String(error)}`);
  });
}

export async function stopKotlinLanguageClient(): Promise<void> {
  // stop() rejects if the client never started, which was already reported.
  if (client?.isRunning()) {
    await client.stop();
  }
}
