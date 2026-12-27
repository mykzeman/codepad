// Checks that a fresh Codepad shows no AI features, and that an AI extension
// still works once someone installs one. When a newer VSCodium brings an AI
// feature that isn't hidden, this fails and names it: see
// patches/user/06-no-built-in-ai.patch. Needs playwright.
//
// Usage: node no-ai-test.mjs <path to Codepad.exe> <screenshot folder>
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron } from "playwright";

const [executablePath, screenshotDir] = process.argv.slice(2).map((path) => resolve(path));
mkdirSync(screenshotDir, { recursive: true });
// For trying this on a development build, whose app is a folder.
const DEV_FOLDER = process.env.CODEPAD_DEV_FOLDER;

const AI = /\b(AI|copilot|(?<!user )agents?|chat|MCP|language models?|claude|codex)\b/i;
const SEARCHES = ["chat", "copilot", "agent", "mcp", "language model", "voice", "prompt"];
// The switch that says AI is off.
const ALLOWED_SETTING = /^Disable AI Features$/i;
// These filter the Extensions view, which is where people can find an AI extension.
const ALLOWED_COMMAND = /^extensions\.actions\.searchByCategory\./;

const home = mkdtempSync(join(tmpdir(), "codepad-test-"));
const project = join(home, "project");
mkdirSync(project);
const file = join(project, "notes.txt");
writeFileSync(file, "hello\n");

// A small AI extension: it finishes lines, and adds a model and a helper to chat.
const extension = join(home, "ai-extension");
mkdirSync(extension);
writeFileSync(
  join(extension, "package.json"),
  JSON.stringify({
    name: "test-ai",
    publisher: "codepad-test",
    version: "1.0.0",
    engines: { vscode: "^1.100.0" },
    main: "./main.js",
    activationEvents: ["onStartupFinished"],
    contributes: {
      languageModelChatProviders: [{ vendor: "test", displayName: "Test AI" }],
      chatParticipants: [{ id: "test.helper", name: "helper", fullName: "Test Helper", description: "Answers" }],
    },
  }),
);
writeFileSync(
  join(extension, "main.js"),
  `const vscode = require("vscode");
exports.activate = () => {
  vscode.lm.registerLanguageModelChatProvider("test", {
    provideLanguageModelChatInformation: async () => [
      { id: "test-1", name: "Test One", family: "test", version: "1", maxInputTokens: 9000, maxOutputTokens: 900, capabilities: { toolCalling: true } },
    ],
    provideLanguageModelChatResponse: async (model, messages, options, progress) =>
      progress.report(new vscode.LanguageModelTextPart("an answer from the model")),
    provideTokenCount: async () => 1,
  });
  vscode.chat.createChatParticipant("test.helper", async (request, context, stream) => {
    const answer = await request.model.sendRequest([vscode.LanguageModelChatMessage.User(request.prompt)]);
    for await (const text of answer.text) stream.markdown("Test Helper has " + text);
  });
  vscode.languages.registerInlineCompletionItemProvider({ pattern: "**/*.txt" }, {
    provideInlineCompletionItems: (document, position) => [
      new vscode.InlineCompletionItem(" suggested by the test AI", new vscode.Range(position, position)),
    ],
  });
};
`,
);

const env = { ...process.env };
delete env.NODE_OPTIONS;

async function withCodepad(name, args, check) {
  // Otherwise the test folder may start out as one that isn't trusted.
  mkdirSync(join(home, name, "data", "User"), { recursive: true });
  writeFileSync(join(home, name, "data", "User", "settings.json"), '{ "security.workspace.trust.enabled": false }');

  const app = await _electron.launch({
    executablePath,
    args: [
      ...(DEV_FOLDER ? [DEV_FOLDER] : []),
      ...(process.platform === "linux" ? ["--no-sandbox"] : []),
      "--disable-gpu",
      `--user-data-dir=${join(home, name, "data")}`,
      `--extensions-dir=${join(home, name, "extensions")}`,
      ...args,
      project,
      file,
    ],
    env,
    timeout: 120_000,
  });
  const window = await app.firstWindow({ timeout: 120_000 });
  window.setDefaultTimeout(30_000);
  // On GitHub's machines, a popup about updates covers part of the window: see
  // smoke-test.mjs. Clicking the end of the file closes it.
  const popup = window.locator(".context-view", { has: window.locator(".product-name") });
  await window.addLocatorHandler(popup, async () => {
    const covered = await popup.boundingBox();
    const editor = await window.locator(".monaco-editor .view-lines").first().boundingBox();
    if (covered && editor) {
      await window.mouse.click(editor.x + 40, Math.max(covered.y + covered.height, editor.y + 120) + 20);
    }
  });
  try {
    await window.locator(".monaco-editor .view-line").first().waitFor();
    // Extensions, and what they add, come in after the window.
    await window.waitForTimeout(8_000);
    // Closes the popup now, if it is there: doing it later would also close what is being tested.
    await window.locator(".monaco-editor .view-line").first().click();
    await check(window);
  } finally {
    await window.screenshot({ path: join(screenshotDir, `${name}.png`) });
    await app.close();
  }
}

