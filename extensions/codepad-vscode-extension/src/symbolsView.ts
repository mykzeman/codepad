import * as vscode from "vscode";
import { locateName, searchProjectSymbols, type SymbolGroup } from "@codepad/symbol-maker";
import { analyseProject, countOf, type Analysis } from "./projectAnalysis";

const VIEW_ID = "codepad.symbols";
const PAGE_SIZE = 100;
const PROGRESS_INTERVAL_MS = 100;

interface SymbolsMessage {
  readonly type: "ready" | "analyse" | "stop" | "openFolder" | "search" | "open";
  readonly text?: string;
  readonly group?: SymbolGroup;
  readonly limit?: number;
  /** Which list a clicked row came from, and its place in that. */
  readonly batch?: number;
  readonly index?: number;
}

/**
 * The sidebar's list of every symbol in the project. Everything works by
 * clicking, including the search: the on-screen keyboard can only type into
 * files, so the view has letters of its own.
 */
class SymbolsView implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private running: vscode.CancellationTokenSource | undefined;
  private analysis: Analysis | undefined;
  private search: Pick<SymbolsMessage, "text" | "group" | "limit"> = {};
  private batch = 0;
  private shown: Analysis["symbols"] = [];

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.onDidReceiveMessage((message: SymbolsMessage) => {
      this.handle(message).catch((error: unknown) => {
        console.error("Codepad: the symbols list failed", error);
        void vscode.window.showErrorMessage(`Codepad: ${error instanceof Error ? error.message : String(error)}`);
      });
    });
    view.onDidDispose(() => (this.view = undefined));
    view.webview.html = symbolsHtml();
  }

  async analyse(): Promise<void> {
    if (this.view) {
      this.view.show(true);
    } else {
      await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
    }
    if (this.running) {
      return;
    }
    if (!vscode.workspace.workspaceFolders?.length) {
      this.showState();
      return;
    }

    const running = new vscode.CancellationTokenSource();
    this.running = running;
    this.showState();
    let lastReport = 0;
    try {
      const analysis = await analyseProject((done, total) => {
        if (Date.now() - lastReport >= PROGRESS_INTERVAL_MS) {
          lastReport = Date.now();
          this.post({ type: "progress", text: total === 0 ? "Looking for files..." : `Reading file ${done.toLocaleString()} of ${total.toLocaleString()}...` });
        }
      }, running.token);
      if (analysis) {
        this.analysis = analysis;
        this.search = {};
      }
    } finally {
      this.running = undefined;
      running.dispose();
      this.showState();
      this.showResults();
    }
  }

  private async handle(message: SymbolsMessage): Promise<void> {
    switch (message.type) {
      case "ready":
        this.showState();
        this.showResults();
        break;
      case "analyse":
        await this.analyse();
        break;
      case "stop":
        this.running?.cancel();
        break;
      case "openFolder":
        await vscode.commands.executeCommand("workbench.action.files.openFolder");
        break;
      case "search":
        this.search = { text: message.text, group: message.group, limit: message.limit };
        this.showResults();
        break;
      case "open":
        if (message.batch === this.batch && message.index !== undefined) {
          await openSymbol(this.shown[message.index]);
        }
        break;
    }
  }

  private showState(): void {
    const { analysis } = this;
    this.post({
      type: "state",
      hasFolder: Boolean(vscode.workspace.workspaceFolders?.length),
      isRunning: this.running !== undefined,
      summary: analysis && `${countOf(analysis.symbols.length, "symbol")} in ${countOf(analysis.fileCount, "file")}`,
      notes: analysis?.notes ?? [],
    });
  }

  private showResults(): void {
    if (!this.analysis) {
      return;
    }
    const { limit = PAGE_SIZE, text = "", group } = this.search;
    const { matches, total, counts, next } = searchProjectSymbols(this.analysis.symbols, { text, group }, limit);
    this.shown = matches;
    this.post({
      type: "results",
      batch: ++this.batch,
      text,
      group,
      total,
      counts,
      next,
      nextLimit: limit + PAGE_SIZE,
      rows: matches.map(({ name, kind, container, file, line }) => ({
        name,
        kind: kind.replace(/(?<=[a-z])(?=[A-Z])/g, " ").toLowerCase() + (container ? ` in ${container}` : ""),
        place: file + (line === undefined ? "" : `:${line + 1}`),
      })),
    });
  }

  private post(message: object): void {
    void this.view?.webview.postMessage(message);
  }
}

