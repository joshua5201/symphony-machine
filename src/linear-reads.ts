import { z } from "zod";
import type { LinearCall, LinearScope } from "./linear-scope.js";
import {
  normalizeIssue,
  type IssueFilter,
  type LinearIssue,
} from "./linear.js";

const issueLimit = 50;
const commentLimit = 25;
const blockerFields = {
  id: true,
  identifier: true,
  status: true,
  trashed: true,
};
const issueFields = {
  ...blockerFields,
  team: { select: { id: true } },
  project: { select: { id: true } },
  title: true,
  description: true,
  url: true,
  labels: { select: { name: true } },
  updatedAt: true,
  startedAt: true,
  completedAt: true,
  stateHistory: true,
  relations: {
    select: {
      relationType: true,
      direction: true,
      issue: { select: blockerFields },
    },
  },
  attachments: { select: { url: true } },
  pullRequests: { select: { url: true } },
};

const issueRef = z.object({ id: z.string().min(1) });
const blocker = issueRef.extend({
  identifier: z.string().min(1),
  status: z.string().min(1),
  trashed: z.literal(false),
});
const issueRow = blocker.extend({
  team: issueRef,
  project: issueRef.nullable(),
  title: z.string().min(1),
  description: z.string().nullish(),
  url: z.string().min(1),
  updatedAt: z.string().min(1),
  startedAt: z.string().nullish(),
  completedAt: z.string().nullish(),
  stateHistory: z.unknown(),
  labels: z.array(z.object({ name: z.string().min(1) })),
  relations: z.array(
    z.object({
      relationType: z.enum(["blockedBy", "blocks", "duplicate", "related"]),
      direction: z.enum(["inbound", "outbound"]),
      issue: z.unknown(),
    }),
  ),
  attachments: z.array(z.object({ url: z.string().min(1) })),
  pullRequests: z.array(z.object({ url: z.string().min(1) })),
  comments: z.unknown(),
});
const page = z.object({
  offset: z.number().int().nonnegative(),
  count: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  totalCount: z.number().int().nonnegative().optional(),
});
const issuePage = z.object({ page, issues: z.array(issueRow) });
const entityResult = z.object({
  entities: z
    .array(issueRef.extend({ entityName: z.literal("Issue") }).passthrough())
    .length(1),
});
const commentBody = issueRef.extend({ body: z.string() });
const comments = z.array(commentBody.extend({ replies: z.array(commentBody) }));
const commentPage = z.object({ page, items: comments });

function parse<T>(schema: z.ZodType<T>, raw: unknown, kind: string): T {
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  const path = result.error.issues[0]?.path.join(".");
  throw new Error(
    `Invalid Linear ${kind} response${path ? ` at ${path}` : ""}.`,
  );
}

function checkPage(
  kind: string,
  info: z.infer<typeof page>,
  offset: number,
  count: number,
) {
  const end = offset + count;
  const more = info.totalCount !== undefined && end < info.totalCount;
  if (
    info.offset !== offset ||
    info.count !== count ||
    (info.hasMore && count === 0) ||
    (info.totalCount !== undefined &&
      (end > info.totalCount || info.hasMore !== more))
  )
    throw new Error(`Inconsistent Linear ${kind} pagination.`);
}

function commentFields(fullBody: boolean, offset = 0) {
  // Keep list and dashboard reads small. Only callers inspecting comment text
  // need the full body. Rich mode keeps Markdown link targets and Linear refs.
  const body = fullBody
    ? true
    : {
        grep: {
          pattern: "github\\.com|<pull-request\\b",
          mode: "rich",
          context: 0,
        },
      };
  return {
    offset,
    limit: commentLimit,
    select: { id: true, body, replies: { select: { id: true, body } } },
  };
}

function referencePrUrls(text: string): string[] {
  // Linear can render a GitHub link as a mention whose href points to Linear.
  // Typed PR mentions present their GitHub repository and number in the label.
  const references = text.matchAll(
    /<pull-request\s+id="[\da-f-]{36}"\s+label="([\w.-]+\/[\w.-]+)#(\d+)"[^>]*\/>/gi,
  );
  return Array.from(
    references,
    ([, repo, number]) => `https://github.com/${repo}/pull/${number}`,
  );
}

export class LinearReads {
  constructor(
    private readonly call: LinearCall,
    private readonly scope: Pick<LinearScope, "resolve">,
  ) {}

