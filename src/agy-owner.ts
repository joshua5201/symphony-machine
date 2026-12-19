import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
  renameSync,
  lstatSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The detached process keeps its PID across exec. A launcher crash closes
// stdin, so an untracked process exits without starting the task.
const gatedLaunch = `IFS= read -r launch && [ "$launch" = 1 ] || exit 1
exec "$@" </dev/null`;

export function spawnGatedAgy(command: string, args: string[], cwd: string) {
  return spawn(
    "/bin/sh",
    ["-c", gatedLaunch, "symphony-agy", command, ...args],
    { cwd, detached: true, stdio: ["pipe", "pipe", "pipe"] },
  );
}

export const agyLaunchAuthorization = "1\n";

// The detached CLI can outlive the master or node. Record the child before
// publishing its conversation ID, including a job key while waiting for init.
export class AgyOwner {
  private files = new Set<string>();
  private childPid?: number;
  private dir = join(tmpdir(), `symphony-agy-${process.getuid?.() ?? "owner"}`);

  constructor(private command: string) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(this.dir);
    if (
      !stat.isDirectory() ||
      (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077))
    )
      throw new Error("Antigravity ownership directory must be private");
  }

  claim(key: string) {
    const path = join(
      this.dir,
      createHash("sha256")
        .update(
          key.startsWith("job:") ? key : JSON.stringify([this.command, key]),
        )
        .digest("hex"),
    );
    if (this.files.has(path)) return true;
    try {
      const pid = Number(readFileSync(path, "utf8"));
      if (!Number.isSafeInteger(pid) || pid <= 0) return false;
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        unlinkSync(path);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    try {
      writeFileSync(path, String(this.childPid ?? process.pid), {
        flag: "wx",
        mode: 0o600,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    this.files.add(path);
    return true;
  }

  track(pid: number) {
    this.childPid = pid;
    for (const path of this.files) {
      const temporary = path + "." + pid;
      writeFileSync(temporary, String(pid), { mode: 0o600 });
      renameSync(temporary, path);
    }
  }

  release() {
    for (const path of this.files) unlinkSync(path);
    this.files.clear();
  }
}
