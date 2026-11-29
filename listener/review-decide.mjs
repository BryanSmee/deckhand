// Auto-merge's decision (reviews.mjs, `review.merge`): once per pull request (mergeAt), the
// merge or a comment saying why not, after the review that ends the fix loop (autoMerge()).
// GitHub Actions runs still going defer it (`waiting`, decided again by recheck()); a branch
// behind its base is updated first (review-update.mjs, `review.update_branch`). Split from
// reviews.mjs, which can't grow (#1065); `ctx` is what it shares from createReviews().
import { taskKey, parseKey, prId } from "./events.mjs";
import { passed } from "./policies.mjs";
import { mergeBlockers, mergeRefusal, MAX_UPDATES } from "./review-merge.mjs";
import { fixesOf } from "./review-loop.mjs";
import { afterFixes, blockingWhat, mergedText, notMergedText, short } from "./review-texts.mjs";
import { startUpdate, UPDATE_TRIES, updatedHead } from "./review-update.mjs";

// `waiting` once GitHub made its update (`updating`), at `head`: the reviewed code from now on,
// its CI waited for. `reviewed`: the commit the review read, kept through every update.
function accepted(waiting, head) {
  const { updating, ...rest } = waiting;
  return {
    ...rest,
    sha: head,
    reviewed: waiting.reviewed ?? updating.from,
    updates: [...(waiting.updates ?? []), head],
    expectRuns: updating.runs > 0 || !!waiting.expectRuns,
    updatedWith: updating.base,
  };
}

