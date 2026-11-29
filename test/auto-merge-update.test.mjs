// Auto-merge's branch update (#1154, review-update.mjs, `review.update_branch`): a pull request
// behind its base, nothing else blocking, gets its base merged in, its CI waited for, then the
// merge, without a second review; what isn't Deckhand's own update, and a base that keeps moving,
// refuse.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { parseRepoConfig } from "../listener/repo-config.mjs";
import { reviewLoop } from "../listener/review-loop.mjs";
import { mergeInput } from "../listener/review-merge.mjs";
import { mergedText } from "../listener/review-texts.mjs";
import { startUpdate } from "../listener/review-update.mjs";
import { policyEngine, tempDir } from "./helpers.mjs";
import { config, MERGE, PR, setup } from "./auto-merge-fakes.mjs";

const GOING = [{ name: "CI", status: "in_progress", conclusion: null }];
const PASSED = [{ name: "CI", status: "completed", conclusion: "success" }];
const FAILED = [{ name: "CI", status: "completed", conclusion: "failure" }];

// A workflow run completed on `sha`, as GitHub delivers it.
const completed = (sha) => ({
  action: "completed",
  installation: { id: 1 },
  repository: { full_name: "org/repo" },
  workflow_run: { head_sha: sha },
});
// A push to pull request #5 at `sha`.
const synchronize = (sha) => ({
  action: "synchronize",
  installation: { id: 1 },
  repository: { full_name: "org/repo" },
  pull_request: { ...PR, head: { ...PR.head, sha } },
});

const entryOf = (s) => s.reviews.entry("org/repo", 5);

test("update: behind its base, updated with a merge from the reviewed head, merged once its CI passes", async (t) => {
  const runsOf = { "sha-2": GOING };
  const s = setup(t, { behind: 2, update: {}, runsOf });
  assert.equal(await s.settle(), null);
  // GitHub's merge of the base, from the reviewed commit only.
  assert.deepEqual(
    s.updates().map((c) => [c.method, c.body]),
    [["PUT", { expected_head_sha: "sha-1" }]],
  );
  assert.equal(s.merges().length, 0);
  assert.equal(s.replies.length, 0);
  const waiting = entryOf(s).waiting;
  assert.equal(waiting.sha, "sha-2");
  assert.equal(waiting.reviewed, "sha-1");
  assert.deepEqual(waiting.updates, ["sha-2"]);
  assert.equal(entryOf(s).head, "sha-2");
  // The dashboard's line.
  assert.deepEqual(reviewLoop(entryOf(s)).updated, { base: "main", sha: "sha-2", count: 1 });
  // A run done on the old head decides nothing; on the new one, the merge, at that head.
  runsOf["sha-2"] = PASSED;
  await s.reviews.checksDone("workflow_run", completed("sha-1"));
  assert.equal(s.merges().length, 0);
  await s.reviews.checksDone("workflow_run", completed("sha-2"));
  assert.deepEqual(
    s.merges().map((c) => c.body),
    [{ sha: "sha-2", merge_method: "squash" }],
  );
  // No second review, nor any run.
  assert.equal(s.accepted.length, 0);
  assert.equal(s.replies.length, 1);
  assert.match(
    s.replies[0].text,
    /the review of sha-1 found nothing blocking, Deckhand updated its branch with `main` \(now sha-2, `review\.update_branch`\), the repository's checks passed on it/,
  );
});

