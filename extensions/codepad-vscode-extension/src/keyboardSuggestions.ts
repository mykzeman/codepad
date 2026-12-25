import * as vscode from "vscode";
import { pickSuggestions, type SuggestionCandidate } from "@codepad/onscreen-keyboard";

const MAX_SUGGESTIONS = 6;
const REFRESH_DELAY_MS = 100;

/** What the webview shows. `batch` says which list a clicked button came from. */
export interface SuggestionList {
  readonly batch: number;
  readonly suggestions: readonly { readonly label: string; readonly detail: string }[];
}

interface Candidate extends SuggestionCandidate {
  readonly item: vscode.CompletionItem;
}

interface Offer {
  readonly editor: vscode.TextEditor;
  readonly version: number;
  readonly position: vscode.Position;
  readonly candidates: readonly Candidate[];
}

/**
 * Autocomplete for the on-screen keyboard. VS Code only opens its own popup
 * for real keystrokes, never for text an extension inserts, so the keyboard
 * asks for the same completions itself and shows them as buttons.
 */
export class KeyboardSuggestions implements vscode.Disposable {
  private readonly subscriptions: vscode.Disposable[];
  private timer: NodeJS.Timeout | undefined;
  private batch = 0;
  private offer: Offer | undefined;

  constructor(
    private readonly targetEditor: () => vscode.TextEditor | undefined,
    private readonly show: (list: SuggestionList) => void,
  ) {
    this.subscriptions = [
      vscode.window.onDidChangeActiveTextEditor(() => this.refreshSoon()),
      vscode.window.onDidChangeTextEditorSelection(({ textEditor }) => {
        if (textEditor === this.targetEditor()) {
          this.refreshSoon();
        }
      }),
      vscode.workspace.onDidChangeTextDocument(({ document }) => {
        if (document === this.targetEditor()?.document) {
          this.refreshSoon();
        }
      }),
      vscode.workspace.onDidCloseTextDocument(() => this.refreshSoon()),
    ];
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.batch++; // Drops a request still under way.
    vscode.Disposable.from(...this.subscriptions).dispose();
  }

  refreshSoon(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.refresh(), REFRESH_DELAY_MS);
  }

  private async refresh(): Promise<void> {
    const batch = ++this.batch;
    const offer = await this.findOffer();
    if (batch !== this.batch) {
      return; // The cursor has moved on since.
    }
    this.offer = offer;
    this.show({
      batch,
      suggestions: (offer?.candidates ?? []).map(({ label, item }) => ({ label, detail: item.detail ?? "" })),
    });
  }

  private async findOffer(): Promise<Offer | undefined> {
    const editor = this.targetEditor();
    if (!editor || editor.document.isClosed || editor.selections.length !== 1 || !editor.selection.isEmpty) {
      return undefined;
    }
    const { document } = editor;
    const { version } = document;
    const position = editor.selection.active;
    const before = document.lineAt(position).text.slice(0, position.character);
    const afterDot = before.endsWith(".");
    if (!afterDot && !/[\p{L}\p{N}_$]$/u.test(before)) {
      return undefined; // Between words, as with the popup.
    }
    try {
      const list = await vscode.commands.executeCommand<vscode.CompletionList | undefined>(
        "vscode.executeCompletionItemProvider",
        document.uri,
        position,
        afterDot ? "." : undefined,
      );
      const candidates = (list?.items ?? []).map((item) => toCandidate(item, document, position));
      return { editor, version, position, candidates: pickSuggestions(candidates, MAX_SUGGESTIONS) };
    } catch (error) {
      // Typing must keep working without suggestions.
      console.error("Codepad: reading suggestions failed", error);
      return undefined;
    }
  }

  async accept(batch: number, index: number): Promise<void> {
    const { offer } = this;
    const candidate = offer?.candidates[index];
    if (!offer || !candidate || batch !== this.batch || !isCurrent(offer)) {
      this.refreshSoon(); // The text changed under the button, so its range no longer fits.
      return;
    }
    this.offer = undefined; // A second click must not insert it twice.

    const { editor } = offer;
    const { item, typed } = candidate;
    // Usually an import. Done first, as the cursor keeps its place through
    // it and the text to replace is found from the cursor.
    if (item.additionalTextEdits?.length) {
      await editor.edit(
        (editBuilder) => item.additionalTextEdits!.forEach(({ range, newText }) => editBuilder.replace(range, newText)),
        { undoStopBefore: true, undoStopAfter: false },
      );
    }
    const cursor = editor.selection.active;
    const text = item.insertText ?? candidate.label;
    await editor.insertSnippet(
      typeof text === "string" ? new vscode.SnippetString().appendText(text) : text,
      new vscode.Range(cursor.translate(0, -typed.length), cursor),
      { undoStopBefore: !item.additionalTextEdits?.length, undoStopAfter: true },
    );
    if (item.command) {
      await vscode.commands.executeCommand(item.command.command, ...(item.command.arguments ?? []));
    }
  }
}

function isCurrent({ editor, version, position }: Offer): boolean {
  return (
    !editor.document.isClosed &&
    editor.document.version === version &&
    editor.selections.length === 1 &&
    editor.selection.isEmpty &&
    editor.selection.active.isEqual(position)
  );
}

function toCandidate(item: vscode.CompletionItem, document: vscode.TextDocument, position: vscode.Position): Candidate {
  const label = typeof item.label === "string" ? item.label : item.label.label;
  const range = item.range instanceof vscode.Range ? item.range : item.range?.inserting;
  const start = range?.start ?? document.getWordRangeAtPosition(position)?.start ?? position;
  return {
    item,
    label,
    filterText: item.filterText,
    sortText: item.sortText,
    insertText: typeof item.insertText === "string" ? item.insertText : (item.insertText?.value ?? label),
    typed: document.getText(new vscode.Range(start, position)),
    isPlainWord: item.kind === vscode.CompletionItemKind.Text,
  };
}
