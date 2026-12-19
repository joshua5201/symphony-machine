import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { agyLaunchAuthorization, spawnGatedAgy } from "../src/agy-owner.js";
import { AntigravityRunner } from "../src/antigravity.js";

async function fixture(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "agy-crash-"));
  const command = join(cwd, "agy.mjs");
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(
    command,
    `#!/usr/bin/env node
import {appendFileSync,existsSync} from "node:fs";
if(process.argv.includes("--print=/model")) console.log(JSON.stringify({status:"SUCCESS",num_turns:0,command:{name:"model",data:{id:"gemini-4-neon-high",effort:"high"}}}));
else {
 appendFileSync("starts","x");
 console.log(JSON.stringify({event:"init",conversation_id:"session"}));
 if(!existsSync("finish")) {
   const loop=setInterval(()=>{if(existsSync("finish"))clearInterval(loop)},25);
   setTimeout(()=>process.exit(),10000).unref();
 } else console.log(JSON.stringify({event:"result",result:{conversation_id:"session",status:"SUCCESS",response:"done"}}));
}
`,
    { mode: 0o700 },
  );
  return {
    command,
    input: {
      cwd,
      jobId: cwd,
      prompt: "test",
      model: "gemini-4-neon-high",
      reasoning: "high",
      outputFormat: "text" as const,
    },
  };
}

async function crashLauncher(code: string) {
  const launcher = spawn(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", code],
    { stdio: "inherit" },
  );
  const [, signal] = await once(launcher, "exit");
  assert.equal(signal, "SIGKILL");
}

test(
  "the launch gate requires a complete line and resolves an authorized executable on PATH",
  { timeout: 5_000, skip: process.platform === "win32" },
  async (t) => {
    const { command, input } = await fixture(t);
    await writeFile(join(input.cwd, "finish"), "");
    for (const [line, expectedCode] of [
      ["1", 1],
      [agyLaunchAuthorization, 0],
    ] as const) {
      const child = spawnGatedAgy("node", [command], input.cwd);
      const closed = once(child, "close");
      child.stdout.resume();
      child.stderr.resume();
      child.stdin.end(line);
      const [code] = await closed;
      assert.equal(code, expectedCode);
    }
    assert.equal(await readFile(join(input.cwd, "starts"), "utf8"), "x");
  },
);

test(
  "a launcher crash before authorization cannot start the CLI",
  { timeout: 15_000, skip: process.platform === "win32" },
  async (t) => {
    for (const tracked of [false, true]) {
      await t.test(tracked ? "after track" : "before track", async (t) => {
        const { command, input } = await fixture(t);
        const starts = join(input.cwd, "starts");
        await crashLauncher(`
import { existsSync } from "node:fs";
import { AgyOwner } from "./src/agy-owner.ts";
import { AntigravityRunner } from "./src/antigravity.ts";
const track = AgyOwner.prototype.track;
AgyOwner.prototype.track = function (pid) {
  if (${tracked}) track.call(this, pid);
  // Give an ungated CLI time to start while the launcher is still in track().
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const until = Date.now() + 500;
  while (!existsSync(${JSON.stringify(starts)}) && Date.now() < until)
    Atomics.wait(sleeper, 0, 0, 10);
  process.kill(process.pid, "SIGKILL");
};
await new AntigravityRunner(${JSON.stringify(command)}, "linear").run(${JSON.stringify(input)});
`);
        await writeFile(join(input.cwd, "finish"), "");
        const runner = new AntigravityRunner(command, "linear");
        for (let i = 0; i < 30; i++) {
          const result = await runner.run(input);
          if (result.failure === "transient") {
            await sleep(50);
            continue;
          }
          assert.equal(result.text, "done");
          assert.equal(await readFile(starts, "utf8"), "x");
          return;
        }
        assert.fail("The replacement could not recover the gated job");
      });
    }
  },
);

test(
  "a crashed launcher leaves its live CLI in charge of the job and conversation",
  { timeout: 15_000, skip: process.platform === "win32" },
  async (t) => {
    const { command, input } = await fixture(t);
    const { cwd } = input;
    await crashLauncher(`
import {AntigravityRunner} from "./src/antigravity.ts";
await new AntigravityRunner(${JSON.stringify(command)},"linear").run({...${JSON.stringify(input)},onThread:id=>process.kill(process.pid,"SIGKILL")});
`);
    const runner = new AntigravityRunner(command, "linear");
    for (const attempt of [
      input,
      { ...input, jobId: cwd + "-another", threadId: "session" },
    ]) {
      const result = await runner.run(attempt);
      assert.equal(result.failure, "transient");
      assert.match(result.error!, /still active/);
    }
    assert.equal(await readFile(join(cwd, "starts"), "utf8"), "x");
    await writeFile(join(cwd, "finish"), "");
    for (let i = 0; i < 30; i++) {
      await sleep(50);
      const result = await runner.run({ ...input, threadId: "session" });
      if (result.failure === "transient") continue;
      assert.equal(result.text, "done");
      return;
    }
    assert.fail("Stale ownership survived child exit");
  },
);
