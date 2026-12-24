import {
  SymbolKind,
  TextDocumentSyncKind,
  TextDocuments,
  type Connection,
  type DocumentSymbol,
  type TextDocumentPositionParams,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { localsInScope } from "./locals";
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

  documents.listen(connection);
  connection.listen();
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
