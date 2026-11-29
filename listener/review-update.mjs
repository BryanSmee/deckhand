// Auto-merge's branch update (#1154, `review.update_branch`, on by default): a pull request whose
// gates all pass but for a branch behind its base (review-merge.mjs mergeRefusal()'s `behind`)
// gets the base merged in by the orchestrator, with the App's token through the github service,
// as a run's `gh pr update-branch` would (github-pulls.mjs: a merge, never a rebase, from the
// head it saw). GitHub only does it without a conflict. The new head isn't reviewed again: it is
// accepted as the reviewed code only when it is that update (ownUpdate()): two parents, the head
// it updated and a commit of the base, and the same files changed. Its CI is then waited for as
// any merge's (review-decide.mjs), at most MAX_UPDATES times per pull request.
import { createHash } from "node:crypto";
import { ACTIONS_APP, countedRuns } from "./ci.mjs";
import { getJson, paginate } from "./github.mjs";
import { actionsRuns, MERGEABLE_WAIT_MS } from "./review-merge.mjs";
import { short } from "./review-texts.mjs";

// GitHub merges the base in after it answered (202): the pull request's head asked again this
// often, this many times, right after the update was asked for; then the wait goes on, one read
// per later decision (tick(), the update's `synchronize`).
export const UPDATE_TRIES = 4;

// The files pull request `number` changes, as a digest of their names (a rename's two): what the
// update must leave as it was, kept in the store without the list itself.
async function filesDigest(github, repo, number) {
  const files = await paginate(
    (path) => github(repo, "GET", path),
    `/repos/${repo}/pulls/${number}/files`,
  );
  return digestOf(files);
}

// filesDigest() of a list GitHub gave already (`…/pulls/{n}/files`).
function digestOf(files) {
  const names = [...new Set(files.flatMap((f) => [f.filename, f.previous_filename]))]
    .filter(Boolean)
    .sort();
  return createHash("sha256").update(JSON.stringify(names)).digest("hex");
}

// The update of pull request `number`'s branch at `sha` with `base` (its ref), asked of GitHub →
// { updating: { from, base, files, runs } } to wait for, or { why, rebase } when GitHub refuses
// it (a conflict, `rebase`: the conflict watcher's run). `runs`: the Actions runs `sha` had, so
// the new head's are waited for (mergeRefusal()'s `expectRuns`); unreadable, they are too, rather
// than a head merged before its CI starts. `files`: its changed files as mergeRefusal() just read
// them, else read here. Only for CI that is GitHub Actions alone (otherCi()): another App's
// check run or a commit status starts a moment after the update, and the new head, `clean`
// until then, would be merged before it ran.
export async function startUpdate(github, { repo, number, sha, base, files = null }) {
  const others = await otherCi(github, repo, sha);
  const behind = `its branch is behind \`${base}\``;
  if (!others) {
    return {
      why: `${behind}, and its checks other than GitHub Actions can't be read to wait for them on an update: update the branch`,
    };
  }
  if (others.length) {
    const names = others.slice(0, 5).map((n) => `\`${n}\``);
    return {
      why: `${behind}, and its CI isn't GitHub Actions alone (${names.join(", ")}), which Deckhand can't wait for on an update: update the branch`,
    };
  }
  const digest = files ? digestOf(files) : await filesDigest(github, repo, number);
  const read = await actionsRuns(github, repo, sha);
  const runs = read.ok ? countedRuns(read.runs).length : 1;
  const res = await github(
    repo,
    "PUT",
    `/repos/${repo}/pulls/${number}/update-branch`,
    // A merge, REST's only way (a rebase is GraphQL's `updateMethod`).
    { expected_head_sha: sha },
    [403, 404, 409, 422],
  );
  if (!res.ok) {
    const said = await res.json().catch(() => ({}));
    const detail = said?.message ? `: ${said.message}` : "";
    return {
      why: `its branch is behind \`${base}\` and GitHub refused to update it (${res.status}${detail})`,
      // A merge conflict GitHub found: the conflict watcher's rebase, whose end decides again.
      rebase: res.status === 422 && /conflict/i.test(said?.message ?? ""),
    };
  }
  return { updating: { from: sha, base, files: digest, runs } };
}

// The names of commit `sha`'s check runs that aren't GitHub Actions' and of its commit statuses
// (the first page of each), or null when GitHub doesn't list them.
async function otherCi(github, repo, sha) {
  const at = encodeURIComponent(sha);
  const checks = await getJson(
    github,
    repo,
    `/repos/${repo}/commits/${at}/check-runs?per_page=100`,
    [403, 404, 422],
  );
  const status = await getJson(
    github,
    repo,
    `/repos/${repo}/commits/${at}/status?per_page=100`,
    [403, 404, 422],
  );
  if (!checks || !status) return null;
  const apps = (checks.check_runs ?? []).filter((c) => c.app?.slug !== ACTIONS_APP);
  const names = [...apps.map((c) => c.name), ...(status.statuses ?? []).map((s) => s.context)];
  return [...new Set(names.map((n) => n ?? "?"))];
}

// The pull request's head once GitHub made the update `updating` asked for (startUpdate()) →
// { head } when it is that update (ownUpdate()), { pending } while the head is still the one it
// updated, { why } for any other head, { why, closed } for a pull request closed meanwhile.
// `tries`: how many reads (UPDATE_TRIES right after the update was asked for, else one).
export async function updatedHead(github, { repo, number, updating, sleep, tries = 1 }) {
  for (let i = 1; ; i++) {
    const pr = await getJson(github, repo, `/repos/${repo}/pulls/${number}`, [404]);
    if (!pr) return { why: "the pull request can't be read" };
    if (pr.state !== "open" || pr.merged) return { why: "it isn't open", closed: true };
    const head = pr.head?.sha;
    if (head && head !== updating.from) {
      const why = await ownUpdate(github, { repo, number, head, updating });
      return why ? { why } : { head };
    }
    if (i >= tries) return { pending: true };
    await sleep(MERGEABLE_WAIT_MS);
  }
}

// Why `head` isn't Deckhand's own update of `updating.from` with `updating.base`, or null: a
// merge commit whose first parent is the head it updated and whose second is on the base now
// (it may have moved since), changing the same files. Any other push, a person's or a run's,
// is code the review didn't read.
async function ownUpdate(github, { repo, number, head, updating }) {
  const pushed = `a commit was pushed after the review (${short(updating.from)}, now ${short(head)}), not Deckhand's update of its branch`;
  const commit = await getJson(
    github,
    repo,
    `/repos/${repo}/commits/${encodeURIComponent(head)}`,
    [404, 422],
  );
  const parents = (commit?.parents ?? []).map((p) => p.sha);
  if (parents.length !== 2 || parents[0] !== updating.from) return pushed;
  const onBase = await getJson(
    github,
    repo,
    `/repos/${repo}/compare/${encodeURIComponent(parents[1])}...${encodeURIComponent(updating.base)}?per_page=1`,
    [404, 422],
  );
  if (!["identical", "ahead"].includes(onBase?.status)) return pushed;
  if ((await filesDigest(github, repo, number)) !== updating.files) {
    return `the update of its branch with \`${updating.base}\` (${short(head)}) changed which files it changes`;
  }
  return null;
}
