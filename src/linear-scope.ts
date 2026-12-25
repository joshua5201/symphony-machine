import { z } from "zod";
import type { IssueFilter } from "./linear.js";

export type LinearCall = (
  name: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

const identity = z.object({ id: z.uuid(), name: z.string().min(1) });
const team = identity.extend({ key: z.string().min(1) });
const project = identity.extend({
  identifier: z.string().min(1),
  url: z.url(),
});
const page = z
  .object({
    totalCount: z.number().int().nonnegative(),
    page: z.object({
      offset: z.number().int().nonnegative(),
      count: z.number().int().nonnegative(),
      hasMore: z.boolean().optional(),
    }),
  })
  .passthrough();

function unique<T extends { id: string }>(
  rows: T[],
  name: string,
  matches: (row: T) => boolean,
  kind: string,
): string {
  const found = rows.filter((row) => row.id === name || matches(row));
  if (found.length !== 1)
    throw new Error(`Linear ${kind} '${name}' did not resolve uniquely.`);
  return found[0].id;
}

/** Cache only configured identities for this MCP connection, never issue data. */
export class LinearScope {
  private readonly teams = new Map<string, string>();
  private readonly projects = new Map<string, string>();
  constructor(private readonly call: LinearCall) {}

  // ListProjects supplies totalCount but can omit page.hasMore.
  private async all<T extends { id: string }>(
    name: "ListTeams" | "ListProjects",
    args: Record<string, unknown>,
    schema: z.ZodType<T>,
  ) {
    const rows: T[] = [];
    const ids = new Set<string>();
    let total: number | undefined;
    const key = name === "ListTeams" ? "teams" : "projects";
    for (;;) {
      const data = page.parse(
        await this.call(name, { ...args, limit: 50, skip: rows.length }),
      );
      const items = z.array(schema).parse(data[key]);
      total ??= data.totalCount;
      const end = rows.length + items.length;
      const more = end < total;
      for (const item of items) ids.add(item.id);
      if (
        total !== data.totalCount ||
        ids.size !== end ||
        data.page.offset !== rows.length ||
        data.page.count !== items.length ||
        end > total ||
        (more && !items.length) ||
        (data.page.hasMore !== undefined && data.page.hasMore !== more)
      )
        throw new Error(`Inconsistent Linear ${name} pagination.`);
      rows.push(...items);
      if (!more) return rows;
    }
  }

  async resolve(
    input: IssueFilter,
  ): Promise<{ teamId: string; projectId?: string }> {
    let teamId = this.teams.get(input.team);
    if (!teamId) {
      const teams = await this.all(
        "ListTeams",
        { select: { key: true, name: true } },
        team,
      );
      teamId = unique(
        teams,
        input.team,
        (t) => t.key === input.team || t.name === input.team,
        "team",
      );
      this.teams.set(input.team, teamId);
    }
    if (input.project === undefined) return { teamId };
    const value = input.project;
    const key = JSON.stringify([teamId, value]);
    let projectId = this.projects.get(key);
    if (!projectId) {
      const projects = await this.all(
        "ListProjects",
        {
          view: { type: "Team", teamId },
          select: { identifier: true, url: true, name: true },
        },
        project,
      );
      projectId = unique(
        projects,
        value,
        (p) => {
          const slug = new URL(p.url).pathname
            .split("/project/")[1]
            ?.split("/")[0];
          return (
            p.identifier === value ||
            p.name === value ||
            (slug !== undefined && decodeURIComponent(slug) === value)
          );
        },
        "project",
      );
      this.projects.set(key, projectId);
    }
    return { teamId, projectId };
  }
}
