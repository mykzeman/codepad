import * as vscode from "vscode";
import {
  QWERTY_ROWS,
  QWERTY_NAV_ROWS,
  QWERTY_ARROW_ROWS,
  blocksFromRuleSet,
  type KeyDefinition,
} from "@codepad/onscreen-keyboard";
import { OPERATOR_ROWS } from "@codepad/onscreen-keyboard";
import { MISC_ROWS } from "@codepad/onscreen-keyboard";
import { KeyboardSuggestions } from "./keyboardSuggestions";
import { ruleSetForLanguage } from "./ruleSets";

type PanelRows = readonly (readonly KeyDefinition[])[];

interface KeyboardMessage {
  readonly type: "ready" | "insertText" | "insertSnippet" | "runCommand" | "acceptSuggestion";
  readonly text?: string;
  readonly template?: string;
  readonly commandId?: string;
  readonly commandArgs?: readonly unknown[];
  readonly batch?: number;
  readonly index?: number;
}

let currentPanel: vscode.WebviewPanel | undefined;

/** The editor to act on — tracked separately from activeTextEditor since focusing the webview clears that. */
let targetEditor: vscode.TextEditor | undefined;

export function registerKeyboardPanel(context: vscode.ExtensionContext): void {
  targetEditor = vscode.window.activeTextEditor;
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor) {
        targetEditor = editor;
      }
    }),
  );
}

export function openKeyboardPanel(context: vscode.ExtensionContext): void {
  if (currentPanel) {
    currentPanel.reveal(vscode.ViewColumn.Beside);
    return;
  }

  const panel = vscode.window.createWebviewPanel("codepadKeyboard", "Codepad Keyboard", vscode.ViewColumn.Beside, {
    enableScripts: true,
    retainContextWhenHidden: true,
  });
  currentPanel = panel;

  const languageId = targetEditor?.document.languageId;
  const ruleSet = languageId ? ruleSetForLanguage(languageId) : undefined;
  const blockRows: PanelRows = ruleSet ? [blocksFromRuleSet(ruleSet)] : [];

  const suggestions = new KeyboardSuggestions(
    () => targetEditor,
    (list) => void panel.webview.postMessage({ type: "suggestions", ...list }),
  );

  panel.webview.html = getKeyboardHtml(panel.webview, {
    qwerty: QWERTY_ROWS,
    qwertyNav: QWERTY_NAV_ROWS,
    qwertyArrows: QWERTY_ARROW_ROWS,
    blocks: blockRows,
    math: OPERATOR_ROWS,
    misc: MISC_ROWS,
    languageLabel: ruleSet?.displayName ?? languageId ?? "(no active file)",
  });

  // One at a time: keys take different times to act, and fast clicks must not overtake each other.
  let queue = Promise.resolve();
  panel.webview.onDidReceiveMessage(
    (message: KeyboardMessage) => {
      queue = queue
        .then(() => handleKeyboardMessage(message, suggestions))
        .catch((error: unknown) => console.error("Codepad: keyboard key failed", error));
    },
    undefined,
    context.subscriptions,
  );

  panel.onDidDispose(
    () => {
      suggestions.dispose();
      currentPanel = undefined;
    },
    undefined,
    context.subscriptions,
  );
}

async function handleKeyboardMessage(message: KeyboardMessage, suggestions: KeyboardSuggestions): Promise<void> {
  if (message.type === "ready") {
    suggestions.refreshSoon();
    return;
  }

  const editor = targetEditor;
  if (!editor) {
    void vscode.window.showWarningMessage("Codepad: no editor to type into. Open a file first.");
    return;
  }

  switch (message.type) {
    case "insertText":
      if (message.text) {
        await editor.edit((editBuilder) => {
          for (const selection of editor.selections) {
            editBuilder.replace(selection, message.text!);
          }
        });
      }
      break;
    case "insertSnippet":
      if (message.template) {
        await editor.insertSnippet(new vscode.SnippetString(message.template));
      }
      break;
    case "acceptSuggestion":
      if (message.batch !== undefined && message.index !== undefined) {
        await suggestions.accept(message.batch, message.index);
      }
      break;
    case "runCommand":
      if (message.commandId) {
        // Editor commands act on whatever has focus, which is this panel after a click.
        await vscode.window.showTextDocument(editor.document, editor.viewColumn ?? vscode.ViewColumn.One);
        await vscode.commands.executeCommand(message.commandId, ...(message.commandArgs ?? []));
      }
      break;
  }
}

