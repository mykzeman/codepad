import {
  DiagnosticSeverity,
  SymbolKind,
  TextDocumentSyncKind,
  TextDocuments,
  type Connection,
  type Diagnostic,
  type DocumentSymbol,
  type TextDocumentPositionParams,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { localsInScope } from "./locals";
import { parseKotlin } from "./parser";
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

  connection.onInitialize(() => ({
    capabilities: {
      textDocumentSync: TextDocumentSyncKind.Incremental,
      documentSymbolProvider: true,
    },
    serverInfo: { name: "codepad-kotlin-language-server" },
  }));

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
    // Not the old versions of files that a Git diff opens.
    if (!/^(file|untitled):/.test(uri)) {
      return;
    }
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
    void connection.sendDiagnostics({ uri, diagnostics: [] });
  });

  documents.listen(connection);
  connection.listen();
}

function syntaxErrors(document: TextDocument): Diagnostic[] {
  return parseKotlin(document.getText(), { isScript: document.uri.endsWith(".kts") }).errors.map(({ message, start, end }) => ({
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
