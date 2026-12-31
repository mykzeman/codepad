import * as vscode from "vscode";
import {
  QWERTY_ROWS,
  QWERTY_NAV_ROWS,
  QWERTY_ARROW_ROWS,
  blocksFromRuleSet,
  type KeyDefinition,
} from "@codepad/onscreen-keyboard";
import { operatorRows } from "@codepad/onscreen-keyboard";
import { MISC_ROWS } from "@codepad/onscreen-keyboard";
import { REFERENCE_ROWS } from "@codepad/onscreen-keyboard";
import { CONSOLE_ROWS, CONSOLE_NAV_ROWS } from "@codepad/onscreen-keyboard";
import { KeyboardConsole, type ConsoleMessage } from "./keyboardConsole";
import { KeyboardProblems } from "./keyboardProblems";
import { KeyboardSuggestions } from "./keyboardSuggestions";
import { availableLanguagePacks, languagePacks, onLanguagePacksChanged, ruleSetForLanguage } from "./ruleSets";

type PanelRows = readonly (readonly KeyDefinition[])[];

/** A language pack's blocks, which get a tab of their own. */
interface PackTab {
  readonly id: string;
  readonly label: string;
  readonly rows: PanelRows;
}

interface KeyboardMessage {
  readonly type: "ready" | "insertText" | "insertSnippet" | "runCommand" | "acceptSuggestion" | "applyFix" | "nextProblem" | "chooseEngines";
  readonly text?: string;
  readonly template?: string;
  readonly commandId?: string;
  readonly commandArgs?: readonly unknown[];
  readonly batch?: number;
  readonly index?: number;
}

const VIEW_ID = "codepad.keyboard";

let currentView: vscode.WebviewView | undefined;

/** The editor to act on — tracked separately from activeTextEditor since focusing the webview clears that. */
let targetEditor: vscode.TextEditor | undefined;

export function registerKeyboardPanel(context: vscode.ExtensionContext): void {
  targetEditor = vscode.window.activeTextEditor;
  // Outlives the view, which starts again when it moves next to the terminal.
  const terminalConsole = new KeyboardConsole(
    () => targetEditor,
    context.globalState,
    (state) => void currentView?.webview.postMessage({ type: "console", ...state }),
    () => currentView?.show(true),
  );
  context.subscriptions.push(
    terminalConsole,
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor) {
        targetEditor = editor;
        postBlocks();
      }
    }),
    // A file that was covered by another tab comes back as a new editor, not always an active one.
    vscode.window.onDidChangeVisibleTextEditors((editors) => {
      if (targetEditor && !editors.includes(targetEditor)) {
        targetEditor = editors.find(({ document }) => document === targetEditor?.document) ?? targetEditor;
      }
    }),
    // Changing a file's language reopens it under the new one.
    vscode.workspace.onDidOpenTextDocument((document) => {
      if (document === targetEditor?.document) {
        postBlocks();
      }
    }),
    onLanguagePacksChanged(postBlocks),
    vscode.window.registerWebviewViewProvider(
      VIEW_ID,
      { resolveWebviewView: (view) => setUpKeyboardView(view, context.globalState, terminalConsole) },
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
  );
}

/** Shows the keyboard in the bottom panel, leaving the focus in the editor. */
export async function openKeyboardPanel(): Promise<void> {
  if (currentView) {
    currentView.show(true);
    return;
  }
  // Until it has been shown once, only this command can show it, and it takes the focus.
  const editor = targetEditor;
  await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
  if (editor) {
    await vscode.window.showTextDocument(editor.document, editor.viewColumn);
  }
}

/** The view stays open while the user goes from file to file, so its blocks have to follow. */
function postBlocks(): void {
  void currentView?.webview.postMessage({ type: "blocks", ...blocksForTarget() });
}

