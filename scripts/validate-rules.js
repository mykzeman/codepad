#!/usr/bin/env node
// Validates every extensions/codepad-rules/*.json file against the shape
// required by schema/language-rules.schema.json, and every language pack that
// an extension here contributes against schema/language-pack.schema.json. Deliberately dependency-free
// (no ajv) since this repo has no package.json/toolchain yet.

const fs = require("fs");
const path = require("path");

const extensionsDir = path.join(__dirname, "..", "extensions");
const rulesDir = path.join(extensionsDir, "codepad-rules");

function fail(errors, msg) {
  errors.push(msg);
}

function isNonEmptyString(v) {
  return typeof v === "string" && v.length > 0;
}

function validateModifierGroup(group, where, errors) {
  if (!isNonEmptyString(group.id)) fail(errors, `${where}.id must be a non-empty string`);
  if (!isNonEmptyString(group.label)) fail(errors, `${where}.label must be a non-empty string`);
  if (group.multiple !== undefined && typeof group.multiple !== "boolean") {
    fail(errors, `${where}.multiple must be a boolean if present`);
  }
  if (!Array.isArray(group.options) || group.options.length === 0) {
    fail(errors, `${where}.options must be a non-empty array`);
    return;
  }
  group.options.forEach((opt, i) => {
    const w = `${where}.options[${i}]`;
    if (!isNonEmptyString(opt.id)) fail(errors, `${w}.id must be a non-empty string`);
    if (!isNonEmptyString(opt.label)) fail(errors, `${w}.label must be a non-empty string`);
    if (typeof opt.text !== "string") fail(errors, `${w}.text must be a string`);
  });
}

function validateBlocks(blocks, errors) {
  if (!Array.isArray(blocks)) {
    fail(errors, "blocks must be an array");
  } else {
    blocks.forEach((block, i) => {
      const where = `blocks[${i}]`;
      if (!isNonEmptyString(block.id)) fail(errors, `${where}.id must be a non-empty string`);
      if (!isNonEmptyString(block.label)) fail(errors, `${where}.label must be a non-empty string`);
      if (!isNonEmptyString(block.template)) fail(errors, `${where}.template must be a non-empty string`);
    });
  }
}

function validateSymbolKinds(symbolKinds, errors) {
  if (!Array.isArray(symbolKinds)) {
    fail(errors, "symbolKinds must be an array");
  } else {
    symbolKinds.forEach((kind, i) => {
      const where = `symbolKinds[${i}]`;
      if (!isNonEmptyString(kind.id)) fail(errors, `${where}.id must be a non-empty string`);
      if (!isNonEmptyString(kind.label)) fail(errors, `${where}.label must be a non-empty string`);
      if (!isNonEmptyString(kind.template)) fail(errors, `${where}.template must be a non-empty string`);
      if (kind.types !== undefined) {
        if (!Array.isArray(kind.types) || !kind.types.every(isNonEmptyString)) {
          fail(errors, `${where}.types must be an array of non-empty strings if present`);
        }
      }
      if (kind.modifiers !== undefined) {
        if (!Array.isArray(kind.modifiers)) {
          fail(errors, `${where}.modifiers must be an array if present`);
        } else {
          kind.modifiers.forEach((group, j) => validateModifierGroup(group, `${where}.modifiers[${j}]`, errors));
        }
      }
    });
  }
}

function validateImportEntries(entries, name, errors) {
  entries.forEach((entry, i) => {
    const where = `${name}[${i}]`;
    if (!isNonEmptyString(entry.path)) fail(errors, `${where}.path must be a non-empty string`);
    if (!isNonEmptyString(entry.label)) fail(errors, `${where}.label must be a non-empty string`);
    if (entry.statementTemplate !== undefined && !String(entry.statementTemplate).includes("{path}")) {
      fail(errors, `${where}.statementTemplate must contain "{path}" if present`);
    }
  });
}

