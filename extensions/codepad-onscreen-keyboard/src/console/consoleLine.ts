/** What Ctrl and a key send to a terminal: Ctrl+C is character 3. Keys without one send themselves. */
export function controlCharacter(text: string): string {
  return /^[a-z[\\\]^_]$/i.test(text) ? String.fromCharCode(text.toUpperCase().charCodeAt(0) & 0x1f) : text;
}

/**
 * The command being typed, worked out from the keys pressed, since a terminal
 * doesn't say what's on its line. Keys like Tab and ↑ let the shell change
 * the line, so after one the text is unknown until the next command.
 */
export class ConsoleLine {
  private text: string | undefined = "";

  /** Undefined when it can't be known. */
  get current(): string | undefined {
    return this.text;
  }

  reset(): void {
    this.text = "";
  }

  type(typed: string): void {
    for (const character of typed) {
      if (character === "\r" || character === "\x03") {
        this.text = "";
      } else if (character === "\x7f") {
        this.text = this.text && [...this.text].slice(0, -1).join("");
      } else if (character < " ") {
        this.text = undefined;
      } else if (this.text !== undefined) {
        this.text += character;
      }
    }
  }
}