  async listIssues(input: IssueFilter): Promise<LinearIssue[]> {
    const { teamId, projectId } = await this.scope.resolve(input);
    const filter = {
      ...(projectId === undefined ? {} : { project: { $is: projectId } }),
      ...(input.state === undefined ? {} : { status: { $is: input.state } }),
    };
    const issues: LinearIssue[] = [];
    const seen = new Set<string>();
    let skip = 0;
    for (;;) {
      const result = parse(
        issuePage,
        await this.call("ListIssues", {
          view: { type: "Team", facet: "all", includeSubTeams: false, teamId },
          filter,
          orderBy: "createdAt",
          orderDirection: "ASC",
          skip,
          limit: issueLimit,
          select: { ...issueFields, comments: commentFields(false) },
        }),
        "ListIssues",
      );
      checkPage("ListIssues", result.page, skip, result.issues.length);
      for (const row of result.issues) {
        if (
          row.team.id !== teamId ||
          (projectId !== undefined && row.project?.id !== projectId) ||
          (input.state !== undefined && row.status !== input.state)
        )
          throw new Error(
            "Linear ListIssues returned an issue outside the requested scope.",
          );
        if (seen.has(row.id))
          throw new Error("Linear ListIssues returned a repeated issue.");
        seen.add(row.id);
        issues.push(await this.normalize(row));
      }
      if (!result.page.hasMore) return issues;
      skip += result.page.count;
    }
  }

  async getIssue(
    id: string,
    onComment?: (body: string) => void,
  ): Promise<LinearIssue> {
    const raw = await this.retrieve(id, {
      ...issueFields,
      comments: commentFields(Boolean(onComment)),
    });
    const row = parse(issueRow, raw, "issue");
    const reference = id.toLowerCase();
    if (
      row.id.toLowerCase() !== reference &&
      row.identifier.toLowerCase() !== reference
    )
      throw new Error("Linear returned an issue with a different identity.");
    return this.normalize(row, onComment);
  }

  private async retrieve(id: string, select: Record<string, unknown>) {
    const raw = await this.call("RetrieveEntities", {
      entities: [{ type: "Issue", id }],
      selectByType: { Issue: select },
    });
    return parse(entityResult, raw, "RetrieveEntities").entities[0];
  }

  private async normalize(
    row: z.infer<typeof issueRow>,
    onComment?: (body: string) => void,
  ) {
    const blockedBy = [];
    for (const relation of row.relations) {
      if (relation.relationType === "blockedBy") {
        if (relation.direction !== "inbound")
          throw new Error("Invalid Linear blockedBy relation.");
        // Missing blocker metadata must never turn into an empty dependency list.
        // Try the same issue directly if the relation gives a reference only.
        const candidate = blocker.safeParse(relation.issue);
        if (candidate.success) blockedBy.push(candidate.data);
        else
          blockedBy.push(
            parse(issueRef, relation.issue, "blocking issue reference"),
          );
      } else if (
        relation.relationType === "blocks" &&
        relation.direction !== "outbound"
      ) {
        throw new Error("Invalid Linear blocks relation.");
      }
    }
    const bodies = await this.commentBodies(row, Boolean(onComment));
    const issue = await normalizeIssue(
      {
        ...row,
        projectId: row.project?.id,
        relations: { blockedBy },
        prUrls: [
          ...referencePrUrls(row.description ?? ""),
          ...bodies.flatMap((body) => [body, ...referencePrUrls(body)]),
        ],
      },
      async (id) => {
        const related = parse(
          blocker,
          await this.retrieve(id, blockerFields),
          "blocking issue",
        );
        if (related.id !== id)
          throw new Error("Linear returned the wrong blocking issue.");
        return related;
      },
    );
    if (onComment) for (const body of bodies) onComment(body);
    return issue;
  }

  private async commentBodies(
    row: z.infer<typeof issueRow>,
    fullBody: boolean,
  ): Promise<string[]> {
    const bodies: string[] = [];
    const seen = new Set<string>();
    let offset = 0;
    let raw = row.comments;
    for (;;) {
      const result = parse(commentPage, raw, "comment page");
      checkPage("comment", result.page, offset, result.items.length);
      for (const comment of result.items) {
        for (const { id, body } of [comment, ...comment.replies]) {
          if (seen.has(id))
            throw new Error("Linear returned a repeated comment.");
          seen.add(id);
          bodies.push(body);
        }
      }
      if (!result.page.hasMore) return bodies;
      offset += result.page.count;
      const continued = await this.retrieve(row.id, {
        comments: commentFields(fullBody, offset),
      });
      if (continued.id !== row.id)
        throw new Error("Linear returned comments for a different issue.");
      raw = continued.comments;
    }
  }
}
