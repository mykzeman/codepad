// Starts an installed Codepad as a brand new user, opens the on-screen
// keyboard, types with it and checks the result. Needs playwright.
//
// Usage: node smoke-test.mjs <path to Codepad.exe> <screenshot folder>
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron } from "playwright";

const [executablePath, screenshotDir] = process.argv.slice(2).map((path) => resolve(path));
mkdirSync(screenshotDir, { recursive: true });

const home = mkdtempSync(join(tmpdir(), "codepad-test-"));
const project = join(home, "project");
mkdirSync(project);
const file = join(project, "Main.kt");
writeFileSync(file, 'fun main() {\n    println("hi")\n}\n');
writeFileSync(join(project, "Hero.cpp"), "\n");
writeFileSync(join(project, "index.html"), "<title>Live page</title>\n<h1>hi</h1>\n");

const env = { ...process.env };
delete env.NODE_OPTIONS;
const app = await _electron.launch({
  executablePath,
  args: [
    ...(process.platform === "linux" ? ["--no-sandbox"] : []),
    "--disable-gpu",
    `--user-data-dir=${join(home, "data")}`,
    `--extensions-dir=${join(home, "extensions")}`,
    project,
    file,
  ],
  env,
  timeout: 120_000,
});
const window = await app.firstWindow({ timeout: 120_000 });
window.setDefaultTimeout(60_000);
// GitHub's machines run everything as administrator. A popup then says that
// this kind of installation doesn't update, and covers the keyboard's button.
// People close it by clicking next to it.
const popup = window.locator(".context-view", { has: window.locator(".product-name") });
await window.addLocatorHandler(popup, async () => {
  console.log(`Closing a popup: ${(await popup.innerText()).replace(/\s+/g, " ")}`);
  const covered = await popup.boundingBox();
  const editor = await window.locator(".monaco-editor .view-lines").first().boundingBox();
  if (covered && editor) {
    // Under the text, which puts the cursor at its end.
    await window.mouse.click(editor.x + 40, Math.max(covered.y + covered.height, editor.y + 120) + 20);
  }
});
try {
  await window.locator(".monaco-editor .view-line").first().waitFor();
  assert.match(await window.title(), /Codepad/);
  await window.locator('[aria-label*="Open On-Screen Keyboard"]').first().click();

  // The keyboard is a page of its own inside the window.
  let keyboard;
  for (let tries = 0; !keyboard && tries < 60; tries++) {
    for (const frame of window.frames()) {
      if ((await frame.locator("#sections button.key").count().catch(() => 0)) > 0) {
        keyboard = frame;
      }
    }
    await window.waitForTimeout(500);
  }
  assert.ok(keyboard, "the on-screen keyboard didn't open");
  assert.equal(await keyboard.locator("#langLabel").innerText(), "Kotlin");

  for (const key of ["End", "Enter", "v", "a", "l"]) {
    await keyboard.getByRole("button", { name: key, exact: true }).first().click();
  }
  await window.locator(".monaco-editor .view-line", { hasText: /^\s*val$/ }).first().waitFor();
  // Only the Kotlin language server knows what can follow.
  await keyboard.locator("button.suggestion").first().waitFor();
  // A keyword and a space fill in the rest.
  await keyboard.locator('button.key[title="space"]').click();
  await window.locator(".monaco-editor .view-line", { hasText: /^\s*val\sname\s=/ }).first().waitFor();

  // The live browser shows what's typed without saving it.
  const pageText = () =>
    app.evaluate(async ({ webContents }) => {
      const page = webContents.getAllWebContents().find((each) => each.getURL().startsWith("http://live-"));
      return page?.executeJavaScript("document.body?.innerText.trim()");
    });
  const pageShows = async (text) => {
    let shown;
    for (let tries = 0; shown !== text && tries < 60; tries++) {
      await window.waitForTimeout(500);
      shown = await pageText().catch(() => undefined); // It may be reloading.
    }
    assert.equal(shown, text, "the live browser doesn't show the page");
  };
  await window.locator(".explorer-folders-view .monaco-list-row", { hasText: "index.html" }).click();
  await window.locator('.editor-actions [aria-label*="Open Live Browser"]').first().click();
  await pageShows("hi");
  await keyboard.getByRole("button", { name: "x", exact: true }).first().click();
  await pageShows("x\nhi");
  const pageTab = window.locator(".tab", { hasText: "Live page" });
  await pageTab.click({ button: "middle" });
  await pageTab.waitFor({ state: "detached" });

  // Game engines are extensions of their own, which stay out of the way until the user picks them.
  assert.equal(await keyboard.getByText("Unreal", { exact: true }).count(), 0);
  await window.locator(".explorer-folders-view .monaco-list-row", { hasText: "Hero.cpp" }).click();
  await keyboard.locator("#langLabel", { hasText: "C++" }).waitFor();
  assert.equal(await keyboard.getByText("Unreal", { exact: true }).count(), 0);
  await keyboard.getByText("Engines...", { exact: true }).click();
  const engines = window.locator(".quick-input-widget");
  for (const engine of ["Godot", "Unity", "Unreal"]) {
    await engines.locator(".monaco-list-row", { hasText: engine }).waitFor();
  }
  await engines.locator(".monaco-list-row", { hasText: "Unreal" }).click();
  await engines.getByRole("button", { name: "OK" }).click();
  // C++ has no language server here, so this one is predicted.
  for (const key of ["w", "h", "i"]) {
    await keyboard.getByRole("button", { name: key, exact: true }).first().click();
  }
  await keyboard.locator("button.suggestion", { hasText: /^while$/ }).click();
  await window.locator(".monaco-editor .view-line", { hasText: /^while$/ }).first().waitFor();
  await keyboard.getByText("Unreal", { exact: true }).click();
  await keyboard.getByRole("button", { name: "Log", exact: true }).click();
  await window.locator(".monaco-editor .view-line", { hasText: "UE_LOG" }).first().waitFor();

  // Every symbol in the project, found with one button.
  await window.locator('.activitybar [aria-label*="Symbols"]').first().click();
  let symbols;
  for (let tries = 0; !symbols && tries < 60; tries++) {
    for (const frame of window.frames()) {
      if ((await frame.locator("#analyse").count().catch(() => 0)) > 0) {
        symbols = frame;
      }
    }
    await window.waitForTimeout(500);
  }
  assert.ok(symbols, "the symbols list didn't open");
  await symbols.locator("#analyse").click();
  await symbols.locator(".row", { hasText: "main" }).first().waitFor();

  // The console's keys go to a real terminal, which has to be in view.
  await keyboard.getByText("Console", { exact: true }).click();
  await keyboard.getByText("Typing into").waitFor();
  const terminal = window.locator(".editor-instance .terminal-wrapper");
  await terminal.first().waitFor();
  await keyboard.locator("button.suggestion", { hasText: /^ls$/ }).first().waitFor();
  console.log("Codepad started, and the on-screen keyboard, Kotlin support, word prediction, the live browser, game engines, console and the symbols list work.");
} finally {
  await window.screenshot({ path: join(screenshotDir, "codepad.png") });
  await app.close();
}
