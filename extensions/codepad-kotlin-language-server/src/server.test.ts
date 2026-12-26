import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { URI } from "vscode-uri";
import {
  type Hover,
  type MarkupContent,
  type SignatureHelp,
  CompletionItemKind,
  InsertTextFormat,
  StreamMessageReader,
  StreamMessageWriter,
  SymbolKind,
  createProtocolConnection,
  type CompletionList,
  FileChangeType,
  type CodeAction,
  type DocumentSymbol,
  type Location,
  type ProtocolConnection,
  type SymbolInformation,
  type PublishDiagnosticsParams,
} from "vscode-languageserver/node";

test("reads a project from disk and follows changes to it", { timeout: 30_000 }, async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "codepad kotlin "));
  const uriOf = (name: string) => URI.file(path.join(folder, name)).toString();
  const text = (name: string, source: string) => writeFile(path.join(folder, name), source);
  await mkdir(path.join(folder, "build"));
  await mkdir(path.join(folder, "src/build"), { recursive: true });
  await text("build/Generated.kt", "class Generated");
  await text("src/build/Tool.kt", "package tools\n\nclass Tool");
  await text("Shop.kt", "package shop\n\nclass Customer(val name: String)\n");
  await withServer(
    { workspaceFolders: [{ uri: URI.file(folder).toString(), name: "shop" }], initializationOptions: { library: path.join(__dirname, "../stdlib") } },
    async (client) => {
      const uri = uriOf("Main.kt");
      const source = "package shop\n\nfun main() {\n    val c: Customer = Customer(\"Ann\")\n    println(c.name)\n    val t: Tool\n    sqrt(2.0)\n}\n";
      await client.sendNotification("textDocument/didOpen", { textDocument: { uri, languageId: "kotlin", version: 1, text: source } });
      const at = (word: string) => {
        const before = source.slice(0, source.indexOf(word) + 1).split("\n");
        return { textDocument: { uri }, position: { line: before.length - 1, character: before[before.length - 1].length } };
      };
      const start = (line: number, character: number) => ({ line, character });

      const definition = await client.sendRequest<Location[]>("textDocument/definition", at("name)"));
      assert.deepEqual(definition.map((l) => [l.uri, l.range.start]), [[uriOf("Shop.kt"), start(2, 19)]]);
      const [println] = await client.sendRequest<Location[]>("textDocument/definition", at("println"));
      assert.match(println.uri, /stdlib\/kotlin\.io\.kt$/);

      const references = await client.sendRequest<Location[]>("textDocument/references", { ...at("Customer"), context: { includeDeclaration: true } });
      assert.deepEqual(references.map((l) => [l.uri, l.range.start]), [
        [uriOf("Shop.kt"), start(2, 6)],
        [uri, start(3, 11)],
        [uri, start(3, 22)],
      ]);

      const actions = async (word: string) => {
        const { position } = at(word);
        return client.sendRequest<CodeAction[]>("textDocument/codeAction", { textDocument: { uri }, range: { start: position, end: position }, context: { diagnostics: [] } });
      };
      const [importTool, ...others] = await actions("Tool");
      assert.equal(others.length, 0);
      assert.equal(importTool.title, "Import tools.Tool");
      assert.deepEqual(importTool.edit?.changes?.[uri], [{ range: { start: start(0, 12), end: start(0, 12) }, newText: "\n\nimport tools.Tool" }]);
      assert.ok((await actions("sqrt")).some((a) => a.title === "Import kotlin.math.sqrt"));

      const hover = async (word: string) => ((await client.sendRequest<Hover | null>("textDocument/hover", at(word)))?.contents as MarkupContent | undefined)?.value;
      assert.equal(await hover("c.name"), "```kotlin\nval c: Customer\n```");
      assert.match((await hover("println"))!, /^```kotlin\nfun println\(message: .*\)\n```\n\nPrints the given/);
      assert.equal(await hover("="), undefined);
      const help = await client.sendRequest<SignatureHelp>("textDocument/signatureHelp", at("\"Ann"));
      assert.deepEqual([help.signatures[help.activeSignature!].label, help.activeParameter], ["Customer(name: String)", 0]);

      const published = new Map<string, PublishDiagnosticsParams>();
      let onPublished = () => {};
      client.onNotification("textDocument/publishDiagnostics", (params: PublishDiagnosticsParams) => {
        published.set(params.uri, params);
        onPublished();
      });
      const untilReported = async (messages: string[]) => {
        while (JSON.stringify(published.get(broken)?.diagnostics.map((d) => d.message)) !== JSON.stringify(messages)) {
          await new Promise<void>((resolve) => (onPublished = resolve));
        }
      };
      const broken = uriOf("Broken.kt");
      const brokenSource = "package shop\n\nfun f(c: Customer) = println(c.nmae)\n";
      await client.sendNotification("textDocument/didOpen", { textDocument: { uri: broken, languageId: "kotlin", version: 1, text: brokenSource } });
      await untilReported(["Nothing called 'nmae' can be found here. Did you mean 'name'?"]);
      const [{ range }] = published.get(broken)!.diagnostics;
      const [fix] = await client.sendRequest<CodeAction[]>("textDocument/codeAction", { textDocument: { uri: broken }, range, context: { diagnostics: [] } });
      assert.equal(fix.title, "Change to 'name'");
      assert.deepEqual(fix.edit?.changes?.[broken], [{ range, newText: "name" }]);
      // Changing another file can put it right too.
      await text("Shop.kt", "package shop\n\nclass Customer(val name: String, val nmae: String)\n");
      await client.sendNotification("workspace/didChangeWatchedFiles", { changes: [{ uri: uriOf("Shop.kt"), type: FileChangeType.Changed }] });
      await untilReported([]);
      // Java files aren't read, but what's in them does exist.
      const usesJava = "package shop\n\nfun f(c: Customer, o: OldThing) = println(c.wallet)\n";
      await client.sendNotification("textDocument/didChange", { textDocument: { uri: broken, version: 2 }, contentChanges: [{ text: usesJava }] });
      await untilReported(["Nothing called 'OldThing' can be found here.", "A Customer has nothing called 'wallet'."]);
      await client.sendNotification("workspace/didChangeWatchedFiles", { changes: [{ uri: uriOf("OldThing.java"), type: FileChangeType.Created }] });
      await untilReported(["A Customer has nothing called 'wallet'."]);

      const symbols = async (query: string) => (await client.sendRequest<SymbolInformation[]>("workspace/symbol", { query })).map((s) => s.name);
      assert.deepEqual(await symbols("cust"), ["Customer"]);
      assert.deepEqual(await symbols("generated"), []);

      const changed = async (name: string, type: FileChangeType) => client.sendNotification("workspace/didChangeWatchedFiles", { changes: [{ uri: uriOf(name), type }] });
      await text("Order.kt", "package shop\n\nclass Order");
      await changed("Order.kt", FileChangeType.Created);
      assert.deepEqual(await symbols("order"), ["Order"]);
      await rm(path.join(folder, "Order.kt"));
      await changed("Order.kt", FileChangeType.Deleted);
      assert.deepEqual(await symbols("order"), []);

      // Only the folder is mentioned when it comes or goes as a whole.
      await mkdir(path.join(folder, "more/deep"), { recursive: true });
      await text("more/deep/Extra.kt", "class Extra");
      await changed("more", FileChangeType.Created);
      assert.deepEqual(await symbols("extra"), ["Extra"]);
      await rm(path.join(folder, "more"), { recursive: true });
      await changed("more", FileChangeType.Deleted);
      assert.deepEqual(await symbols("extra"), []);
      await text("build/Generated.kt", "class Generated2");
      await changed("build/Generated.kt", FileChangeType.Changed);
      assert.deepEqual(await symbols("generated"), []);

      // Deleted without a word, as a watcher can miss things.
      await rm(path.join(folder, "Shop.kt"));
      assert.deepEqual(await client.sendRequest("textDocument/definition", at("name)")), []);

      // An unsaved file is part of the project for as long as it's open.
      await client.sendNotification("textDocument/didClose", { textDocument: { uri } });
      assert.deepEqual(await symbols("main"), []);
    },
  ).finally(() => rm(folder, { recursive: true }));
});

/** Runs `use` with a server that is told `parameters` at the start. */
async function withServer(parameters: object, use: (client: ProtocolConnection) => Promise<void>): Promise<void> {
  const child = spawn(process.execPath, [path.join(__dirname, "main.js"), "--stdio"], { stdio: ["pipe", "pipe", "inherit"] });
  const client = createProtocolConnection(new StreamMessageReader(child.stdout), new StreamMessageWriter(child.stdin));
  client.listen();
  try {
    await client.sendRequest("initialize", { processId: process.pid, rootUri: null, capabilities: {}, ...parameters });
    await client.sendNotification("initialized", {});
    await use(client);
  } finally {
    client.dispose();
    child.kill();
  }
}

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

    const { items } = await client.sendRequest<CompletionList>("textDocument/completion", {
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
