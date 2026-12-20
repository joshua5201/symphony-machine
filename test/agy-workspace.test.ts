import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AntigravityRunner } from "../src/antigravity.js";

test("Review and Merge planning isolate the checkout and retain their delivery permissions", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "symphony-agy-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = join(root, "checkout");
  await mkdir(checkout);
  const canonicalCheckout = await realpath(checkout);
  const workflow = join(root, "workflow.md");
  await writeFile(workflow, "# Synthetic instructions");
  const installed = join(root, "installed.md");
  await symlink(workflow, installed);
  const command = join(root, "agy.mjs");
  await writeFile(
    command,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--print=/model")) {
  console.log(JSON.stringify({
    status: "SUCCESS",
    num_turns: 0,
    command: { name: "model", data: { id: "gemini-4-neon-high", effort: "high" } },
  }));
} else {
  const id = args[args.indexOf("--conversation") + 1];
  const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
  console.log(JSON.stringify({ event: "init", conversation_id: id, init: { permission_mode: "request-review" } }));
  console.log(JSON.stringify({
    event: "result",
    result: {
      status: "SUCCESS",
      conversation_id: id,
      response: JSON.stringify({ cwd: process.cwd(), settings, args }),
    },
  }));
}
`,
    { mode: 0o700 },
  );

  const runner = new AntigravityRunner(command, "linear");
  for (const role of ["review", "merge"] as const) {
    const result = await runner.run({
      role,
      cwd: checkout,
      workflowPath: installed,
      writableRoots: [checkout, join(checkout, "worktree")],
      prompt: "Test read-only planning workspace",
      model: "gemini-4-neon-high",
      reasoning: "high",
      threadId: `saved-${role}`,
      outputFormat: "text",
    });

    assert.equal(result.outcome, "completed", result.error);
    assert.equal(result.threadId, `saved-${role}`);
    const { cwd, settings, args } = JSON.parse(result.text!);
    assert.notEqual(cwd, canonicalCheckout);
    assert.ok(!args.includes("--add-dir"));
    for (const path of [installed, await realpath(workflow)]) {
      assert.ok(settings.permissions.allow.includes(`read_file(${path})`));
    }
    assert.ok(
      settings.permissions.allow.includes(`read_file(${canonicalCheckout})`),
    );
    assert.ok(
      settings.permissions.deny.includes(`write_file(${canonicalCheckout})`),
    );
    assert.ok(settings.permissions.allow.includes("command(gh pr view)"));
    assert.equal(
      settings.permissions.allow.includes("command(gh pr review)"),
      role === "review",
    );
    assert.equal(
      settings.permissions.allow.includes("mcp(linear/save_issue)"),
      role === "merge",
    );
    await assert.rejects(stat(cwd), { code: "ENOENT" });
    assert.ok((await stat(checkout)).isDirectory());
  }
});
