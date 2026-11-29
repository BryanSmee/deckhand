// Merge notices (#1156): a pull request merged into a repository's default branch is told to the
// open sessions of that repository's work runs (modes.mjs `notices`) whose agent takes messages
// mid-run, so that they rebase before they push rather than find out at `gh pr ready` or from
// the conflict watcher. Not a comment: no 👀, nothing handled, answered or delivered, and the
// queue's comments are left as they are. Best-effort, not kept in the store: a restart drops
// what it hadn't sent, the conflict watcher (conflicts.mjs) covers what a notice misses.
// The repo's `notices.merges: false` turns them off (repo-config-notices.mjs).
import { agentFor } from "./agents/index.mjs";
import { repoAllowed } from "./config.mjs";
import { linkedIssue, prId, taskKey } from "./events.mjs";
import { getJson } from "./github.mjs";
import { noticed } from "./modes.mjs";
import { NOTICE_FILES, noticeMessage } from "./prompts.mjs";
import { writeEvent } from "./runlog.mjs";
import { taskId } from "./spelling.mjs";

// A `pull_request` delivery that says a pull request merged into its repo's default branch →
// { repo, base, merge: { number, title, sha, total }, skip, at }, else null. `skip`: the task
// keys (lowercase) of the pull request itself and of the issue it closes, whose work just
// landed; `at`: when it merged (ms).
export function mergedInto(config, event, p) {
  const pr = p?.pull_request;
  const repo = p?.repository?.full_name;
  const base = p?.repository?.default_branch;
  if (event !== "pull_request" || p.action !== "closed" || !pr?.merged_at) return null;
  if (!p.installation?.id || !repo || !base || pr.base?.ref !== base) return null;
  if (!repoAllowed(config, repo)) return null;
  const issue = linkedIssue(pr, repo);
  const skip = [prId(pr.number), issue].filter(Boolean).map((id) => taskId(taskKey(repo, id)));
  const merge = {
    number: pr.number,
    title: typeof pr.title === "string" ? pr.title : "",
    sha: typeof pr.merge_commit_sha === "string" ? pr.merge_commit_sha : null,
    total: Number.isInteger(pr.changed_files) ? pr.changed_files : null,
  };
  return { repo, base, merge, skip, at: Date.parse(pr.merged_at) || null };
}

// `ctx` (../orchestrator/server.mjs): `tasks`, `runner`, `sendExternal()`, `github`,
// `repoSettings()`, `config.debounceMs` (a burst's pause), `stopping`, read at call time.
export function createNotices(ctx) {
  const { config, log } = ctx;
  // Run id → { task, live, base, merges, timer }: the notice waiting its pause, so a burst of
  // merges (a merge queue, auto-merges) reaches each run as one, those whose reads (settings,
  // files) end within the pause: a later one is a notice of its own (best effort).
  const waiting = new Map();

  // The sessions a merge in `repo` at `at` (ms, null: unknown) is told to: open, of a mode that
  // is noticed, with an agent that takes messages, and not `skip`'s tasks. A sandbox's only with
  // `push` among its capabilities (decided before its inbox opens: none, no notice), as one
  // without has no branch to rebase (a read-only audit); a machine's pushes are its own, not
  // Deckhand's to know. Not one started after the merge: its base has it already (a redelivery).
  function sessions(repo, skip, at) {
    const own = repo.toLowerCase();
    return [...(ctx.tasks?.values() ?? [])].filter((task) => {
      const live = task.live;
      if (!live?.open || live.finishing || live.cancelled) return false;
      if (task.repo?.toLowerCase() !== own || skip.includes(taskId(live.key))) return false;
      if (!live.external && !live.capabilities?.includes("push")) return false;
      if (at !== null && live.record?.startedAt > at) return false;
      return noticed(live.mode) && agentFor(live.record?.agent).takesMessages;
    });
  }

  // A merge (mergedInto()'s) → the notices it queued; nothing waits on its GitHub reads.
  async function merged({ repo, base, merge, skip, at = null }) {
    if (!sessions(repo, skip, at).length) return 0;
    let read;
    try {
      read = await ctx.repoSettings(repo, base);
    } catch (error) {
      log(`${repo}: no merge notice for #${merge.number}, its settings: ${error.message ?? error}`);
      return 0;
    }
    // A config with errors does nothing, as for the conflict watcher: its `notices` may be off.
    if (read?.errors?.length || read?.settings?.notices?.merges === false) return 0;
    const files = await changedFiles(repo, merge.number);
    // Read again: a session may have ended during the reads.
    const told = sessions(repo, skip, at);
    for (const task of told) later(task, base, { ...merge, files });
    if (told.length) log(`${repo}: #${merge.number} merged, ${told.length} session(s) to tell`);
    return told.length;
  }

  // The first names of its files, null when GitHub doesn't say: the notice goes without them.
  async function changedFiles(repo, number) {
    try {
      const path = `/repos/${repo}/pulls/${number}/files?per_page=${NOTICE_FILES}`;
      const files = await getJson(ctx.github, repo, path);
      return Array.isArray(files) ? files.map((f) => f?.filename).filter(Boolean) : null;
    } catch (error) {
      log(`${repo}: #${number}'s files, for its merge notice: ${error.message ?? error}`);
      return null;
    }
  }

  // `merge` for the task's run, after the pause, with those that come during it.
  function later(task, base, merge) {
    const live = task.live;
    const kept = waiting.get(live.id);
    if (kept?.live === live) {
      if (!kept.merges.some((m) => m.number === merge.number)) kept.merges.push(merge);
      return;
    }
    const entry = { task, live, base, merges: [merge], timer: null };
    // Not in the store: an orchestrator that stops drops it (send()), as said above.
    entry.timer = setTimeout(() => send(entry), config.debounceMs ?? 0);
    entry.timer.unref?.();
    waiting.set(live.id, entry);
  }

  // The notice, if its run is still the task's and its session still open.
  function send({ task, live, base, merges }) {
    waiting.delete(live.id);
    if (ctx.stopping || task.live !== live || !live.open || live.finishing || live.cancelled) {
      return false;
    }
    const text = noticeMessage(base, merges);
    // An external run's machine reads it from its outbox (external-runs.mjs sendExternal()).
    if (live.external) ctx.sendExternal(task, text);
    else ctx.runner.send(live.id, text, agentFor(live.record?.agent));
    const said = merges.map(({ number, title, sha }) => ({ number, title, sha }));
    writeEvent(live.logFile, "notice", { base, merges: said });
    log(`${live.key}: told of ${merges.map((m) => `#${m.number}`).join(", ")} merged`);
    return true;
  }

  return { merged };
}
