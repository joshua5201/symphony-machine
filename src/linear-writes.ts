import { z } from "zod";
import type { CreateIssue } from "./linear.js";
import type { LinearCall, LinearScope } from "./linear-scope.js";

const uuid = z.guid().transform((id) => id.toLowerCase());
const reference = z.object({ id: uuid });
const label = reference.extend({ name: z.string().min(1) });
const pageInfo = z.object({
  offset: z.int().nonnegative(),
  count: z.int().nonnegative(),
  hasMore: z.boolean(),
});
const issueLabels = z.object({
  page: pageInfo.extend({ totalCount: z.int().nonnegative() }),
  items: z.array(label),
});
const labelDirectory = z.object({
  totalCount: z.int().nonnegative(),
  page: pageInfo,
  labels: z.array(label),
});
const issueWithLabels = reference.extend({
  identifier: z.string().optional(),
  team: reference,
  labels: issueLabels,
});
const issueReceipt = z.object({ issue: reference });
const commentReceipt = z.object({
  comment: reference.extend({
    parent: reference.extend({ type: z.literal("Issue") }),
  }),
});

type Label = z.infer<typeof label>;
type LabelPage = z.infer<typeof issueLabels>;
type Patch = {
  state?: string;
  labels?: string[];
  addLabels?: string[];
  removeLabels?: string[];
};
type LabelChange = { type: "add" | "remove"; ids: string[] };

const labelPageSize = 50;

export class LinearWrites {
  constructor(
    private readonly call: LinearCall,
    private readonly scope: Pick<LinearScope, "resolve">,
  ) {}

  private async retrieve<T extends z.ZodType<{ id: string }>>(
    id: string,
    select: Record<string, unknown>,
    schema: T,
  ): Promise<z.output<T>> {
    const raw = await this.call("RetrieveEntities", {
      entities: [{ type: "Issue", id }],
      selectByType: { Issue: { ...select, identifier: true } },
    });
    const { entities } = parse(
      z.object({ entities: z.array(schema).length(1) }),
      raw,
      "RetrieveEntities issue",
    );
    const issue = entities[0];
    const requested = uuid.safeParse(id);
    if (
      requested.success
        ? issue.id !== requested.data
        : !("identifier" in issue) ||
          typeof issue.identifier !== "string" ||
          issue.identifier.toLowerCase() !== id.toLowerCase()
    )
      throw new Error("Linear RetrieveEntities returned a different issue.");
    return issue;
  }

  private async issueId(id: string): Promise<string> {
    const parsed = uuid.safeParse(id);
    if (parsed.success) return parsed.data;
    return (
      await this.retrieve(
        id,
        { id: true },
        reference.extend({ identifier: z.string() }),
      )
    ).id;
  }

  private readIssueLabels(id: string, offset: number) {
    return this.retrieve(
      id,
      {
        id: true,
        team: { select: { id: true } },
        labels: {
          offset,
          limit: labelPageSize,
          select: { id: true, name: true },
        },
      },
      issueWithLabels,
    );
  }

  private async listLabels(teamId: string): Promise<Label[]> {
    const load = async (skip: number): Promise<LabelPage> => {
      const raw = await this.call("ListIssueLabels", {
        view: {
          type: "Team",
          team: { id: teamId },
          includeInheritedLabels: true,
          includeWorkspaceLabels: true,
        },
        skip,
        limit: labelPageSize,
        select: { id: true, name: true },
      });
      const { page, labels, totalCount } = parse(
        labelDirectory,
        raw,
        "ListIssueLabels",
      );
      return { page: { ...page, totalCount }, items: labels };
    };
    return collectLabels(await load(0), load);
  }

  private async labelChanges(id: string, patch: Patch) {
    const first = await this.readIssueLabels(id, 0);
    const current = await collectLabels(first.labels, async (offset) => {
      const next = await this.readIssueLabels(first.id, offset);
      if (next.team.id !== first.team.id)
        throw new Error("Linear issue changed teams while reading its labels.");
      return next.labels;
    });
    const requested = [...(patch.labels ?? []), ...(patch.addLabels ?? [])];
    const requestedNames = requested.filter(
      (value) => !uuid.safeParse(value).success,
    );
    const needsDirectory =
      requestedNames.some(
        (name) => !current.some((label) => label.name === name),
      ) ||
      (requestedNames.length < requested.length &&
        patch.removeLabels?.some((value) => !uuid.safeParse(value).success));
    const available = needsDirectory
      ? await this.listLabels(first.team.id)
      : [];
    const currentIds = new Set(current.map(({ id }) => id));
    const desired = new Set(
      requested.map((value) => resolveLabel(value, available, current)),
    );
    const knownLabels = new Map(
      [...available, ...current].map((label) => [label.id, label]),
    );
    const visibleLabels = [...knownLabels.values()].filter(
      ({ id }) =>
        desired.has(id) || (patch.labels === undefined && currentIds.has(id)),
    );
    const remove = new Set<string>();
    for (const value of patch.removeLabels ?? []) {
      const parsed = uuid.safeParse(value);
      const labelId = parsed.success
        ? parsed.data
        : matchingLabel(value, visibleLabels);
      if (!labelId) continue;
      remove.add(labelId);
      desired.delete(labelId);
    }
    if (patch.labels !== undefined)
      for (const id of currentIds) if (!desired.has(id)) remove.add(id);
    const changes: LabelChange[] = [];
    const add = [...desired].filter(
      (id) => patch.labels === undefined || !currentIds.has(id),
    );
    // Remove before adding because some groups allow only one label per issue.
    if (remove.size) changes.push({ type: "remove", ids: [...remove] });
    if (add.length) changes.push({ type: "add", ids: add });
    return { id: first.id, changes };
  }

