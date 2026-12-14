"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { IMPORT_NAMES, PARSERS, importName, parserKind } = require("./parsers.cjs");

test("exports have the expected parser catalog and import aliases", () => {
  assert.ok(Object.isFrozen(PARSERS));
  assert.ok(Object.isFrozen(IMPORT_NAMES));
  assert.ok(PARSERS.length > 0);
  for (const [kind, ecosystems] of PARSERS) {
    assert.equal(typeof kind, "string");
    assert.ok(kind.length > 0);
    for (const [ecosystem, names] of Object.entries(ecosystems)) {
      assert.equal(typeof ecosystem, "string");
      assert.ok(names.length > 0);
      assert.ok(names.every((name) => typeof name === "string" && name.length > 0));
    }
  }
  assert.equal(importName("pypi", "PyYAML"), "yaml");
  assert.equal(importName("pypi", "python-docx"), "docx");
  assert.equal(importName("cargo", "quick-xml"), "quick_xml");
  assert.equal(importName("npm", "safe-package"), "safe_package");
});

test("parserKind recognizes exact names, case, Go submodules, and misses", () => {
  assert.equal(parserKind("npm", "fast-xml-parser"), "XML");
  assert.equal(parserKind("NPM", "FAST-XML-PARSER"), null);
  assert.equal(parserKind("go", "github.com/caddyserver/caddy/v2"), "URL, path, and request parsers");
  assert.equal(parserKind("nuget", "YAMLDOTNET"), "YAML");
  assert.equal(parserKind("go", "github.com/caddyserver/caddyx"), null);
  assert.equal(parserKind("npm", "not-a-parser"), null);
});

test("parserKind rejects empty, invalid, and hostile inputs", () => {
  for (const input of [undefined, null, 0, {}, [], "", "\0\n<svg onload=alert(1)>"]) {
    assert.doesNotThrow(() => parserKind("npm", input));
    assert.equal(parserKind("npm", input), null);
  }
  assert.equal(parserKind("", "yaml"), null);
  assert.equal(parserKind("not-an-ecosystem", "yaml"), null);
  assert.equal(parserKind("__proto__", "constructor"), null);
});

test("importName handles empty, invalid, and hostile package names without executing them", () => {
  assert.equal(importName("pypi", ""), "");
  assert.equal(importName("unknown", "package-name"), "package_name");
  assert.equal(importName("pypi", "<script>alert(1)</script>"), "<script>alert(1)</script>".replace(/-/g, "_"));
  assert.equal(importName("pypi", null), "null");
  assert.equal(importName("pypi", undefined), "undefined");
});
