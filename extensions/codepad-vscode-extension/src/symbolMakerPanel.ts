import * as vscode from "vscode";
import {
  validateSelections,
  renderDeclaration,
  type SymbolSelections,
  type RuleSetSymbolKind,
} from "@codepad/symbol-maker";
import { PredictionEngine } from "@codepad/onscreen-keyboard";
import { onLanguagePacksChanged, ruleSetForLanguage } from "./ruleSets";
import { registerSymbol } from "./symbolRegistry";

const predictionEngine = new PredictionEngine();

let currentPanel: vscode.WebviewPanel | undefined;

/** The editor to act on — tracked separately from activeTextEditor since focusing the webview clears that. */
let targetEditor: vscode.TextEditor | undefined;

export function registerSymbolMakerPanel(context: vscode.ExtensionContext): void {
  targetEditor = vscode.window.activeTextEditor;
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor) {
        targetEditor = editor;
        postLanguage();
      }
    }),
    // Changing a file's language mode reopens the document without changing the active editor.
    vscode.workspace.onDidOpenTextDocument((document) => {
      if (document === targetEditor?.document) {
        postLanguage();
      }
    }),
    onLanguagePacksChanged(postLanguage),
  );
}

interface LanguageData {
  readonly languageId: string | undefined;
  readonly languageLabel: string;
  readonly symbolKinds: readonly RuleSetSymbolKind[];
}

/** What the form offers, for the language of the file it will insert into. */
function targetLanguage(): LanguageData {
  const languageId = targetEditor?.document.languageId;
  const ruleSet = languageId ? ruleSetForLanguage(languageId) : undefined;
  return {
    languageId,
    languageLabel: ruleSet?.displayName ?? languageId ?? "(no active file)",
    symbolKinds: ruleSet?.symbolKinds ?? [],
  };
}

function postLanguage(): void {
  void currentPanel?.webview.postMessage({ kind: "language", data: targetLanguage() });
}

interface FromWebviewMessage {
  readonly kind: "queryName" | "submit";
  readonly value?: string;
  readonly languageId?: string;
  readonly kindId?: string;
  readonly modifiers?: Readonly<Record<string, readonly string[]>>;
  readonly symbolType?: string;
  readonly name?: string;
}

export function openSymbolMakerPanel(context: vscode.ExtensionContext): void {
  if (currentPanel) {
    currentPanel.reveal(vscode.ViewColumn.Beside);
    return;
  }

  const panel = vscode.window.createWebviewPanel("codepadSymbolMaker", "Codepad Symbol Maker", vscode.ViewColumn.Beside, {
    enableScripts: true,
    retainContextWhenHidden: true,
  });
  currentPanel = panel;

  panel.webview.html = getSymbolMakerHtml(panel.webview, targetLanguage());

  panel.webview.onDidReceiveMessage(
    (message: FromWebviewMessage) => {
      handlePanelMessage(panel, message);
    },
    undefined,
    context.subscriptions,
  );

  panel.onDidDispose(
    () => {
      currentPanel = undefined;
    },
    undefined,
    context.subscriptions,
  );
}

function handlePanelMessage(panel: vscode.WebviewPanel, message: FromWebviewMessage): void {
  if (message.kind === "queryName") {
    const suggestions = predictionEngine.getSuggestions(message.value ?? "", 5);
    void panel.webview.postMessage({ kind: "nameSuggestions", suggestions });
    return;
  }

  if (message.kind === "submit") {
    void submitSymbol(panel, message);
  }
}

async function submitSymbol(panel: vscode.WebviewPanel, message: FromWebviewMessage): Promise<void> {
  const editor = targetEditor;
  if (!editor) {
    void panel.webview.postMessage({ kind: "errors", errors: ["Codepad: open a file first."] });
    return;
  }

  const { languageId, symbolKinds } = targetLanguage();
  if (message.languageId !== languageId) {
    // The form was filled in for another language: kinds can share an id, so don't guess.
    postLanguage();
    void panel.webview.postMessage({ kind: "errors", errors: ["The file's language changed. Check the choices and insert again."] });
    return;
  }

  const symbolKind = symbolKinds.find((k) => k.id === message.kindId);
  if (!symbolKind) {
    void panel.webview.postMessage({ kind: "errors", errors: ["Pick what you want to create."] });
    return;
  }

  const selections: SymbolSelections = {
    modifiers: message.modifiers,
    type: message.symbolType,
    name: message.name ?? "",
  };

  const errors = validateSelections(symbolKind, selections);
  if (errors.length > 0) {
    void panel.webview.postMessage({ kind: "errors", errors });
    return;
  }

  const declaration = renderDeclaration(symbolKind, selections);
  await editor.insertSnippet(new vscode.SnippetString(declaration));

  registerSymbol({
    name: selections.name,
    kindId: symbolKind.id,
    languageId: editor.document.languageId,
    type: selections.type,
    scope: editor.document.uri.fsPath,
    declaration,
  });
  predictionEngine.recordUsage(selections.name);

  void panel.webview.postMessage({ kind: "inserted", name: selections.name });
}

