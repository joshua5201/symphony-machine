import assert from "node:assert/strict";
import { test } from "node:test";
import { LinearReads } from "../src/linear-reads.js";
import type { LinearCall } from "../src/linear-scope.js";

const teamId = "11111111-1111-4111-8111-111111111111";
const projectId = "22222222-2222-4222-8222-222222222222";
const issueId = "33333333-3333-4333-8333-333333333333";
const blockerId = "44444444-4444-4444-8444-444444444444";
const prId = "55555555-5555-4555-8555-555555555555";
const prBase = "https://github.com/acme/symphony/pull";

function window<T>(items: T[], offset = 0, hasMore = false) {
  return { page: { offset, count: items.length, hasMore }, items };
}

function issue(overrides: Record<string, unknown> = {}) {
  return {
    id: issueId,
    identifier: "ENG-3",
    status: "Todo",
    team: { id: teamId },
    project: { id: projectId },
    trashed: false,
    title: "Repair the polling process",
    description: "",
    url: "https://linear.app/example/issue/ENG-3",
    updatedAt: "2026-12-25T10:00:00.000Z",
    startedAt: null,
    completedAt: null,
    stateHistory: [],
    relations: [],
    labels: [],
    attachments: [],
    pullRequests: [],
    comments: window([]),
    ...overrides,
  };
}

function reads(call: LinearCall) {
  return new LinearReads(call, {
    resolve: async () => ({ teamId, projectId }),
  });
}

test("reads project and state scoped issue pages with inline blocker metadata", async () => {
  const skips: unknown[] = [];
  const block = {
    id: blockerId,
    identifier: "ENG-4",
    status: "Canceled",
    trashed: false,
  };
  const related = {
    relationType: "related",
    direction: "inbound",
    issue: block,
  };
  const client = new LinearReads(
    async (name, args) => {
      assert.equal(name, "ListIssues");
      assert.deepEqual(args.view, {
        type: "Team",
        facet: "all",
        includeSubTeams: false,
        teamId,
      });
      assert.deepEqual(args.filter, {
        project: { $is: projectId },
        status: { $is: "Todo" },
      });
      skips.push(args.skip);
      return args.skip === 0
        ? {
            page: { offset: 0, count: 1, hasMore: true },
            issues: [
              issue({
                relations: [
                  related,
                  {
                    relationType: "duplicate",
                    direction: "inbound",
                    issue: block,
                  },
                  {
                    relationType: "blocks",
                    direction: "outbound",
                    issue: block,
                  },
                  {
                    relationType: "blockedBy",
                    direction: "inbound",
                    issue: block,
                  },
                ],
                labels: [
                  { name: "Symphony mode › Direct" },
                  { name: "needs-human" },
                ],
              }),
            ],
          }
        : {
            page: { offset: 1, count: 1, hasMore: false },
            issues: [issue({ id: blockerId, identifier: "ENG-4" })],
          };
    },
    {
      resolve: async (input) => {
        assert.deepEqual(input, {
          team: "ENG",
          project: "symphony-slug",
          state: "Todo",
        });
        return { teamId, projectId };
      },
    },
  );

  const issues = await client.listIssues({
    team: "ENG",
    project: "symphony-slug",
    state: "Todo",
  });

  assert.deepEqual(skips, [0, 1]);
  assert.deepEqual(
    issues.map(({ identifier }) => identifier),
    ["ENG-3", "ENG-4"],
  );
  assert.equal(issues[0].projectId, projectId);
  assert.deepEqual(issues[0].blockedBy, [
    { id: blockerId, identifier: "ENG-4", state: "Canceled" },
  ]);
  assert.deepEqual(issues[0].labels, ["Symphony mode › Direct", "needs-human"]);
});

