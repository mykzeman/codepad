/** What the open project has that commands can be offered for. */
export interface ConsoleProject {
  /** Names of the files and folders at the top of the project. */
  readonly topLevel: readonly string[];
  /** Script names from package.json. */
  readonly npmScripts: readonly string[];
  /** The file being edited, relative to the project. */
  readonly openFile?: string;
  readonly isWindows: boolean;
}

/** Names come from the project's files, and mustn't be able to add commands of their own. */
const SAFE_SCRIPT = /^[\w:.][\w:.-]*$/;
const SAFE_PATH = /^[\p{L}\p{N}_./\\][\p{L}\p{N}_./\\ -]*$/u;

/** Commands that fit the project, likeliest first. */
export function projectCommands({ topLevel, npmScripts, openFile, isWindows }: ConsoleProject): string[] {
  const has = (name: string) => topLevel.includes(name);
  const commands: string[] = [];

  if (openFile && SAFE_PATH.test(openFile)) {
    const path = openFile.includes(" ") ? `"${openFile}"` : openFile;
    if (openFile.endsWith(".py")) {
      commands.push(`${isWindows ? "python" : "python3"} ${path}`);
    } else if (/\.[cm]?js$/.test(openFile)) {
      commands.push(`node ${path}`);
    } else if (openFile.endsWith(".java")) {
      commands.push(`java ${path}`);
    }
  }
  const gradlew = isWindows ? "gradlew.bat" : "gradlew";
  if (has(gradlew)) {
    const gradle = isWindows ? ".\\gradlew" : "./gradlew";
    commands.push(`${gradle} build`, `${gradle} run`, `${gradle} test`);
  }
  if (has("pom.xml")) {
    commands.push("mvn package", "mvn test");
  }
  if (has("package.json")) {
    commands.push(...npmScripts.filter((name) => SAFE_SCRIPT.test(name)).map((name) => `npm run ${name}`), "npm install");
  }
  if (has("requirements.txt")) {
    commands.push("pip install -r requirements.txt");
  }
  if (topLevel.some((name) => /\.(sln|slnx|csproj)$/.test(name))) {
    commands.push("dotnet build", "dotnet run");
  }
  if (has("CMakeLists.txt")) {
    commands.push("cmake -B build", "cmake --build build");
  }
  if (has(".git")) {
    commands.push("git status", "git add .", 'git commit -m "', "git pull", "git push", "git diff", "git log --oneline");
  }
  return commands;
}

const EVERYWHERE = ["ls", "cd ..", "cd ", "mkdir ", "git clone ", "git init"];

/** Commands that carry on from `line`: first those used before, latest first. */
export function suggestCommands(
  line: string | undefined,
  recent: readonly string[],
  project: readonly string[],
  limit: number,
): string[] {
  if (line === undefined) {
    return [];
  }
  const commands = new Set([...recent, ...project, ...EVERYWHERE]);
  return [...commands].filter((command) => command !== line && command.startsWith(line)).slice(0, limit);
}

/**
 * Puts a command at the front of the recent ones. Any with line breaks are
 * left out: filling one in would run it. So are those given up with Ctrl+C,
 * which some shells report too, with a ^C at the end.
 */
export function rememberCommand(recent: readonly string[], command: string, limit = 50): string[] {
  const text = command.trim();
  if (!text || text.endsWith("^C") || /\p{Cc}/u.test(text)) {
    return [...recent];
  }
  return [text, ...recent.filter((other) => other !== text)].slice(0, limit);
}
