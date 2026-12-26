import {
  CodeActionKind,
  CompletionItemKind,
  DiagnosticSeverity,
  InsertTextFormat,
  MarkupKind,
  SymbolKind,
  TextDocumentSyncKind,
  TextDocuments,
  TextEdit,
  type CodeAction,
  type CompletionItem,
  type CompletionList,
  type Connection,
  type Diagnostic,
  type Hover,
  type MarkupContent,
  type SignatureHelp,
  type DocumentSymbol,
  type Location,
  type TextDocumentPositionParams,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { completionsAt, namesIn, type CodeBlock, type Completion, type CompletionKind } from "./completion";
import { FileModel } from "./fileModel";
import { callHintsAt, documentationOf, hoverAt, withArgument } from "./hover";
import type { TextInsertion } from "./imports";
import { localsInScope } from "./locals";
import { definitionsAt, findSymbols, missingImportsAt, referencesAt, type Location as FoundLocation } from "./navigation";
import { parseKotlin } from "./parser";
import type { KotlinSymbol } from "./symbols";
import { Workspace, isInProject, isScript } from "./workspace";
import { parseDeclarations, type Declaration, type DeclarationKind } from "./declarations";

const SYMBOL_KINDS: Record<DeclarationKind, SymbolKind> = {
  class: SymbolKind.Class,
  interface: SymbolKind.Interface,
  object: SymbolKind.Object,
  enum: SymbolKind.Enum,
  enumEntry: SymbolKind.EnumMember,
  function: SymbolKind.Function,
  constructor: SymbolKind.Constructor,
  property: SymbolKind.Property,
  // LSP has no type alias kind.
  typealias: SymbolKind.Class,
};

const COMPLETION_KINDS: Record<CompletionKind, CompletionItemKind> = {
  variable: CompletionItemKind.Variable,
  parameter: CompletionItemKind.Variable,
  function: CompletionItemKind.Function,
  class: CompletionItemKind.Class,
  property: CompletionItemKind.Property,
  interface: CompletionItemKind.Interface,
  object: CompletionItemKind.Module,
  enum: CompletionItemKind.Enum,
  enumEntry: CompletionItemKind.EnumMember,
  typealias: CompletionItemKind.Class,
  typeParameter: CompletionItemKind.TypeParameter,
  package: CompletionItemKind.Module,
  keyword: CompletionItemKind.Keyword,
  block: CompletionItemKind.Snippet,
  word: CompletionItemKind.Text,
};

const WORKSPACE_SYMBOL_KINDS: Partial<Record<KotlinSymbol["kind"], SymbolKind>> = {
  class: SymbolKind.Class,
  interface: SymbolKind.Interface,
  object: SymbolKind.Object,
  enum: SymbolKind.Enum,
  enumEntry: SymbolKind.EnumMember,
  function: SymbolKind.Function,
  property: SymbolKind.Property,
  typealias: SymbolKind.Class,
};
const MAX_WORKSPACE_SYMBOLS = 300;

/** What a client may send as `initializationOptions`. */
export interface ServerOptions {
  /** Offered by completion alongside keywords. */
  readonly blocks?: readonly CodeBlock[];
  /** Folder of the standard library's signatures, which come with this package in `stdlib`. */
  readonly library?: string;
}

/**
 * Codepad's own request: TextDocumentPositionParams in, Local[] out. LSP's
 * nearest equivalent is completion, which would mix in keywords and
 * snippets and give no way to ask for just the names in scope.
 */
export const LOCALS_REQUEST = "codepad/localsInScope";

/** Long enough that errors don't flicker between the keystrokes of a word. */
const DIAGNOSTICS_DELAY_MS = 300;

/** Registers the language server's handlers and starts listening. */
export function startServer(connection: Connection): void {
  const documents = new TextDocuments(TextDocument);

  const workspace = new Workspace(documents);
  let blocks: readonly CodeBlock[] = [];
  let watchesFolders = false;

  connection.onInitialize(({ initializationOptions, workspaceFolders, capabilities }) => {
    const options = (initializationOptions as ServerOptions | undefined) ?? {};
    blocks = options.blocks ?? [];
    watchesFolders = capabilities.workspace?.workspaceFolders ?? false;
    if (options.library) {
      workspace.addLibrary(options.library);
    }
    workspace.addFolders((workspaceFolders ?? []).map((f) => f.uri));
    return {
      capabilities: {
        completionProvider: { triggerCharacters: ["."] },
        textDocumentSync: TextDocumentSyncKind.Incremental,
        documentSymbolProvider: true,
        definitionProvider: true,
        hoverProvider: true,
        signatureHelpProvider: { triggerCharacters: ["(", ","] },
        referencesProvider: true,
        workspaceSymbolProvider: true,
        codeActionProvider: { codeActionKinds: [CodeActionKind.QuickFix] },
        workspace: { workspaceFolders: { supported: true, changeNotifications: true } },
      },
      serverInfo: { name: "codepad-kotlin-language-server" },
    };
  });

  connection.onInitialized(() => {
    if (watchesFolders) {
      connection.workspace.onDidChangeWorkspaceFolders(({ added, removed }) => {
        workspace.removeFolders(removed.map((f) => f.uri));
        workspace.addFolders(added.map((f) => f.uri));
      });
    }
  });

  connection.onDidChangeWatchedFiles(({ changes }) => changes.forEach(({ uri }) => workspace.fileChanged(uri)));

  /** Everything known about an open document, with the rest of the project read and up to date. */
  const modelOf = async (uri: string): Promise<{ model: FileModel; document: TextDocument } | undefined> => {
    await workspace.ready;
    const document = documents.get(uri);
    if (!document) {
      return undefined;
    }
    workspace.update();
    return { document, model: new FileModel(workspace.project, uri, document.getText(), { isScript: isScript(uri) }) };
  };

  const toLocations = async (found: readonly FoundLocation[]): Promise<Location[]> => {
    const files = new Map<string, TextDocument | undefined>();
    for (const uri of new Set(found.map((f) => f.uri))) {
      files.set(uri, await workspace.open(uri));
    }
    return found.flatMap(({ uri, start, end }) => {
      const file = files.get(uri);
      return file ? [{ uri, range: { start: file.positionAt(start), end: file.positionAt(end) } }] : [];
    });
  };

  connection.onCompletion(({ textDocument: { uri }, position }): CompletionList => {
    const document = documents.get(uri);
    if (!document) {
      return { isIncomplete: false, items: [] };
    }
    // Doesn't wait for a big project to be read: some suggestions now beat all of them later.
    workspace.update(uri);
    const source = document.getText();
    const offset = document.offsetAt(position);
    const completions = completionsAt(source, offset, {
      isScript: isScript(uri),
      blocks,
      words: documents.all().flatMap((other) => (other === document ? [] : [...namesIn(other.getText())])),
      project: workspace.project,
      uri,
    });
    return {
      // Names to import are only offered once their first letter is known.
      isIncomplete: !/[\p{L}\p{Nd}_]/u.test(source.charAt(offset - 1)),
      items: completions.map((c, i) => toCompletionItem(document, c, i)),
    };
  });

  connection.onDefinition(async ({ textDocument, position }) => {
    const found = await modelOf(textDocument.uri);
    return found ? toLocations(definitionsAt(found.model, found.document.offsetAt(position))) : [];
  });

  const documentation = async (symbol: KotlinSymbol): Promise<string | undefined> => {
    const file = await workspace.open(symbol.file.uri);
    return file && documentationOf(file.getText(), symbol);
  };

  connection.onHover(async ({ textDocument, position }): Promise<Hover | undefined> => {
    const found = await modelOf(textDocument.uri);
    const hover = found && hoverAt(found.model, found.document.offsetAt(position));
    if (!hover) {
      return undefined;
    }
    const { symbol, code, start, end } = hover;
    const text = await documentation(symbol);
    return {
      contents: markdown(`\`\`\`kotlin\n${code}\n\`\`\`${text ? `\n\n${text}` : ""}`),
      range: { start: found.document.positionAt(start), end: found.document.positionAt(end) },
    };
  });

  connection.onSignatureHelp(async ({ textDocument, position }): Promise<SignatureHelp | undefined> => {
    const document = documents.get(textDocument.uri);
    if (!document) {
      return undefined;
    }
    workspace.update(document.uri);
    const offset = document.offsetAt(position);
    const model = new FileModel(workspace.project, document.uri, withArgument(document.getText(), offset), { isScript: isScript(document.uri) });
    const found = callHintsAt(model, offset);
    if (!found) {
      return undefined;
    }
    const signatures = await Promise.all(
      found.hints.map(async ({ label, parameters, parameter, symbol }) => {
        const text = symbol && (symbol.file.uri === document.uri ? documentationOf(model.source, symbol) : await documentation(symbol));
        // With no such parameter, a number too high is how to say that none is current.
        const activeParameter = parameter ?? parameters.length;
        return { label, parameters: parameters.map(([from, to]) => ({ label: [from, to] as [number, number] })), activeParameter, documentation: text ? markdown(text) : undefined };
      }),
    );
    return { signatures, activeSignature: found.active, activeParameter: signatures[found.active].activeParameter };
  });

  connection.onReferences(async ({ textDocument, position, context }) => {
    const found = await modelOf(textDocument.uri);
    if (!found) {
      return [];
    }
    const sources: [string, string][] = [];
    for (const { uri, isLibrary } of [...workspace.project.all]) {
      const file = isLibrary ? undefined : await workspace.open(uri);
      if (file) {
        sources.push([uri, file.getText()]);
      }
    }
    return toLocations(referencesAt(found.model, found.document.offsetAt(position), context.includeDeclaration, sources));
  });

  connection.onWorkspaceSymbol(async ({ query }) => {
    await workspace.ready;
    workspace.update();
    const found = findSymbols(workspace.project, query, MAX_WORKSPACE_SYMBOLS);
    const locations = await Promise.all(found.map((s) => toLocations([{ uri: s.file.uri, start: s.nameStart, end: s.nameEnd }])));
    return found.flatMap((symbol, i) =>
      locations[i].map((location) => ({
        name: symbol.name,
        kind: WORKSPACE_SYMBOL_KINDS[symbol.kind] ?? SymbolKind.Variable,
        containerName: symbol.parent?.name ?? symbol.file.packageName,
        location,
      })),
    );
  });

  connection.onCodeAction(async ({ textDocument, range }): Promise<CodeAction[]> => {
    const found = await modelOf(textDocument.uri);
    if (!found) {
      return [];
    }
    const { model, document } = found;
    return missingImportsAt(model, document.offsetAt(range.start)).map(({ path, edit }) => ({
      title: `Import ${path}`,
      kind: CodeActionKind.QuickFix,
      edit: { changes: { [document.uri]: [toTextEdit(document, edit)] } },
    }));
  });

  connection.onDocumentSymbol(({ textDocument }) => {
    const document = documents.get(textDocument.uri);
    return document ? parseDeclarations(document.getText()).map((d) => toDocumentSymbol(document, d, false)) : [];
  });

  connection.onRequest(LOCALS_REQUEST, ({ textDocument, position }: TextDocumentPositionParams) => {
    const document = documents.get(textDocument.uri);
    return document ? localsInScope(document.getText(), document.offsetAt(position)) : [];
  });

  const pending = new Map<string, NodeJS.Timeout>();
  documents.onDidChangeContent(({ document: { uri } }) => {
    if (!isInProject(uri)) {
      return;
    }
    workspace.documentChanged(uri);
    clearTimeout(pending.get(uri));
    pending.set(
      uri,
      setTimeout(() => {
        pending.delete(uri);
        const document = documents.get(uri);
        if (document) {
          void connection.sendDiagnostics({ uri, version: document.version, diagnostics: syntaxErrors(document) });
        }
      }, DIAGNOSTICS_DELAY_MS),
    );
  });
  documents.onDidClose(({ document: { uri } }) => {
    clearTimeout(pending.get(uri));
    pending.delete(uri);
    // By the next tick it's no longer among the open documents.
    setImmediate(() => workspace.documentClosed(uri));
    void connection.sendDiagnostics({ uri, diagnostics: [] });
  });

  documents.listen(connection);
  connection.listen();
}

const markdown = (value: string): MarkupContent => ({ kind: MarkupKind.Markdown, value });

function toTextEdit(document: TextDocument, { offset, text }: TextInsertion): TextEdit {
  return TextEdit.insert(document.positionAt(offset), text);
}

function toCompletionItem(document: TextDocument, completion: Completion, index: number): CompletionItem {
  const { label, kind, detail, insertText, isSnippet, importedFrom, edits } = completion;
  return {
    label,
    labelDetails: { detail, description: importedFrom },
    detail: detail && label + detail,
    kind: COMPLETION_KINDS[kind],
    insertText,
    insertTextFormat: isSnippet ? InsertTextFormat.Snippet : InsertTextFormat.PlainText,
    additionalTextEdits: edits?.map((e) => toTextEdit(document, e)),
    // Editors sort by name unless told otherwise.
    sortText: String(index).padStart(5, "0"),
  };
}

function syntaxErrors(document: TextDocument): Diagnostic[] {
  return parseKotlin(document.getText(), { isScript: isScript(document.uri) }).errors.map(({ message, start, end }) => ({
    message,
    range: { start: document.positionAt(start), end: document.positionAt(end) },
    severity: DiagnosticSeverity.Error,
    source: "Kotlin",
  }));
}

function toDocumentSymbol(document: TextDocument, declaration: Declaration, isMember: boolean): DocumentSymbol {
  const isMethod = isMember && declaration.kind === "function";
  return {
    name: declaration.name,
    detail: declaration.detail,
    kind: isMethod ? SymbolKind.Method : SYMBOL_KINDS[declaration.kind],
    range: { start: document.positionAt(declaration.start), end: document.positionAt(declaration.end) },
    selectionRange: { start: document.positionAt(declaration.nameStart), end: document.positionAt(declaration.nameEnd) },
    children: declaration.children.map((child) => toDocumentSymbol(document, child, true)),
  };
}
