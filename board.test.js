const test = require("node:test");
const assert = require("node:assert/strict");
const board = require("./app.js");

test("personal inbox respects assignments, drafts, aliases and blockers", () => {
  const data = { viewer_login: "Me", viewer_alias: "dev",
    prs: [{ reviewers: ["ME"] }, { reviewers: ["me"], is_draft: true },
      { author: "dev", ci_state: "ERROR", review_decision: "CHANGES_REQUESTED" }],
    issues: [{ author: "me" }, { assignees: ["me"] }],
    task_board: { tasks: [{ owner: "me", unmet_blockers: ["T-001"] },
      { owner: "me", effective_status: "completed" }] } };
  assert.deepEqual(board.personalInbox(data).map(r => r.label),
    ["等待 T-001", "待我评审", "CI 失败 · 需修改", "指派给我"]);
  assert.deepEqual(board.personalInbox({}), []);
});

test("load resolves configured aliases regardless of GitHub login case", async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ data: {
    viewer: { login: "Me" },
    repository: { object: { text: '{"aliases":{"me":"dev"},"projects":{"enabled":false}}' } },
    organization: { repositories: { nodes: [] } }
  } }));
  const d = await board.collectOrgBoard({token:"mock", org:"sample", configRepo:"settings", configPath:"main:board.config.json", fetchImpl});
  assert.equal(d.viewer_alias, "dev");
});
