// Turns the licence into the format that the installer's licence page shows.
// Used in place of VSCodium's build/windows/rtf/make.sh, which copies the text
// over byte by byte. That garbles every curly quote and dash, and breaks lines
// in the middle of sentences.
//
// node license-rtf.mjs <licence as UTF-8 text> <rtf file to write>
import { readFileSync, writeFileSync } from "node:fs";

const [input, output] = process.argv.slice(2);
const lines = readFileSync(input, "utf8").replace(/^\uFEFF/, "").trimEnd().split(/\r?\n/);

// Lines that were only wrapped to fit 80 columns are one paragraph again, so
// that the installer can wrap them to its own width.
const paragraphs = [];
let previous = "";
for (const line of lines) {
  if (previous.length >= 60 && previous.length <= 80 && /^\S/.test(line)) {
    paragraphs.push(`${paragraphs.pop()} ${line}`);
  } else {
    paragraphs.push(line);
  }
  previous = line;
}

const escape = (text) =>
  text
    .replace(/[\\{}]/g, "\\$&")
    .replace(/\t/g, "\\tab ")
    // A signed 16-bit number, then what to show if it isn't understood.
    .replace(/[^\x00-\x7F]/g, (character) => `\\u${(character.charCodeAt(0) << 16) >> 16}?`);

writeFileSync(
  output,
  [
    "{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0\\fnil\\fcharset0 Consolas;}}",
    "\\viewkind4\\uc1\\pard\\lang1033\\f0\\fs22",
    ...paragraphs.map((paragraph) => `${escape(paragraph)}\\par`),
    "}",
    "",
  ].join("\r\n"),
);
