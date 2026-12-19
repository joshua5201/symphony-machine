import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import test from "node:test";
import { renderPrompt } from "../src/prompts.js";

test("each dispatch reads the latest template and inserts data literally", (t) => {
  const name = `test-${randomUUID()}`;
  const file = new URL(import.meta.resolve(`#prompts/${name}.md`));
  t.after(() => rmSync(file, { force: true }));
  const render = () => renderPrompt(name, { ticket: "A {{ticket}} $&" });

  writeFileSync(file, "First {{ticket}}");
  assert.equal(render(), "First A {{ticket}} $&");
  writeFileSync(file, "Next {{ticket}}");
  assert.equal(render(), "Next A {{ticket}} $&");

  writeFileSync(file, "{{typo}}");
  assert.throws(render, /Invalid prompt variable.*typo/);
  writeFileSync(file, "Missing ticket");
  assert.throws(render, /Missing placeholders.*ticket/);
  rmSync(file);
  assert.throws(render, { code: "ENOENT" });
});
