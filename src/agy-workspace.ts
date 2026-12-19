import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export async function prepareAgyPlanningWorkspace(checkout: string) {
  const requestedPath = resolve(checkout);
  const canonicalPath = await realpath(requestedPath);
  const temporaryRoot = await realpath(tmpdir());
  const fromCheckout = relative(canonicalPath, temporaryRoot);
  if (
    !isAbsolute(fromCheckout) &&
    fromCheckout !== ".." &&
    !fromCheckout.startsWith(`..${sep}`)
  )
    throw new Error(
      "Antigravity planning requires a temporary directory outside the checkout",
    );

  // Antigravity mounts cwd and --add-dir paths read-write in Auto. A separate
  // cwd lets the terminal sandbox mount the checkout via read_file instead.
  const cwd = await mkdtemp(join(temporaryRoot, "symphony-agy-planning-"));
  return {
    cwd,
    allow: [`read_file(${canonicalPath})`],
    deny: [...new Set([canonicalPath, requestedPath])].map(
      (path) => `write_file(${path})`,
    ),
    remove: () => rm(cwd, { recursive: true, force: true }),
  };
}
