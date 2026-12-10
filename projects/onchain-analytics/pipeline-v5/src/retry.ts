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
import { runPipeline, finishDailyRun } from "./pipeline.js";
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
 *
 * `HTTP_401`/`HTTP_403` are an endpoint refusing our key. They are persistent on their own, but not
 * inside a chain-tip or finalized-block refusal (`TIP_OR_FINALIZED_REFUSAL`): there the other urls
 * may still answer later, and one bad key among three urls is not a reason to stop the run.
 * `http response status code 401|403` is the HyperSync client's own wording for the same refusal (a
 * wrong or expired API token), and it arrives inside texts the temporary list matches
 * (`execute http req`, `HS_NO_RESULT`), so it has to be named here to win.
 */
const PERSISTENT = new RegExp([
  "bytes billed", "maximumBytesBilled", "Access Denied", "accessDenied", "permission",
  "does not have bigquery", "HTTP_401", "HTTP_403", "http response status code 40[13]",
  "periodStart\\(\\).*but config says",
  "invalid_grant", "default credentials",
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
 *
 * `http response status code (429|5xx)`, `error sending request` and `execute http req` are what the
 * HyperSync client itself reports for a rate limit, a server error or a dropped connection. `BAD_JSON`
 * (and `HS_BAD_JSON` with it) is a node or gateway that answered with something that was not JSON,
 * usually an error page. `header not found`, `missing trie node` and `unknown block` are a node that
 * has not reached, or has already pruned, the block asked for, and so is `returned null` (rpc.ts's
 * words for a block or transaction a node does not have yet). An RPC_ERROR that names none of these
 * stays unclassified: a reverted call is a defect, not weather.
 *
 * `every endpoint failed` and `HYDRATION_FAILED` are NOT here. They are wrappers: each carries what
 * every url answered, and that text decides (a timeout inside is temporary, a reverted call is not).
 */
const TEMPORARY = new RegExp([
  "timeout", "timed out", "HS_TIMEOUT", "RPC_TIMEOUT", "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED",
  "ENOTFOUND", "EAI_AGAIN", "socket hang up", "HTTP_429", "rate limit", "rateLimitExceeded",
  "HTTP_5\\d\\d", "backend error", "internal error", "unavailable", "RPC_FETCH",
  "SHORT_COLLECTION", "HS_NO_RESULT", "HS_SPAWN", "Chain tip unavailable",
  "Finalized block unavailable", "INSUFFICIENT_AGREEMENT", "ENDPOINT_DISAGREEMENT",
  "returned null", "null result, recorded as a negative requiring confirmation",
  "RANGE_DEADLINE", "COUNTER_CHECK_UNREADABLE", "UNCORROBORATED",
  "unconfirmed_empty", "rollback_eligible", "REFUTED", "WRITE_LOCK_REFUSED",
  "highest head the rpc urls report",
  "finalized block \\d+ is \\d+ blocks behind head",
  "unusable finalized block",
  "http response status code (?:429|5\\d\\d)", "error sending request", "execute http req",
  "BAD_JSON", "header not found", "missing trie node", "unknown block",
].join("|"), "i");

/**
 * The chain-tip and finalized-block refusals (pipeline.ts). Each names what every url said, so a
 * 401 or 403 from one of them is inside the text. They are temporary when at least one url failed
 * temporarily and every other url was temporary or a 401/403 credential refusal; if every url
 * refused credentials, the failure stays persistent.
 */
const TIP_OR_FINALIZED_REFUSAL = /^(?:[^:]*:\s*)?[^:]*?\b(?:Finalized block|Chain tip) unavailable for\b/i;

/**
 * An RPC endpoint's cause inside a longer error. Producers use either URLs or bare hosts, with
 * endpoint entries separated by `|` or `;`. A URL quoted inside a transport error is not an answer.
 */
const ENDPOINT_ANSWER = /(?:^|[|;]\s*|:\s*)(https?:\/\/[^\s|;()]+|(?:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+|localhost|(?:\d{1,3}\.){3}\d{1,3})(?::\d+)?):\s*([^|;]*)/g;
const ATTEMPT_START = /\battempt\s+\d+\s*:\s*/gi;
const SEVERITY: Record<FailureCategory, number> = { temporary: 0, unclassified: 1, persistent: 2 };
const worse = (a: FailureCategory | null, b: FailureCategory): FailureCategory =>
  a === null || SEVERITY[b] > SEVERITY[a] ? b : a;

/** One text against the two lists: persistent first, then temporary, otherwise unclassified. */
function byPatterns(text: string): FailureCategory {
  if (PERSISTENT.test(text)) return "persistent";
  if (TEMPORARY.test(text)) return "temporary";
  return "unclassified";
}

function endpointAnswers(text: string): string[] {
  return [...text.matchAll(new RegExp(ENDPOINT_ANSWER.source, "g"))]
    .map((m) => m[2]);
}

function attemptCauses(text: string): { prefix: string; causes: string[] } | null {
  const starts = [...text.matchAll(ATTEMPT_START)];
  if (starts.length < 2) return null;
  const first = starts[0].index ?? 0;
  const prefix = text.slice(0, first);
  const causes = starts.map((match, i) => {
    const start = (match.index ?? 0) + match[0].length;
    const end = starts[i + 1]?.index ?? text.length;
    return text.slice(start, end).replace(/\s*\|\s*$/, "").trim();
  });
  return { prefix, causes };
}

/**
 * Sort each endpoint or HyperSync attempt separately and return the worst cause. Wrapper summaries
 * cannot make a temporary child hide an unknown or persistent endpoint/attempt cause.
 */
export function classifyFailure(text: string): FailureCategory {
  if (/COUNTER_CHECK_UNREADABLE/i.test(text) && /\bDECODE\b/i.test(text)) {
    return PERSISTENT.test(text) ? "persistent" : "unclassified";
  }

  const attempts = attemptCauses(text);
  if (attempts) {
    const prefix = byPatterns(attempts.prefix);
    if (prefix === "persistent") return prefix;
    return attempts.causes.reduce<FailureCategory | null>((worst, cause) => worse(worst, classifyFailure(cause)), null)
      ?? "unclassified";
  }

  const answers = endpointAnswers(text);
  if (answers.length === 0) return byPatterns(text);

  const endpointPattern = new RegExp(ENDPOINT_ANSWER.source, "g");
  const around = byPatterns(text.replace(endpointPattern, " "));
  if (TIP_OR_FINALIZED_REFUSAL.test(text) && around !== "persistent") {
    const categories = answers.map(byPatterns);
    const isCredentialRefusal = (cause: string) => /HTTP_401|HTTP_403|http response status code 40[13]/i.test(cause);
    if (
      categories.some((c) => c === "temporary") &&
      categories.every((c, i) =>
        c === "temporary" || (c === "persistent" && isCredentialRefusal(answers[i])))
    ) {
      return "temporary";
    }
  }

  let worst: FailureCategory | null = around === "unclassified" ? null : around;
  for (const answer of answers) worst = worse(worst, byPatterns(answer));
  return worst ?? "unclassified";
}

/**
 * Sort one problem unit: its kind and its text. The kind is part of the input because a refused
 * budget is persistent whatever its sentence says, and that is how the table names it.
 */
export function classifyUnit(u: UnitOutcome): FailureCategory {
  return classifyFailure(`${u.kind} ${u.detail}`);
}

/**
 * The duplicate check's own sentence when its read of the table came back empty. After a save that
 * failed on an empty table it is the save's failure seen from the other side, and carries no cause
 * of its own.
 */
const EMPTY_CHECK = /DUPLICATE_CHECK_FAILED[\s\S]*it read no rows over days this save offered rows on/;
/**
 * The batched read's line for the blocks it never reached after a failed chunk (batch.ts). A contract
 * whose range lies wholly after that chunk carries this line and not the chunk's own error.
 */
const STOPPED_READ = "STOPPED_AT_FIRST_FAILURE";

/**
 * True when a read's recorded cause is nothing but the stop line: the contract's range lay wholly
 * after the failed chunk, so the chunk's own error is not in its text. A unit that also names another
 * cause (the failed chunk's own contract) is classified by its text like any other.
 */
function onlyStopped(u: UnitOutcome): boolean {
  const at = u.detail.indexOf("Cause: ");
  const cause = at < 0 ? u.detail : u.detail.slice(at + "Cause: ".length);
  return cause.includes(STOPPED_READ) && cause.split(" | ").every((s) => s.trim().startsWith(STOPPED_READ));
}

/**
 * Sort every problem of one attempt. Each is classified by its own text, with two exceptions that
 * carry no cause of their own and borrow it from the problem that caused them, on the same chain:
 *
 *   - the duplicate check that read no rows takes the worst category of that chain's SAVE_FAILED
 *     problems, because a temporary save outage on an empty table makes the check read nothing and a
 *     retry fixes both;
 *   - a read whose only cause is the stop line takes the worst category of that chain's other reads
 *     (step `read`, with a cause of their own), which include the failed chunk's, unclassified
 *     included. So one timed-out chunk is retried and not stopped by the contracts after it, and an
 *     unknown chunk error still stops the run. It never borrows from another step.
 *
 * With nothing to borrow on its chain, each stays unclassified.
 */
export function classifyProblems(problems: UnitOutcome[]): FailureCategory[] {
  const own = problems.map((p) => classifyUnit(p));
  const worstOn = (chainId: number, from: (q: UnitOutcome) => boolean): FailureCategory | null => {
    let worst: FailureCategory | null = null;
    problems.forEach((q, j) => {
      if (q.chainId === chainId && from(q)) worst = worse(worst, own[j]);
    });
    return worst;
  };
  return problems.map((p, i) => {
    if (own[i] !== "unclassified" || p.chainId === null) return own[i];
    if (EMPTY_CHECK.test(p.detail)) {
      return worstOn(p.chainId, (q) => q.detail.includes("SAVE_FAILED")) ?? own[i];
    }
    if (onlyStopped(p)) {
      return worstOn(p.chainId, (q) => q.step === "read" && !onlyStopped(q)) ?? own[i];
    }
    return own[i];
  });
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

/**
 * A problem's text without the label that names its own contract ("StaticOracle 0x... on CELO: "), so
 * the same failure on twelve contracts reads as one text. Only a label that holds the unit's own
 * address is cut; any other text is kept whole.
 */
function withoutLabel(p: UnitOutcome): string {
  const text = p.detail.replace(/\r?\n/g, " ");
  if (!p.address) return text;
  const cut = text.indexOf(": ");
  return cut > 0 && text.slice(0, cut).toLowerCase().includes(p.address.toLowerCase()) ? text.slice(cut + 2) : text;
}

/**
 * The problems of the last attempt as the stop alert shows them: persistent and unclassified first,
 * because they are why the run stopped, then temporary; and problems with the same category, kind,
 * step, chain, source and text (the label naming their contract set aside) as one line with a count.
 * A line that stands for several contracts or block ranges shows a dash for the one that differs, and
 * its text without the contract's label. The attempt's record keeps one line per problem regardless.
 */
export function stoppedProblemsOf(problems: UnitOutcome[], categories: FailureCategory[]): StoppedProblem[] {
  const all = problems.map((p, i) => ({ p, category: categories[i], text: withoutLabel(p) }));
  const ordered = [...all.filter((x) => x.category !== "temporary"), ...all.filter((x) => x.category === "temporary")];
  const groups = new Map<string, {
    first: (typeof all)[number]; count: number; contracts: Set<string | null>; blocks: Set<string | null>;
  }>();
  for (const x of ordered) {
    const key = [x.category, x.p.kind, x.p.step, chainNameOf(x.p.chainId), x.p.source, x.text].join("\u0000");
    const g = groups.get(key) ?? { first: x, count: 0, contracts: new Set<string | null>(), blocks: new Set<string | null>() };
    g.count += 1;
    g.contracts.add(x.p.address);
    g.blocks.add(blocksOf(x.p));
    groups.set(key, g);
  }
  const onlyOne = (set: Set<string | null>): string | null => (set.size === 1 ? [...set][0] : null);
  return [...groups.values()].map((g) => ({
    category: g.first.category,
    step: g.first.p.step,
    chain: chainNameOf(g.first.p.chainId),
    contract: onlyOne(g.contracts),
    blocks: onlyOne(g.blocks),
    source: g.first.p.source,
    error: g.count === 1 ? g.first.p.detail.replace(/\r?\n/g, " ") : g.first.text,
    count: g.count,
  }));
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
 * `run` is one whole attempt (capture, re-scan, duplicate check, counter check) and is `runPipeline`
 * in production. `recordAttempt` writes the attempt's PipelineRuns row. Every attempt is handed the
 * FIRST attempt's start, so the re-scan reads the same day and the counter check counts its settle
 * margin from the same instant even when a retry begins after midnight, and its own number, so the
 * re-scan's capture id is its own.
 *
 * Two things belong to the run and not to an attempt, and are done once, by `finish`, after the last
 * attempt (and before the alert that says the run stopped): the freshness check and the one warning
 * about stored rows the chain now reports in another block. The attempts are told to leave them out
 * (`deferEndOfRun`).
 *
 * Never throws for a failed run, a failed recorder or a failed alert: the first is the result, and
 * the other two are logged, because a record or an alert that could not be written must not replace
 * the run's own outcome.
 */
export async function runDailyWithRetries(
  opts: PipelineOpts,
  run: (opts: PipelineOpts) => Promise<PipelineResult> = runPipeline,
  recordAttempt: (record: AttemptRecord) => Promise<void> = async () => {},
  finish: (opts: PipelineOpts) => Promise<void> = finishDailyRun,
): Promise<DailyRunResult> {
  const waits = CONFIG.RUN_RETRY_WAITS_MINUTES;
  const maxAttempts = waits.length + 1;
  const deadlineMs = CONFIG.RUN_DEADLINE_MINUTES * MINUTE_MS;

  const firstStart = opts.runStart ?? now();
  const pendingCounterCheckDays = opts.pendingCounterCheckDays ?? new Map<string, number[]>();
  const pendingCounterCheckReadEnds = opts.pendingCounterCheckReadEnds ?? new Map<string, number>();
  const pendingRescanCaptureEnds = opts.pendingRescanCaptureEnds ?? new Map<number, number>();
  const loopStartMs = now().getTime();
  const waited: number[] = [];
  let longestAttemptMs = 0;

  /** The run's own end-of-run steps. A failure here is logged and never replaces the run's outcome. */
  const endOfRun = async (): Promise<void> => {
    try {
      await finish(opts);
    } catch (e: any) {
      log.error(`The end-of-run steps failed: ${e.message}`);
    }
  };

  for (let attempt = 1; ; attempt++) {
    const startedAt = nowIso();
    const startedMs = now().getTime();

    let result: PipelineResult;
    try {
      result = await run({
        ...opts, runStart: firstStart, attempt, deferEndOfRun: true,
        pendingCounterCheckDays, pendingCounterCheckReadEnds, pendingRescanCaptureEnds,
      });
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

    const categories = classifyProblems(problems);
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
      await endOfRun();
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
    await endOfRun();
    const shown = stoppedProblemsOf(problems, categories);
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