/** The editor a menu command should act on: a Codepad panel may have focus while the file is open beside it. */
export function currentTextEditor(): vscode.TextEditor | undefined {
  const { activeTextEditor, visibleTextEditors } = vscode.window;
  return activeTextEditor ?? visibleTextEditors.find((editor) => editor === targetEditor);
}

function getNonce(): string {
  let text = "";
  const possible = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  for (let i = 0; i < 32; i++) {
    text += possible.charAt(Math.floor(Math.random() * possible.length));
  }
  return text;
}

function getSymbolMakerHtml(webview: vscode.Webview, data: LanguageData): string {
  const nonce = getNonce();
  const dataJson = JSON.stringify(data).replace(/</g, "\\u003c");

  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<title>Codepad Symbol Maker</title>
<style>
  body { font-family: var(--vscode-font-family); padding: 12px; color: var(--vscode-foreground); }
  .lang-label { opacity: 0.7; font-size: 12px; margin-bottom: 12px; }
  fieldset { border: 1px solid var(--vscode-widget-border, #454545); border-radius: 4px; margin: 0 0 12px; padding: 8px 10px; }
  legend { padding: 0 4px; font-size: 12px; opacity: 0.85; }
  label.option { display: block; margin: 3px 0; font-size: 13px; cursor: pointer; }
  select, input[type=text] { width: 100%; box-sizing: border-box; padding: 4px 6px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, transparent); border-radius: 3px; font-size: 13px; }
  .field { margin-bottom: 12px; }
  .field > label.title { display: block; font-size: 12px; opacity: 0.85; margin-bottom: 4px; }
  .suggestions { border: 1px solid var(--vscode-widget-border, #454545); border-top: none; max-height: 120px; overflow-y: auto; }
  .suggestions div { padding: 4px 6px; font-size: 13px; cursor: pointer; }
  .suggestions div:hover, .suggestions div.active { background: var(--vscode-list-hoverBackground); }
  button.primary { padding: 6px 14px; background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; border-radius: 3px; cursor: pointer; font-size: 13px; }
  button.primary:hover { background: var(--vscode-button-hoverBackground); }
  .errors { color: var(--vscode-errorForeground); font-size: 12px; margin-bottom: 10px; }
  .status { color: var(--vscode-descriptionForeground); font-size: 12px; margin-top: 10px; }
</style>
</head>
<body>
  <div class="lang-label">Symbols for: <span id="langLabel"></span></div>
  <div class="errors" id="errors"></div>

  <div class="field">
    <label class="title">What do you want to create?</label>
    <select id="kindSelect"></select>
  </div>

  <div id="dynamicFields"></div>

  <div class="field">
    <label class="title">Name</label>
    <input type="text" id="nameInput" autocomplete="off" />
    <div class="suggestions" id="suggestions"></div>
  </div>

  <button class="primary" id="insertBtn">Insert</button>
  <div class="status" id="status"></div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    let data = ${dataJson};

    const kindSelect = document.getElementById('kindSelect');
    const dynamicFields = document.getElementById('dynamicFields');
    const nameInput = document.getElementById('nameInput');
    const suggestionsEl = document.getElementById('suggestions');
    const errorsEl = document.getElementById('errors');
    const statusEl = document.getElementById('status');

    function renderLanguage() {
      document.getElementById('langLabel').textContent = data.languageLabel;
      kindSelect.innerHTML = '';
      for (const kind of data.symbolKinds) {
        const opt = document.createElement('option');
        opt.value = kind.id;
        opt.textContent = kind.label;
        let parent = kindSelect;
        if (kind.group) {
          parent = kindSelect.lastElementChild;
          if (parent?.label !== kind.group || parent.tagName !== 'OPTGROUP') {
            parent = document.createElement('optgroup');
            parent.label = kind.group;
            kindSelect.appendChild(parent);
          }
        }
        parent.appendChild(opt);
      }
      renderFields();
    }

    function currentKind() {
      return data.symbolKinds.find((k) => k.id === kindSelect.value);
    }

    function renderFields() {
      dynamicFields.innerHTML = '';
      const kind = currentKind();
      if (!kind) return;

      for (const group of kind.modifiers ?? []) {
        const fieldset = document.createElement('fieldset');
        fieldset.dataset.groupId = group.id;
        fieldset.dataset.multiple = group.multiple ? 'true' : 'false';
        const legend = document.createElement('legend');
        legend.textContent = group.label;
        fieldset.appendChild(legend);
        for (const option of group.options) {
          const label = document.createElement('label');
          label.className = 'option';
          const input = document.createElement('input');
          input.type = group.multiple ? 'checkbox' : 'radio';
          input.name = 'group-' + group.id;
          input.value = option.id;
          if (!group.multiple && option === group.options[0]) input.checked = true;
          label.appendChild(input);
          label.append(' ' + option.label);
          fieldset.appendChild(label);
        }
        dynamicFields.appendChild(fieldset);
      }

      if (kind.types && kind.types.length > 0) {
        const field = document.createElement('div');
        field.className = 'field';
        field.dataset.role = 'type';
        const title = document.createElement('label');
        title.className = 'title';
        title.textContent = 'Type';
        const select = document.createElement('select');
        select.id = 'typeSelect';
        for (const t of kind.types) {
          const opt = document.createElement('option');
          opt.value = t;
          opt.textContent = t;
          select.appendChild(opt);
        }
        field.appendChild(title);
        field.appendChild(select);
        dynamicFields.appendChild(field);
      }
    }

    kindSelect.addEventListener('change', renderFields);
    renderLanguage();

    let suggestionIndex = -1;

    nameInput.addEventListener('input', () => {
      vscode.postMessage({ kind: 'queryName', value: nameInput.value });
    });

    function applySuggestion(text) {
      nameInput.value = text;
      suggestionsEl.innerHTML = '';
      nameInput.focus();
    }

    document.addEventListener('message', () => {});
    window.addEventListener('message', (event) => {
      const message = event.data;
      if (message.kind === 'language') {
        // Switching between files of one language keeps the choices made so far.
        if (message.data.languageId !== data.languageId) {
          data = message.data;
          errorsEl.textContent = '';
          statusEl.textContent = '';
          renderLanguage();
        }
      } else if (message.kind === 'nameSuggestions') {
        suggestionsEl.innerHTML = '';
        suggestionIndex = -1;
        for (const s of message.suggestions) {
          const div = document.createElement('div');
          div.textContent = s;
          div.addEventListener('click', () => applySuggestion(s));
          suggestionsEl.appendChild(div);
        }
      } else if (message.kind === 'errors') {
        errorsEl.textContent = message.errors.join(' ');
        statusEl.textContent = '';
      } else if (message.kind === 'inserted') {
        errorsEl.textContent = '';
        statusEl.textContent = 'Inserted "' + message.name + '".';
        nameInput.value = '';
        suggestionsEl.innerHTML = '';
      }
    });

    function collectModifiers() {
      const modifiers = {};
      for (const fieldset of dynamicFields.querySelectorAll('fieldset')) {
        const groupId = fieldset.dataset.groupId;
        const multiple = fieldset.dataset.multiple === 'true';
        const checked = Array.from(fieldset.querySelectorAll('input:checked')).map((el) => el.value);
        if (multiple || checked.length > 0) {
          modifiers[groupId] = checked;
        }
      }
      return modifiers;
    }

    document.getElementById('insertBtn').addEventListener('click', () => {
      const kind = currentKind();
      const typeSelect = document.getElementById('typeSelect');
      vscode.postMessage({
        kind: 'submit',
        languageId: data.languageId,
        kindId: kind ? kind.id : undefined,
        modifiers: collectModifiers(),
        symbolType: typeSelect ? typeSelect.value : undefined,
        name: nameInput.value,
      });
    });
  </script>
</body>
</html>`;
}
