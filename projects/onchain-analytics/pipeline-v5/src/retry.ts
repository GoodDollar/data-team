/**
 * retry.ts -- try a daily run again after a temporary failure, record every attempt, and say
 * everything once when it stops.
 *
 * WHY THIS EXISTS. A daily run used to end at the first failure, and a timeout, a rate limit or a
 * node that was down for a minute cost the whole day. Slack then got the exit code and the first
 * 200 characters of three errors, which nobody could act on. A retry is safe here: the run resumes
 * from the coverage ledger and the save is insert-only, so an attempt redoes only unread work and
 * skips what is stored. A retry of a persistent problem is not safe: it cannot fix a login, a cost
 * cap or a duplicate, and it repeats their side effects. So every failure is sorted first.
 *
 *   temporary     a timeout, a rate limit, a node or network error, a read that came back short or
 *                 unconfirmed: the same call can succeed later.
 *   persistent    a login, a permission, a cost cap, a schema, a code defect, a duplicate, a
 *                 counter mismatch: a later attempt gets the same answer.
 *   unclassified  anything else. Treated as persistent, because a new kind of error is one nobody
 *                 has judged yet, and the safe direction is to stop and say so.
 *
 * THE RULE. After an attempt that fails, every problem unit is classified. Any persistent or
 * unclassified one stops the run. Otherwise the run waits (15 minutes, then 45) and tries again,
 * provided the time used, the wait and the longest attempt so far still fit in the deadline. A
 * temporary problem next to a persistent one is not retried: the persistent one would be repeated.
 *
 * CLASSIFICATION IS BY TEXT, because errors arrive as strings from four libraries and the units
 * carry text. One table, tested against the texts the code produces, is the smallest thing that
 * works. PERSISTENT IS CHECKED FIRST, so a persistent cause inside a wrapper wins (a cost-cap
 * refusal inside SAVE_FAILED), and so an overlap between the two lists silently stops retries: each
 * pattern below is narrow for that reason, and the test file has one test per overlap found.
 *
 * EVERY ATTEMPT IS RECORDED, as it ends, one PipelineRuns row per attempt under the run's one
 * run_id, with one line per problem and the full error text. A process killed during a wait leaves
 * the earlier attempts recorded. Slack hears once, when the run stops failing; a run that succeeds
 * after a retry sends no failure alert.
 */

import { CONFIG, NETWORKS } from "./config.js";
import { log, RUN_ID } from "./log.js";
import { now, nowIso, sleepFor } from "./adapters.js";
import { runPipeline } from "./pipeline.js";
import { alertRunStopped, type StoppedProblem } from "./slack.js";
import {
  RunSummary, unit, captureExitCodeFor, assertExitAgreesWithSummary, PARENT_GRAIN, type UnitOutcome,
} from "./outcome.js";
import type { PipelineOpts, PipelineResult } from "./types.js";

export type FailureCategory = "temporary" | "persistent" | "unclassified";

/**
 * A retry cannot fix these. Case-insensitive, checked before the temporary list.
 *
 * `Refusing a capture|Refusing an explicitly named capture|Refusing to start` are the three budget
 * refusals (budget.ts). A bare "Refusing" would also match "Chain tip unavailable ... Refusing to
 * read", which is a node that did not answer and is temporary.
 *
 * `release scope is` is the sentence that names a chain the release does not cover (registry.ts).
 */
const PERSISTENT = new RegExp([
  "bytes billed", "maximumBytesBilled", "Access Denied", "accessDenied", "permission",
  "does not have bigquery", "HTTP_401", "HTTP_403", "invalid_grant", "default credentials",
  "unauthenticated", "SCHEMA_MISMATCH", "MERGE_KEY", "L0_9", "STAGING_NOT_SEPARATE",
  "DUPLICATE_KEYS", "COUNTER_CHECK_MISMATCH", "COUNTER_CHECK_FAILED", "RESCAN_UNSUPPORTED",
  "refused_budget", "RUN_REFUSED",
  "Refusing a capture", "Refusing an explicitly named capture", "Refusing to start",
  "Not found: Table", "TypeError", "ReferenceError", "SyntaxError", "OUTCOME_CONTRADICTION",
  "MISSING_TRANSACTIONS", "no adequate reader", "out of the release scope", "release scope is",
].join("|"), "i");

/**
 * The same call can succeed later. Case-insensitive.
 *
 * `highest head the rpc urls report` is the re-scan's "the highest head the rpc urls report, N, is
 * below this run's capture end": the nodes are behind what the capture read, a node problem.
 */
