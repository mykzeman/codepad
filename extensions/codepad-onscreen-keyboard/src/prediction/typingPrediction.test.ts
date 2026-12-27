import test from "node:test";
import assert from "node:assert/strict";
import { isProse, learnWord, predictWords, type LearnedWords } from "./typingPrediction";

const NONE: LearnedWords = { words: {}, pairs: {} };

function predict(languageId: string, before: string, text = "", learned = NONE): string[] {
  return predictWords({ languageId, before, text, learned, limit: 6 });
}

test("finishes a language's own keywords, and no other's", () => {
  assert.deepEqual(predict("cpp", "    whi"), ["while"]);
  assert.deepEqual(predict("lua", "loc"), ["local"]);
  assert.deepEqual(predict("lua", "whe"), []);
  assert.deepEqual(predict("python", "eli"), ["elif"]);
});

test("offers English in comments, strings and text files, but not in code", () => {
  assert.ok(predict("cpp", "// bec").includes("because"));
  assert.ok(predict("cpp", 'print("bec').includes("because"));
  assert.ok(predict("plaintext", "Bec").includes("Because"));
  assert.deepEqual(predict("cpp", "bec"), []);
});

test("isProse() knows comments and open strings", () => {
  assert.ok(isProse("python", "x = 1  # the"));
  assert.ok(isProse("lua", "-- the"));
  assert.ok(isProse("java", "   * the"));
  assert.ok(!isProse("c", "#incl"));
  assert.ok(!isProse("cpp", 'f("http://a", '));
  assert.ok(!isProse("cpp", 'char c = \'"\'; int '));
  assert.ok(!isProse("c", "a = b * c"));
});

test("learned words come first, most used first, with their capitals", () => {
  let learned = learnWord(NONE, "int playerHealth");
  learned = learnWord(learned, "int playerName");
  learned = learnWord(learned, "playerName");
  assert.deepEqual(predict("cpp", "play", "", learned), ["playerName", "playerHealth"]);
});

test("after a space, offers what came next before", () => {
  const file = "public static void a()\npublic static int b()\npublic class C\npublic. x";
  assert.deepEqual(predict("java", "    public ", file), ["static", "class"]);
  assert.deepEqual(predict("java", "public ", "", learnWord(NONE, "public final")), ["final"]);
  assert.deepEqual(predict("java", "", file), []);
  assert.deepEqual(predict("java", "a + ", file), []);
});

test("learning stays small, and survives words like constructor", () => {
  let learned = NONE;
  for (let i = 0; i < 30; i++) {
    learned = learnWord(learned, `word${i}`, 10);
  }
  assert.ok(Object.keys(learned.words).length <= 10);
  assert.ok("word29" in learned.words);
  assert.equal(learnWord(NONE, "constructor").words.constructor, 1);
  assert.deepEqual(predict("constructor", "ret"), []);
});