function getNonce(): string {
  let text = "";
  const possible = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  for (let i = 0; i < 32; i++) {
    text += possible.charAt(Math.floor(Math.random() * possible.length));
  }
  return text;
}

function getKeyboardHtml(
  webview: vscode.Webview,
  sections: {
    qwerty: PanelRows;
    qwertyNav: PanelRows;
    qwertyArrows: PanelRows;
    blocks: PanelRows;
    math: PanelRows;
    misc: PanelRows;
    languageLabel: string;
  },
): string {
  const nonce = getNonce();
  const dataJson = JSON.stringify(sections).replace(/</g, "\\u003c");

  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<title>Codepad Keyboard</title>
<style>
  body { font-family: var(--vscode-font-family); padding: 8px; color: var(--vscode-foreground); }
  .tabs { display: flex; gap: 4px; margin-bottom: 8px; flex-wrap: wrap; }
  .tab { padding: 4px 10px; cursor: pointer; border: 1px solid var(--vscode-button-border, transparent); border-radius: 4px; background: var(--vscode-button-secondaryBackground); }
  .tab.active { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  .section { display: none; }
  .section.active { display: block; }
  /* Layouts are 15 units wide, so sizing a unit from the panel keeps every key in view. Longer rows wrap. */
  #sections { container-type: inline-size; }
  .row { --unit: min(100cqw / 15, 44px); display: flex; margin-bottom: 3px; }
  .row.wrap { flex-wrap: wrap; row-gap: 3px; }
  .key { flex: none; box-sizing: border-box; width: calc(var(--unit) * var(--units) - 3px); margin-right: 3px; }
  button.key { height: max(32px, var(--unit)); padding: 0; white-space: nowrap; overflow: hidden; cursor: pointer; background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: 1px solid var(--vscode-button-border, transparent); border-radius: 3px; font-size: min(14px, (var(--unit) * var(--units) - 9px) / (var(--chars) * 0.6)); }
  button.key:hover { background: var(--vscode-button-secondaryHoverBackground); }
  button.key.active-modifier { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  /* Always takes up the same space, so the keys below never move under the pointer. */
  .suggestions { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); grid-auto-rows: 40px; gap: 4px; height: 84px; margin-bottom: 8px; }
  .suggestions .hint { grid-column: 1 / -1; align-self: center; opacity: 0.7; font-size: 12px; }
  button.suggestion { padding: 0 8px; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: 1px solid var(--vscode-button-border, transparent); border-radius: 4px; font-family: var(--vscode-editor-font-family); font-size: 14px; }
  button.suggestion:hover { background: var(--vscode-button-secondaryHoverBackground); }
  .lang-label { opacity: 0.7; font-size: 12px; margin-bottom: 8px; }
</style>
</head>
<body>
  <div class="lang-label">Blocks for: <span id="langLabel"></span></div>
  <div class="suggestions" id="suggestions" role="group" aria-label="Suggestions"></div>
  <div class="tabs" id="tabs"></div>
  <div id="sections"></div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const data = ${dataJson};
    document.getElementById('langLabel').textContent = data.languageLabel;

    const sectionOrder = [
      ['qwerty', 'QWERTY'],
      ['blocks', 'Blocks'],
      ['math', 'Math / Logic'],
      ['misc', 'Misc'],
    ];

    let shiftActive = false;
    let capsActive = false;

    const tabsEl = document.getElementById('tabs');
    const sectionsEl = document.getElementById('sections');

    function keyLabel(key) {
      if (key.kind === 'character' && (shiftActive || capsActive)) {
        return key.shiftText;
      }
      return key.label;
    }

    function activate(key) {
      switch (key.kind) {
        case 'character': {
          const text = (shiftActive || capsActive) ? key.shiftText : key.text;
          vscode.postMessage({ type: 'insertText', text });
          shiftActive = false;
          render();
          break;
        }
        case 'literal':
          vscode.postMessage({ type: 'insertText', text: key.text });
          break;
        case 'command':
          vscode.postMessage({ type: 'runCommand', commandId: key.commandId, commandArgs: key.commandArgs });
          shiftActive = false;
          render();
          break;
        case 'snippet':
          vscode.postMessage({ type: 'insertSnippet', template: key.template });
          break;
        case 'shift':
          shiftActive = !shiftActive;
          render();
          break;
        case 'capsLock':
          capsActive = !capsActive;
          render();
          break;
      }
    }

    function renderRows(rows) {
      const container = document.createElement('div');
      for (const row of rows) {
        const rowEl = document.createElement('div');
        rowEl.className = row.reduce((units, key) => units + key.width, 0) > 15 ? 'row wrap' : 'row';
        for (const key of row) {
          if (key.kind === 'spacer') {
            const spacer = document.createElement('div');
            spacer.className = 'key';
            spacer.style.setProperty('--units', key.width);
            rowEl.appendChild(spacer);
            continue;
          }
          const btn = document.createElement('button');
          btn.className = 'key';
          if ((key.kind === 'shift' && shiftActive) || (key.kind === 'capsLock' && capsActive)) {
            btn.className += ' active-modifier';
          }
          btn.textContent = keyLabel(key);
          btn.style.setProperty('--units', key.width);
          btn.style.setProperty('--chars', btn.textContent.length || 1);
          btn.title = key.id;
          btn.addEventListener('click', () => activate(key));
          rowEl.appendChild(btn);
        }
        container.appendChild(rowEl);
      }
      return container;
    }

    let activeSection = 'qwerty';

    function render() {
      tabsEl.innerHTML = '';
      sectionsEl.innerHTML = '';

      for (const [id, label] of sectionOrder) {
        const tab = document.createElement('div');
        tab.className = 'tab' + (id === activeSection ? ' active' : '');
        tab.textContent = label;
        tab.addEventListener('click', () => { activeSection = id; render(); });
        tabsEl.appendChild(tab);

        if (id === activeSection) {
          const section = document.createElement('div');
          section.className = 'section active';
          section.appendChild(renderRows(data[id]));
          if (id === 'qwerty') {
            const navWrap = document.createElement('div');
            navWrap.style.marginTop = '8px';
            navWrap.appendChild(renderRows(data.qwertyNav));
            navWrap.appendChild(renderRows(data.qwertyArrows));
            section.appendChild(navWrap);
          }
          sectionsEl.appendChild(section);
        }
      }
    }

    function renderSuggestions(batch, suggestions) {
      const container = document.getElementById('suggestions');
      container.innerHTML = '';
      if (suggestions.length === 0) {
        const hint = document.createElement('div');
        hint.className = 'hint';
        hint.textContent = 'Suggestions show up here as you type.';
        container.appendChild(hint);
      }
      suggestions.forEach(({ label, detail }, index) => {
        const btn = document.createElement('button');
        btn.className = 'suggestion';
        btn.textContent = label;
        btn.title = detail ? label + ' - ' + detail : label;
        btn.addEventListener('click', () => vscode.postMessage({ type: 'acceptSuggestion', batch, index }));
        container.appendChild(btn);
      });
    }

    // Keys act on the editor, so clicking one shouldn't move focus here: it
    // could arrive after the editor was focused, and the key would be lost.
    document.addEventListener('mousedown', (event) => event.preventDefault());

    window.addEventListener('message', ({ data: message }) => {
      if (message.type === 'suggestions') {
        renderSuggestions(message.batch, message.suggestions);
      }
    });

    render();
    renderSuggestions(0, []);
    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
}