const TEMPORARY = new RegExp([
  "timeout", "timed out", "HS_TIMEOUT", "RPC_TIMEOUT", "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED",
  "ENOTFOUND", "EAI_AGAIN", "socket hang up", "HTTP_429", "rate limit", "rateLimitExceeded",
  "HTTP_5\\d\\d", "backend error", "internal error", "unavailable", "RPC_FETCH",
  "every endpoint failed", "SHORT_COLLECTION", "HS_NO_RESULT", "HS_SPAWN", "Chain tip unavailable",
  "Finalized block unavailable", "INSUFFICIENT_AGREEMENT", "ENDPOINT_DISAGREEMENT",
  "HYDRATION_FAILED", "RANGE_DEADLINE", "COUNTER_CHECK_UNREADABLE", "UNCORROBORATED",
  "unconfirmed_empty", "rollback_eligible", "REFUTED", "WRITE_LOCK_REFUSED",
  "highest head the rpc urls report",
].join("|"), "i");

/** Sort one text. Persistent first, then temporary, otherwise unclassified. */
export function classifyFailure(text: string): FailureCategory {
  if (PERSISTENT.test(text)) return "persistent";
  if (TEMPORARY.test(text)) return "temporary";
  return "unclassified";
}

/**
 * Sort one problem unit: its kind and its text. The kind is part of the input because a refused
 * budget is persistent whatever its sentence says, and that is how the table names it.
 */
export function classifyUnit(u: UnitOutcome): FailureCategory {
  return classifyFailure(`${u.kind} ${u.detail}`);
}

const chainNameOf = (chainId: number | null): string | null =>
  chainId === null ? null : Object.values(NETWORKS).find((n) => n.chainId === chainId)?.name ?? null;

const blocksOf = (u: UnitOutcome): string | null =>
  u.fromBlock === null && u.toBlock === null ? null : `${u.fromBlock ?? "-"}..${u.toBlock ?? "-"}`;

/**
 * One problem as one line of PipelineRuns.error_message: the attempt, where it happened, what it
 * was talking to, how it was classified, and the full error text with nothing cut.
 */
export function formatProblemLine(u: UnitOutcome, category: FailureCategory, attempt: number, max: number): string {
  const name = chainNameOf(u.chainId);
  const chain = u.chainId === null ? "-" : `${name ?? "?"}(${u.chainId})`;
  return (
    `ATTEMPT ${attempt}/${max} step=${u.step ?? "-"} chain=${chain} contract=${u.address ?? "-"} ` +
    `blocks=${blocksOf(u) ?? "-"} source=${u.source ?? "-"} category=${category} kind=${u.kind} ` +
    // One line per problem: a line break inside an error would make it two.
    `error=${u.detail.replace(/\r?\n/g, " ")}`
  );
}

/** What one attempt left behind, handed to the recorder as the attempt ends. */
export interface AttemptRecord {
  attempt: number;
  maxAttempts: number;
  startedAt: string;
  completedAt: string;
  exitCode: number;
  totalRows: number;
  summary: RunSummary;
  /** One line per problem, full text, no cut. Empty for an attempt that succeeded. */
  errorMessage: string;
}

export interface DailyRunResult {
  /** The last attempt's exit code. */
  exitCode: number;
  /** The last attempt's summary. */
  summary: RunSummary;
  totalRows: number;
  attempts: number;
  maxAttempts: number;
  /** Why it stopped failing, or null when the last attempt succeeded. */
  stopped: string | null;
  /** The last attempt's error text, as it was recorded. */
  errorMessage: string;
}

const MINUTE_MS = 60_000;

/**
 * Run a daily run, and run it again after the configured waits while every problem is temporary.
 *
 * `run` is one whole attempt (capture, re-scan, duplicate check, freshness, counter check) and is
 * `runPipeline` in production. `recordAttempt` writes the attempt's PipelineRuns row. Every attempt
 * is handed the FIRST attempt's start, so the re-scan reads the same day and the counter check
 * counts its settle margin from the same instant even when a retry begins after midnight.
 *
 * Never throws for a failed run, a failed recorder or a failed alert: the first is the result, and
 * the other two are logged, because a record or an alert that could not be written must not replace
 * the run's own outcome.
 */
