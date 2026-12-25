import assert from "node:assert/strict";
import test from "node:test";
import { LinearWrites } from "../src/linear-writes.js";

const issueId = "87dd039c-7308-4b6a-8b6d-82e4af283fa1";
const teamId = "265ab609-23c9-4241-a5b6-313081d7e4c1";
const projectId = "1bea7630-2f73-401d-9231-5c1df68e5cbf";
const commentId = "0534df55-dfdf-4646-a4dd-b50da2e8fac9";
const needsHuman = {
  id: "71548ba9-c5f7-4439-acef-e368b5b61925",
  name: "needs-human",
};
const newSession = {
  id: "e10a295b-5530-4a19-a849-18186f84a286",
  name: "new-session",
};
const manualOnly = {
  id: "cedd0803-961d-4b8a-b508-f95456a3e778",
  name: "no-auto-pickup",
};
const grouped = {
  id: "d5868e94-7572-407d-ac6b-083435454576",
  name: "Symphony mode › Direct",
};
const literal = {
  id: "53dd3022-e7c8-4067-9c2f-851f10547b94",
  name: "Symphony mode/Direct",
};

const scope = { resolve: async () => ({ teamId, projectId }) };
const savedIssue = { issue: { id: issueId, identifier: "DEV-26" } };

function issuePage(
  items: Array<{ id: string; name: string }>,
  offset = 0,
  totalCount = items.length,
) {
  return {
    entities: [
      {
        id: issueId,
        team: { id: teamId },
        labels: {
          page: {
            offset,
            count: items.length,
            totalCount,
            hasMore: offset + items.length < totalCount,
          },
          items,
        },
      },
    ],
  };
}

test("changes state with exact atomic label deltas and preserves other labels", async () => {
  let updates = 0;
  const writes = new LinearWrites(async (name, args) => {
    switch (name) {
      case "RetrieveEntities":
        return issuePage([newSession, manualOnly]);
      case "ListIssueLabels":
        assert.deepEqual(args.view, {
          type: "Team",
          team: { id: teamId },
          includeInheritedLabels: true,
          includeWorkspaceLabels: true,
        });
        if (args.skip === 0)
          return {
            totalCount: 2,
            page: { offset: 0, count: 1, hasMore: true },
            labels: [newSession],
          };
        assert.equal(args.skip, 1);
        return {
          totalCount: 2,
          page: { offset: 1, count: 1, hasMore: false },
          labels: [needsHuman],
        };
      case "UpdateIssue":
        updates++;
        assert.deepEqual(args, {
          issue: { id: issueId },
          state: { name: "Blocked" },
          labels: [
            { type: "remove", ids: [newSession.id] },
            { type: "add", ids: [needsHuman.id] },
          ],
        });
        return savedIssue;
      default:
        throw new Error(`Unexpected call ${name}`);
    }
  }, scope);

  await writes.updateIssue(issueId, {
    state: "Blocked",
    removeLabels: [newSession.name],
    addLabels: [needsHuman.name],
  });
  assert.equal(updates, 1);
});

test("explicit replacement reads all attached label IDs and supports clearing the set", async () => {
  let updates = 0;
  const writes = new LinearWrites(async (name, args) => {
    if (name === "RetrieveEntities") {
      const select = args.selectByType as {
        Issue: { labels: { offset: number } };
      };
      const offset = select.Issue.labels.offset;
      if (offset === 0) return issuePage([grouped], 0, 2);
      assert.equal(offset, 1);
      return issuePage([literal], 1, 2);
    }
    assert.equal(name, "UpdateIssue");
    updates++;
    assert.deepEqual(args, {
      issue: { id: issueId },
      labels: [{ type: "remove", ids: [grouped.id, literal.id] }],
    });
    return savedIssue;
  }, scope);
  await writes.updateIssue(issueId, { labels: [] });
  assert.equal(updates, 1);
});

test("incomplete label pagination prevents a replacement", async () => {
  const writes = new LinearWrites(async (name) => {
    assert.equal(name, "RetrieveEntities");
    const result = issuePage([manualOnly], 0, 2);
    result.entities[0].labels.page.hasMore = false;
    return result;
  }, scope);
  await assert.rejects(
    writes.updateIssue(issueId, { labels: [], state: "Todo" }),
    /invalid label pagination/,
  );
});

test("removing an already absent label succeeds without a mutation", async () => {
  const writes = new LinearWrites(async (name) => {
    assert.equal(name, "RetrieveEntities");
    return issuePage([]);
  }, scope);
  await writes.updateIssue(issueId, { removeLabels: [newSession.name] });
});

test("missing or ambiguous label evidence prevents a combined state mutation", async () => {
  const cases = [
    { labels: [], error: /was not found/ },
    {
      labels: [needsHuman, { ...newSession, name: needsHuman.name }],
      error: /is ambiguous/,
    },
  ];
  for (const { labels, error } of cases) {
    const writes = new LinearWrites(async (name) => {
      if (name === "RetrieveEntities") return issuePage([manualOnly]);
      assert.equal(name, "ListIssueLabels");
      return {
        totalCount: labels.length,
        page: { offset: 0, count: labels.length, hasMore: false },
        labels,
      };
    }, scope);
    await assert.rejects(
      writes.updateIssue(issueId, {
        state: "Blocked",
        addLabels: [needsHuman.name],
      }),
      error,
    );
  }
});

test("posts comments to the resolved issue without changing the body", async () => {
  const body = "First line\n\n**Second line.**";
  let posted = 0;
  const writes = new LinearWrites(async (name, args) => {
    if (name === "RetrieveEntities") {
      assert.deepEqual(args.entities, [{ type: "Issue", id: "DEV-26" }]);
      return { entities: [{ id: issueId, identifier: "DEV-26" }] };
    }
    assert.equal(name, "PostComment");
    posted++;
    assert.deepEqual(args, { target: { type: "Issue", id: issueId }, body });
    return {
      comment: { id: commentId, parent: { type: "Issue", id: issueId } },
    };
  }, scope);
  await writes.comment("DEV-26", body);
  assert.equal(posted, 1);
});

test("creates an issue in resolved scope with exact label and state references", async () => {
  const writes = new LinearWrites(
    async (name, args) => {
      if (name === "ListIssueLabels")
        return {
          totalCount: 2,
          page: { offset: 0, count: 2, hasMore: false },
          labels: [grouped, literal],
        };
      assert.equal(name, "CreateIssue");
      assert.deepEqual(args, {
        team: { id: teamId },
        project: { id: projectId },
        title: "Follow-up",
        description: "First line\nSecond line",
        state: { name: "Todo" },
        labels: [{ id: literal.id }],
      });
      return savedIssue;
    },
    {
      async resolve(input) {
        assert.equal(input.team, "DEV");
        assert.equal(input.project, "symphony-machine");
        return { teamId, projectId };
      },
    },
  );

  assert.equal(
    await writes.createIssue({
      team: "DEV",
      project: "symphony-machine",
      title: "Follow-up",
      description: "First line\nSecond line",
      state: "Todo",
      labels: [literal.name],
    }),
    issueId,
  );
});

test("a mismatched legacy identifier must not redirect a write", async () => {
  const writes = new LinearWrites(async (name) => {
    assert.equal(name, "RetrieveEntities");
    return { entities: [{ id: issueId, identifier: "ENG-42" }] };
  }, scope);
  await assert.rejects(writes.comment("ENG-41", "message"), /different issue/);
});
