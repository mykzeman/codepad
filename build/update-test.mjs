// Installs Codepad, offers it an update, and checks that it says so, installs
// it and starts again. Windows only, and not as administrator, since Codepad
// doesn't update itself then. Needs playwright.
//
// It does that in three ways:
//   in-use            with a project, the keyboard, a terminal and the live
//                     browser open
//   leftover          with something that Codepad started still running
//   opened-too-early  with Codepad closed and opened again before it's done
//
// The update is the same installer under a higher version number, served from
// this computer. The installed copy is changed to look for updates here, and
// the update puts that file back, which shows that it was really installed.
//
// Usage: node update-test.mjs <CodepadUserSetup.exe> <screenshot folder> [way...]
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [setup, screenshotDir] = process.argv.slice(2, 4).map((path) => resolve(path));
const ways = process.argv.length > 4 ? process.argv.slice(4) : ["in-use", "leftover", "opened-too-early"];
mkdirSync(screenshotDir, { recursive: true });

// Started on behalf of another user, these can still point at the first one's.
const home = userInfo().homedir;
const local = join(home, "AppData", "Local");
const temp = join(local, "Temp");
mkdirSync(temp, { recursive: true });
Object.assign(process.env, {
  USERNAME: userInfo().username,
  USERPROFILE: home,
  APPDATA: join(home, "AppData", "Roaming"),
  LOCALAPPDATA: local,
  TEMP: temp,
  TMP: temp,
});
delete process.env.NODE_OPTIONS;
const { _electron } = await import("playwright");

const step = (text) => console.log(`${new Date().toISOString().slice(11, 19)} ${text}`);
const processes = () => [
  ...execFileSync("tasklist", ["/FI", "IMAGENAME eq Codepad.exe", "/FO", "CSV", "/NH"], { encoding: "utf8" }).matchAll(/^"Codepad\.exe","(\d+)"/gim),
].map((match) => match[1]);

