// The auto-merge tests' fakes (auto-merge.test.mjs, auto-merge-update.test.mjs): a GitHub with
// Deckhand's mergeable pull request, the reviewer in auto-merge mode over it, and the reviews
// they post.
import { join } from "node:path";
import { parseRepoConfig } from "../listener/repo-config.mjs";
import { parseReview } from "../listener/review-parse.mjs";
import { reviewEvent } from "../listener/review-post.mjs";
import { createReviews } from "../listener/reviews.mjs";
import { fileMap, tempDir, testConfig } from "./helpers.mjs";

export const config = { ...testConfig(), bot: "deckhand-app[bot]", needsInputLabel: "needs-input" };

export const CLEAN =
  "Reads well.\n\n- **low** `a.mjs:1`: a typo.\n\nRating: 9/10\nVerdict: approve";
export const MEDIUM = "- **medium** `a.mjs:1`: a missing test.\n\nRating: 7/10\nVerdict: comment";
export const HIGH = "- **high** `a.mjs:1`: a hole.\n\nRating: 4/10\nVerdict: request-changes";
// The model's own "request changes", on low findings only.
export const LOW_CHANGES = "- **low** `a.mjs:1`: a typo.\n\nRating: 8/10\nVerdict: request-changes";

export const MERGE = "review:\n  on: ready\n  fix: true\n  merge: true\n";
export const FIX_ONLY = "review:\n  on: ready\n  fix: true\n";
// Auto-merge without the branch's update (`review.update_branch: false`, #1154).
export const NO_UPDATE = `${MERGE}  update_branch: false\n`;

// Deckhand's own pull request #5, closing #12, at sha-1, as GitHub has it.
export const PR = {
  number: 5,
  title: "Add a thing",
  state: "open",
  draft: false,
  body: "Closes #12",
  labels: [],
  html_url: "https://github.com/org/repo/pull/5",
  user: { login: "deckhand-app[bot]", type: "Bot" },
  head: { sha: "sha-1", repo: { full_name: "org/repo" } },
  base: { ref: "main" },
  mergeable_state: "clean",
  changed_files: 1,
};

// A fake GitHub with a mergeable pull request; `over` changes what it answers: `pr` (or
// `pulls`, successive answers), `info` (the repo), `files`, `runs` (Actions), `issueLabels`,
// `merge` (the merge's status), `behind` (the commits `main` has that the head doesn't; a status
// when GitHub can't compare them, `compareStatus`), `pullStatus` (GET of the pull request failing), `filesStatus`
// (GET of its files failing), `filesFail` (the next reads of its files failing, a count).
// `update`: GitHub's branch update (review-update.mjs), { status (202), message, heads (what each
// update makes the head: sha-2, sha-3…), applied (false: the head stays), parents (head → its
// commit's parents, else the head it updated and base-1), files (its files once updated), behind (head → the commits `main` has
// that it doesn't, else 0), onBase (a parent → its compare with `main`'s status, else ahead) };
// `runsOf`: the Actions runs by head; `push(sha)`: someone else's push, the head from then on.
export function fakeGitHub(over = {}) {
  const calls = [];
  const pulls = over.pulls ? [...over.pulls] : null;
  const update = over.update
    ? { status: 202, heads: ["sha-2", "sha-3", "sha-4"], ...over.update }
    : null;
  let head = null;
  const parentsOf = { ...update?.parents };
  const github = async (repo, method, path, body) => {
    calls.push({ method, path, body });
    const p = path.replace(/[?&]per_page=\d+&page=\d+$/, "");
    if (method === "GET" && p === "/repos/org/repo/pulls/5" && over.pullStatus) {
      return new Response("{}", { status: over.pullStatus });
    }
    if (method === "GET" && p === "/repos/org/repo/pulls/5") {
      const pr = { ...PR, ...(pulls ? (pulls.length > 1 ? pulls.shift() : pulls[0]) : over.pr) };
      return Response.json(head ? { ...pr, head: { ...pr.head, sha: head } } : pr);
    }
    if (method === "PUT" && p === "/repos/org/repo/pulls/5/update-branch" && update) {
      if (update.status !== 202) {
        return Response.json({ message: update.message ?? "no" }, { status: update.status });
      }
      if (update.applied !== false) {
        const next = update.heads.shift();
        parentsOf[next] = update.parents?.[next] ?? [body.expected_head_sha, "base-1"];
        head = next;
      }
      return Response.json({ message: "Updating pull request branch." }, { status: 202 });
    }
    const commit = /^\/repos\/org\/repo\/commits\/([^/?]+)$/.exec(p);
    if (method === "GET" && commit && parentsOf[commit[1]]) {
      return Response.json({
        sha: commit[1],
        parents: parentsOf[commit[1]].map((sha) => ({ sha })),
      });
    }
    const onBase = /^\/repos\/org\/repo\/compare\/([^/.]+)\.\.\.main\?per_page=1$/.exec(p);
    if (method === "GET" && onBase && update) {
      return Response.json({ status: update.onBase?.[onBase[1]] ?? "ahead", behind_by: 0 });
    }
    if (method === "GET" && p === "/repos/org/repo") {
      return Response.json({ private: true, allow_squash_merge: true, ...over.info });
    }
    if (method === "GET" && p === "/repos/org/repo/pulls/5/files" && over.filesStatus) {
      return new Response("{}", { status: over.filesStatus });
    }
    if (method === "GET" && p === "/repos/org/repo/pulls/5/files" && over.filesFail > 0) {
      over.filesFail--;
      return new Response("{}", { status: 502 });
    }
    if (method === "GET" && p === "/repos/org/repo/pulls/5/files") {
      const files = (head && update?.files) || over.files;
      return Response.json(files ?? [{ filename: "listener/x.mjs" }]);
    }
    if (method === "GET" && p.startsWith("/repos/org/repo/actions/runs?head_sha=")) {
      if (over.runsStatus) return new Response("{}", { status: over.runsStatus });
      const sha = decodeURIComponent(p.split("head_sha=")[1].split("&")[0]);
      const runs = over.runsOf?.[sha] ??
        over.runs ?? [{ name: "CI", status: "completed", conclusion: "success" }];
      return Response.json({ workflow_runs: runs });
    }
    if (method === "GET" && /^\/repos\/org\/repo\/compare\/main\.\.\.[^/?]+\?per_page=1$/.test(p)) {
      if (over.compareStatus) return new Response("{}", { status: over.compareStatus });
      const sha = decodeURIComponent(p.split("...")[1].split("?")[0]);
      const updated = update && sha !== PR.head.sha;
      const behind = updated ? (update.behind?.[sha] ?? 0) : (over.behind ?? 0);
      return Response.json({ status: "ahead", behind_by: behind });
    }
    // The head's check runs and statuses: none unless `checks` or `statuses` (their lists).
    if (method === "GET" && /^\/repos\/org\/repo\/commits\/[^/]+\/check-runs\?/.test(p)) {
      return Response.json({ check_runs: over.checks ?? [] });
    }
    if (method === "GET" && /^\/repos\/org\/repo\/commits\/[^/]+\/status\?/.test(p)) {
      return Response.json({ statuses: over.statuses ?? [] });
    }
    if (method === "GET" && p === "/repos/org/repo/issues/12") {
      return Response.json({ labels: over.issueLabels ?? [] });
    }
    if (method === "PUT" && p === "/repos/org/repo/pulls/5/merge") {
      const status = over.merge ?? 200;
      return Response.json(
        { message: status === 409 ? "Head branch was modified" : "ok" },
        { status },
      );
    }
    return new Response("{}", { status: 404 });
  };
  // Someone's push (`parents`: its commit's), or the update GitHub made late.
  const push = (sha, parents) => {
    head = sha;
    if (parents) parentsOf[sha] = parents;
  };
  return { github, calls, push };
}

