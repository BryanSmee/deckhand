// A repo's `review:` block (repo-config.mjs KEYS.review): its keys checked, and its row on the
// dashboard's config panel. Split from repo-config.mjs, which can't grow (#1065).
import { EFFORTS, MODEL_NAME } from "./events.mjs";
import { list } from "./config.mjs";
import { isMap } from "../lib/yaml.mjs";
import { agentName, repoPath } from "./repo-config.mjs";

const REVIEW_KEYS = [
  "on",
  "instructions",
  "agent",
  "model",
  "effort",
  "fix",
  "merge",
  "merge_method",
  "max_allowed_severity",
  "merge_wait",
  "update_branch",
  "ci",
  "ci_wait",
  "ci_fix",
  "request",
  "follow_ups",
  "follow_ups_auto_pickup",
];
// When a review starts by itself (reviews.mjs): `ready`, a pull request marked ready for review
// or opened as ready; `manual`, only with a "/mode review" line.
const REVIEW_ON = ["ready", "manual"];
// How an auto-merge merges (`review.merge_method`), GitHub's merge_method values.
const MERGE_METHODS = ["squash", "merge", "rebase"];
// `review.max_allowed_severity`'s values: the most severe finding an automatic review in the
// fix loop (`review.fix`) or deciding an auto-merge (reviews.mjs) may have without requesting
// changes: it starts no fix run, and may merge. Critical and high always block.
const ALLOWED_SEVERITIES = ["low", "medium"];
// `review.merge_wait`: how many minutes an auto-merge waits for the GitHub Actions runs still
// going on the reviewed commit (reviews.mjs), at most a day; 0 refuses at once.
const MERGE_WAIT_MINUTES = 60;
const MAX_MERGE_WAIT_MINUTES = 24 * 60;
// `review.ci: wait`: an automatic review waits for the head commit's GitHub Actions runs, and a
// failed one starts a CI fix run instead (reviews.mjs). `review.ci_wait`: how many minutes it
// waits before it reviews anyway, with merge_wait's bounds; `review.ci_fix`: how many CI fix
// runs per pull request (with `review.fix`), up to the operator's MAX_FIX_ROUNDS.
const CI_WAIT_MINUTES = 30;
const CI_FIX_RUNS = 1;