// `ctx`: the pull requests' entries (`reviewed`) and createReviews()'s remember(), keep(),
// asking(), mergeMode() and limitOf(), with its `github`, `config`, `busy`, `sleep`,
// `externalOf`, `merged`, `reply`, `log` and `now`. → { autoMerge, recheck, refuse }.
export function createMergeDecision(ctx) {
  const { reviewed, remember, keep, github, config, busy, sleep, asking, externalOf } = ctx;
  const { merged, reply, log, now, mergeMode, limitOf } = ctx;

  // Leaves the pull request to the maintainer: a comment says why. Once per pull request.
  async function refuse(key, repo, number, why) {
    log(`${key}: not merged, ${why}`);
    await reply(repo, number, notMergedText(why));
    return null;
  }

  // The merge decision after an automatic review that started no fix run: once per pull
  // request (mergeAt), whatever it decides. Nothing blocking (mergeBlockers()), a review that
  // doesn't request changes (neither posted as REQUEST_CHANGES nor with that verdict) and every
  // gate passed: merged at the reviewed head commit, so a push since makes GitHub refuse it.
  // `fixDenied`: why the policies refused the fix run of this review (startFix()), said in the
  // refusal; `mode`: mergeMode()'s.
  async function autoMerge({ repo, number, base }, posted, fixDenied, mode) {
    const key = taskKey(repo, prId(number));
    const { settings } = mode;
    const entry = reviewed.get(key) ?? {};
    if (entry.mergeAt || entry.waiting) {
      log(`${key}: its auto-merge was decided already`);
      return null;
    }
    // Before any GitHub call: whatever happens next, never a second decision.
    remember(key, entry.head ?? null, { mergeAt: now() });
    const { review, pr } = posted ?? {};
    if (!review) return refuse(key, repo, number, "the review's format couldn't be read");
    const fixes = fixesOf(entry);
    // Blocking findings end the loop here when there was no fix run left to start.
    const outOfRounds = fixes >= limitOf(settings, entry);
    const allowed = settings.review.maxAllowedSeverity;
    const after = fixes ? ` ${afterFixes(fixes)}` : "";
    if (mergeBlockers(review, allowed).length) {
      const what = blockingWhat(review, allowed);
      const why = outOfRounds
        ? `the review${after} still has ${what}`
        : `the review has ${what} and no fix run started${fixDenied ? ` (${fixDenied})` : ""}`;
      return refuse(key, repo, number, why);
    }
    // GitHub shows what the review decided: a merge never contradicts it (issue #288).
    if (posted.event === "REQUEST_CHANGES" || review.verdict === "request-changes") {
      return refuse(key, repo, number, `the review${after} requests changes`);
    }
    const sha = pr?.head?.sha ?? null;
    // The review was queued at entry.head: a push before it posted means it may have read
    // another commit than the one it was posted on.
    if (entry.head && sha !== entry.head) {
      keep(key, { rebaseRetry: true });
      return refuse(key, repo, number, "a commit was pushed while the review ran");
    }
    // What the task's page needs of the pull request to file the policies' decision (asking()).
    const about = {
      number,
      body: pr?.body ?? null,
      head: { repo: { full_name: pr?.head?.repo?.full_name ?? null } },
    };
    const waiting = { sha, since: now(), base, review, fixes, allowed, pr: about };
    return oneAtATime(key, () => decide(key, repo, number, mode, waiting));
  }

  // The gates and the merge, or the refusal, for the pull request `key` as `waiting` has it
  // ({ sha, since, base, review, fixes, allowed, pr }, and with a branch update `reviewed`,
  // `updates`, `expectRuns`, `updating`). Only Actions runs still going (mergeRefusal()'s
  // `pending`): kept waiting in its entry instead, mergeAt cleared, decided again when a run
  // completes (checksDone()) or by tick(), until `review.merge_wait` minutes after `since`. A
  // branch behind its base only: updated (startUpdate()), then waited for the same way. `again`: a
  // decision after waiting (recheck()), with `waiting` still saved until it decides, so a
  // listener stopped meanwhile asks again: a pull request closed or merged since is dropped
  // quietly, and GitHub failing to answer waits for the next try. `tries`: how many times the
  // head is read for a pending update (UPDATE_TRIES right after asking for it, else once).
  async function decide(key, repo, number, mode, waiting, again = false, tries = 1) {
    const { settings, grant } = mode;
    const { review, allowed } = waiting;
    // A wait saved before the rounds has `fixed`.
    const fixes = waiting.fixes ?? (waiting.fixed ? 1 : 0);
    const minutes = settings.review.mergeWait ?? 0;
    const inTime = () => now() - waiting.since < minutes * 60_000;
    const decided = (fields = {}) =>
      remember(key, waiting.sha, { mergeAt: now(), waiting: undefined, ...fields });
    // `rebase`: a conflict run's end decides it again (rebased()).
    const final = (why, rebase = false) => {
      decided(rebase ? { rebaseRetry: true } : {});
      return refuse(key, repo, number, why);
    };
    const wait = (why) => {
      remember(key, waiting.sha, { mergeAt: undefined, waiting });
      log(`${key}: ${why}`);
      return null;
    };
    // Closed or merged by someone while it waited: nothing to say.
    const dropped = (why) => {
      decided();
      log(`${key}: not merged, ${why}`);
      return null;
    };
    let gate;
    let res;
    let merging = false;
    try {
      if (waiting.updating) {
        const found = await updatedHead(github, {
          repo,
          number,
          updating: waiting.updating,
          sleep,
          tries,
        });
        const { base } = waiting.updating;
        if (found.pending) {
          if (inTime()) return wait(`waiting for GitHub to update its branch with ${base}`);
          return final(
            `GitHub didn't update its branch with \`${base}\` in time (${minutes} minutes, \`review.merge_wait\`)`,
          );
        }
        if (found.closed && again) return dropped(found.why);
        // A moved head, as mergeRefusal() says it: a conflict run's push decides it again.
        if (found.why) return final(found.why, true);
        waiting = accepted(waiting, found.head);
        remember(key, found.head, { mergeAt: undefined, waiting });
        log(`${key}: its branch updated with ${base} at ${short(found.head)}`);
      }
      const { sha } = waiting;
      // What autoMerge() checked already: the first of the merge decision's gates.
      const gates = [
        passed(`Severity ≤ ${allowed}`),
        passed("Review: nothing blocking"),
        passed(
          waiting.updates?.length ? "At the reviewed commit, updated" : "At the reviewed commit",
        ),
      ];
      gate = await mergeRefusal(
        {
          github,
          config,
          busy,
          sleep,
          policies: asking(waiting.pr ?? { number }),
          externalOf,
          now,
        },
        {
          ...{ repo, number, sha, settings, grant, review, fixes, gates },
          updates: waiting.updates ?? [],
          expectRuns: !!waiting.expectRuns,
        },
      );
      // Behind its base, every other gate passed: its base merged in, then its CI waited for.
      // Not with `merge_wait: 0`, which leaves no time for that CI.
      if (gate.behind && settings.review.updateBranch !== false && minutes > 0) {
        const updates = waiting.updates?.length ?? 0;
        if (updates >= MAX_UPDATES) {
          return final(`its base kept moving (${MAX_UPDATES} updates): ${gate.why}`);
        }
        const { base, files } = gate;
        const started = await startUpdate(github, { repo, number, sha, base, files });
        if (started.why) return final(started.why, started.rebase);
        // `review.merge_wait` counts again from here: the new head's CI only starts now.
        waiting = { ...waiting, since: now(), updating: started.updating };
        wait(`behind ${gate.base} by ${gate.behind}, updating its branch (${updates + 1})`);
        return decide(key, repo, number, mode, waiting, again, UPDATE_TRIES);
      }
      if (gate.pending) {
        if (inTime()) return wait(`waiting for its checks, ${gate.why}`);
        const why = minutes
          ? `its checks didn't finish in time (${minutes} minutes, \`review.merge_wait\`): ${gate.why}`
          : gate.why;
        return final(why);
      }
      if (gate.why) {
        if (gate.closed && again) return dropped(gate.why);
        return final(gate.why, !!gate.rebase);
      }
      // Before the merge: whatever happens next, never a second one.
      decided();
      merging = true;
      res = await github(
        repo,
        "PUT",
        `/repos/${repo}/pulls/${number}/merge`,
        { sha, merge_method: gate.method },
        [405, 409, 422],
      );
    } catch (error) {
      log(`${key}: auto-merge: ${error.stack ?? error}`);
      // The gates unread while it waits (or while GitHub updates its branch): the next run or
      // tick() asks again.
      if ((again || waiting.updating) && !merging && inTime()) {
        remember(key, waiting.sha, { mergeAt: undefined, waiting });
        return null;
      }
      // Decided: said, rather than left with only a log line.
      return final(`GitHub couldn't be read (${error.message ?? error})`);
    }
    const { sha } = waiting;
    if (!res.ok) {
      const said = await res.json().catch(() => ({}));
      const detail = said?.message ? `: ${said.message}` : "";
      return refuse(key, repo, number, `GitHub refused the merge (${res.status}${detail})`);
    }
    remember(key, sha, { mergeAt: now(), mergedAt: now() });
    log(`${key}: merged at ${short(sha)} (${gate.method}), auto-merge`);
    merged(repo, { ...gate.pr, state: "closed", merged: true });
    const updated = waiting.updates?.length && {
      base: waiting.updatedWith,
      count: waiting.updates.length,
      reviewed: waiting.reviewed,
    };
    await reply(repo, number, mergedText(sha, gate.method, fixes, review, updated || null));
    return { sha, method: gate.method };
  }

  // One decision at a time per pull request: a run completing during one asks for another
  // after it (`again`), which finds the pull request still waiting or decided.
  const checking = new Map();
  async function oneAtATime(key, work) {
    checking.set(key, { again: false });
    try {
      let done = await work();
      while (checking.get(key).again) {
        checking.get(key).again = false;
        done = (await recheck(key, { queued: true })) ?? done;
      }
      return done;
    } finally {
      checking.delete(key);
    }
  }

  // The pull request `key` waiting for its checks, decided again now (none waiting: null).
  // `checking` keeps it to one decision at a time; `waiting` stays saved until it decides.
  async function recheck(key, { queued = false } = {}) {
    if (!queued && checking.has(key)) {
      checking.get(key).again = true;
      return null;
    }
    const entry = reviewed.get(key);
    const waiting = entry?.waiting;
    const at = parseKey(key);
    if (!waiting || entry.mergeAt || !at) return null;
    const work = async () => {
      // Unread settings throw: still waiting, for the next run or tick().
      const mode = await mergeMode(at.repo, waiting.base);
      // Turned off meanwhile: the maintainer's, as before a first decision.
      if (!mode) {
        remember(key, entry.head ?? null, { mergeAt: now(), waiting: undefined });
        log(`${key}: auto-merge is off now, no longer waiting`);
        return null;
      }
      return decide(key, at.repo, at.number, mode, waiting, true);
    };
    return queued ? work() : oneAtATime(key, work);
  }

  return { autoMerge, recheck, refuse };
}