function blocksForTarget(): { blocks: PanelRows; math: PanelRows; packs: readonly PackTab[]; hasEngines: boolean; languageLabel: string } {
  const languageId = targetEditor?.document.languageId;
  const ruleSet = languageId ? ruleSetForLanguage(languageId) : undefined;
  return {
    blocks: ruleSet ? [blocksFromRuleSet(ruleSet)] : [],
    math: operatorRows(ruleSet),
    packs: languagePacks()
      .filter((pack) => pack.languageId === languageId)
      .map((pack) => ({ id: `pack-${pack.id}`, label: pack.displayName, rows: [blocksFromRuleSet(pack)] })),
    hasEngines: availableLanguagePacks().some((pack) => pack.languageId === languageId),
    languageLabel: ruleSet?.displayName ?? languageId ?? "(no active file)",
  };
}

function setUpKeyboardView(view: vscode.WebviewView, storage: vscode.Memento, terminalConsole: KeyboardConsole): void {
  currentView = view;
  view.webview.options = { enableScripts: true };

  const suggestions = new KeyboardSuggestions(
    () => targetEditor,
    (list) => void view.webview.postMessage({ type: "suggestions", ...list }),
    storage,
  );

  const problems = new KeyboardProblems(
    () => targetEditor,
    (report) => void view.webview.postMessage({ type: "problems", ...report }),
  );

  // One at a time: keys take different times to act, and fast clicks must not overtake each other.
  let queue = Promise.resolve();
  const messages = view.webview.onDidReceiveMessage((message: KeyboardMessage | ConsoleMessage) => {
    queue = queue
      .then(() => {
        if (isConsoleMessage(message)) {
          return terminalConsole.handle(message);
        }
        if (message.type === "ready") {
          void terminalConsole.start();
        }
        return handleKeyboardMessage(message, suggestions, problems);
      })
      .catch((error: unknown) => console.error("Codepad: keyboard key failed", error));
  });

  view.onDidDispose(() => {
    messages.dispose();
    suggestions.dispose();
    problems.dispose();
    if (currentView === view) {
      currentView = undefined;
    }
  });

  view.webview.html = getKeyboardHtml({
    qwerty: QWERTY_ROWS,
    qwertyNav: QWERTY_NAV_ROWS,
    qwertyArrows: QWERTY_ARROW_ROWS,
    misc: MISC_ROWS,
    references: REFERENCE_ROWS,
    console: CONSOLE_ROWS,
    consoleNav: CONSOLE_NAV_ROWS,
    ...blocksForTarget(),
  });
}

function isConsoleMessage(message: KeyboardMessage | ConsoleMessage): message is ConsoleMessage {
  return message.type.startsWith("console");
}

/** The target editor, brought back to the front if another tab, such as a terminal, covers it. */
async function usableEditor(): Promise<vscode.TextEditor | undefined> {
  const editor = targetEditor;
  if (!editor || editor.document.isClosed || vscode.window.visibleTextEditors.includes(editor)) {
    return editor;
  }
  targetEditor = await vscode.window.showTextDocument(editor.document, { viewColumn: editor.viewColumn, preserveFocus: true });
  return targetEditor;
}

async function handleKeyboardMessage(message: KeyboardMessage, suggestions: KeyboardSuggestions, problems: KeyboardProblems): Promise<void> {
  if (message.type === "ready") {
    postBlocks();
    suggestions.refreshSoon();
    problems.refreshSoon();
    return;
  }

  if (message.type === "chooseEngines") {
    // Not awaited: keys have to keep working while the list is open.
    void vscode.commands.executeCommand("codepad.chooseGameEngines");
    return;
  }

  const editor = await usableEditor();
  if (!editor) {
    void vscode.window.showWarningMessage("Codepad: no editor to type into. Open a file first.");
    return;
  }

  switch (message.type) {
    case "insertText":
      if (message.text) {
        const replaces = editor.selections.some((selection) => !selection.isEmpty);
        await editor.edit((editBuilder) => {
          for (const selection of editor.selections) {
            editBuilder.replace(selection, message.text!);
          }
        });
        if (replaces) {
          // What replaces a selection stays selected, so the next key would replace it again.
          editor.selections = editor.selections.map(({ end }) => new vscode.Selection(end, end));
        }
      }
      break;
    case "insertSnippet":
      if (message.template) {
        await editor.insertSnippet(new vscode.SnippetString(message.template));
      }
      break;
    case "acceptSuggestion":
      if (message.batch !== undefined && message.text !== undefined) {
        await suggestions.accept(message.batch, message.text);
      }
      break;
    case "applyFix":
      if (message.batch !== undefined && message.index !== undefined) {
        await problems.fix(message.batch, message.index);
      }
      break;
    case "nextProblem":
      problems.goToNext();
      break;
    case "runCommand":
      if (message.commandId) {
        // Editor commands act on whatever has focus, which is this panel after a click.
        await vscode.window.showTextDocument(editor.document, editor.viewColumn ?? vscode.ViewColumn.One);
        if (message.commandId === "tab" && (await goToNextBlank(editor))) {
          break;
        }
        await vscode.commands.executeCommand(message.commandId, ...(message.commandArgs ?? []));
      }
      break;
  }
}

