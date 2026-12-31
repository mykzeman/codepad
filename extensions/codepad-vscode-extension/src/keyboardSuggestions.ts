import * as vscode from "vscode";
import {
  isProse,
  learnWord,
  pickSuggestions,
  predictWords,
  wordBefore,
  type LearnedWords,
  type SuggestionCandidate,
} from "@codepad/onscreen-keyboard";
import { ownSymbols } from "./fileSymbols";
import { ruleSetForLanguage } from "./ruleSets";
import { projectSymbols } from "./symbolRegistry";

const MAX_SUGGESTIONS = 6;
const REFRESH_DELAY_MS = 100;
/** Reading more of a file than this on every key would be slow. */
const MAX_TEXT_LENGTH = 200_000;
const LEARNED_KEY = "codepad.learnedWords";
const SAVE_DELAY_MS = 5_000;

/** What the webview shows. `batch` says which list a clicked button came from. */
export interface SuggestionList {
  readonly batch: number;
  readonly suggestions: readonly { readonly label: string; readonly detail: string }[];
}

interface Candidate extends SuggestionCandidate {
  readonly item: vscode.CompletionItem;
}

interface Offer {
  readonly batch: number;
  readonly editor: vscode.TextEditor;
  readonly version: number;
  readonly position: vscode.Position;
  readonly candidates: readonly Candidate[];
}

/**
 * Autocomplete for the on-screen keyboard. VS Code only opens its own popup
 * for real keystrokes, never for text an extension inserts, so the keyboard
 * asks for the same completions itself and shows them as buttons. Predicted
 * words fill the places left: keywords, words in comments and what the user
 * typed before, which is remembered on this computer only.
 */
