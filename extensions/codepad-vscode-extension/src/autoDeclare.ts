import * as vscode from "vscode";
import { isProse } from "@codepad/onscreen-keyboard";
import { declarationFor, filledInToRemove } from "@codepad/symbol-maker";
import { ruleSetForLanguage } from "./ruleSets";
import { currentTextEditor } from "./symbolMakerPanel";

/** What was filled in after the cursor, while the user may still type it themselves. */
interface FilledIn {
  readonly document: vscode.TextDocument;
  /** Where the part that hasn't been typed yet starts. */
  start: number;
  rest: string;
  /** Typed in front of `rest`, and not yet compared with it. */
  typed: string;
}

let filledIn: FilledIn | undefined;

/**
 * Fills in a declaration when its keyword and a space are typed, on any
 * keyboard: "var " becomes "var name = ", with the name selected. What the
 * user goes on to type themselves takes the place of what was filled in.
 */
export function registerAutoDeclare(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.contentChanges.length === 0) {
        return; // Only saved, or marked as changed.
      }
      onChange(event).catch((error: unknown) => {
        filledIn = undefined;
        console.error("Codepad: filling in a declaration failed", error);
      });
    }),
  );
}

async function onChange({ document, contentChanges, reason }: vscode.TextDocumentChangeEvent): Promise<void> {
  const [change] = contentChanges;
  const editor = currentTextEditor();
  if (document !== editor?.document) {
    return;
  }
  if (contentChanges.length !== 1 || reason !== undefined) {
    filledIn = undefined; // Undoing must not fill it in again.
    return;
  }
  follow(document, change);
  if (change.text === " " && change.rangeLength === 0 && (await fillIn(editor, change.rangeOffset + 1))) {
    return;
  }
  await makeWay(editor);
}

/** Keeps track of where the rest is. */
function follow(document: vscode.TextDocument, { rangeOffset, rangeLength, text }: vscode.TextDocumentContentChangeEvent): void {
  if (!filledIn || filledIn.document !== document) {
    filledIn = undefined;
    return;
  }
  const state = filledIn;
  if (rangeOffset > state.start && rangeOffset <= state.start + state.rest.length) {
    // The user went on to a later part, such as the body.
    state.rest = state.rest.slice(rangeOffset - state.start);
    state.start = rangeOffset;
    state.typed = "";
  }
  if (rangeOffset === state.start) {
    state.rest = state.rest.slice(rangeLength);
    state.start += text.length;
    state.typed = rangeLength === 0 ? state.typed + text : "";
  } else if (rangeOffset + rangeLength <= state.start) {
    state.start += text.length - rangeLength;
    state.typed = "";
  } else {
    filledIn = undefined;
  }
  if (state.rest === "") {
    filledIn = undefined;
  }
}

/** Whether something was filled in at `offset`, where a space was just typed. */
async function fillIn(editor: vscode.TextEditor, offset: number): Promise<boolean> {
  const { document } = editor;
  const position = document.positionAt(offset);
  const line = document.lineAt(position);
  const after = line.text.slice(position.character);
  // "local name = " can still turn into "local function".
  const replaced = filledIn?.start === offset ? filledIn.rest.length : 0;
  if (editor.selections.length !== 1 || (after.trim() !== "" && replaced === 0)) {
    return false;
  }
  const rules = ruleSetForLanguage(document.languageId)?.autoDeclare;
  if (!rules || !vscode.workspace.getConfiguration("codepad", document).get("createSymbolsWhileTyping", true)) {
    return false;
  }
  const before = document.getText(new vscode.Range(new vscode.Position(0, 0), position));
  const template = declarationFor(rules, document.languageId, before);
  if (template === undefined || isProse(document.languageId, line.text.slice(0, position.character))) {
    return false;
  }

  filledIn = undefined;
  const { version } = document;
  const kept = document.getText().length - replaced;
  const inserted = await editor.insertSnippet(
    new vscode.SnippetString(template),
    new vscode.Range(position, document.positionAt(offset + replaced)),
    { undoStopBefore: true, undoStopAfter: true },
  );
  // If the user typed on meanwhile, there's no telling which part is whose.
  if (inserted && document.version === version + 1) {
    const text = document.getText();
    const nameLength = /^\$\{1:(\w+)\}/.exec(template)?.[1].length ?? 0;
    const start = offset + nameLength;
    filledIn = { document, start, rest: text.slice(start, offset + text.length - kept), typed: "" };
  }
  return inserted;
}

/** Takes away what the user has now typed themselves, or doesn't need after all. */
async function makeWay(editor: vscode.TextEditor): Promise<void> {
  const state = filledIn;
  if (!state || state.typed === "") {
    return;
  }
  const { document, start, rest, typed } = state;
  const position = document.positionAt(start);
  const length = filledInToRemove(rest, typed, document.lineAt(position).text.slice(0, position.character));
  if (length > 0) {
    const range = new vscode.Range(position, document.positionAt(start + length));
    // Fails if the user typed on meanwhile. Their next key then has all of it looked at again.
    if (!(await editor.edit((editBuilder) => editBuilder.delete(range), { undoStopBefore: false, undoStopAfter: false }))) {
      return;
    }
  }
  if (state.typed === typed) {
    state.typed = "";
  }
}