// Opt-in: the built-in review mode (modes.mjs, reviews.mjs), `true` for "/mode review" only.
// Every key is checked, like a mode's: a mistyped one would change what it does unnoticed.
// It widens nothing (a run with a read-only token), so no grant; `merge` does, and only the
// operator's `auto_merge` grant makes it merge (grants.mjs autoMergeProblems()).
export function parseReview(value, { key, settings, config, fail, warn }) {
  if (value === false) return;
  const review = {
    on: "manual",
    instructions: null,
    agent: null,
    model: null,
    effort: null,
    fix: false,
    fixRounds: 0,
    merge: false,
    mergeMethod: "squash",
    maxAllowedSeverity: "low",
    mergeWait: MERGE_WAIT_MINUTES,
    // A branch behind its base is updated (a merge of the base, no conflict), its CI waited for,
    // then merged without a second review (review-update.mjs, #1154), unless `update_branch: false`.
    updateBranch: true,
    ci: false,
    ciWait: CI_WAIT_MINUTES,
    ciFix: CI_FIX_RUNS,
    request: [],
    // Deckhand files the reviews' follow-ups as issues once a pull request is merged
    // (reviews.mjs fileFollowUps()), unless `follow_ups: false`.
    followUps: true,
    // The follow-ups filed after a merge by an allowed user also get AUTO_PICKUP_LABEL, picked
    // as that user's (auto-pickup.mjs), with `follow_ups_auto_pickup: true` (#677).
    followUpsAutoPickup: false,
  };
  if (value === true) {
    settings.review = review;
    return;
  }
  if (!isMap(value)) return fail(key, `expected true, or ${REVIEW_KEYS.join(", ")}`);
  let ok = true;
  const bad = (k, what, fix) => {
    ok = false;
    fail(`review.${k}`, what, fix);
  };
  for (const [k, v] of Object.entries(value)) {
    if (v === null) continue;
    if (!REVIEW_KEYS.includes(k)) bad(k, `unknown key (expected ${REVIEW_KEYS.join(", ")})`);
    else if (k === "on") {
      if (REVIEW_ON.includes(v)) review.on = v;
      else bad(k, `expected ${REVIEW_ON.join(" or ")}`);
    } else if (k === "instructions") {
      review.instructions = repoPath(v);
      if (!review.instructions) bad(k, "expected a path in the repository (relative, no ..)");
    } else if (k === "fix") {
      // Normal work runs, with the same push rules: no grant either. `true` is one round; a
      // number, that many fix runs per pull request, up to the operator's MAX_FIX_ROUNDS.
      const cap = config.maxFixRounds;
      if (typeof v === "boolean") Object.assign(review, { fix: v, fixRounds: v ? 1 : 0 });
      else if (Number.isInteger(v) && v >= 1 && v <= cap) {
        Object.assign(review, { fix: true, fixRounds: v });
      } else bad(k, `expected true, false or a whole number of fix runs from 1 to ${cap}`);
    } else if (k === "merge") {
      if (typeof v === "boolean") review.merge = v;
      else bad(k, "expected true or false");
    } else if (k === "merge_method") {
      if (MERGE_METHODS.includes(v)) review.mergeMethod = v;
      else bad(k, `expected ${MERGE_METHODS.join(", ")}`);
    } else if (k === "max_allowed_severity") {
      // Critical and high always block a merge: no value lets them through.
      if (ALLOWED_SEVERITIES.includes(v)) review.maxAllowedSeverity = v;
      else bad(k, `expected ${ALLOWED_SEVERITIES.join(" or ")}`);
    } else if (k === "merge_wait") {
      if (Number.isInteger(v) && v >= 0 && v <= MAX_MERGE_WAIT_MINUTES) review.mergeWait = v;
      else bad(k, `expected a whole number of minutes from 0 to ${MAX_MERGE_WAIT_MINUTES}`);
    } else if (k === "update_branch") {
      if (typeof v === "boolean") review.updateBranch = v;
      else bad(k, "expected true or false");
    } else if (k === "ci") {
      if (v === "wait" || v === false) review.ci = v;
      else bad(k, "expected wait or false");
    } else if (k === "ci_wait") {
      if (Number.isInteger(v) && v >= 0 && v <= MAX_MERGE_WAIT_MINUTES) review.ciWait = v;
      else bad(k, `expected a whole number of minutes from 0 to ${MAX_MERGE_WAIT_MINUTES}`);
    } else if (k === "ci_fix") {
      const cap = config.maxFixRounds;
      if (Number.isInteger(v) && v >= 0 && v <= cap) review.ciFix = v;
      else bad(k, `expected a whole number of CI fix runs from 0 to ${cap}`);
    } else if (k === "follow_ups") {
      if (typeof v === "boolean") review.followUps = v;
      else bad(k, "expected true or false");
    } else if (k === "follow_ups_auto_pickup") {
      if (typeof v === "boolean") review.followUpsAutoPickup = v;
      else bad(k, "expected true or false");
    } else if (k === "request") {
      // Reviewers requested on Deckhand's ready pull requests (reviewers.mjs): only narrows
      // ALLOWED_USERS, like `users`; never a team (GitHub's "org/team").
      if (!Array.isArray(v) || v.some((u) => typeof u !== "string" || u.includes("/"))) {
        bad(k, "expected a list of GitHub logins (no teams)");
      } else {
        const wanted = list(v.map((u) => u.trim().replace(/^@/, "")).join(","));
        const outside = wanted.filter((u) => !config.users.includes(u));
        if (outside.length) {
          warn(`review.request: not in ALLOWED_USERS, ignored: ${outside.join(", ")}`);
        }
        review.request = wanted.filter((u) => config.users.includes(u));
      }
    } else if (k === "agent") {
      review.agent = agentName(v, `review.${k}`, config, (_, what, fix) => bad(k, what, fix));
    } else if (k === "model") {
      if (typeof v === "string" && MODEL_NAME.test(v)) review.model = v;
      else
        bad(
          k,
          "expected a model tier (best, balanced, fast) or name (opus, claude-…, openai/gpt-…)",
        );
    } else if (EFFORTS.includes(String(v).toLowerCase())) review.effort = String(v).toLowerCase();
    else bad(k, `expected one of ${EFFORTS.join(", ")}`);
  }
  if (ok && review.merge && review.on !== "ready") {
    warn("review.merge: needs `review.on: ready`, nothing is merged");
  }
  if (ok && review.ci && review.on !== "ready") {
    warn("review.ci: needs `review.on: ready`, nothing waits for CI");
  }
  if (ok && value.ci_fix && !review.fix) {
    warn("review.ci_fix: needs `review.fix`, no CI fix run starts");
  }
  if (ok && review.followUpsAutoPickup && !config.autoPickupSlots) {
    warn(
      "review.follow_ups_auto_pickup: the operator reserves no slots for it (AUTO_PICKUP_SLOTS), ignored",
    );
  }
  if (ok) settings.review = review;
}

// `autoPicked`: whether `follow_ups_auto_pickup` takes effect (`auto_pickup` and the operator's
// slots), else it is ignored and not shown.
export function reviewText(review, autoPicked = false) {
  if (!review) return "off";
  const when = review.on === "ready" ? "when a pull request is ready" : '"/mode review" only';
  const fix =
    review.fix &&
    (review.fixRounds > 1
      ? `up to ${review.fixRounds} fix runs per pull request`
      : "one fix run per pull request");
  const merge =
    review.merge &&
    `auto-merge (${review.mergeMethod}${review.updateBranch === false ? ", branch not updated" : ""})`;
  const ci =
    review.ci === "wait" &&
    review.on === "ready" &&
    `waits for CI (${review.ciWait} min${review.fix && review.ciFix ? `, up to ${review.ciFix} CI fix run${review.ciFix > 1 ? "s" : ""}` : ""})`;
  // The fix loop's threshold and the merge's.
  const medium =
    (review.fix || review.merge) &&
    review.maxAllowedSeverity === "medium" &&
    "medium findings allowed";
  const request = review.request?.length && `reviewers: ${review.request.join(", ")}`;
  const followUps =
    review.followUps === false
      ? "follow-ups not filed"
      : review.followUpsAutoPickup && autoPicked && "follow-ups auto-picked";
  return [when, ci, fix, merge, medium, request, followUps, review.instructions]
    .filter(Boolean)
    .join(" · ");
}