/** Goes to the next part of a block that's to be filled in, as the Tab key does. Returns whether there was one. */
async function goToNextBlank(editor: vscode.TextEditor): Promise<boolean> {
  const before = editor.selection;
  await vscode.commands.executeCommand("jumpToNextSnippetPlaceholder"); // Does nothing outside a block.
  return !editor.selection.isEqual(before);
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
  sections: {
    qwerty: PanelRows;
    qwertyNav: PanelRows;
    qwertyArrows: PanelRows;
    blocks: PanelRows;
    math: PanelRows;
    misc: PanelRows;
    references: PanelRows;
    console: PanelRows;
    consoleNav: PanelRows;
    packs: readonly PackTab[];
    hasEngines: boolean;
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
  .tab.choose { background: none; border: 1px dashed var(--vscode-descriptionForeground); }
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
  .problems { height: 72px; margin-bottom: 8px; }
  .problems .message { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; height: 32px; line-height: 16px; font-size: 12px; margin-bottom: 4px; }
  .problems .message.bad { color: var(--vscode-errorForeground); }
  .problems .message.good { opacity: 0.7; }
  .problems .actions { display: flex; gap: 4px; height: 36px; }
  .problems button { flex: 0 1 auto; min-width: 0; padding: 0 10px; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: 1px solid var(--vscode-button-border, transparent); border-radius: 4px; font-size: 13px; }
  .problems button:hover { background: var(--vscode-button-secondaryHoverBackground); }
  .problems button.fix { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  .problems button.fix:hover { background: var(--vscode-button-hoverBackground); }
  .problems button.next { flex-shrink: 0; }
  .lang-label { opacity: 0.7; font-size: 12px; margin-bottom: 8px; }
  .nav { margin-top: 8px; }
  #consoleSide, body.console #side { display: none; }
  body.console #consoleSide { display: block; }
  /* The bottom panel is wide and short, so things go side by side, and keys grow with it. */
  @media (min-width: 700px), (min-width: 480px) and (max-height: 340px) {
    body { display: grid; grid-template-columns: minmax(0, 1fr) clamp(180px, 26vw, 420px); gap: 12px; }
    #side, #consoleSide { order: 1; }
    .row { --unit: min(100cqw / 15, 64px); }
    .section.with-nav { display: flex; gap: 8px; }
    .section.with-nav > div { flex: none; }
    .with-nav .row { --unit: min((100cqw - 8px) / 21, 64px); }
    .nav { margin-top: 0; }
    button.key { height: clamp(28px, (100vh - 54px) / var(--rows) - 3px, 64px); }
  }
  /* Next to the terminal there's only part of that width, so the commands go in one line above the keys. */
  @media (min-width: 480px) and (max-width: 699px) and (max-height: 340px) {
    body.console { display: block; }
    body.console #consoleSide { display: flex; gap: 4px; margin-bottom: 6px; }
    #consoleSide .lang-label { display: none; }
    #consoleSide .suggestions { flex: 1; height: 32px; grid-auto-rows: 32px; overflow: hidden; margin: 0; }
    #consoleSide .problems, #consoleSide .actions { height: 32px; margin: 0; }
    body.console button.key { height: clamp(26px, (100vh - 94px) / 5 - 3px, 64px); }
  }
</style>
</head>
<body>
  <div id="side">
    <div class="lang-label">Blocks for: <span id="langLabel"></span></div>
    <div class="suggestions" id="suggestions" role="group" aria-label="Suggestions"></div>
    <div class="problems" id="problems" role="group" aria-label="Problems here"></div>
  </div>
  <div id="consoleSide">
    <div class="lang-label" id="consoleLabel"></div>
    <div class="suggestions" id="commands" role="group" aria-label="Commands"></div>
    <div class="problems"><div class="actions">
      <button id="consoleMove"></button>
      <button id="consoleNew">New terminal</button>
    </div></div>
  </div>
  <div id="main">
    <div class="tabs" id="tabs"></div>
    <div id="sections"></div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const data = ${dataJson};
    document.getElementById('langLabel').textContent = data.languageLabel;

    const fixedSections = [
      ['qwerty', 'QWERTY'],
      ['blocks', 'Blocks'],
      ['math', 'Math / Logic'],
      ['misc', 'Misc'],
      ['references', 'References'],
      ['console', 'Console'],
    ];

    // Last, so that the other tabs stay in place when they come and go.
    function sections() {
      return [
        ...fixedSections.map(([id, label]) => ({ id, label, rows: data[id] })),
        ...data.packs,
      ];
    }

    let shiftActive = false;
    let capsActive = false;
    let ctrlActive = false;

    const tabsEl = document.getElementById('tabs');
    const sectionsEl = document.getElementById('sections');

    function keyLabel(key) {
      if (key.kind === 'character' && (shiftActive || capsActive)) {
        return key.shiftText;
      }
      return key.label;
    }

    function sendText(text) {
      vscode.postMessage(activeSection === 'console'
        ? { type: 'consoleText', text, ctrl: ctrlActive }
        : { type: 'insertText', text });
    }

    function activate(key) {
      switch (key.kind) {
        case 'character': {
          const text = (shiftActive || capsActive) ? key.shiftText : key.text;
          sendText(text);
          shiftActive = false;
          ctrlActive = false;
          render();
          break;
        }
        case 'literal':
          sendText(key.text);
          break;
        case 'command':
          vscode.postMessage(activeSection === 'console'
            ? { type: 'consoleCommand', commandId: key.commandId }
            : { type: 'runCommand', commandId: key.commandId, commandArgs: key.commandArgs });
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
        case 'ctrl':
          ctrlActive = !ctrlActive;
          render();
          break;
      }
    }

    function renderRows(rows) {
      const container = document.createElement('div');
      container.style.setProperty('--rows', Math.max(5, rows.length));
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
          if ((key.kind === 'shift' && shiftActive) || (key.kind === 'capsLock' && capsActive) || (key.kind === 'ctrl' && ctrlActive)) {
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

    // Moving the keyboard next to the terminal starts this page again.
    let activeSection = vscode.getState()?.activeSection ?? 'qwerty';
    if (!sections().some(({ id }) => id === activeSection)) {
      activeSection = 'qwerty';
    }

    function openSection(id) {
      activeSection = id;
      ctrlActive = false;
      vscode.setState({ activeSection });
      render();
      if (id === 'console') {
        vscode.postMessage({ type: 'consoleOpen' });
      }
    }

    function render() {
      tabsEl.innerHTML = '';
      sectionsEl.innerHTML = '';
      document.body.classList.toggle('console', activeSection === 'console');

      for (const { id, label, rows } of sections()) {
        const tab = document.createElement('div');
        tab.className = 'tab' + (id === activeSection ? ' active' : '');
        tab.textContent = label;
        tab.addEventListener('click', () => openSection(id));
        tabsEl.appendChild(tab);

        if (id === activeSection) {
          const section = document.createElement('div');
          const navRows = { qwerty: [data.qwertyNav, data.qwertyArrows], console: [data.consoleNav] }[id];
          section.className = 'section active' + (navRows ? ' with-nav' : '');
          section.appendChild(renderRows(rows));
          if (navRows) {
            const navWrap = document.createElement('div');
            navWrap.className = 'nav';
            navRows.forEach((rows) => navWrap.appendChild(renderRows(rows)));
            section.appendChild(navWrap);
          }
          sectionsEl.appendChild(section);
        }
      }

      // Only for languages that games are made in here, since the tabs have little room.
      if (data.hasEngines) {
        const engines = document.createElement('div');
        engines.className = 'tab choose';
        engines.textContent = 'Engines...';
        engines.title = 'Choose which game engines get a tab here';
        engines.addEventListener('click', () => vscode.postMessage({ type: 'chooseEngines' }));
        tabsEl.appendChild(engines);
      }
    }

    function renderSuggestions(batch, suggestions, containerId = 'suggestions', acceptType = 'acceptSuggestion') {
      const container = document.getElementById(containerId);
      container.innerHTML = '';
      if (suggestions.length === 0) {
        const hint = document.createElement('div');
        hint.className = 'hint';
        hint.textContent = 'Suggestions show up here as you type.';
        container.appendChild(hint);
      }
      suggestions.forEach(({ label, detail }) => {
        const btn = document.createElement('button');
        btn.className = 'suggestion';
        btn.textContent = label;
        btn.title = detail ? label + ' - ' + detail : label;
        btn.addEventListener('click', () => vscode.postMessage({ type: acceptType, batch, text: label }));
        container.appendChild(btn);
      });
    }

    function renderProblems({ batch, message, fixes, count }) {
      const container = document.getElementById('problems');
      container.innerHTML = '';
      const text = document.createElement('div');
      text.className = 'message ' + (message ? 'bad' : 'good');
      text.textContent = message ?? (count > 0 ? 'No problems on this line.' : 'No problems found.');
      text.title = text.textContent;
      container.appendChild(text);

      const actions = document.createElement('div');
      actions.className = 'actions';
      const addButton = (className, label, action) => {
        const btn = document.createElement('button');
        btn.className = className;
        btn.textContent = label;
        btn.title = label;
        btn.addEventListener('click', () => vscode.postMessage(action));
        actions.appendChild(btn);
      };
      fixes.forEach((title, index) => addButton('fix', title, { type: 'applyFix', batch, index }));
      if (count > (message ? 1 : 0)) {
        addButton('next', 'Next problem (' + count + ')', { type: 'nextProblem' });
      }
      container.appendChild(actions);
    }

    function renderConsole({ terminal, position, commands }) {
      document.getElementById('consoleLabel').textContent = terminal === undefined ? 'No terminal open' : 'Typing into: ' + (terminal || 'terminal');
      document.getElementById('consoleMove').textContent = position === 'above' ? 'Put terminal beside keys' : 'Put terminal above keys';
      renderSuggestions(0, commands.map((label) => ({ label })), 'commands', 'consoleAccept');
    }
    document.getElementById('consoleMove').addEventListener('click', () => vscode.postMessage({ type: 'consoleMove' }));
    document.getElementById('consoleNew').addEventListener('click', () => vscode.postMessage({ type: 'consoleNew' }));

    // Keys act on the editor, so clicking one shouldn't move focus here: it
    // could arrive after the editor was focused, and the key would be lost.
    document.addEventListener('mousedown', (event) => event.preventDefault());

    window.addEventListener('message', ({ data: message }) => {
      if (message.type === 'suggestions') {
        renderSuggestions(message.batch, message.suggestions);
      } else if (message.type === 'problems') {
        renderProblems(message);
      } else if (message.type === 'console') {
        renderConsole(message);
      } else if (message.type === 'blocks') {
        // Typing sends no new blocks, so only a change of file can move the user off a tab.
        const tabsChanged = data.hasEngines !== message.hasEngines || JSON.stringify(data.packs) !== JSON.stringify(message.packs);
        data.blocks = message.blocks;
        data.math = message.math;
        data.packs = message.packs;
        data.hasEngines = message.hasEngines;
        if (!sections().some(({ id }) => id === activeSection)) {
          activeSection = 'blocks';
        }
        document.getElementById('langLabel').textContent = message.languageLabel;
        if (tabsChanged || activeSection === 'blocks' || activeSection === 'math') {
          render();
        }
      }
    });

    render();
    renderSuggestions(0, []);
    renderProblems({ batch: 0, fixes: [], count: 0 });
    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
}