export class KeyboardSuggestions implements vscode.Disposable {
  private readonly subscriptions: vscode.Disposable[];
  private timer: NodeJS.Timeout | undefined;
  private batch = 0;
  private offer: Offer | undefined;
  private acceptedBatch: number | undefined;
  private learned: LearnedWords;
  private saveTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly targetEditor: () => vscode.TextEditor | undefined,
    private readonly show: (list: SuggestionList) => void,
    private readonly storage: vscode.Memento,
  ) {
    this.learned = storage.get<LearnedWords>(LEARNED_KEY) ?? { words: {}, pairs: {} };
    this.subscriptions = [
      vscode.window.onDidChangeActiveTextEditor(() => this.refreshSoon()),
      vscode.window.onDidChangeTextEditorSelection(({ textEditor }) => {
        if (textEditor === this.targetEditor()) {
          this.refreshSoon();
        }
      }),
      vscode.workspace.onDidChangeTextDocument((event) => {
        const { document } = event;
        if (document === this.targetEditor()?.document) {
          this.learnFrom(event);
          this.refreshSoon();
        }
      }),
      vscode.workspace.onDidCloseTextDocument(() => this.refreshSoon()),
    ];
  }

  dispose(): void {
    clearTimeout(this.timer);
    if (this.saveTimer) {
      this.save();
    }
    this.batch++; // Drops a request still under way.
    vscode.Disposable.from(...this.subscriptions).dispose();
  }

  refreshSoon(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.refresh(), REFRESH_DELAY_MS);
  }

  /** Learns a word once it's finished, by a space, a bracket or the like after it. */
  private learnFrom({ document, contentChanges, reason }: vscode.TextDocumentChangeEvent): void {
    const [change] = contentChanges;
    if (reason !== undefined || contentChanges.length !== 1 || !change.range.isEmpty || !/^[^\p{L}\p{N}_$]+$/u.test(change.text)) {
      return;
    }
    // Other files, such as .env, may hold passwords.
    if (!ruleSetForLanguage(document.languageId) && !["markdown", "plaintext"].includes(document.languageId)) {
      return;
    }
    const { line, character } = change.range.start;
    const learned = learnWord(this.learned, document.lineAt(line).text.slice(0, character));
    if (learned !== this.learned) {
      this.learned = learned;
      this.saveTimer ??= setTimeout(() => this.save(), SAVE_DELAY_MS);
    }
  }

  private save(): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    void this.storage.update(LEARNED_KEY, this.learned);
  }

  private async refresh(): Promise<void> {
    const batch = ++this.batch;
    const offer = await this.findOffer(batch);
    if (batch !== this.batch) {
      return; // The cursor has moved on since.
    }
    this.offer = offer;
    this.show({
      batch,
      suggestions: (offer?.candidates ?? []).map(({ label, item }) => ({ label, detail: item.detail ?? "" })),
    });
  }

  private async findOffer(batch: number): Promise<Offer | undefined> {
    const editor = this.targetEditor();
    if (!editor || editor.document.isClosed || editor.selections.length !== 1 || !editor.selection.isEmpty) {
      return undefined;
    }
    const { document } = editor;
    const { version } = document;
    const position = editor.selection.active;
    const before = document.lineAt(position).text.slice(0, position.character);
    const afterDot = before.endsWith(".");
    const predicted = afterDot ? [] : predictedCandidates(document, before, this.learned);
    if (!afterDot && !/[\p{L}\p{N}_$]$/u.test(before)) {
      // Between words. The popup stays closed there, so there's nothing to ask for.
      return { batch, editor, version, position, candidates: predicted };
    }
    try {
      const list = await vscode.commands.executeCommand<vscode.CompletionList | undefined>(
        "vscode.executeCompletionItemProvider",
        document.uri,
        position,
        afterDot ? "." : undefined,
      );
      const candidates = (list?.items ?? []).map((item) => toCandidate(item, document, position));
      return { batch, editor, version, position, candidates: pickSuggestions([...candidates, ...predicted], MAX_SUGGESTIONS) };
    } catch (error) {
      // Typing must keep working without suggestions.
      console.error("Codepad: reading suggestions failed", error);
      return { batch, editor, version, position, candidates: predicted };
    }
  }

  async accept(batch: number, label: string): Promise<void> {
    if (batch === this.acceptedBatch) {
      return; // A second click must not insert it twice.
    }
    if (this.offer?.batch !== batch || !isCurrent(this.offer)) {
      // The text or the list changed under the button. Look again, since the
      // user still wants that word if it still fits.
      clearTimeout(this.timer);
      await this.refresh();
    }
    const { offer } = this;
    const candidate = offer?.candidates.find((other) => other.label === label);
    if (!offer || !candidate || !isCurrent(offer)) {
      this.refreshSoon();
      return;
    }
    this.acceptedBatch = batch;
    this.offer = undefined;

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

function predictedCandidates(document: vscode.TextDocument, before: string, learned: LearnedWords): Candidate[] {
  const text = document.getText(new vscode.Range(new vscode.Position(0, 0), document.positionAt(MAX_TEXT_LENGTH)));
  const words = predictWords({ languageId: document.languageId, before, text, learned, limit: MAX_SUGGESTIONS });
  const symbols = symbolCandidates(document, before, text);
  const known = new Set(symbols.map(({ label }) => label));
  const candidates = words.filter((word) => !known.has(word)).map((label, index) => ({
    item: new vscode.CompletionItem(label, vscode.CompletionItemKind.Text),
    label,
    sortText: `\uffff${index}`, // Behind what a language server knows.
    insertText: label,
    typed: wordBefore(before),
    isPlainWord: true,
  }));
  return [...symbols, ...candidates];
}

/** The project's own names that start with what's being typed: first this file's, then the other files'. */
function symbolCandidates(document: vscode.TextDocument, before: string, text: string): Candidate[] {
  const typed = wordBefore(before);
  if (!typed || isProse(document.languageId, before)) {
    return [];
  }
  const details = new Map<string, string>();
  const add = (name: string, detail: string) => {
    if (name !== typed && name.toLowerCase().startsWith(typed.toLowerCase()) && !details.has(name)) {
      details.set(name, detail);
    }
  };
  for (const { name, kind } of ownSymbols(document, text)) {
    add(name, kind);
  }
  for (const { name, kindId, scope } of projectSymbols(document)) {
    if (scope !== document.uri.fsPath) {
      add(name, `${kindId} in ${vscode.workspace.asRelativePath(scope)}`);
    }
  }
  return [...details].slice(0, MAX_SUGGESTIONS).map(([label, detail], index) => {
    const item = new vscode.CompletionItem(label, vscode.CompletionItemKind.Reference);
    item.detail = detail;
    return { item, label, sortText: `\ufffe${index}`, insertText: label, typed, isPlainWord: true };
  });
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