test("update: its CI failing, or not done in review.merge_wait from the update, refuses", async (t) => {
  const failed = setup(t, { behind: 1, update: {}, runsOf: { "sha-2": FAILED } });
  assert.equal(await failed.settle(), null);
  assert.equal(failed.merges().length, 0);
  assert.match(failed.replies[0].text, /GitHub Actions runs on sha-2 failed: CI \(failure\)/);
  // Still going once merge_wait is over, counted from the update.
  const slow = setup(t, {
    yaml: `${MERGE}  merge_wait: 10\n`,
    behind: 1,
    update: {},
    runsOf: { "sha-2": GOING },
  });
  await slow.settle();
  assert.equal(slow.replies.length, 0);
  slow.advance(9 * 60_000);
  await slow.reviews.tick();
  assert.equal(slow.replies.length, 0);
  slow.advance(2 * 60_000);
  await slow.reviews.tick();
  assert.equal(slow.merges().length, 0);
  assert.match(slow.replies[0].text, /its checks didn't finish in time \(10 minutes/);
  // Just updated, no run started yet on the new head: waited for, as its old head had some.
  const none = setup(t, { behind: 1, update: {}, runsOf: { "sha-2": [] } });
  await none.settle();
  assert.equal(none.merges().length + none.replies.length, 0);
  assert.equal(entryOf(none).waiting.expectRuns, true);
});

test("update: only for a branch it would merge: a failed run or deny_merge on the reviewed head refuses without one", async (t) => {
  const failed = setup(t, { behind: 1, update: {}, runs: FAILED });
  assert.equal(await failed.settle(), null);
  assert.equal(failed.updates().length, 0);
  assert.match(failed.replies[0].text, /GitHub Actions runs on sha-1 failed: CI \(failure\)/);
  const policy = policyEngine(t, {
    files: { "size.rego": "package deckhand" },
    messages: () => ["a human merges this one"],
  });
  const denied = setup(t, { behind: 1, update: {}, policies: policy.engine });
  await denied.settle();
  assert.equal(denied.updates().length, 0);
  assert.match(denied.replies[0].text, /`deny_merge`\): `a human merges this one`/);
  // Its runs still going: the policies are asked before the update all the same.
  const deniedGoing = setup(t, { behind: 1, update: {}, runs: GOING, policies: policy.engine });
  await deniedGoing.settle();
  assert.equal(deniedGoing.updates().length, 0);
  assert.match(deniedGoing.replies[0].text, /`deny_merge`\): `a human merges this one`/);
  // Its runs still going (`unstable` meanwhile): updated rather than waited for, the new head's
  // runs and state deciding.
  const going = setup(t, {
    behind: 1,
    update: {},
    runs: GOING,
    runsOf: { "sha-2": PASSED },
    pulls: [{ mergeable_state: "unstable" }, { mergeable_state: "unstable" }, {}],
  });
  await going.settle();
  assert.equal(going.updates().length, 1);
  assert.deepEqual(
    going.merges().map((c) => c.body.sha),
    ["sha-2"],
  );
});