test("reads a legacy issue identifier and preserves links, workflow markers and historical evidence", async () => {
  const completedAt = "2026-12-25T09:30:00.000Z";
  const blockedAt = "2026-12-25T08:00:00.000Z";
  const description = `[No PR required]\n\n[Previous discussion](<${prBase}/1>)`;
  const marker = "原因代碼：`TARGET_CI_MISSING`\n目標 commit：`sha`";
  const reference = `<pull-request id="${prId}" label="acme/symphony#4" href="https://linear.app/example/review/pr" />`;
  const reply = `[Proof](${prBase}/5)`;
  const post = `Finished ${prBase}/6`;
  const client = reads(async (name, args) => {
    assert.equal(name, "RetrieveEntities");
    const selection = (
      args.selectByType as {
        Issue: { comments: { offset: number; select: { body: unknown } } };
      }
    ).Issue;
    assert.equal(selection.comments.select.body, true);
    if (selection.comments.offset === 0) {
      assert.deepEqual(args.entities, [{ type: "Issue", id: "ENG-3" }]);
      return {
        entities: [
          {
            entityName: "Issue",
            ...issue({
              description,
              project: null,
              status: "Done",
              completedAt,
              stateHistory: [
                { state: { name: "Blocked" }, startedAt: blockedAt },
                { state: { name: "Done" }, startedAt: completedAt },
              ],
              attachments: [{ url: `${prBase}/2` }],
              pullRequests: [{ url: `${prBase}/3` }, { url: `${prBase}/1` }],
              comments: window(
                [
                  {
                    id: "comment-1",
                    body: `${marker}\n${reference}`,
                    replies: [{ id: "reply", body: reply }],
                  },
                ],
                0,
                true,
              ),
            }),
          },
        ],
      };
    }
    assert.equal(selection.comments.offset, 1);
    assert.deepEqual(args.entities, [{ type: "Issue", id: issueId }]);
    return {
      entities: [
        {
          entityName: "Issue",
          id: issueId,
          comments: window([{ id: "comment-2", body: post, replies: [] }], 1),
        },
      ],
    };
  });

  const bodies: string[] = [];
  const result = await client.getIssue("ENG-3", (body) => bodies.push(body));

  assert.equal(result.id, issueId);
  assert.equal(result.projectId, undefined);
  assert.equal(result.description, description);
  assert.equal(result.startedAt, undefined);
  assert.equal(result.completedAt, completedAt);
  assert.deepEqual(result.stateHistory, [
    { state: "Blocked", startedAt: blockedAt },
    { state: "Done", startedAt: completedAt },
  ]);
  assert.deepEqual(
    result.prUrls,
    [1, 2, 3, 4, 5, 6].map((pr) => `${prBase}/${pr}`),
  );
  assert.deepEqual(bodies, [`${marker}\n${reference}`, reply, post]);
});

test("fails safely for inconsistent list pages, out-of-scope issues and missing scheduling metadata", async (t) => {
  const cases = [
    {
      label: "stalled pagination",
      page: { offset: 0, count: 0, hasMore: true },
      issues: [],
      error: /pagination/,
    },
    {
      label: "wrong project",
      issues: [issue({ project: null })],
      error: /requested scope/,
    },
    {
      label: "wrong state",
      issues: [issue({ status: "Done" })],
      error: /requested scope/,
    },
    {
      label: "missing labels",
      issues: [issue({ labels: undefined })],
      error: /labels/,
    },
    {
      label: "missing relations",
      issues: [issue({ relations: undefined })],
      error: /relations/,
    },
    {
      label: "unrecognized relation",
      issues: [
        issue({
          relations: [
            {
              relationType: "unrecognized",
              direction: "inbound",
              issue: { id: blockerId },
            },
          ],
        }),
      ],
      error: /relationType/,
    },
  ];
  for (const input of cases)
    await t.test(input.label, async () => {
      const client = reads(async () => ({
        page: input.page ?? {
          offset: 0,
          count: input.issues.length,
          hasMore: false,
        },
        issues: input.issues,
      }));
      await assert.rejects(
        client.listIssues({ team: "ENG", project: projectId, state: "Todo" }),
        input.error,
      );
    });
});

test("rejects repeated issue pages and a RetrieveEntities identity mismatch", async () => {
  const client = reads(async (name, args) =>
    name === "ListIssues"
      ? {
          page: { offset: args.skip, count: 1, hasMore: true },
          issues: [issue()],
        }
      : { entities: [{ entityName: "Issue", ...issue() }] },
  );

  await assert.rejects(client.listIssues({ team: "ENG" }), /repeated issue/);
  await assert.rejects(client.getIssue(blockerId), /different identity/);
});

test("rejects a repeated comment page before disclosing partial callback results", async () => {
  const comment = { id: "comment-1", body: "Original handoff", replies: [] };
  const client = reads(async (_name, args) => {
    const {
      Issue: {
        comments: { offset },
      },
    } = args.selectByType as { Issue: { comments: { offset: number } } };
    return {
      entities: [
        {
          entityName: "Issue",
          ...issue({ comments: window([comment], offset, offset === 0) }),
        },
      ],
    };
  });

  await assert.rejects(
    client.getIssue(issueId, () =>
      assert.fail("Incomplete comments reached callback"),
    ),
    /repeated comment/,
  );
});

test("rejects incomplete blocker evidence when the related issue cannot be read", async () => {
  const client = reads(async (name, args) => {
    assert.equal(name, "RetrieveEntities");
    const entities = args.entities as Array<{ id: string }>;
    if (entities[0].id === blockerId) return { entities: [] };
    assert.equal(entities[0].id, issueId);
    return {
      entities: [
        {
          entityName: "Issue",
          ...issue({
            relations: [
              {
                relationType: "blockedBy",
                direction: "inbound",
                issue: { id: blockerId },
              },
            ],
          }),
        },
      ],
    };
  });

  await assert.rejects(client.getIssue(issueId), /entities/);
});
