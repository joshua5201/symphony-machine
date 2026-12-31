import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { updateAgents } from "../src/upgrade-agents.js";

function fakeTools(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "symphony agent updater "));
  const bin = join(root, "bin");
  const previousPath = process.env.PATH;
  const previousRoot = process.env.SYMPHONY_UPDATER_FIXTURE;
  mkdirSync(bin);
  process.env.PATH = bin;
  process.env.SYMPHONY_UPDATER_FIXTURE = root;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousRoot === undefined) delete process.env.SYMPHONY_UPDATER_FIXTURE;
    else process.env.SYMPHONY_UPDATER_FIXTURE = previousRoot;
    rmSync(root, { recursive: true, force: true });
  });

  function command(path: string, body: string) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      `#!/bin/sh\nset -eu\nroot=$SYMPHONY_UPDATER_FIXTURE\n${body}\n`,
      { mode: 0o755 },
    );
    return file;
  }

  function codex(install: "npm" | "standalone", nextVersion = "1.2.4") {
    const body = `
test "$*" = '--version'
printf '%s\n' 'codex --version' >> "$root/calls"
if test -e "$root/codex-updated"; then printf '%s\n' 'codex-cli ${nextVersion}';
else printf '%s\n' 'codex-cli 1.2.3'; fi`;
    const exe = command("npm root/@openai/codex/bin/codex.js", body);
    if (install === "npm") symlinkSync(exe, join(bin, "codex"));
    else command("bin/codex", body);
    command(
      "bin/npm",
      `
printf 'npm %s\n' "$*" >> "$root/calls"
case "$*" in
  'root --global') printf '%s\n' "$root/npm root" ;;
  'install --global @openai/codex@latest')
    test ! -t 0 && test ! -t 1 && test ! -t 2 || exit 7
    if read -r input; then exit 8; fi
    printf '%s\n' 'npm secret text' >&2
    : > "$root/codex-updated" ;;
  *) exit 2 ;;
esac`,
    );
  }

  function agy(outcome: "changed" | "unsupported" | "broken" | "failed") {
    command(
      "bin/agy",
      `
printf 'agy %s\n' "$*" >> "$root/calls"
case "$*" in
  '--version')
    test "$AGY_CLI_DISABLE_AUTO_UPDATE" = true
    if test -e "$root/agy-updated"; then
      ${outcome === "broken" ? "printf '%s\\n' 'agy secret text'; exit 9" : "printf '%s\\n' '1.6.8'"}
    else printf '%s\n' '1.6.7'; fi ;;
  'update --help') ${outcome === "unsupported" ? "exit 2" : "printf '%s\\n' 'Usage: agy update [flags]' >&2"} ;;
  update)
    test ! -t 0 && test ! -t 1 && test ! -t 2 || exit 7
    if read -r input; then exit 8; fi
    printf '%s\n' 'agy secret text'
    ${outcome === "failed" ? "exit 4" : ': > "$root/agy-updated"'} ;;
  *) exit 2 ;;
esac`,
    );
  }

  return {
    codex,
    agy,
    calls: () => readFileSync(join(root, "calls"), "utf8").trim().split("\n"),
  };
}

test("updates the selected global npm Codex on PATH without a terminal", (t) => {
  const tools = fakeTools(t);
  tools.codex("npm");
  tools.agy("changed");

  assert.deepEqual(updateAgents(["codex"]), {
    messages: ["codex 1.2.3 -> 1.2.4, startup passed. Updated."],
    failed: false,
    usable: true,
  });
  assert.deepEqual(tools.calls(), [
    "codex --version",
    "npm root --global",
    "npm install --global @openai/codex@latest",
    "codex --version",
  ]);
});

test("skips updates for unsupported installs while leaving both working CLIs usable", (t) => {
  const tools = fakeTools(t);
  tools.codex("standalone");
  tools.agy("unsupported");

  const result = updateAgents(["codex", "agy"]);
  assert.equal(result.failed, true);
  assert.equal(result.usable, true);
  assert.match(
    result.messages[0],
    /1\.2\.3 -> 1\.2\.3.*Update skipped.*global npm installation/,
  );
  assert.match(
    result.messages[1],
    /1\.6\.7 -> 1\.6\.7.*Update skipped.*built-in updater/,
  );
  assert.ok(
    !tools
      .calls()
      .some((call) => call === "agy update" || call.startsWith("npm install")),
  );
});

test("reports unchanged and failed updates separately and allows recovery if both CLIs launch", (t) => {
  const tools = fakeTools(t);
  tools.codex("npm", "1.2.3");
  tools.agy("failed");

  const result = updateAgents(["agy", "codex"]);
  assert.equal(result.failed, true);
  assert.equal(result.usable, true);
  assert.match(
    result.messages[0],
    /1\.6\.7 -> 1\.6\.7, startup passed.*failed \(exit 4\)/,
  );
  assert.match(
    result.messages[1],
    /1\.2\.3 -> 1\.2\.3, startup passed.*Version unchanged/,
  );
  assert.doesNotMatch(result.messages.join(" "), /secret text/);
});

test("uses the advertised agy updater and verifies the installed version", (t) => {
  const tools = fakeTools(t);
  tools.agy("changed");

  assert.deepEqual(updateAgents(["agy"]), {
    messages: ["agy 1.6.7 -> 1.6.8, startup passed. Updated."],
    failed: false,
    usable: true,
  });
  assert.deepEqual(tools.calls(), [
    "agy --version",
    "agy update --help",
    "agy update",
    "agy --version",
  ]);
});

test("an update that leaves a required CLI unable to launch prevents recovery", (t) => {
  const tools = fakeTools(t);
  tools.agy("broken");

  const result = updateAgents(["agy"]);
  assert.equal(result.failed, true);
  assert.equal(result.usable, false);
  assert.match(
    result.messages[0],
    /1\.6\.7 -> unknown, startup failed \(exit 9\).*before restarting/,
  );
  assert.doesNotMatch(result.messages[0], /secret text/);
});

test("a selected missing CLI prevents recovery and unselected tools are never needed", (t) => {
  fakeTools(t);

  assert.deepEqual(updateAgents([]), {
    messages: [],
    failed: false,
    usable: true,
  });
  const result = updateAgents(["codex"]);
  assert.equal(result.failed, true);
  assert.equal(result.usable, false);
  assert.match(
    result.messages[0],
    /unknown -> unknown, startup failed \(command missing\)/,
  );
});