export async function runDailyWithRetries(
  opts: PipelineOpts,
  run: (opts: PipelineOpts) => Promise<PipelineResult> = runPipeline,
  recordAttempt: (record: AttemptRecord) => Promise<void> = async () => {},
): Promise<DailyRunResult> {
  const waits = CONFIG.RUN_RETRY_WAITS_MINUTES;
  const maxAttempts = waits.length + 1;
  const deadlineMs = CONFIG.RUN_DEADLINE_MINUTES * MINUTE_MS;

  const firstStart = opts.runStart ?? now();
  const loopStartMs = now().getTime();
  const waited: number[] = [];
  let longestAttemptMs = 0;

  for (let attempt = 1; ; attempt++) {
    const startedAt = nowIso();
    const startedMs = now().getTime();

    let result: PipelineResult;
    try {
      result = await run({ ...opts, runStart: firstStart });
    } catch (e: any) {
      // The run threw before it could return a summary (the warehouse could not be reached, a code
      // defect). It is an attempt like any other, with one failed unit that carries the message.
      const summary = new RunSummary();
      summary.plan(PARENT_GRAIN, 1);
      summary.add(unit("failed", PARENT_GRAIN, `daily crashed: ${e?.message ?? e}`, { step: "startup" }));
      log.error(`Pipeline crashed: ${e?.message ?? e}`, { error: e?.message, stack: String(e?.stack ?? "").slice(0, 1000) });
      result = { succeeded: 0, failed: 1, totalRows: 0, summary };
    }
    const { summary } = result;
    const endedMs = now().getTime();
    longestAttemptMs = Math.max(longestAttemptMs, endedMs - startedMs);

    // The exit code is the summary's, and the exit gate is checked here as it is for every other
    // mode: a run that says success while a unit did not complete turns into a failure that says so.
    let exitCode = captureExitCodeFor(summary);
    // Problems this attempt has beyond its units: the gate firing, or a failed run with no failed
    // unit to name. They are classified, recorded and alerted like a unit, and never added to the
    // summary, whose counters are what the run record reconciles to.
    const extra: UnitOutcome[] = [];
    try {
      assertExitAgreesWithSummary(exitCode, summary);
    } catch (e: any) {
      log.error(e.message);
      exitCode = 2;
      extra.push(unit("failed", PARENT_GRAIN, e.message, { step: "startup" }));
    }
    const problems = [...summary.problems, ...extra];
    if (exitCode !== 0 && problems.length === 0) {
      const t = summary.totals;
      problems.push(unit(
        "failed", PARENT_GRAIN,
        `the run exited ${exitCode} with no failed unit to name: ${t.completed} completed, ${t.noop} had nothing to fetch, ` +
        `${t.planned} planned`,
        { step: "startup" },
      ));
    }

    const categories = problems.map((p) => classifyUnit(p));
    const errorMessage = exitCode === 0
      ? ""
      : problems.map((p, i) => formatProblemLine(p, categories[i], attempt, maxAttempts)).join("\n");

    try {
      await recordAttempt({
        attempt, maxAttempts, startedAt, completedAt: nowIso(), exitCode,
        totalRows: result.totalRows, summary, errorMessage,
      });
    } catch (e: any) {
      log.warn(`Failed to record PipelineRun for attempt ${attempt}/${maxAttempts}: ${e.message}`);
    }

    if (exitCode === 0) {
      if (attempt > 1) log.info(`Daily run succeeded on attempt ${attempt}/${maxAttempts}`);
      return { exitCode, summary, totalRows: result.totalRows, attempts: attempt, maxAttempts, stopped: null, errorMessage };
    }

    // ------------------------------------------------------------------ decide: stop or wait
    let stopped: string | null = null;
    if (categories.includes("persistent")) stopped = "a persistent error";
    else if (categories.includes("unclassified")) stopped = "an unclassified error";
    else if (attempt >= maxAttempts) stopped = "still failing after the last retry";
    else {
      const waitMinutes = waits[attempt - 1];
      const elapsedMs = now().getTime() - loopStartMs;
      if (elapsedMs + waitMinutes * MINUTE_MS + longestAttemptMs > deadlineMs) {
        stopped = `no time left for another retry before the ${CONFIG.RUN_DEADLINE_MINUTES}-minute limit`;
      } else {
        log.warn(
          `Daily run attempt ${attempt}/${maxAttempts} failed with ${problems.length} temporary problem(s); ` +
          `trying again in ${waitMinutes} minute(s)`,
          { runId: RUN_ID, problems: problems.length },
        );
        waited.push(waitMinutes);
        await sleepFor(waitMinutes * MINUTE_MS);
        continue;
      }
    }

    log.error(`Daily run stopped after attempt ${attempt}/${maxAttempts}: ${stopped}`, { runId: RUN_ID, exitCode });
    const shown: StoppedProblem[] = problems.map((p, i) => ({
      category: categories[i],
      step: p.step,
      chain: chainNameOf(p.chainId),
      contract: p.address,
      blocks: blocksOf(p),
      source: p.source,
      error: p.detail.replace(/\r?\n/g, " "),
    }));
    try {
      await alertRunStopped({
        runId: RUN_ID, exitCode, attempt, maxAttempts, waitedMinutes: waited, stopped, problems: shown,
      });
    } catch (e: any) {
      log.error(`Could not send the daily run alert: ${e.message}`);
    }
    return { exitCode, summary, totalRows: result.totalRows, attempts: attempt, maxAttempts, stopped, errorMessage };
  }
}