  async updateIssue(id: string, patch: Patch): Promise<void> {
    const { id: issueId, changes } =
      patch.labels !== undefined ||
      patch.addLabels?.length ||
      patch.removeLabels?.length
        ? await this.labelChanges(id, patch)
        : { id: await this.issueId(id), changes: [] };
    if (patch.state === undefined && !changes.length) return;
    const raw = await this.call("UpdateIssue", {
      issue: { id: issueId },
      ...(patch.state !== undefined
        ? { state: stateReference(patch.state) }
        : {}),
      ...(changes.length ? { labels: changes } : {}),
    });
    if (parse(issueReceipt, raw, "UpdateIssue").issue.id !== issueId)
      throw new Error("Linear UpdateIssue returned a different issue.");
  }

  async comment(id: string, body: string): Promise<void> {
    const issueId = await this.issueId(id);
    const raw = await this.call("PostComment", {
      target: { type: "Issue", id: issueId },
      body,
    });
    if (parse(commentReceipt, raw, "PostComment").comment.parent.id !== issueId)
      throw new Error("Linear PostComment returned a different issue.");
  }

  async createIssue(input: CreateIssue): Promise<string> {
    const { teamId, projectId } = await this.scope.resolve(input);
    const requested = input.labels ?? [];
    const available = requested.some((value) => !uuid.safeParse(value).success)
      ? await this.listLabels(teamId)
      : [];
    const labelIds = new Set(
      requested.map((value) => resolveLabel(value, available)),
    );
    const raw = await this.call("CreateIssue", {
      team: { id: teamId },
      ...(projectId ? { project: { id: projectId } } : {}),
      title: input.title,
      description: input.description,
      state: stateReference(input.state),
      ...(input.labels ? { labels: [...labelIds].map((id) => ({ id })) } : {}),
    });
    return parse(issueReceipt, raw, "CreateIssue").issue.id;
  }
}

function stateReference(state: string) {
  const parsed = uuid.safeParse(state);
  return parsed.success ? { id: parsed.data } : { name: state };
}

function parse<T extends z.ZodType>(
  schema: T,
  raw: unknown,
  action: string,
): z.output<T> {
  const result = schema.safeParse(raw);
  if (!result.success)
    throw new Error(`Linear returned invalid data for ${action}.`);
  return result.data;
}

async function collectLabels(
  first: LabelPage,
  load: (offset: number) => Promise<LabelPage>,
): Promise<Label[]> {
  const labels = new Map<string, Label>();
  const total = first.page.totalCount;
  let { page, items } = first;
  while (true) {
    const end = labels.size + items.length;
    const more = end < total;
    if (
      page.offset !== labels.size ||
      page.count !== items.length ||
      page.totalCount !== total ||
      end > total ||
      page.hasMore !== more ||
      (page.hasMore && !items.length)
    )
      throw new Error("Linear returned invalid label pagination.");
    for (const label of items) {
      if (labels.has(label.id))
        throw new Error("Linear returned a duplicate label while paginating.");
      labels.set(label.id, label);
    }
    if (!page.hasMore) return [...labels.values()];
    ({ page, items } = await load(labels.size));
  }
}

function matchingLabel(name: string, labels: Label[]): string | undefined {
  const matches = labels.filter((label) => label.name === name);
  if (matches.length > 1)
    throw new Error(`Linear label ${JSON.stringify(name)} is ambiguous.`);
  return matches[0]?.id;
}

function resolveLabel(
  value: string,
  available: Label[],
  current: Label[] = [],
): string {
  const parsed = uuid.safeParse(value);
  if (parsed.success) return parsed.data;
  const id = matchingLabel(value, current) ?? matchingLabel(value, available);
  if (!id)
    throw new Error(`Linear label ${JSON.stringify(value)} was not found.`);
  return id;
}