step(`Installing Codepad for ${home}`);
execFileSync(setup, ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/MERGETASKS=!runcode"], { timeout: 600_000 });
const folder = join(local, "Programs", "Codepad");
const productFile = join(folder, "resources", "app", "product.json");
const product = JSON.parse(readFileSync(productFile, "utf8"));
// VSCodium's own feed would replace Codepad with VSCodium.
assert.match(product.updateUrl, /^https:\/\/raw\.githubusercontent\.com\/mykzeman\/codepad\//);
assert.match(product.downloadUrl, /^https:\/\/github\.com\/mykzeman\/codepad\//);
const { version } = JSON.parse(readFileSync(join(folder, "resources", "app", "package.json"), "utf8"));
const newer = version.replace(/^(\d+\.\d+\.)(\d+).*/, (_, start, patch) => `${start}${Number(patch) + 1}`);

const server = createServer((request, response) => {
  step(`Codepad asked for ${request.url}`);
  if (request.url === "/setup.exe") {
    response.setHeader("Content-Length", statSync(setup).size);
    createReadStream(setup).pipe(response);
    return;
  }
  response.setHeader("Content-Type", "application/json");
  response.end(JSON.stringify(request.url === "/stable/win32/x64/user/latest.json" ? {
    url: `http://127.0.0.1:${server.address().port}/setup.exe`,
    name: newer,
    version: createHash("sha1").update(newer).digest("hex"),
    productVersion: `${newer}.0`,
    timestamp: String(Date.now()),
    sha256hash: createHash("sha256").update(readFileSync(setup)).digest("hex"),
  } : {}));
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const codepad = join(folder, "Codepad.exe");
const start = (args, env = {}) => {
  const child = spawn(codepad, args, { detached: true, stdio: "ignore", env: { ...process.env, ...env } });
  child.on("error", (error) => step(`Couldn't open Codepad: ${error.message}`));
  child.on("exit", (code) => step(`Process ${child.pid} ended with ${code}`));
  child.unref();
  return child;
};
const stop = () => {
  try {
    execFileSync("taskkill", ["/F", "/IM", "Codepad.exe"], { stdio: "ignore" });
  } catch {
    // Nothing was running.
  }
};

// What to look at when an update gets stuck.
const describe = () => {
  const list = "Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'codepad|inno_updater|setup' } | ForEach-Object { \"$($_.ProcessId) from $($_.ParentProcessId) at $($_.CreationDate.ToString('HH:mm:ss')): $($_.CommandLine)\" }";
  console.log(execFileSync("powershell", ["-NoProfile", "-Command", list], { encoding: "utf8" }).trim().replace(/^(.{400}).*$/gm, "$1..."));
};
const updaterLog = () => {
  for (const name of readdirSync(temp).filter((each) => /inno.updater.*\.log$/i.test(each))) {
    console.log(`${name}:\n${readFileSync(join(temp, name), "utf8").split("\n").slice(-40).join("\n")}`);
  }
};

async function update(name, args, close) {
  step(`${name}: starting Codepad ${version}, with ${newer} on offer`);
  writeFileSync(productFile, JSON.stringify({ ...product, updateUrl: `http://127.0.0.1:${server.address().port}` }));
  const app = await _electron.launch({ executablePath: codepad, args: ["--disable-gpu", ...args], timeout: 120_000 });
  const window = await app.firstWindow({ timeout: 120_000 });
  let before = [];
  try {
    const notice = window.locator(".notification-list-item", { hasText: "A new version of Codepad is ready" });
    await notice.waitFor({ timeout: 480_000 });
    step("Codepad says that there is an update");
    await window.screenshot({ path: join(screenshotDir, `${name}.png`) });
    before = await close(app, window, notice);
  } catch (error) {
    await window.screenshot({ path: join(screenshotDir, `${name}-failed.png`) }).catch(() => {});
    throw error;
  }

  step("Codepad closed to update");
  const installed = () => {
    try {
      return JSON.parse(readFileSync(productFile, "utf8")).updateUrl === product.updateUrl;
    } catch {
      return false; // halfway through being replaced
    }
  };
  const restarted = () => processes().some((id) => !before.includes(id));
  const started = Date.now();
  let described = 0;
  while (!(installed() && restarted()) && Date.now() < started + 180_000) {
    if (Date.now() > started + 15_000 * 3 ** described) {
      described++;
      describe();
    }
    await sleep(1000);
  }
  if (!installed() || !restarted()) {
    describe();
    updaterLog();
  }
  assert.ok(installed(), "the update wasn't installed");
  assert.ok(restarted(), "Codepad didn't start again");
  // It has to stay open too.
  await sleep(10_000);
  assert.ok(restarted(), "Codepad started again, but closed");
  step(`${name}: Codepad installed the update and started again.`);
  stop();
  await sleep(5000);
}

try {
  const restartNow = async (window, notice) => {
    const before = processes();
    const closed = window.waitForEvent("close", { timeout: 60_000 });
    await notice.getByRole("button", { name: "Restart Now" }).click();
    await closed;
    return before;
  };
  if (ways.includes("in-use")) {
    const project = join(home, "project");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "Main.kt"), "fun main() {\n}\n");
    writeFileSync(join(project, "index.html"), "<title>Live page</title>\n<h1>hi</h1>\n");
    const settings = join(process.env.APPDATA, "Codepad", "User");
    mkdirSync(settings, { recursive: true });
    writeFileSync(join(settings, "settings.json"), JSON.stringify({ "security.workspace.trust.enabled": false }));
    await update("in-use", [project, join(project, "Main.kt")], async (_, window, notice) => {
      await window.locator('[aria-label*="Open On-Screen Keyboard"]').first().click();
      await window.locator(".explorer-folders-view .monaco-list-row", { hasText: "index.html" }).click();
      await window.locator('.editor-actions [aria-label*="Open Live Browser"]').first().click();
      await window.locator(".tab", { hasText: "Live page" }).waitFor({ timeout: 60_000 });
      await window.keyboard.press("Control+Shift+Backquote");
      await window.locator(".terminal-wrapper .xterm-screen").first().waitFor({ timeout: 60_000 });
      await sleep(5000);
      await window.keyboard.type("ping -t 127.0.0.1\r");
      await sleep(3000);
      await window.screenshot({ path: join(screenshotDir, "in-use-open.png") });
      describe();
      return restartNow(window, notice);
    });
  }
  if (ways.includes("leftover")) {
    await update("leftover", [], async (_, window, notice) => {
      const leftover = start(["-e", "setInterval(() => {}, 1000)"], { ELECTRON_RUN_AS_NODE: "1" });
      step(`Process ${leftover.pid} keeps Codepad.exe in use`);
      await sleep(1000);
      assert.ok(processes().includes(String(leftover.pid)));
      return restartNow(window, notice);
    });
  }
  if (ways.includes("opened-too-early")) {
    await update("opened-too-early", [], async (app, window) => {
      // Has the updater wait for it, so that it isn't over before Codepad is
      // opened again.
      const leftover = start(["-e", "setInterval(() => {}, 1000)"], { ELECTRON_RUN_AS_NODE: "1" });
      const before = processes();
      const closed = window.waitForEvent("close", { timeout: 60_000 });
      app.evaluate(({ app }) => app.quit()).catch(() => {}); // it's gone before it can answer
      await closed;
      await sleep(5000);
      const early = start(["--disable-gpu"]);
      step(`Opened Codepad again as process ${early.pid}`);
      await sleep(8000);
      leftover.kill();
      return [...before, String(early.pid)];
    });
  }
} finally {
  // Whatever is left running would keep this from ending.
  stop();
  server.close();
}
process.exit(0);