async function openSymbol(symbol: Analysis["symbols"][number] | undefined): Promise<void> {
  if (!symbol) {
    return;
  }
  let document: vscode.TextDocument;
  try {
    document = await vscode.workspace.openTextDocument(symbol.uri);
  } catch {
    void vscode.window.showWarningMessage(`Codepad: ${symbol.file} can't be opened. Analyse again to update the list.`);
    return;
  }
  const lines = Array.from({ length: document.lineCount }, (_, i) => document.lineAt(i).text);
  const place = locateName(lines, symbol.name, symbol.line);
  if (!place) {
    void vscode.window.showWarningMessage(`Codepad: "${symbol.name}" isn't in ${symbol.file} any more. Analyse again to update the list.`);
  }
  const position = new vscode.Position(place?.line ?? 0, place?.character ?? 0);
  const editor = await vscode.window.showTextDocument(document, { selection: new vscode.Range(position, position) });
  editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}

export function registerSymbolsView(context: vscode.ExtensionContext): void {
  const view = new SymbolsView();
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW_ID, view, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand("codepad.analyseSymbols", () => view.analyse()),
  );
}

function symbolsHtml(): string {
  const nonce = crypto.randomUUID();
  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<title>Codepad Symbols</title>
<style>
  body { font-family: var(--vscode-font-family); font-size: 13px; padding: 10px; color: var(--vscode-foreground); }
  [hidden] { display: none !important; }
  button { font-family: inherit; font-size: 13px; cursor: pointer; background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: 1px solid var(--vscode-button-border, transparent); border-radius: 4px; }
  button:hover { background: var(--vscode-button-secondaryHoverBackground); }
  button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
  button:disabled { opacity: 0.3; cursor: default; }
  button.primary, button.active { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  button.primary:hover, button.active:hover { background: var(--vscode-button-hoverBackground); }
  button.primary { width: 100%; min-height: 40px; font-size: 14px; }
  p { margin: 8px 0; line-height: 1.4; }
  .quiet { color: var(--vscode-descriptionForeground); font-size: 12px; }
  .groups { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 4px; margin: 10px 0; }
  .groups button { min-height: 34px; }
  input { width: 100%; box-sizing: border-box; padding: 7px 8px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, var(--vscode-widget-border, transparent)); border-radius: 4px; font-size: 14px; }
  .letters { display: grid; grid-template-columns: repeat(auto-fill, minmax(30px, 1fr)); gap: 3px; margin: 6px 0 10px; }
  .letters button { height: 32px; padding: 0; }
  .letters .wide { grid-column: span 2; }
  .row { display: block; width: 100%; padding: 6px 8px; margin-bottom: 3px; text-align: left; overflow: hidden; }
  .row div { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .row .name { font-family: var(--vscode-editor-font-family); font-size: 14px; }
  .row .about { opacity: 0.75; font-size: 12px; }
</style>
</head>
<body>
  <button class="primary" id="analyse"></button>
  <p id="status" role="status"></p>
  <div id="notes" class="quiet"></div>
  <div id="results" hidden>
    <div class="groups" id="groups" role="group" aria-label="Kind of symbol"></div>
    <input type="text" id="search" placeholder="Search names" aria-label="Search names" autocomplete="off" spellcheck="false">
    <div class="letters" id="letters" role="group" aria-label="Letters to search with"></div>
    <div id="rows"></div>
    <button class="primary" id="more" hidden>Show more</button>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const $ = (id) => document.getElementById(id);
    const GROUPS = [[undefined, 'All'], ['functions', 'Functions'], ['types', 'Classes'], ['variables', 'Variables'], ['other', 'Other']];
    let state = { hasFolder: true, isRunning: false, notes: [] };
    let group;
    let nextLimit;

    function search(limit) {
      vscode.postMessage({ type: 'search', text: $('search').value, group, limit });
    }

    function setText(text) {
      $('search').value = text;
      search();
    }

    function button(parent, label, onClick, className) {
      const element = document.createElement('button');
      element.textContent = label;
      element.className = className ?? '';
      element.addEventListener('click', onClick);
      parent.appendChild(element);
      return element;
    }

    // Made once, so that they never move under the pointer.
    const letters = [...'abcdefghijklmnopqrstuvwxyz0123456789_'].map((letter) => {
      const element = button($('letters'), letter, () => setText($('search').value + letter));
      return { letter, element };
    });
    const erase = button($('letters'), 'Back', () => setText($('search').value.slice(0, -1)), 'wide');
    const clear = button($('letters'), 'Clear', () => setText(''), 'wide');
    const groups = GROUPS.map(([id, label]) => ({
      id,
      label,
      element: button($('groups'), label, () => { group = id; search(); }),
    }));

    $('search').addEventListener('input', () => search());
    $('more').addEventListener('click', () => search(nextLimit));
    $('analyse').addEventListener('click', () => {
      vscode.postMessage({ type: !state.hasFolder ? 'openFolder' : state.isRunning ? 'stop' : 'analyse' });
    });

    function renderState() {
      $('analyse').textContent = !state.hasFolder ? 'Open a folder' : state.isRunning ? 'Stop' : state.summary ? 'Analyse again' : 'Analyse all symbols';
      $('status').textContent = !state.hasFolder
        ? 'Open your project first, then Codepad can list its symbols.'
        : state.isRunning ? 'Looking for files...'
        : state.summary ?? 'Lists every function, class and variable in your project. Pick one to go to it.';
      $('notes').replaceChildren(...(state.isRunning ? [] : state.notes).map((note) => {
        const element = document.createElement('p');
        element.textContent = note;
        return element;
      }));
      $('results').hidden = state.isRunning || !state.summary;
    }

    function renderResults(message) {
      group = message.group;
      nextLimit = message.nextLimit;
      // A slow answer mustn't undo what was typed since.
      if (document.activeElement !== $('search')) {
        $('search').value = message.text;
      }
      const all = Object.values(message.counts).reduce((sum, count) => sum + count, 0);
      for (const { id, label, element } of groups) {
        element.textContent = label + ' (' + (id ? message.counts[id] : all).toLocaleString() + ')';
        element.className = id === group ? 'active' : '';
        element.setAttribute('aria-pressed', String(id === group));
        element.hidden = id === 'other' && id !== group && message.counts.other === 0;
      }
      for (const { letter, element } of letters) {
        element.disabled = !message.next.includes(letter);
      }
      erase.disabled = clear.disabled = message.text === '';

      $('rows').replaceChildren();
      message.rows.forEach(({ name, kind, place }, index) => {
        const row = button($('rows'), '', () => vscode.postMessage({ type: 'open', batch: message.batch, index }), 'row');
        row.title = name + '\\n' + kind + '\\n' + place;
        for (const [className, text] of [['name', name], ['about', kind], ['about', place]]) {
          const line = document.createElement('div');
          line.className = className;
          line.textContent = text;
          row.appendChild(line);
        }
      });
      if (message.total === 0) {
        const none = document.createElement('p');
        none.textContent = 'Nothing found.';
        $('rows').appendChild(none);
      }
      $('more').hidden = message.rows.length >= message.total;
      $('more').textContent = 'Show more (' + (message.total - message.rows.length).toLocaleString() + ' left)';
    }

    window.addEventListener('message', ({ data: message }) => {
      if (message.type === 'state') {
        state = message;
        renderState();
      } else if (message.type === 'progress' && state.isRunning) {
        $('status').textContent = message.text;
      } else if (message.type === 'results') {
        renderResults(message);
      }
    });

    renderState();
    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
}
