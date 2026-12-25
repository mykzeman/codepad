import {
  CompletionItemKind,
  DiagnosticSeverity,
  InsertTextFormat,
  SymbolKind,
  TextDocumentSyncKind,
  TextDocuments,
  type CompletionItem,
  type Connection,
  type Diagnostic,
  type DocumentSymbol,
  type TextDocumentPositionParams,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { completionsAt, namesIn, type CodeBlock, type Completion, type CompletionKind } from "./completion";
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
  keyword: CompletionItemKind.Keyword,
  block: CompletionItemKind.Snippet,
  word: CompletionItemKind.Text,
};

/** What a client may send as `initializationOptions`. */
export interface ServerOptions {
  /** Offered by completion alongside keywords. */
  readonly blocks?: readonly CodeBlock[];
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

  let blocks: readonly CodeBlock[] = [];

  connection.onInitialize(({ initializationOptions }) => {
    blocks = (initializationOptions as ServerOptions | undefined)?.blocks ?? [];
    return {
      capabilities: {
        completionProvider: { triggerCharacters: ["."] },
        textDocumentSync: TextDocumentSyncKind.Incremental,
        documentSymbolProvider: true,
      },
      serverInfo: { name: "codepad-kotlin-language-server" },
    };
  });

  connection.onCompletion(({ textDocument, position }) => {
    const document = documents.get(textDocument.uri);
    if (!document) {
      return [];
    }
    const words = documents.all().flatMap((other) => (other === document ? [] : [...namesIn(other.getText())]));
    return completionsAt(document.getText(), document.offsetAt(position), { isScript: isScript(document), blocks, words }).map(
      toCompletionItem,
    );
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

const isScript = (document: TextDocument) => document.uri.endsWith(".kts");

function toCompletionItem({ label, kind, detail, insertText, isSnippet }: Completion, index: number): CompletionItem {
  return {
    label,
    labelDetails: { detail },
    detail: detail && label + detail,
    kind: COMPLETION_KINDS[kind],
    insertText,
    insertTextFormat: isSnippet ? InsertTextFormat.Snippet : InsertTextFormat.PlainText,
    // Editors sort by name unless told otherwise.
    sortText: String(index).padStart(5, "0"),
  };
}

function syntaxErrors(document: TextDocument): Diagnostic[] {
  return parseKotlin(document.getText(), { isScript: isScript(document) }).errors.map(({ message, start, end }) => ({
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