function validateRuleSet(fileName, data) {
  const errors = [];

  const requiredTop = ["languageId", "displayName", "fileExtensions", "indentation", "blocks", "symbolKinds", "imports"];
  for (const key of requiredTop) {
    if (!(key in data)) fail(errors, `missing required top-level field "${key}"`);
  }

  if (!isNonEmptyString(data.languageId)) fail(errors, "languageId must be a non-empty string");
  if (!isNonEmptyString(data.displayName)) fail(errors, "displayName must be a non-empty string");

  if (!Array.isArray(data.fileExtensions) || data.fileExtensions.length === 0) {
    fail(errors, "fileExtensions must be a non-empty array");
  } else {
    data.fileExtensions.forEach((ext, i) => {
      if (!isNonEmptyString(ext) || !ext.startsWith(".")) {
        fail(errors, `fileExtensions[${i}] must be a string starting with "."`);
      }
    });
  }

  if (data.indentation !== "brace" && data.indentation !== "indentation") {
    fail(errors, 'indentation must be "brace" or "indentation"');
  }

  validateBlocks(data.blocks, errors);
  validateSymbolKinds(data.symbolKinds, errors);
  if (!Array.isArray(data.operators ?? [])) {
    fail(errors, "operators must be an array if present");
  } else {
    (data.operators ?? []).forEach((operator, i) => {
      if (!isNonEmptyString(operator.id)) fail(errors, `operators[${i}].id must be a non-empty string`);
      if (!isNonEmptyString(operator.text)) fail(errors, `operators[${i}].text must be a non-empty string`);
    });
  }

  if (typeof data.imports !== "object" || data.imports === null) {
    fail(errors, "imports must be an object");
  } else {
    const imp = data.imports;
    if (!isNonEmptyString(imp.statementTemplate) || !imp.statementTemplate.includes("{path}")) {
      fail(errors, 'imports.statementTemplate must be a non-empty string containing "{path}"');
    }
    if (!["top-of-file", "after-existing-imports", "after-docstring"].includes(imp.insertPosition)) {
      fail(errors, 'imports.insertPosition must be "top-of-file", "after-existing-imports" or "after-docstring"');
    }
    if (!Array.isArray(imp.stdlib)) {
      fail(errors, "imports.stdlib must be an array");
    } else {
      validateImportEntries(imp.stdlib, "imports.stdlib", errors);
    }
  }

  return errors;
}

const PACK_FIELDS = ["$schema", "id", "displayName", "languageId", "blocks", "types", "symbolKinds", "imports", "starter"];

function validatePack(data) {
  const errors = [];
  for (const key of Object.keys(data)) {
    if (!PACK_FIELDS.includes(key)) fail(errors, `unknown field "${key}"`);
  }
  if (!isNonEmptyString(data.id)) fail(errors, "id must be a non-empty string");
  if (!isNonEmptyString(data.displayName)) fail(errors, "displayName must be a non-empty string");
  validateBlocks(data.blocks, errors);
  validateSymbolKinds(data.symbolKinds ?? [], errors);
  validateImportEntries(data.imports ?? [], "imports", errors);
  if (!Array.isArray(data.types ?? []) || !(data.types ?? []).every(isNonEmptyString)) {
    fail(errors, "types must be an array of non-empty strings if present");
  }
  if (data.starter !== undefined) {
    if (!isNonEmptyString(data.starter.label)) fail(errors, "starter.label must be a non-empty string");
    [data.starter, ...(data.starter.projectFiles ?? [])].forEach(({ fileName, content }) => {
      if (!isNonEmptyString(fileName) || typeof content !== "string") fail(errors, "every starter file needs a fileName and content");
    });
  }

  const rules = fs.readdirSync(rulesDir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(rulesDir, f), "utf8")));
  const language = rules.find((r) => r.languageId === data.languageId);
  if (!language) {
    fail(errors, `languageId "${data.languageId}" has no rule set`);
  } else if (Array.isArray(data.symbolKinds)) {
    for (const { id } of data.symbolKinds) {
      if (language.symbolKinds.some((kind) => kind.id === id)) fail(errors, `symbol kind "${id}" is already one of the language's`);
    }
  }
  return errors;
}

/** Every pack named under contributes.codepadPacks in an extension here. */
function packFiles() {
  return fs.readdirSync(extensionsDir).flatMap((folder) => {
    const manifest = path.join(extensionsDir, folder, "package.json");
    if (!fs.existsSync(manifest)) return [];
    const packs = JSON.parse(fs.readFileSync(manifest, "utf8")).contributes?.codepadPacks ?? [];
    return packs.map((pack) => path.join(extensionsDir, folder, pack.path));
  });
}

function main() {
  const files = fs.readdirSync(rulesDir).filter((f) => f.endsWith(".json"));

  if (files.length === 0) {
    console.error(`No rule-set JSON files found in ${rulesDir}`);
    process.exit(1);
  }

  let anyFailed = false;

  const checks = [
    ...files.map((file) => [file, path.join(rulesDir, file), (data) => validateRuleSet(file, data)]),
    ...packFiles().map((file) => [path.relative(extensionsDir, file), file, validatePack]),
  ];

  for (const [file, fullPath, validate] of checks) {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(fullPath, "utf8"));
    } catch (e) {
      console.error(`FAIL ${file}: invalid JSON (${e.message})`);
      anyFailed = true;
      continue;
    }

    const errors = validate(data);
    if (errors.length > 0) {
      anyFailed = true;
      console.error(`FAIL ${file}:`);
      for (const err of errors) console.error(`  - ${err}`);
    } else {
      console.log(`OK   ${file}`);
    }
  }

  process.exit(anyFailed ? 1 : 0);
}

main();