test("update: only for CI that is GitHub Actions alone: another App's check or a status refuses as before", async (t) => {
  const cases = [
    [{ checks: [{ name: "circleci", app: { slug: "circleci" } }] }, /\(`circleci`\)/],
    [{ statuses: [{ context: "buildkite/app", state: "success" }] }, /\(`buildkite\/app`\)/],
  ];
  for (const [over, names] of cases) {
    const s = setup(t, { behind: 1, update: {}, runs: [], ...over });
    assert.equal(await s.settle(), null);
    assert.equal(s.updates().length + s.merges().length, 0);
    assert.match(s.replies[0].text, /its CI isn't GitHub Actions alone/);
    assert.match(s.replies[0].text, names);
  }
  // GitHub Actions' own check runs are its runs': updated.
  const actions = setup(t, {
    behind: 1,
    update: {},
    checks: [{ name: "test", app: { slug: "github-actions" } }],
  });
  await actions.settle();
  assert.equal(actions.updates().length, 1);
});

test("startUpdate: the old head's runs unreadable, the new head's are waited for; the gate's files reused", async () => {
  const calls = [];
  const github = async (repo, method, path) => {
    calls.push(`${method} ${path}`);
    if (path.includes("/actions/runs")) return new Response("{}", { status: 403 });
    return new Response("{}", { status: 202 });
  };
  const files = [{ filename: "a.mjs" }];
  const at = { repo: "org/repo", number: 5, sha: "sha-1", base: "main", files };
  const { updating } = await startUpdate(github, at);
  assert.equal(updating.runs, 1);
  assert.ok(!calls.some((c) => c.includes("/files")));
  assert.deepEqual(calls.at(-1), "PUT /repos/org/repo/pulls/5/update-branch");
});

test("update: GitHub refusing it refuses the merge with its reason; a conflict is left to the conflict watcher", async (t) => {
  const conflict = setup(t, {
    behind: 1,
    update: { status: 422, message: "merge conflict between base and head" },
  });
  assert.equal(await conflict.settle(), null);
  assert.equal(conflict.merges().length, 0);
  assert.match(
    conflict.replies[0].text,
    /its branch is behind `main` and GitHub refused to update it \(422: merge conflict between base and head\)/,
  );
  assert.equal(entryOf(conflict).rebaseRetry, true);
  const refused = setup(t, {
    behind: 1,
    update: { status: 403, message: "Resource not accessible by integration" },
  });
  await refused.settle();
  assert.match(refused.replies[0].text, /\(403: Resource not accessible by integration\)/);
  assert.notEqual(entryOf(refused).rebaseRetry, true);
  // A conflict GitHub sees already: no update, the conflict watcher's run.
  const dirty = setup(t, { behind: 1, update: {}, pr: { mergeable_state: "dirty" } });
  await dirty.settle();
  assert.equal(dirty.updates().length, 0);
  assert.match(dirty.replies[0].text, /`mergeable_state: dirty`/);
});

test("update: a head that isn't Deckhand's own update fails the reviewed-commit gate", async (t) => {
  const cases = [
    // One parent: a push, not a merge of the base.
    [{ parents: { "sha-2": ["sha-1"] } }, /not Deckhand's update of its branch/],
    // Its first parent another commit than the reviewed head.
    [{ parents: { "sha-2": ["sha-0", "base-1"] } }, /not Deckhand's update/],
    // Its second parent not on the base.
    [{ onBase: { "base-1": "diverged" } }, /not Deckhand's update/],
    // Other files changed than the reviewed ones.
    [
      { files: [{ filename: "listener/x.mjs" }, { filename: "listener/y.mjs" }] },
      /the update of its branch with `main` \(sha-2\) changed which files it changes/,
    ],
  ];
  for (const [update, why] of cases) {
    const s = setup(t, { behind: 1, update });
    assert.equal(await s.settle(), null, String(why));
    assert.equal(s.merges().length, 0, String(why));
    assert.match(s.replies[0].text, why);
  }
  // Someone's push while GitHub makes the update.
  const pushed = setup(t, { behind: 1, update: { applied: false } });
  await pushed.settle();
  assert.equal(pushed.replies.length, 0);
  assert.ok(entryOf(pushed).waiting.updating);
  pushed.push("sha-x", ["sha-1"]);
  await pushed.reviews.pushed("pull_request", synchronize("sha-x"));
  assert.equal(pushed.merges().length, 0);
  assert.match(
    pushed.replies[0].text,
    /a commit was pushed after the review \(sha-1, now sha-x\), not Deckhand's update/,
  );
});

test("update: the trusted-files gate is asked again of the updated head", async (t) => {
  const s = setup(t, {
    behind: 1,
    // The same names, so the update is its own; a trusted file among them refuses all the same.
    files: [{ filename: ".github/workflows/ci.yml" }],
    update: {},
  });
  await s.settle();
  assert.equal(s.updates().length, 0, "the first decision refuses before any update");
  assert.match(s.replies[0].text, /changes files Deckhand trusts/);
  // The update brings a config naming one of its files (its review instructions, say): asked
  // of the new head, with the settings read again then, it refuses.
  const named = setup(t, { behind: 1, update: { applied: false }, runsOf: { "sha-2": PASSED } });
  await named.settle();
  assert.equal(named.replies.length, 0);
  named.read.settings.review.instructions = "listener/x.mjs";
  named.push("sha-2", ["sha-1", "base-1"]);
  await named.reviews.pushed("pull_request", synchronize("sha-2"));
  assert.equal(named.merges().length, 0);
  assert.match(named.replies[0].text, /changes files Deckhand trusts: `listener\/x\.mjs`/);
});

test("update: a base that keeps moving is updated again, 3 times at most, then refused", async (t) => {
  const s = setup(t, {
    behind: 1,
    update: { behind: { "sha-2": 1, "sha-3": 1, "sha-4": 2 } },
    runsOf: { "sha-2": PASSED, "sha-3": PASSED, "sha-4": PASSED },
  });
  assert.equal(await s.settle(), null);
  assert.deepEqual(
    s.updates().map((c) => c.body.expected_head_sha),
    ["sha-1", "sha-2", "sha-3"],
  );
  assert.equal(s.merges().length, 0);
  assert.match(
    s.replies[0].text,
    /its base kept moving \(3 updates\): its branch is 2 commits behind `main`/,
  );
  // Moved once only: updated twice, then merged at the second update.
  const twice = setup(t, {
    behind: 1,
    update: { behind: { "sha-2": 1 } },
    runsOf: { "sha-2": PASSED, "sha-3": PASSED },
  });
  await twice.settle();
  assert.deepEqual(
    twice.merges().map((c) => c.body.sha),
    ["sha-3"],
  );
  assert.match(twice.replies[0].text, /with `main` \(2 times, now sha-3/);
});

test("update: its own synchronize starts no review, CI step or fix run; GitHub late, the delivery finishes it", async (t) => {
  const s = setup(t, {
    yaml: `${MERGE}  ci: wait\n`,
    behind: 1,
    update: { applied: false },
    runsOf: { "sha-2": PASSED },
  });
  await s.settle();
  // GitHub hasn't made it yet: waiting for it, said nowhere but the log and the dashboard.
  assert.equal(s.replies.length, 0);
  assert.deepEqual(reviewLoop(entryOf(s)).updated, { base: "main", sha: null, count: 1 });
  s.push("sha-2", ["sha-1", "base-1"]);
  await s.reviews.pushed("pull_request", synchronize("sha-2"));
  await s.reviews.consider("pull_request", synchronize("sha-2"));
  assert.equal(s.accepted.length, 0);
  assert.equal(entryOf(s).ciWaiting, undefined);
  assert.deepEqual(
    s.merges().map((c) => c.body.sha),
    ["sha-2"],
  );
});

test("update: the wait and its update survive a restart", async (t) => {
  const path = join(tempDir(t), "reviews.json");
  const first = setup(t, { path, behind: 1, update: { applied: false } });
  await first.settle();
  assert.ok(entryOf(first).waiting.updating);
  // The next orchestrator: GitHub made the update meanwhile, its delivery lost.
  const next = setup(t, {
    path,
    pr: { head: { ...PR.head, sha: "sha-2" } },
    update: { parents: { "sha-2": ["sha-1", "base-1"] } },
    runsOf: { "sha-2": GOING },
  });
  await next.reviews.tick();
  assert.equal(next.merges().length, 0);
  assert.deepEqual(entryOf(next).waiting.updates, ["sha-2"]);
  const again = setup(t, {
    path,
    pr: { head: { ...PR.head, sha: "sha-2" } },
    update: {},
    runsOf: { "sha-2": PASSED },
  });
  await again.reviews.checksDone("workflow_run", completed("sha-2"));
  assert.deepEqual(
    again.merges().map((c) => c.body.sha),
    ["sha-2"],
  );
  assert.equal(again.updates().length, 0);
});

test("update: off with update_branch: false or merge_wait: 0, refused as before", async (t) => {
  for (const yaml of [`${MERGE}  update_branch: false\n`, `${MERGE}  merge_wait: 0\n`]) {
    const s = setup(t, { yaml, behind: 1, update: {} });
    await s.settle();
    assert.equal(s.updates().length, 0, yaml);
    assert.match(s.replies[0].text, /its branch is 1 commit behind `main`.*: update the branch\./);
  }
});

test("update_branch: validated, on by default, shown", () => {
  const read = (yaml) => parseRepoConfig(yaml, config);
  assert.equal(read(MERGE).settings.review.updateBranch, true);
  assert.equal(read(`${MERGE}  update_branch: false\n`).settings.review.updateBranch, false);
  const bad = read(`${MERGE}  update_branch: sometimes\n`);
  assert.match(bad.errors.map((e) => e.message ?? e).join("\n"), /update_branch.*true or false/);
});

test("deny_merge's input counts the updates; the merge's comment says them", () => {
  const input = mergeInput({
    info: {},
    pr: { ...PR },
    files: [],
    issue: { number: 12 },
    review: null,
    runs: [],
    updates: 2,
  });
  assert.equal(input.updates, 2);
  assert.equal(mergeInput({ info: {}, pr: PR, files: [], issue: null, runs: [] }).updates, 0);
  assert.doesNotMatch(mergedText("sha-1", "squash", 0), /updated/);
});