// The reviewer in auto-merge mode: a temp reviews.json, a fake clock, queue and GitHub, the
// repo's `yaml`, and its grant (`allowAutoMerge`).
export function setup(
  t,
  {
    yaml = MERGE,
    grant = true,
    granted = {},
    path,
    busy = () => false,
    policies,
    runOf,
    externalOf,
    ...over
  } = {},
) {
  let time = 1_800_000_000_000;
  const advance = (ms) => (time += ms);
  const accepted = [];
  const replies = [];
  const merged = [];
  const decided = [];
  const gh = fakeGitHub(over);
  const read = parseRepoConfig(yaml, config);
  const reviews = createReviews({
    reviewed: fileMap(path ?? join(tempDir(t), "reviews.json")),
    config,
    repoSettings: async () => read,
    accept: async (item) => accepted.push(item),
    github: gh.github,
    busy,
    reply: async (repo, number, text) => replies.push({ number, text }),
    grantOf: () => ({ allowAutoMerge: grant, ...granted }),
    merged: (repo, pr) => merged.push(pr.number),
    policies,
    runOf,
    externalOf,
    decided: (repo, pr, entry) => decided.push({ repo, pr: pr.number, ...entry }),
    sleep: async () => {},
    now: () => (time += 1000),
  });
  const run = { repo: "org/repo", number: 5, base: "trunk", settings: read.settings, auto: true };
  // As postReview() posts it: its event from the review, as parsed with its tolerance.
  const posted = (message, pr = {}, allowed = "low") => {
    const review = parseReview(message, { allowed });
    return { event: reviewEvent(review), review, pr: { ...PR, ...pr } };
  };
  const settle = (message = CLEAN, extra = {}) =>
    reviews.settle({ ...run, ...extra }, posted(message));
  const merges = () => gh.calls.filter((c) => c.method === "PUT" && c.path.endsWith("/merge"));
  const updates = () => gh.calls.filter((c) => c.path.endsWith("/update-branch"));
  return {
    reviews,
    accepted,
    replies,
    merged,
    decided,
    calls: gh.calls,
    settle,
    merges,
    updates,
    push: gh.push,
    posted,
    run,
    read,
    over,
    advance,
  };
}
