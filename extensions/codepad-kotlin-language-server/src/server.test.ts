import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as path from "node:path";
import {
  StreamMessageReader,
  StreamMessageWriter,
  SymbolKind,
  createProtocolConnection,
  type DocumentSymbol,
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

    await client.sendRequest("shutdown");
    await client.sendNotification("exit");
    assert.equal(await exited, 0);
  } finally {
    client.dispose();
    child.kill();
  }
});
