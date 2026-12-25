import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as path from "node:path";
import {
  CompletionItemKind,
  InsertTextFormat,
  StreamMessageReader,
  StreamMessageWriter,
  SymbolKind,
  createProtocolConnection,
  type CompletionItem,
  type DocumentSymbol,
  type PublishDiagnosticsParams,
} from "vscode-languageserver/node";

test("serves document symbols over stdio and follows edits", { timeout: 20_000 }, async () => {
  const child = spawn(process.execPath, [path.join(__dirname, "main.js"), "--stdio"], { stdio: ["pipe", "pipe", "inherit"] });
  const exited = new Promise((resolve) => child.on("exit", resolve));
  const client = createProtocolConnection(new StreamMessageReader(child.stdout), new StreamMessageWriter(child.stdin));
  client.listen();
  try {
    const { capabilities } = await client.sendRequest<{ capabilities: { documentSymbolProvider?: boolean } }>("initialize", {
      processId: process.pid,
      rootUri: null,
      capabilities: {},
      initializationOptions: { blocks: [{ id: "when", label: "when", template: "when ($1) {}" }] },
    });
    assert.equal(capabilities.documentSymbolProvider, true);
    await client.sendNotification("initialized", {});

    const uri = "file:///Main.kt";
    const symbols = () => client.sendRequest<DocumentSymbol[]>("textDocument/documentSymbol", { textDocument: { uri } });
    await client.sendNotification("textDocument/didOpen", {
      textDocument: { uri, languageId: "kotlin", version: 1, text: "class A {\n  fun b() {}\n}\n" },
    });

    const [a] = await symbols();
    assert.equal(a.name, "A");
    assert.equal(a.kind, SymbolKind.Class);
    assert.deepEqual(a.range, { start: { line: 0, character: 0 }, end: { line: 2, character: 1 } });
    assert.equal(a.children?.[0].kind, SymbolKind.Method);
    assert.deepEqual(a.children?.[0].selectionRange, { start: { line: 1, character: 6 }, end: { line: 1, character: 7 } });

    await client.sendNotification("textDocument/didChange", {
      textDocument: { uri, version: 2 },
      contentChanges: [{ range: { start: { line: 3, character: 0 }, end: { line: 3, character: 0 } }, text: "val c = 1" }],
    });
    assert.deepEqual((await symbols()).map((s) => s.name), ["A", "c"]);

    const position = { line: 1, character: 12 };
    await client.sendNotification("textDocument/didChange", {
      textDocument: { uri, version: 3 },
      contentChanges: [{ text: "class A {\n  fun b(d: Int) {}\n}\n" }],
    });
    assert.deepEqual(await client.sendRequest("codepad/localsInScope", { textDocument: { uri }, position }), []);
    assert.deepEqual(
      await client.sendRequest("codepad/localsInScope", { textDocument: { uri }, position: { line: 1, character: 17 } }),
      [{ name: "d", kind: "parameter", detail: ": Int" }],
    );

    const items = await client.sendRequest<CompletionItem[]>("textDocument/completion", {
      textDocument: { uri },
      position: { line: 1, character: 17 },
    });
    assert.deepEqual(items[0], {
      label: "d",
      labelDetails: { detail: ": Int" },
      detail: "d: Int",
      kind: CompletionItemKind.Variable,
      insertTextFormat: InsertTextFormat.PlainText,
      sortText: "00000",
    });
    const when = items.find((i) => i.label === "when");
    assert.equal(when?.insertText, "when ($1) {}");
    assert.equal(when?.insertTextFormat, InsertTextFormat.Snippet);

    const nextDiagnostics = () =>
      new Promise<PublishDiagnosticsParams>((resolve) => client.onNotification("textDocument/publishDiagnostics", resolve));
    let published = nextDiagnostics();
    await client.sendNotification("textDocument/didChange", {
      textDocument: { uri, version: 4 },
      contentChanges: [{ text: "val a =\nval b = 1\n" }],
    });
    const { version, diagnostics } = await published;
    assert.equal(version, 4);
    assert.deepEqual(diagnostics.map((d) => [d.message, d.range.start]), [["Expected a value after '='", { line: 0, character: 6 }]]);
    published = nextDiagnostics();
    await client.sendNotification("textDocument/didClose", { textDocument: { uri } });
    assert.deepEqual((await published).diagnostics, []);

    await client.sendRequest("shutdown");
    await client.sendNotification("exit");
    assert.equal(await exited, 0);
  } finally {
    client.dispose();
    child.kill();
  }
});