const labels = (rows) => rows.evaluateAll((all) => all.map((row) => row.getAttribute("aria-label") ?? row.textContent ?? ""));

async function openChat(window) {
  await window.keyboard.press("Control+Alt+I");
  await window.waitForTimeout(3_000);
}

await withCodepad("fresh", [], async (window) => {
  const found = [];
  const look = (where, texts) => {
    const seen = new Set(texts);
    found.push(...[...seen].filter((text) => AI.test(text)).map((text) => `${where}: ${text}`));
    return seen.size;
  };

  // Everything that is on the screen, by the names that screen readers read out.
  const names = (await labels(window.locator("[aria-label]"))).filter((name) => !DEV_FOLDER || !name.includes(DEV_FOLDER));
  assert.ok(look("On the screen", names) > 20, "found nothing on the screen");

  // The command palette leaves out what is turned off.
  for (const search of SEARCHES) {
    await window.keyboard.press("F1");
    await window.locator(".quick-input-widget input[type=text]").first().fill(`>${search}`);
    await window.waitForTimeout(700);
    look("Command palette", await labels(window.locator(".quick-input-list .monaco-list-row")));
    await window.keyboard.press("Escape");
  }

  await window.keyboard.press("Control+,");
  const settingsSearch = window.locator(".settings-editor .suggest-input-container .monaco-editor").first();
  await settingsSearch.waitFor();
  for (const search of SEARCHES) {
    await settingsSearch.click();
    await window.keyboard.press("Control+A");
    await window.keyboard.type(search);
    await window.waitForTimeout(2_000);
    const settings = await window.locator(".settings-editor .setting-item-title").evaluateAll((all) =>
      all.map((title) => ({
        category: title.querySelector(".setting-item-category")?.textContent ?? "",
        label: title.querySelector(".setting-item-label")?.textContent ?? "",
      })),
    );
    look("Settings", settings.filter(({ label }) => !ALLOWED_SETTING.test(label)).map(({ category, label }) => `${category}${label}`));
  }
  assert.ok((await window.locator(".settings-editor .setting-item-title").count()) > 0, "the search in Settings found nothing");

  await window.keyboard.press("Control+K");
  await window.keyboard.press("Control+S");
  const keysSearch = window.locator(".keybindings-header input").first();
  await keysSearch.waitFor();
  const keyRows = window.locator(".keybindings-editor .monaco-list-row");
  await keysSearch.fill("copy");
  await window.waitForTimeout(1_000);
  assert.ok((await keyRows.count()) > 0, "the search in Keyboard Shortcuts found nothing");
  for (const search of SEARCHES) {
    await keysSearch.fill(search);
    await window.waitForTimeout(1_000);
    // Only the name: what follows the first comma is the shortcut and when it works.
    const commands = (await labels(keyRows)).map((label) => label.split(", ")[0]);
    look("Keyboard Shortcuts", commands.filter((command) => !ALLOWED_COMMAND.test(command)));
  }

  await openChat(window);
  if (await window.locator(".interactive-session").first().isVisible()) {
    found.push("Ctrl+Alt+I opens the chat");
  }

  assert.deepEqual([...new Set(found)], [], "a fresh Codepad shows AI features");
});
console.log("A fresh Codepad shows no AI features.");

await withCodepad("with-ai-extension", [`--extensionDevelopmentPath=${extension}`], async (window) => {
  await window.locator(".monaco-editor .view-line").first().click();
  await window.keyboard.press("Control+End");
  await window.keyboard.type("x");
  await window.locator(".monaco-editor", { hasText: "suggested by the test AI" }).first().waitFor();

  await openChat(window);
  const input = window.locator(".interactive-session .interactive-input-editor .view-lines, .interactive-session .monaco-editor .view-lines").first();
  await input.waitFor();
  await input.click();
  await window.keyboard.type("@helper hi ", { delay: 50 });
  await window.waitForTimeout(700);
  await window.keyboard.press("Enter");
  await window.locator(".interactive-session", { hasText: "Test Helper has an answer from the model" }).first().waitFor();
});
console.log("An AI extension that someone installs works: suggestions, chat and its model.");
