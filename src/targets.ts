import type { Config, Repo } from "./config.js";
import type { Store } from "./store.js";

export function targetKey(repo: Repo): string {
  return `target:${JSON.stringify([repo.github.toLowerCase(), repo.branch])}`;
}

export function targetProjects(config: Config, repo: Repo): Repo[] {
  const key = targetKey(repo);
  return config.repositories.filter((project) => targetKey(project) === key);
}

export function targetStateId(
  config: Config,
  repo: Repo,
  store?: Pick<Store, "get">,
): string {
  // Preserve SQLite keys for existing single-project configurations.
  const key = targetKey(repo);
  return targetProjects(config, repo).length === 1 &&
    !store?.get(`target_initialized:${key}`)
    ? repo.id
    : key;
}
