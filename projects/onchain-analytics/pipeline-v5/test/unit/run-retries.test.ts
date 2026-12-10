/**
 * A daily run that meets a passing network or node problem is tried again, and every attempt is
 * recorded with its full error text.
 *
 * WHY. A daily run used to fail at once on a timeout, a rate limit or a node that was down for a
 * minute, and Slack got the exit code and the first 200 characters of three errors. Nobody could
 * act on that. Now every failure is sorted into temporary (a timeout, a rate limit, a node or
 * network error) or persistent (a login, a permission, a cost cap, a schema, a code defect, a
 * duplicate, a counter mismatch, or anything not recognised). A run whose problems are all
 * temporary is tried again after 15 minutes and again after 45, because a retry is safe: the run
 * resumes from the ledger and the save skips what is stored. Anything persistent or unrecognised
 * stops it at once, because a retry cannot fix it and repeats its side effects.
 *
 * WHAT THE TESTS FIX IN PLACE.
 *   - the classification, against the texts the code really produces and not only a sample list,
 *     with one test per place two patterns overlapped (persistent is checked first, so a
 *     persistent pattern that matches a temporary text silently stops the retries);
 *   - the loop: waits, attempts, the deadline, one alert at the very end and none before it;
 *   - one PipelineRuns row per attempt with every problem on its own full line;
 *   - the first attempt's start passes into every attempt, so a retry after midnight re-scans the
 *     same day and measures the counter check's settle margin from the same instant;
 *   - the step and source on the units each part of the run makes.
 *
 * The loop is driven with a scripted run, a fake clock, a sleeper that records the wait and moves
 * the clock, and a notifier that keeps the alerts. Nothing waits and nothing leaves the process.
 * A few tests run `runPipeline` itself against the BigQuery simulator, a scripted reader and a fake
 * chain, because the texts and the units come from there.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { runPipeline } from "../../src/pipeline.js";
import { rescanPreviousDay } from "../../src/rescan.js";
import { counterCheckUnits } from "../../src/counter-check.js";
import { checkCaptureSpan, checkRunSize } from "../../src/budget.js";
import { ensureInfraTables, recordPipelineRun } from "../../src/bq.js";
import { readerFor } from "../../src/reader.js";
import { RUN_ID } from "../../src/log.js";
import {
  RunSummary, unit, captureExitCodeFor, type UnitOutcome,
} from "../../src/outcome.js";
import {
  CONFIG, NETWORKS, ORACLES, RAW_LOGS_TABLE, TRANSACTIONS_TABLE,
} from "../../src/config.js";
import * as configModule from "../../src/config.js";
import {
  setBigQueryClient, setReaderOverride, setRpcTransport, setWorkerRunner, setClock, setNotifier,
  setSleeper, resetAdapters,
} from "../../src/adapters.js";
import { BigQuerySimulator } from "../helpers/bq-simulator.js";
import { makeWireRecorder } from "../helpers/wire-recorder.js";
import { rawLogRow, RAW_LOGS_COLUMNS, TRANSACTIONS_COLUMNS, hash32 } from "../helpers/fixtures.js";
import type { VerificationReport, OracleCheck, DayVerdict } from "../../src/reconcile.js";
import type { ChunkResult, FetchResult, PipelineOpts, PipelineResult } from "../../src/types.js";
import type * as Retry from "../../src/retry.js";
import * as cli from "../../src/index.js";

/**
 * The retry module is loaded inside each test, so that a test fails by itself, with its own reason,
 * for as long as the module is missing, instead of the whole file failing to import.
 */
const retry = (): Promise<typeof Retry> => import("../../src/retry.js");

/**
 * Seams on the two end-of-run steps, left null so the real function runs. A test installs a hook to
 * see what the run passed in, or to make the step throw.
 */
const hooks = vi.hoisted(() => ({
  counter: null as null | ((...args: any[]) => Promise<any>),
  verify: null as null | ((...args: any[]) => Promise<any>),
}));
vi.mock("../../src/counter-check.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/counter-check.js")>();
  return {
    ...real,
    checkCountersAfterDaily: (...args: any[]) =>
      hooks.counter ? hooks.counter(...args) : (real.checkCountersAfterDaily as any)(...args),
  };
});
vi.mock("../../src/reconcile.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/reconcile.js")>();
  return {
    ...real,
    runVerify: (...args: any[]) => (hooks.verify ? hooks.verify(...args) : (real.runVerify as any)(...args)),
  };
});

const CELO_CHAIN_ID = 42220;
/** StaticOracle, the lower address, so the chain's first sink. */
const A = "0x00851a91a3c4e9a4c1b48df827bacc1f884bde28";
/** Controller. */
const B = "0x0be7c592374ee0bd0ccbfc76be758a138bcaec6e";
/** The Celo UBIScheme, the contract whose counters the run's last step reads. */
const UBI = "0x43d72ff17701b2da814620735c39c620ce0ea4a1";
const CELO_READER = readerFor(NETWORKS.CELO).id;
const hostsOf = (urls: string[]) => urls.map((u) => new URL(u).host).join("+");

/** Block range and timestamp of the explicit-range tests: 2026-06-09 10:13:20 UTC. */
const FROM = 40_000_000;
const TO = 40_000_010;
const TS = 1_781_000_000;
const TS_ISO = new Date(TS * 1000).toISOString();

let sim: BigQuerySimulator;
let notifications: Record<string, any>[];
let confirmBefore: boolean;
let oraclesBefore: typeof ORACLES;
let waitsBefore: number[];
let deadlineBefore: number;

/** The fake clock the retry tests share, in milliseconds. */
let nowMs = 0;
/** What the sleeper was asked to wait, in order, and every event in order. */
let waits: number[] = [];
let events: string[] = [];

beforeEach(() => {
  sim = new BigQuerySimulator();
  sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, []);
  sim.defineTable(TRANSACTIONS_TABLE, TRANSACTIONS_COLUMNS, []);
  setBigQueryClient(sim);
  notifications = [];
  setNotifier({ post: async (payload: Record<string, any>) => { notifications.push(payload); } });
  confirmBefore = CONFIG.CONFIRM_EMPTY_CHUNKS;
  CONFIG.CONFIRM_EMPTY_CHUNKS = false;
  // These tests are about the loop and the texts. The end-of-run check against the contract's own
  // counters has its own tests (daily-counter-check.test.ts), and the ones here that need it say so.
  oraclesBefore = ORACLES.splice(0);
  waitsBefore = [...((CONFIG as any).RUN_RETRY_WAITS_MINUTES ?? [])];
  deadlineBefore = (CONFIG as any).RUN_DEADLINE_MINUTES;
  waits = [];
  events = [];
});

afterEach(() => {
  CONFIG.CONFIRM_EMPTY_CHUNKS = confirmBefore;
  ORACLES.push(...oraclesBefore);
  (CONFIG as any).RUN_RETRY_WAITS_MINUTES = waitsBefore;
  (CONFIG as any).RUN_DEADLINE_MINUTES = deadlineBefore;
  hooks.counter = null;
  hooks.verify = null;
  vi.restoreAllMocks();
  resetAdapters();
});

// --------------------------------------------------------------------------------- the loop's fakes

/** A fake clock at `startIso`, and a sleeper that records the wait and moves the clock by it. */
function useFakeTime(startIso = "2026-06-10T03:00:00Z"): void {
  nowMs = Date.parse(startIso);
  setClock({ now: () => new Date(nowMs) });
  setSleeper(async (ms: number) => {
    waits.push(ms);
    events.push(`wait ${ms / 60_000}`);
    nowMs += ms;
  });
}

/** A failed unit with every field the attempt line carries. */
const problem = (detail: string, over: Partial<UnitOutcome> = {}): UnitOutcome => unit(
  "failed", RAW_LOGS_TABLE, detail,
  {
    chainId: CELO_CHAIN_ID, address: A, fromBlock: 100, toBlock: 200,
    step: "read", source: CELO_READER, ...over,
  } as Partial<UnitOutcome>,
);

/** The result of one run: `completed` clean units plus the given problems. */
function resultOf(units: UnitOutcome[], completed = 1, totalRows = 0): PipelineResult {
  const summary = new RunSummary();
  summary.plan(RAW_LOGS_TABLE, completed + units.length);
  for (let i = 0; i < completed; i++) {
    summary.add(unit("completed", RAW_LOGS_TABLE, "done", { chainId: CELO_CHAIN_ID, address: A }));
  }
  for (const u of units) summary.add(u);
  const t = summary.totals;
  return { succeeded: t.completed, failed: t.refused + t.unsupported + t.incomplete + t.failed, totalRows, summary };
}

interface Scripted { units: UnitOutcome[]; minutes?: number; completed?: number; throws?: Error }

/** A run that plays the given attempts in order (the last one repeats), each taking `minutes`. */
function scripted(...attempts: Scripted[]) {
  const seen: PipelineOpts[] = [];
  let i = 0;
  const run = async (o: PipelineOpts): Promise<PipelineResult> => {
    seen.push(o);
    const a = attempts[Math.min(i++, attempts.length - 1)];
    nowMs += (a.minutes ?? 1) * 60_000;
    if (a.throws) throw a.throws;
    return resultOf(a.units, a.completed ?? 1);
  };
  return { run, seen };
}

/** The attempt records `runDailyWithRetries` hands to its recorder. */
function recorder() {
  const records: Retry.AttemptRecord[] = [];
  const recordAttempt = async (r: Retry.AttemptRecord) => { records.push(r); events.push(`record ${r.attempt}`); };
  return { records, recordAttempt };
}

const DAILY_OPTS: PipelineOpts = { mode: "daily", chains: ["CELO"] };
const slackText = (payload: Record<string, any>): string => String(payload.blocks?.[0]?.text?.text ?? payload.text);
const failureAlerts = () => notifications.map(slackText).filter((t) => t.includes("Daily run failed"));

// --------------------------------------------------------------------------------- 1. classification

describe("classifyFailure sorts a text into temporary, persistent or unclassified", () => {
  it("1. classifies the sample texts", async () => {
    const { classifyFailure } = await retry();
    const table: [string, string][] = [
      // temporary
      ["read ECONNRESET", "temporary"],
      ["RPC_FETCH ... HTTP_429 too many requests", "temporary"],
      ["attempt 1: HS_TIMEOUT after 120000ms, child killed", "temporary"],
      ["RPC_TIMEOUT The operation was aborted due to timeout", "temporary"],
      ["Chain tip unavailable for CELO", "temporary"],
      ["chunk 1..2: every endpoint failed | https://forno.celo.org: HTTP_500", "temporary"],
      ["UNCORROBORATED EMPTY RANGE 1..2", "temporary"],
      ["COUNTER_CHECK_UNREADABLE: 1/2 compared units matched", "temporary"],
      // persistent
      ["Query exceeded limit for bytes billed", "persistent"],
      ["Access Denied: Project gooddollar: User does not have bigquery.jobs.create permission", "persistent"],
      ["Could not load the default credentials", "persistent"],
      ["SCHEMA_MISMATCH: RawLogs has no column(s) x", "persistent"],
      ["DUPLICATE_KEYS: RawLogs on CELO holds 3 rows", "persistent"],
      ["COUNTER_CHECK_MISMATCH: 0/2 compared units matched", "persistent"],
      ["TypeError: x is undefined", "persistent"],
      // not recognised
      ["a new kind of error", "unclassified"],
      // a wrapper takes the category of the text inside it
      ["DUPLICATE_CHECK_FAILED: the duplicate check on RawLogs on CELO over a to b could not run: timeout", "temporary"],
      ["DUPLICATE_CHECK_FAILED: the duplicate check on RawLogs on CELO over a to b could not run: Query exceeded limit for bytes billed", "persistent"],
    ];
    for (const [text, expected] of table) expect(classifyFailure(text), text).toBe(expected);
  });

  it("is case-insensitive", async () => {
    const { classifyFailure } = await retry();
    expect(classifyFailure("connection TIMED OUT")).toBe("temporary");
    expect(classifyFailure("QUERY EXCEEDED LIMIT FOR BYTES BILLED")).toBe("persistent");
  });

  it("checks persistent first, so a persistent cause inside a temporary-looking text stops the retries", async () => {
    const { classifyFailure } = await retry();
    expect(classifyFailure("SAVE_FAILED: HS_TIMEOUT happened and then Access Denied")).toBe("persistent");
  });

  /**
   * Every text below is what the code produces at the place named, copied from it (a test further
   * down gets the same texts out of a real run where it is cheap to). The expected category is the
   * category the run needs: a text whose cause a later attempt can fix is temporary, one it cannot
   * is persistent, and one nobody wrote a pattern for is unclassified and stops the run at once.
   */
  it("2. classifies every failed, incomplete or refused text the code produces", async () => {
    const { classifyFailure } = await retry();
    const long = "x".repeat(300);
    const table: [string, string, string][] = [
      // ---- pipeline.ts: what stops a chain before it reads
      ["pipeline.ts chain tip, unknown end",
        "Chain tip unavailable for CELO. Refusing to fetch to an unknown end: an unbounded range cannot be reported complete.", "temporary"],
      ["pipeline.ts chain tip, no head for the finalized read",
        "StaticOracle 0x00851a91a3c4e9a4c1b48df827bacc1f884bde28 on CELO: Chain tip unavailable for CELO. Refusing to read: the finalized block cannot be judged without a head", "temporary"],
      ["pipeline.ts chain tip, the read threw",
        "Chain tip unavailable for CELO: HS_SPAWN spawn node ENOENT", "temporary"],
      ["pipeline.ts finalized block, no url answered",
        "Finalized block unavailable for CELO: forno.celo.org: null result, recorded as a negative requiring confirmation | celo.drpc.org: HTTP_429 rate limit", "temporary"],
      ["pipeline.ts finalized block, answers too old",
        "Finalized block unavailable for CELO: forno.celo.org: finalized block 5 is 99995 blocks behind head 100000, more than the 43200 allowed", "temporary"],
      ["pipeline.ts coverage read, cost cap",
        "StaticOracle 0x00851a91a3c4e9a4c1b48df827bacc1f884bde28 on CELO: COVERAGE_READ_FAILED: Query exceeded limit for bytes billed", "persistent"],
      ["pipeline.ts coverage read, timeout",
        "StaticOracle 0x00851a91a3c4e9a4c1b48df827bacc1f884bde28 on CELO: COVERAGE_READ_FAILED: Request timeout", "temporary"],
      ["pipeline.ts coverage read, rate limit",
        "COVERAGE_READ_FAILED: Exceeded rate limits: too many table dml insert operations for this table. rateLimitExceeded", "temporary"],
      ["pipeline.ts coverage read, permission",
        "COVERAGE_READ_FAILED: Access Denied: Table gooddollar:BlockchainEvents.IngestionCoverage: Permission denied", "persistent"],
      ["pipeline.ts coverage read, table missing",
        "COVERAGE_READ_FAILED: Not found: Table gooddollar:BlockchainEvents.IngestionCoverage", "persistent"],
      ["pipeline.ts ledger not handed in (a code defect)",
        "StaticOracle 0x00851a91a3c4e9a4c1b48df827bacc1f884bde28 on CELO resumes from the coverage ledger in daily mode, and COVERAGE_NOT_LOADED", "unclassified"],
      ["pipeline.ts finalized block not handed in (a code defect)",
        "FINALIZED_NOT_LOADED: StaticOracle on CELO reads to the chain tip in daily mode", "unclassified"],
      // ---- pipeline.ts: the save
      ["pipeline.ts save, cost cap", "SAVE_FAILED: Query exceeded limit for bytes billed", "persistent"],
      ["pipeline.ts save, backend error", "SAVE_FAILED: Backend Error", "temporary"],
      ["pipeline.ts save, internal error", "SAVE_FAILED: An internal error occurred and the request could not be completed", "temporary"],
      ["pipeline.ts save, write lock", "SAVE_FAILED: WRITE_LOCK_REFUSED: another writer holds RawLogs over 2026-06-08..2026-06-11", "temporary"],
      ["pipeline.ts save, schema", "SAVE_FAILED: SCHEMA_MISMATCH: RawLogs has no column(s) x. Apply the L0 contract before ingesting.", "persistent"],
      ["pipeline.ts save, window", "SAVE_FAILED: L0_9: rows to write but no window could be derived", "persistent"],
      ["pipeline.ts save, merge key", "SAVE_FAILED: MERGE_KEY_UNKNOWN: no merge key is declared for RawLogs.", "persistent"],
      ["pipeline.ts save, staging dataset", "SAVE_FAILED: STAGING_NOT_SEPARATE: the staging dataset is the production one", "persistent"],
      ["pipeline.ts save, an INT64 the table refuses", "SAVE_FAILED: something nobody wrote a pattern for", "unclassified"],
      // ---- pipeline.ts: an incomplete capture now carries its cause
      ["pipeline.ts incomplete capture, reader timeout",
        "StaticOracle 0x00851a91a3c4e9a4c1b48df827bacc1f884bde28 on CELO 1..2 is incomplete: 1 skipped chunk(s), 0 unconfirmed empty range(s), 0 rollback guard(s) holding blocks at or below the start. The coverage row records the gap, so the next run resumes at the edge of the last clean capture rather than above it. Cause: chunk 1..2: attempt 1: HS_TIMEOUT after 120000ms, child killed", "temporary"],
      ["pipeline.ts incomplete capture, short collection",
        "X on CELO 1..2 is incomplete: 1 skipped chunk(s), 0 unconfirmed empty range(s), 0 rollback guard(s) holding blocks at or below the start. Cause: chunk 1..2: attempt 5: SHORT_COLLECTION nextBlock 3 below toBlock 4", "temporary"],
      ["pipeline.ts incomplete capture, a cause nobody wrote a pattern for",
        "X on CELO 1..2 is incomplete: 1 skipped chunk(s), 0 unconfirmed empty range(s), 0 rollback guard(s) holding blocks at or below the start. Cause: chunk 1..2: attempt 1: something odd", "unclassified"],
      ["pipeline.ts incomplete capture, no cause recorded",
        "X on CELO 1..2 is incomplete: 1 skipped chunk(s), 0 unconfirmed empty range(s), 0 rollback guard(s) holding blocks at or below the start. Cause: none recorded", "unclassified"],
      ["pipeline.ts incomplete capture, missing transactions beside a timeout",
        "X on CELO 1..2 is incomplete: 1 skipped chunk(s), 0 unconfirmed empty range(s), 0 rollback guard(s) holding blocks at or below the start. Cause: chunk 1..2: HS_TIMEOUT | MISSING_TRANSACTIONS: 2 transaction(s) were pointed at by a captured log", "persistent"],
      ["pipeline.ts capture waiting on unconfirmed empties",
        "X on CELO 1..2 is unconfirmed_empty: 0 skipped chunk(s), 1 unconfirmed empty range(s), 0 rollback guard(s) holding blocks at or below the start.", "temporary"],
      ["pipeline.ts capture waiting on a rollback guard",
        "X on CELO 1..2 is rollback_eligible: 0 skipped chunk(s), 0 unconfirmed empty range(s), 1 rollback guard(s) holding blocks at or below the start.", "temporary"],
      ["pipeline.ts transaction grain incomplete",
        "X on CELO 1..2: 2 transaction(s) pointed at by a captured log were not returned by the reader, so the transaction grain is incomplete", "unclassified"],
      // ---- pipeline.ts: the duplicate check
      ["pipeline.ts duplicate keys",
        "DUPLICATE_KEYS: RawLogs on CELO holds 12 rows over 10 keys between a to b, so 2 are extra copies, on blocks 1..2 (x to y). Repair with dedup.", "persistent"],
      ["pipeline.ts duplicate check, timeout",
        "DUPLICATE_CHECK_FAILED: the duplicate check on RawLogs on CELO over a to b could not run: Request timeout", "temporary"],
      ["pipeline.ts duplicate check, cost cap",
        "DUPLICATE_CHECK_FAILED: the duplicate check on RawLogs on CELO over a to b could not run: Query exceeded limit for bytes billed", "persistent"],
      ["pipeline.ts duplicate check, empty answer",
        "DUPLICATE_CHECK_FAILED: the duplicate check on RawLogs on CELO over a to b could not run: it read no rows over days this save offered rows on, so it cannot vouch for them", "unclassified"],
      // ---- pipeline.ts: the run's own refusals and gaps
      ["pipeline.ts no adequate reader", "XDC has no adequate reader: no reader of any kind is configured for this chain", "persistent"],
      ["pipeline.ts no chain matched",
        "no configured chain matched --chains=NOPE; known chains are XDC, CELO, FUSE, ETHEREUM", "unclassified"],
      ["pipeline.ts no contract matched",
        "no contract in the control plane for CELO matched --addresses=0x0000000000000000000000000000000000000001", "unclassified"],
      ["pipeline.ts run refused in the ledger", "RUN_REFUSED (142 target(s) planned across 1 chain(s)): too many", "persistent"],
      ["pipeline.ts outcome gate", "OUTCOME_CONTRADICTION: exit 0 with 1 unit(s) not completed", "persistent"],
      // ---- bq.ts
      ["bq.ts schema moved", "SCHEMA_MISMATCH: PipelineRuns has no column(s) x. Apply the L0 v4 contract DDL to this dataset before ingesting.", "persistent"],
      ["bq.ts window too wide", "L0_9_WINDOW_TOO_WIDE: a to b spans 5000 monthly partitions", "persistent"],
      ["bq.ts mixed case key", "MERGE_KEY_CASE: RawLogs.tx_hash = 0xAB reached the merge key un-normalised", "persistent"],
      // ---- normalise.ts, rawrow.ts, window.ts: a reader gave a row the save cannot key
      ["normalise.ts", "NORMALISE: block_number is required and the reader supplied null", "unclassified"],
      // ---- hypersync.ts and rpc.ts and reader.ts: what a read reports
      ["hypersync.ts timeout", "HS_TIMEOUT after 120000ms, child killed", "temporary"],
      ["hypersync.ts spawn", "HS_SPAWN spawn node EAGAIN", "temporary"],
      ["hypersync.ts no result", "HS_NO_RESULT Segmentation fault", "temporary"],
      ["hypersync.ts bad json", "HS_BAD_JSON Unexpected token", "temporary"],
      ["hypersync.ts short collection", "attempt 2: SHORT_COLLECTION nextBlock 5 below toBlock 9 (archiveHeight unknown)", "temporary"],
      ["hypersync.ts range deadline", "HS_RANGE_DEADLINE: 5400000ms exceeded, blocks 1..2 not attempted", "temporary"],
      ["reader.ts range deadline", "RPC_RANGE_DEADLINE: blocks 1..2 not attempted", "temporary"],
      ["batch.ts stop after the first failure",
        "STOPPED_AT_FIRST_FAILURE: blocks 3..9 were not read (2 chunk(s)) because chunk 1..2 failed, and nothing after a failed chunk is written", "unclassified"],
      ["reader.ts every endpoint failed",
        "chunk 1..2: every endpoint failed | https://forno.celo.org: RPC_TIMEOUT The operation was aborted due to timeout", "temporary"],
      ["reader.ts hydration", "chunk 1..2: HYDRATION_FAILED block 5: https://forno.celo.org: HTTP_503 unavailable", "temporary"],
      ["reader.ts disagreement", "chunk 1..2: ENDPOINT_DISAGREEMENT, forno.celo.org=3 celo.drpc.org=2, union=3.", "temporary"],
      ["reader.ts truncated answer",
        "chunk 1..2: an endpoint returned 10000 logs against a measured per-response cap of 10000, so the answer may be truncated and is refused", "unclassified"],
      ["reader.ts only some endpoints answered",
        "chunk 1..2: only 2 of 3 endpoint(s) answered, so this range has no independent confirmation", "unclassified"],
      ["rpc.ts disagreement", "ENDPOINT_DISAGREEMENT: 2 distinct answers", "temporary"],
      ["rpc.ts agreement", "INSUFFICIENT_AGREEMENT: 1 endpoint(s) answered, need 2", "temporary"],
      ["rpc.ts http 401", "https://x: HTTP_401 unauthorized", "persistent"],
      ["rpc.ts http 403", "https://x: HTTP_403 forbidden", "persistent"],
      ["rpc.ts http 502", "https://x: HTTP_502 bad gateway", "temporary"],
      ["rpc.ts fetch failed", "RPC_FETCH fetch failed", "temporary"],
      ["rpc.ts connection refused", "RPC_FETCH connect ECONNREFUSED 1.2.3.4:443", "temporary"],
      ["rpc.ts name not found", "RPC_FETCH getaddrinfo ENOTFOUND forno.celo.org", "temporary"],
      ["rpc.ts a node answered with a JSON-RPC error", "RPC_ERROR {\"code\":-32000,\"message\":\"execution reverted\"}", "unclassified"],
      ["rpc.ts a node answered with something that is not JSON", "BAD_JSON <html>", "temporary"],
      ["rpc.ts refuted emptiness", "REFUTED: an independent endpoint found 2 log(s) in a range HyperSync reported empty", "temporary"],
      ["rpc.ts unconfirmed emptiness", "UNCONFIRMED: 1 of 3 endpoint(s) covered 1..2 without error and found nothing", "unclassified"],
      // ---- rescan.ts: RESCAN_FAILED wraps the text inside it
      ["rescan.ts head, no url answered", "RESCAN_FAILED: 2026-06-09 blocks unknown: RPC head unavailable: forno.celo.org: RPC_TIMEOUT", "temporary"],
      ["rescan.ts head, urls behind the capture",
        "RESCAN_FAILED: 2026-06-09 blocks unknown: the highest head the rpc urls report, 100, is below this run's capture end 200, so they cannot serve the range the capture read: forno.celo.org 100, celo.drpc.org 90", "temporary"],
      ["rescan.ts block search", "RESCAN_FAILED: 2026-06-09 blocks unknown: block search: block 5: https://x: HTTP_503", "temporary"],
      ["rescan.ts block search, no timestamp",
        "RESCAN_FAILED: 2026-06-09 blocks unknown: block search: block 5 returned no usable timestamp undefined", "unclassified"],
      ["rescan.ts sub-range", "RESCAN_FAILED: 2026-06-09 blocks 1..2: sub-range 1..2: every endpoint failed | https://x: HTTP_429", "temporary"],
      ["rescan.ts truncated sub-range",
        "RESCAN_FAILED: 2026-06-09 blocks 1..2: sub-range 1..2: an endpoint returned 10000 logs against a measured per-response cap of 10000, so the answer may be truncated and is refused", "unclassified"],
      ["rescan.ts hydration", "RESCAN_FAILED: 2026-06-09 blocks 1..2: HYDRATION_FAILED block 7: https://x: RPC_TIMEOUT", "temporary"],
      ["rescan.ts stored keys, cost cap", "RESCAN_FAILED: 2026-06-09 blocks 1..2: Query exceeded limit for bytes billed", "persistent"],
      ["rescan.ts save, cost cap", "RESCAN_FAILED: 2026-06-09 blocks 1..2: SAVE_FAILED: Query exceeded limit for bytes billed", "persistent"],
      ["rescan.ts save, outage", "RESCAN_FAILED: 2026-06-09 blocks 1..2: SAVE_FAILED: Backend Error", "temporary"],
      ["rescan.ts unsupported",
        "RESCAN_UNSUPPORTED: CELO names the re-scan source \"hypersync\", and only \"rpc\" is built", "persistent"],
      // ---- counter-check.ts
      ["counter-check.ts mismatch",
        "COUNTER_CHECK_MISMATCH: 0/2 compared units matched, 2 disagreed; days: day 11 missing: contract 2, warehouse 1 distinct (1 stored), amount gap 100", "persistent"],
      ["counter-check.ts unreadable, pin",
        "COUNTER_CHECK_UNREADABLE: 0/0 compared units matched, 0 disagreed, 1 could not be read, 0 oracle(s) compared nothing; CELO 0x43d72ff17701b2da814620735c39c620ce0ea4a1: could not be read: Cannot pin a block on CELO: https://forno.celo.org: RPC_FETCH fetch failed", "temporary"],
      ["counter-check.ts unreadable, no agreement",
        "COUNTER_CHECK_UNREADABLE: 1/2 compared units matched, 0 disagreed, 1 could not be read; ENDPOINT_DISAGREEMENT: 2 distinct answers", "temporary"],
      ["counter-check.ts nothing compared", "COUNTER_CHECK_FAILED: oracle selected but nothing compared", "persistent"],
      ["counter-check.ts a setup error", "COUNTER_CHECK_FAILED: Request timeout", "persistent"],
      ["counter-check.ts a report nobody mapped", "COUNTER_CHECK_FAILED: clean: nothing", "persistent"],
      // ---- index.ts: a throw that left the run
      ["index.ts crash, network", "daily crashed: ECONNRESET read", "temporary"],
      ["index.ts crash, schema", "daily crashed: SCHEMA_MISMATCH: PipelineRuns has no column(s) x", "persistent"],
      ["index.ts crash, code", "daily crashed: TypeError: Cannot read properties of undefined", "persistent"],
      ["index.ts crash, anything else", `daily crashed: ${long}`, "unclassified"],
    ];
    for (const [where, text, expected] of table) expect(classifyFailure(text), `${where}: ${text}`).toBe(expected);
  });

  // ---- one test per overlap found: persistent is checked first, so each of these used to stop the
  // retries (or start them) for the wrong reason.

  it("overlap: 'Refusing' in a chain-tip text must not make a temporary problem persistent", async () => {
    const { classifyFailure } = await retry();
    // Both refusals say "Refusing to ..." after naming the real cause, a tip nobody could read.
    expect(classifyFailure("Chain tip unavailable for CELO. Refusing to read: the finalized block cannot be judged without a head")).toBe("temporary");
    expect(classifyFailure("Chain tip unavailable for CELO. Refusing to fetch to an unknown end")).toBe("temporary");
  });

  it("overlap: the budget refusals the code really produces stay persistent", async () => {
    const { classifyFailure, classifyUnit } = await retry();
    const celo = NETWORKS.CELO;
    const span = checkCaptureSpan(celo, 1, 50_000_000, { mode: "daily" });
    const named = checkCaptureSpan(celo, 1, 500_000_000, { mode: "backfill", fromBlock: 1, toBlock: 500_000_000 });
    const size = checkRunSize(142, { mode: "daily" });
    for (const verdict of [span, named, size]) {
      expect(verdict.allowed).toBe(false);
      expect(classifyFailure(verdict.reason ?? ""), verdict.reason ?? "").toBe("persistent");
      expect(classifyUnit(unit("refused_budget", RAW_LOGS_TABLE, verdict.reason ?? "")), "by its kind too").toBe("persistent");
    }
  });

  it("overlap: an incomplete capture's own sentence says 'uncorroborated' only when it counts none, so it is not temporary by that word alone", async () => {
    const { classifyUnit } = await retry();
    // The sentence the code writes for every incomplete capture counts "N unconfirmed empty range(s)".
    // It used to say "uncorroborated empty range(s)", which matched a temporary pattern in every one of them.
    const detail =
      "X on CELO 1..2 is incomplete: 1 skipped chunk(s), 0 unconfirmed empty range(s), 0 rollback guard(s) " +
      "holding blocks at or below the start. Cause: chunk 1..2: attempt 1: something odd";
    expect(classifyUnit(unit("incomplete", RAW_LOGS_TABLE, detail))).toBe("unclassified");
  });

  it("overlap: the out-of-scope chain text the code produces is persistent", async () => {
    const { classifyFailure } = await retry();
    // Fuse was dropped from the release, so a run that names it is refused before anything is read.
    const result = await runPipeline({ mode: "daily", chains: ["FUSE"] });
    const texts = result.summary.problems.map((u) => u.detail);
    expect(texts.length, "FUSE is refused before anything is read").toBeGreaterThan(0);
    for (const t of texts) expect(t).toContain("dropped from the release");
    for (const t of texts) expect(classifyFailure(t), t).toBe("persistent");
  });

  it("overlap: the re-scan's 'head below the capture end' text is temporary and carries no persistent word", async () => {
    const { classifyFailure } = await retry();
    const text = "RESCAN_FAILED: 2026-06-09 blocks unknown: the highest head the rpc urls report, 5, is below this run's capture end 9";
    expect(classifyFailure(text)).toBe("temporary");
  });
});

describe("classifyUnit reads the kind as well as the text", () => {
  it("treats a refused budget as persistent whatever its sentence says", async () => {
    const { classifyUnit } = await retry();
    expect(classifyUnit(unit("refused_budget", RAW_LOGS_TABLE, "too big"))).toBe("persistent");
  });

  it("classifies the text of a failed unit", async () => {
    const { classifyUnit } = await retry();
    expect(classifyUnit(unit("failed", RAW_LOGS_TABLE, "ECONNRESET"))).toBe("temporary");
    expect(classifyUnit(unit("incomplete", RAW_LOGS_TABLE, "x is unconfirmed_empty: 1"))).toBe("temporary");
    expect(classifyUnit(unit("unsupported", RAW_LOGS_TABLE, "no configured chain matched"))).toBe("unclassified");
  });
});

// --------------------------------------------------------------------------------- 2-7. the loop

describe("a daily run is tried again on temporary failures", () => {
  it("2. retries a temporary failure after 15 then 45 minutes, then stops and alerts", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    // The marker sits past the 200th character, where the old alert cut the text.
    const error = `chunk 100..200: attempt 1: HS_TIMEOUT after 120000ms, child killed | ${"x".repeat(250)} MARKER-PAST-200`;
    const { run } = scripted({ units: [problem(error)] });
    const { records, recordAttempt } = recorder();

    const result = await runDailyWithRetries(DAILY_OPTS, run, recordAttempt);

    expect(waits, "15 minutes, then 45").toEqual([900_000, 2_700_000]);
    expect(records, "three attempts, each recorded").toHaveLength(3);
    expect(result.exitCode).toBe(1);
    expect(failureAlerts(), "one alert, at the end").toHaveLength(1);
    const alert = failureAlerts()[0];
    expect(alert).toContain("3 of 3");
    expect(alert).toContain("MARKER-PAST-200");
    expect(alert).toContain("Attempts: 3 of 3 (waited 15 and 45 min). Stopped: still failing after the last retry");
    expect(alert).toContain(`(exit 1, run ${RUN_ID})`);
    expect(alert).toContain(`Full text: PipelineRuns.error_message for run ${RUN_ID}, and the run log.`);
  });

  it("sends no alert before the final stop", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    const { run } = scripted({ units: [problem("HS_TIMEOUT")] });
    const seenAtWait: number[] = [];
    setSleeper(async (ms: number) => { seenAtWait.push(failureAlerts().length); waits.push(ms); nowMs += ms; });

    await runDailyWithRetries(DAILY_OPTS, run, async () => {});

    expect(seenAtWait, "nothing was sent while it was still waiting").toEqual([0, 0]);
    expect(failureAlerts()).toHaveLength(1);
  });

  it("3. alerts at once on a persistent failure, with no wait and one attempt", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    const { run } = scripted({ units: [problem("Query exceeded limit for bytes billed", { step: "save", source: "bigquery" })] });
    const { records, recordAttempt } = recorder();

    const result = await runDailyWithRetries(DAILY_OPTS, run, recordAttempt);

    expect(waits).toEqual([]);
    expect(records).toHaveLength(1);
    expect(result.exitCode).toBe(1);
    expect(failureAlerts()).toHaveLength(1);
    expect(failureAlerts()[0]).toContain("Attempts: 1 of 3 (waited none). Stopped: a persistent error");
    expect(failureAlerts()[0]).toContain("[persistent] save CELO");
  });

  it("4. alerts at once on an unclassified failure", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    const { run } = scripted({ units: [problem("a new kind of error")] });
    const { records, recordAttempt } = recorder();

    await runDailyWithRetries(DAILY_OPTS, run, recordAttempt);

    expect(waits).toEqual([]);
    expect(records).toHaveLength(1);
    expect(failureAlerts()[0]).toContain("Stopped: an unclassified error");
    expect(failureAlerts()[0]).toContain("[unclassified]");
  });

  it("does not retry when a temporary problem sits beside a persistent one", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    const { run } = scripted({ units: [problem("HS_TIMEOUT"), problem("DUPLICATE_KEYS: RawLogs", { step: "duplicate_check" })] });

    await runDailyWithRetries(DAILY_OPTS, run, async () => {});

    expect(waits).toEqual([]);
    expect(failureAlerts()[0]).toContain("Stopped: a persistent error");
    expect(failureAlerts()[0]).toContain("Problems in the last attempt (2):");
  });

  it("does not retry a run that failed with no problem unit to classify", async () => {
    // Exit 2 with every unit a no-op: nothing failed, so nothing says a retry would change it.
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    const summary = new RunSummary();
    summary.plan(RAW_LOGS_TABLE, 1);
    summary.add(unit("nothing_to_fetch", RAW_LOGS_TABLE, "toBlock 5 is below fromBlock 6", { chainId: CELO_CHAIN_ID }));
    const run = async (): Promise<PipelineResult> => ({ succeeded: 0, failed: 0, totalRows: 0, summary });

    const result = await runDailyWithRetries(DAILY_OPTS, run, async () => {});

    expect(result.exitCode).toBe(2);
    expect(waits).toEqual([]);
    expect(failureAlerts()).toHaveLength(1);
    expect(failureAlerts()[0]).toContain("Stopped: an unclassified error");
  });

  it("5. a retry that succeeds exits 0 with no failure alert and both attempts recorded", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    const { run } = scripted({ units: [problem("HS_TIMEOUT after 120000ms")] }, { units: [] });
    const { records, recordAttempt } = recorder();

    const result = await runDailyWithRetries(DAILY_OPTS, run, recordAttempt);

    expect(result.exitCode).toBe(0);
    expect(waits).toEqual([900_000]);
    expect(failureAlerts()).toHaveLength(0);
    expect(notifications, "no alert of any kind").toHaveLength(0);
    expect(records.map((r) => r.exitCode), "both attempts are in the record").toEqual([1, 0]);
    expect(records[0].errorMessage).toContain("HS_TIMEOUT after 120000ms");
    expect(records[1].errorMessage, "a clean attempt has no error text").toBe("");
    expect(result.attempts).toBe(2);
  });

  it("records each attempt as it ends, before the wait that follows it", async () => {
    // A killed process during a wait must leave the earlier attempts recorded.
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    const { run } = scripted({ units: [problem("HS_TIMEOUT")] }, { units: [problem("HS_TIMEOUT")] }, { units: [] });
    const { recordAttempt } = recorder();

    await runDailyWithRetries(DAILY_OPTS, run, recordAttempt);

    expect(events).toEqual(["record 1", "wait 15", "record 2", "wait 45", "record 3"]);
  });

  it("returns the last attempt's exit code and summary", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    const { run } = scripted(
      { units: [problem("HS_TIMEOUT"), problem("HS_TIMEOUT")], completed: 1 },
      { units: [problem("HS_TIMEOUT")], completed: 2 },
      { units: [], completed: 3 },
    );

    const result = await runDailyWithRetries(DAILY_OPTS, run, async () => {});

    expect(result.exitCode).toBe(0);
    expect(result.summary.totals.completed).toBe(3);
    expect(captureExitCodeFor(result.summary)).toBe(0);
  });

  it("6. does not retry when the time left cannot fit a wait and the longest attempt", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    // 200 + 15 + 200 is 415 minutes against the default 330.
    const { run } = scripted({ units: [problem("HS_TIMEOUT")], minutes: 200 });
    const { records, recordAttempt } = recorder();

    await runDailyWithRetries(DAILY_OPTS, run, recordAttempt);

    expect(waits).toEqual([]);
    expect(records).toHaveLength(1);
    expect(failureAlerts()[0]).toContain("Stopped: no time left for another retry before the 330-minute limit");
  });

  it("retries while elapsed time plus the wait plus the longest attempt still fits, and stops when it does not", async () => {
    // Attempts of 90 minutes. After the first: 90 + 15 + 90 = 195, fits. After the second: elapsed
    // 195, plus 45, plus 90 is 330, which is exactly the limit, so it still fits.
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    const { run } = scripted({ units: [problem("HS_TIMEOUT")], minutes: 90 });
    const { records, recordAttempt } = recorder();
    await runDailyWithRetries(DAILY_OPTS, run, recordAttempt);
    expect(records, "all three attempts fit at exactly the limit").toHaveLength(3);
    expect(waits).toEqual([900_000, 2_700_000]);

    // One minute longer each: after the second attempt 91 + 15 + 91 + 45 + 91 is 333, over the limit.
    waits = [];
    notifications = [];
    useFakeTime();
    const slower = scripted({ units: [problem("HS_TIMEOUT")], minutes: 91 });
    const second = recorder();
    await runDailyWithRetries(DAILY_OPTS, slower.run, second.recordAttempt);
    expect(second.records, "the third attempt does not fit").toHaveLength(2);
    expect(waits).toEqual([900_000]);
    expect(failureAlerts()[0]).toContain("Stopped: no time left for another retry before the 330-minute limit");
  });

  it("uses the configured waits and deadline", async () => {
    useFakeTime();
    (CONFIG as any).RUN_RETRY_WAITS_MINUTES = [2, 3, 4];
    (CONFIG as any).RUN_DEADLINE_MINUTES = 60;
    const { runDailyWithRetries } = await retry();
    const { run } = scripted({ units: [problem("HS_TIMEOUT")], minutes: 5 });
    const { records, recordAttempt } = recorder();

    await runDailyWithRetries(DAILY_OPTS, run, recordAttempt);

    expect(waits).toEqual([120_000, 180_000, 240_000]);
    expect(records).toHaveLength(4);
    expect(failureAlerts()[0]).toContain("Attempts: 4 of 4 (waited 2, 3 and 4 min)");
  });

  it("treats a run that throws as a failed attempt, and retries it when the error is temporary", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    const { run } = scripted({ units: [], throws: new Error("ECONNRESET while reading the schema") }, { units: [] });
    const { records, recordAttempt } = recorder();

    const result = await runDailyWithRetries(DAILY_OPTS, run, recordAttempt);

    expect(result.exitCode).toBe(0);
    expect(waits).toEqual([900_000]);
    expect(records[0].exitCode).toBe(2);
    expect(records[0].errorMessage).toContain("step=startup");
    expect(records[0].errorMessage).toContain("daily crashed: ECONNRESET while reading the schema");
    expect(records[0].errorMessage).toContain("category=temporary");
  });

  it("stops at once when a run throws something persistent", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    const { run } = scripted({ units: [], throws: new Error("SCHEMA_MISMATCH: PipelineRuns has no column(s) x") });

    const result = await runDailyWithRetries(DAILY_OPTS, run, async () => {});

    expect(result.exitCode).toBe(2);
    expect(waits).toEqual([]);
    expect(failureAlerts()[0]).toContain("Stopped: a persistent error");
    expect(failureAlerts()[0]).toContain("[persistent] startup");
  });

  it("keeps the alert within Slack's section limit and says how many problems it left out", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    const many = Array.from({ length: 60 }, (_, i) => problem(`HS_TIMEOUT number ${i} ${"y".repeat(900)}`));
    const { run } = scripted({ units: many });

    await runDailyWithRetries(DAILY_OPTS, run, async () => {});

    const alert = failureAlerts()[0];
    expect(alert.length).toBeLessThanOrEqual(2_900);
    expect(alert).toMatch(/\.\.\. and \d+ more\n/);
    expect(alert).toContain("Problems in the last attempt (60):");
    expect(alert, "each error is cut at 600 characters").not.toContain("y".repeat(601));
    expect(alert).toContain("y".repeat(500));
  });

  it("a failing alert does not lose the run's result", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    setNotifier({ post: async () => { throw new Error("slack is down"); } });
    const { run } = scripted({ units: [problem("a new kind of error")] });

    const result = await runDailyWithRetries(DAILY_OPTS, run, async () => {});

    expect(result.exitCode).toBe(1);
  });

  it("a failing recorder does not stop the retries", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    const { run } = scripted({ units: [problem("HS_TIMEOUT")] }, { units: [] });

    const result = await runDailyWithRetries(DAILY_OPTS, run, async () => { throw new Error("bigquery is down"); });

    expect(result.exitCode).toBe(0);
    expect(waits).toEqual([900_000]);
  });
});

describe("7. every attempt record carries step, chain, contract, blocks, source, category and the full error", () => {
  it("writes one line per problem, with nothing cut", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    const full = `chunk 100..200: attempt 1: HS_TIMEOUT after 120000ms, child killed | ${"z".repeat(5_000)} END-OF-ERROR`;
    const { run } = scripted({
      units: [
        problem(full),
        unit("refused_budget", RAW_LOGS_TABLE, "Refusing a capture of 9 blocks", { step: "budget" } as Partial<UnitOutcome>),
      ],
    });
    const { records, recordAttempt } = recorder();

    await runDailyWithRetries(DAILY_OPTS, run, recordAttempt);

    const lines = records[0].errorMessage.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(
      `ATTEMPT 1/3 step=read chain=CELO(42220) contract=${A} blocks=100..200 source=${CELO_READER} ` +
      `category=temporary kind=failed error=${full}`);
    expect(lines[0], "the full text, past 5,000 characters").toContain("END-OF-ERROR");
    expect(lines[1]).toBe(
      "ATTEMPT 1/3 step=budget chain=- contract=- blocks=- source=- category=persistent kind=refused_budget " +
      "error=Refusing a capture of 9 blocks");
  });

  it("numbers each attempt as it is recorded", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    const { run } = scripted({ units: [problem("HS_TIMEOUT")] });
    const { records, recordAttempt } = recorder();

    await runDailyWithRetries(DAILY_OPTS, run, recordAttempt);

    expect(records.map((r) => r.errorMessage.slice(0, 12))).toEqual(["ATTEMPT 1/3 ", "ATTEMPT 2/3 ", "ATTEMPT 3/3 "]);
    expect(records.map((r) => r.attempt)).toEqual([1, 2, 3]);
    expect(records.every((r) => r.maxAttempts === 3)).toBe(true);
  });

  it("formatProblemLine writes a half-known block range and a chain id it has no name for", async () => {
    const { formatProblemLine } = await retry();
    const line = formatProblemLine(
      unit("failed", RAW_LOGS_TABLE, "boom", { chainId: 999, fromBlock: 5 } as Partial<UnitOutcome>),
      "unclassified", 2, 3);
    expect(line).toBe("ATTEMPT 2/3 step=- chain=?(999) contract=- blocks=5..- source=- category=unclassified kind=failed error=boom");
  });

  it("each attempt is one PipelineRuns row under the same run id, with the full text", async () => {
    useFakeTime();
    await ensureInfraTables();
    const { runDailyWithRetries } = await retry();
    const full = `HS_TIMEOUT ${"q".repeat(4_000)} END`;
    const { run } = scripted({ units: [problem(full)] });

    await runDailyWithRetries(DAILY_OPTS, run, async (r) => {
      await recordPipelineRun(cli.runRecordFor({
        mode: "daily", startedAt: r.startedAt, completedAt: r.completedAt, exitCode: r.exitCode,
        totalRows: r.totalRows, summary: r.summary, errorMessage: r.errorMessage, chainsProcessed: "42220",
      }));
    });

    const rows = sim.rowsOf("PipelineRuns");
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.run_id).toBe(RUN_ID);
      expect(row.mode).toBe("daily");
      expect(row.exit_code).toBe(1);
      expect(String(row.error_message)).toContain("END");
      expect(String(row.error_message).length, "no truncation").toBeGreaterThan(4_000);
    }
    expect(rows.map((r) => String(r.error_message).slice(0, 12))).toEqual(["ATTEMPT 1/3 ", "ATTEMPT 2/3 ", "ATTEMPT 3/3 "]);
    expect(rows[0].started_at).not.toEqual(rows[1].started_at);
  });
});

describe("the retry settings", () => {
  it("default to waits of 15 and 45 minutes and a 330-minute deadline", () => {
    expect((CONFIG as any).RUN_RETRY_WAITS_MINUTES).toEqual([15, 45]);
    expect((CONFIG as any).RUN_DEADLINE_MINUTES).toBe(330);
  });

  it("parse a list of positive whole numbers and refuse anything else", () => {
    const parse = (configModule as any).parsePositiveIntList as (raw: string) => number[] | null;
    expect(parse("15,45")).toEqual([15, 45]);
    expect(parse(" 5 , 10 ")).toEqual([5, 10]);
    expect(parse("7")).toEqual([7]);
    for (const bad of ["15,x", "0,5", "-5", "1.5", "5,,10", " ", "15;45"]) expect(parse(bad), bad).toBeNull();
  });
});

// --------------------------------------------------------------------------------- the first start

describe("every attempt gets the first attempt's start", () => {
  it("passes it into each attempt, though the clock has passed midnight by the second", async () => {
    useFakeTime("2026-06-09T23:50:00Z");
    const { runDailyWithRetries } = await retry();
    const { run, seen } = scripted({ units: [problem("HS_TIMEOUT")] }, { units: [] });

    await runDailyWithRetries(DAILY_OPTS, run, async () => {});

    expect(new Date(nowMs).toISOString().slice(0, 10), "the clock is past midnight now").toBe("2026-06-10");
    expect(seen).toHaveLength(2);
    expect(seen[0].runStart?.toISOString()).toBe("2026-06-09T23:50:00.000Z");
    expect(seen[1].runStart?.toISOString(), "not the second attempt's own start").toBe("2026-06-09T23:50:00.000Z");
    // The caller's own options are not changed.
    expect(DAILY_OPTS.runStart).toBeUndefined();
  });

  it("shares pending counter-check days and read ends across attempts", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    const seen: PipelineOpts[] = [];
    const key = `${CELO_CHAIN_ID}:${UBI}`;
    const run = async (opts: PipelineOpts): Promise<PipelineResult> => {
      seen.push(opts);
      if (opts.attempt === 1) {
        opts.pendingCounterCheckDays?.set(key, [1194, 1195]);
        opts.pendingCounterCheckReadEnds?.set(key, 40_100_000);
      }
      if (opts.attempt === 2) {
        expect(opts.pendingCounterCheckDays?.get(key)).toEqual([1194, 1195]);
        expect(opts.pendingCounterCheckReadEnds?.get(key)).toBe(40_100_000);
      }
      return resultOf(opts.attempt === 1
        ? [problem("COUNTER_CHECK_UNREADABLE: a temporary counter read failure", { step: "counter_check", address: UBI })]
        : []);
    };

    await runDailyWithRetries(DAILY_OPTS, run, async () => {});

    expect(seen).toHaveLength(2);
    expect(seen[0].pendingCounterCheckDays).toBeInstanceOf(Map);
    expect(seen[0].pendingCounterCheckDays).toBe(seen[1].pendingCounterCheckDays);
    expect(seen[0].pendingCounterCheckReadEnds).toBeInstanceOf(Map);
    expect(seen[0].pendingCounterCheckReadEnds).toBe(seen[1].pendingCounterCheckReadEnds);
  });

  /** A fake chain for a whole daily run: block n has the timestamp of the first block of 2026-06-08 plus n minus FIRST_BLOCK seconds. */
  const FIRST_BLOCK = 40_000_000;
  const DAY_8_START = Date.parse("2026-06-08T00:00:00Z") / 1000;
  const tsOf = (n: number) => DAY_8_START + (n - FIRST_BLOCK);
  const TIP = 40_300_000;

  it("re-scans the first start's day and measures the counter check from the first start, after a retry past midnight", async () => {
    useFakeTime("2026-06-09T23:50:00Z");
    const { runDailyWithRetries } = await retry();
    await ensureInfraTables();
    sim.rowsOf("IngestionCoverage").push({
      capture_id: "seed-a", run_id: "seed-run", chain_id: CELO_CHAIN_ID, target_table: RAW_LOGS_TABLE,
      contract_address: A, from_block: 1, to_block: FIRST_BLOCK - 1_000, status: "complete",
      skipped_ranges: "[]", started_at: "2026-06-01T00:00:00Z",
    });

    // The first attempt cannot read the chain tip, a temporary problem; the second can.
    let heightCalls = 0;
    setWorkerRunner(async (req: any) => {
      if (req.op !== "height") throw new Error(`unexpected worker op ${req.op}`);
      heightCalls += 1;
      return heightCalls === 1 ? { ok: false, error: "HS_TIMEOUT after 120000ms, child killed" } : { ok: true, height: TIP, ms: 1 };
    });
    const hex = (n: number) => "0x" + n.toString(16);
    const wire = makeWireRecorder({
      answers: {
        eth_blockNumber: () => hex(TIP),
        eth_getBlockByNumber: (params: unknown[]) => {
          if (params[0] === "finalized") return { number: hex(TIP - 100), hash: hash32("finalized") };
          const n = Number(params[0]);
          return n > TIP ? null : { number: hex(n), hash: hash32(`b${n}`), timestamp: hex(tsOf(n)) };
        },
        eth_getLogs: () => [],
      },
    });
    setRpcTransport(wire.transport);
    setReaderOverride(async (_n, _a, from, to) => ({
      fromBlock: from, toBlock: to, chunksPlanned: 0, chunksOk: 0, skipped: [], errors: [], emptyChunks: [],
      logsSeen: 0, complete: true, sourceKind: "index", sourceId: CELO_READER, enumeratingSources: 1,
      headAtCapture: to + 100, rollbackGuards: [],
    } as FetchResult));
    const counterStarts: string[] = [];
    hooks.counter = async (_chains: unknown, _summary: unknown, runStart: Date) => { counterStarts.push(runStart.toISOString()); return []; };

    const result = await runDailyWithRetries({ ...DAILY_OPTS, addresses: [A] }, runPipeline, async () => {});

    expect(result.exitCode, JSON.stringify(result.summary.problems.map((u) => u.detail))).toBe(0);
    expect(result.attempts).toBe(2);
    expect(new Date(nowMs).toISOString().slice(0, 10), "the clock is past midnight").toBe("2026-06-10");
    // The re-scan read 2026-06-08, the day before the FIRST start, and nothing after it.
    const asked = wire.of("eth_getLogs").map((c) => {
      const f = c.params[0] as { fromBlock: string; toBlock: string };
      return [Number(f.fromBlock), Number(f.toBlock)];
    });
    expect(asked.length).toBeGreaterThan(0);
    expect(Math.min(...asked.map(([lo]) => lo))).toBe(FIRST_BLOCK);
    expect(Math.max(...asked.map(([, hi]) => hi))).toBe(FIRST_BLOCK + 86_399);
    // Both attempts handed the counter check the first start.
    expect(counterStarts).toEqual(["2026-06-09T23:50:00.000Z", "2026-06-09T23:50:00.000Z"]);
  });

  it("retries a failed re-scan when the next finalized bound regresses below the capture frontier", async () => {
    useFakeTime("2026-06-10T03:00:00Z");
    const { runDailyWithRetries } = await retry();
    await ensureInfraTables();
    sim.rowsOf("IngestionCoverage").push({
      capture_id: "seed-a", run_id: "seed-run", chain_id: CELO_CHAIN_ID, target_table: RAW_LOGS_TABLE,
      contract_address: A, from_block: 1, to_block: FIRST_BLOCK - 1_000, status: "complete",
      skipped_ranges: "[]", started_at: "2026-06-01T00:00:00Z",
    });

    setWorkerRunner(async () => ({ ok: true, height: TIP, ms: 1 }));
    let headCalls = 0;
    let finalizedCalls = 0;
    const hex = (n: number) => "0x" + n.toString(16);
    const wire = makeWireRecorder({
      answers: {
        eth_blockNumber: () => {
          headCalls += 1;
          if (headCalls <= NETWORKS.CELO.readers.rpcUrls.length) throw new Error("RPC_TIMEOUT");
          return hex(TIP);
        },
        eth_getBlockByNumber: (params: unknown[]) => {
          if (params[0] === "finalized") {
            const round = Math.floor(finalizedCalls / NETWORKS.CELO.readers.rpcUrls.length);
            finalizedCalls += 1;
            const block = round === 0
              ? TIP - 100
              : TIP - 6_000;
            return { number: hex(block), hash: hash32(`finalized-${round}`) };
          }
          const number = Number(params[0]);
          return number > TIP
            ? null
            : { number: hex(number), hash: hash32(`b${number}`), timestamp: hex(tsOf(number)) };
        },
        eth_getLogs: () => [],
      },
    });
    setRpcTransport(wire.transport);
    const reader = readerGiving([]);
    const pendingRescans = new Map<number, number>();

    const result = await runDailyWithRetries(
      { ...DAILY_OPTS, addresses: [A], pendingRescanCaptureEnds: pendingRescans },
      runPipeline,
      async () => {},
    );

    expect(result.exitCode, "an attempt with no completed capture remains a nonzero no-op").toBe(2);
    expect(result.attempts).toBe(2);
    expect(result.summary.problems).toEqual([]);
    expect(reader.called).toBe(1);
    expect(wire.of("eth_getLogs").length, "the retry repeated the pending re-scan").toBeGreaterThan(0);
    expect(pendingRescans.size).toBe(0);
  });

  it("retries an unresolved counter-check read-end timestamp across attempts when finalized regresses and another chain completes", async () => {
    useFakeTime("2026-06-10T03:00:00Z");
    const { runDailyWithRetries } = await retry();
    await ensureInfraTables();
    const XDC_CHAIN_ID = 50;
    const XDC_CONTRACT = "0x22867567e2d80f2049200e25c6f31cb6ec2f0faf";
    const XDC_URLS = NETWORKS.XDC.readers.rpcUrls;
    const XDC_FRONTIER = 99_990_000;
    const XDC_BASE_HEAD = 100_000_000;

    // Only Celo's UBIScheme oracle is active so XDC completing does not run a second oracle check.
    ORACLES.push(oraclesBefore.find((o) => o.network.chainId === CELO_CHAIN_ID && o.kind === "ubi_daily")!);

    sim.rowsOf("IngestionCoverage").push(
      {
        capture_id: "seed-ubi", run_id: "seed-run", chain_id: CELO_CHAIN_ID, target_table: RAW_LOGS_TABLE,
        contract_address: UBI, from_block: 1, to_block: FIRST_BLOCK - 1_000, status: "complete",
        skipped_ranges: "[]", started_at: "2026-06-01T00:00:00Z",
      },
      {
        capture_id: "seed-xdc", run_id: "seed-run", chain_id: XDC_CHAIN_ID, target_table: RAW_LOGS_TABLE,
        contract_address: XDC_CONTRACT, from_block: 1, to_block: XDC_FRONTIER, status: "complete",
        skipped_ranges: "[]", started_at: "2026-06-01T00:00:00Z",
      },
    );

    const celoReadEnd = TIP - NETWORKS.CELO.finality.blocks;
    let xdcHeightCalls = 0;
    setWorkerRunner(async (req: any) => {
      if (req.op !== "height") throw new Error(`unexpected worker op ${req.op}`);
      if (String(req.url).includes("xdc")) {
        xdcHeightCalls += 1;
        return { ok: true, height: XDC_BASE_HEAD + xdcHeightCalls * 100, ms: 1 };
      }
      return { ok: true, height: TIP, ms: 1 };
    });

    const celoUrls = NETWORKS.CELO.readers.rpcUrls;
    let celoFinalizedCalls = 0;
    let readEndTimestampCalls = 0;
    const hex = (n: number) => "0x" + n.toString(16);
    const wire = makeWireRecorder({
      answers: {
        eth_blockNumber: () => hex(TIP),
        eth_getBlockByNumber: (params: unknown[], url: string) => {
          if (params[0] === "finalized") {
            if (XDC_URLS.includes(url)) return { number: hex(XDC_BASE_HEAD + 10_000), hash: hash32("xdc-fin") };
            const round = Math.floor(celoFinalizedCalls / celoUrls.length);
            celoFinalizedCalls += 1;
            // Attempt 1 captures Celo up to celoReadEnd; attempts 2 and 3 regress finalized below it.
            const block = round === 0 ? TIP - 100 : celoReadEnd - 6_000;
            return { number: hex(block), hash: hash32(`celo-fin-${round}`) };
          }
          const n = Number(params[0]);
          if (n === celoReadEnd) {
            readEndTimestampCalls += 1;
            // Fail timestamp lookup across attempts 1 and 2, succeed on attempt 3.
            if (readEndTimestampCalls <= celoUrls.length * 4) throw new Error("RPC_TIMEOUT");
          }
          return n > TIP ? null : { number: hex(n), hash: hash32(`b${n}`), timestamp: hex(tsOf(n)) };
        },
        eth_getLogs: () => [],
      },
    });
    setRpcTransport(wire.transport);
    readerGiving([]);

    const verifiedDays: number[][] = [];
    hooks.verify = async (opts: any) => {
      verifiedDays.push(opts.days);
      return {
        outcome: "clean",
        checks: [{ days: opts.days.map((day: number) => ({ day })), discrepantUnits: 0 }],
        summary: `${opts.days.length} days matched`,
      };
    };

    const pendingDays = new Map<string, number[]>();
    const pendingReadEnds = new Map<string, number>();
    const { records, recordAttempt } = recorder();

    const result = await runDailyWithRetries(
      {
        mode: "daily", chains: ["CELO", "XDC"], addresses: [UBI, XDC_CONTRACT],
        pendingCounterCheckDays: pendingDays, pendingCounterCheckReadEnds: pendingReadEnds,
      },
      runPipeline,
      recordAttempt,
    );

    // Attempt 1 fails timestamp lookup; attempt 2 has Celo nothing_to_fetch + XDC completed and MUST still fail
    // instead of exiting 0; attempt 3 resolves the preserved readEnd timestamp, runs verify, clears state, and exits 0.
    expect(records.map((r) => r.exitCode)).toEqual([1, 1, 0]);
    expect(result.exitCode).toBe(0);
    expect(result.attempts).toBe(3);
    expect(verifiedDays).toHaveLength(1);
    expect(verifiedDays[0]).toHaveLength(2);
    expect(pendingReadEnds.size).toBe(0);
    expect(pendingDays.size).toBe(0);
  });

  it("preserves a completed oracle read-end across an unclean attempt when finalized regresses and another chain completes", async () => {
    useFakeTime("2026-06-10T03:00:00Z");
    const { runDailyWithRetries } = await retry();
    await ensureInfraTables();
    const XDC_CHAIN_ID = 50;
    const XDC_CONTRACT = "0x22867567e2d80f2049200e25c6f31cb6ec2f0faf";
    const XDC_URLS = NETWORKS.XDC.readers.rpcUrls;
    const XDC_FRONTIER = 99_990_000;
    const XDC_BASE_HEAD = 100_000_000;

    // Only Celo's UBIScheme oracle is active so XDC completing does not run a second oracle check.
    ORACLES.push(oraclesBefore.find((o) => o.network.chainId === CELO_CHAIN_ID && o.kind === "ubi_daily")!);

    sim.rowsOf("IngestionCoverage").push(
      {
        capture_id: "seed-ubi", run_id: "seed-run", chain_id: CELO_CHAIN_ID, target_table: RAW_LOGS_TABLE,
        contract_address: UBI, from_block: 1, to_block: FIRST_BLOCK - 1_000, status: "complete",
        skipped_ranges: "[]", started_at: "2026-06-01T00:00:00Z",
      },
      {
        capture_id: "seed-xdc", run_id: "seed-run", chain_id: XDC_CHAIN_ID, target_table: RAW_LOGS_TABLE,
        contract_address: XDC_CONTRACT, from_block: 1, to_block: XDC_FRONTIER, status: "complete",
        skipped_ranges: "[]", started_at: "2026-06-01T00:00:00Z",
      },
    );

    const celoReadEnd = TIP - NETWORKS.CELO.finality.blocks;
    let xdcHeightCalls = 0;
    setWorkerRunner(async (req: any) => {
      if (req.op !== "height") throw new Error(`unexpected worker op ${req.op}`);
      if (String(req.url).includes("xdc")) {
        xdcHeightCalls += 1;
        return { ok: true, height: XDC_BASE_HEAD + xdcHeightCalls * 100, ms: 1 };
      }
      return { ok: true, height: TIP, ms: 1 };
    });

    const celoUrls = NETWORKS.CELO.readers.rpcUrls;
    let celoHeadCalls = 0;
    let celoFinalizedCalls = 0;
    const hex = (n: number) => "0x" + n.toString(16);
    const wire = makeWireRecorder({
      answers: {
        eth_blockNumber: (_params: unknown[], url: string) => {
          if (celoUrls.includes(url)) {
            celoHeadCalls += 1;
            // Fail Celo's re-scan head probe on attempt 1 so the chain finishes with RESCAN_FAILED.
            if (celoHeadCalls <= celoUrls.length) throw new Error("RPC_TIMEOUT");
          }
          return hex(TIP);
        },
        eth_getBlockByNumber: (params: unknown[], url: string) => {
          if (params[0] === "finalized") {
            if (XDC_URLS.includes(url)) return { number: hex(XDC_BASE_HEAD + 10_000), hash: hash32("xdc-fin") };
            const round = Math.floor(celoFinalizedCalls / celoUrls.length);
            celoFinalizedCalls += 1;
            // Attempt 1 captures Celo up to celoReadEnd; attempts 2 and 3 regress finalized below it.
            const block = round === 0 ? TIP - 100 : celoReadEnd - 6_000;
            return { number: hex(block), hash: hash32(`celo-fin-${round}`) };
          }
          const n = Number(params[0]);
          return n > TIP ? null : { number: hex(n), hash: hash32(`b${n}`), timestamp: hex(tsOf(n)) };
        },
        eth_getLogs: () => [],
      },
    });
    setRpcTransport(wire.transport);
    readerGiving([]);

    const verifiedDays: number[][] = [];
    hooks.verify = async (opts: any) => {
      verifiedDays.push(opts.days);
      if (verifiedDays.length === 1) {
        return {
          outcome: "finding",
          chainsSelected: ["CELO"],
          chainsWithNoOracle: [],
          oraclesSelected: 1,
          checks: [{
            chainId: CELO_CHAIN_ID, network: "CELO", contractAddress: UBI, kind: "ubi_daily",
            comparedUnits: opts.days.length, matchedUnits: 0, discrepantUnits: 0,
            unreadableUnits: opts.days.length, outcome: "unreadable", detail: "rpc timeout",
          }],
          comparedUnits: opts.days.length,
          matchedUnits: 0,
          discrepantUnits: 0,
          unreadableUnits: opts.days.length,
          oraclesWithNothingToCompare: 0,
          summary: `${opts.days.length} unreadable`,
        };
      }
      return {
        outcome: "clean",
        checks: [{ days: opts.days.map((day: number) => ({ day })), discrepantUnits: 0 }],
        summary: `${opts.days.length} days matched`,
      };
    };

    const pendingDays = new Map<string, number[]>();
    const pendingReadEnds = new Map<string, number>();
    const { records, recordAttempt } = recorder();

    const result = await runDailyWithRetries(
      {
        mode: "daily", chains: ["CELO", "XDC"], addresses: [UBI, XDC_CONTRACT],
        pendingCounterCheckDays: pendingDays, pendingCounterCheckReadEnds: pendingReadEnds,
      },
      runPipeline,
      recordAttempt,
    );

    // Attempt 1 completes Celo oracle capture + fails re-scan (skips verify, preserves readEnd).
    // Attempt 2 has Celo nothing_to_fetch + XDC completed; preserved readEnd runs verify and fails (not silent exit 0).
    // Attempt 3 re-runs verify cleanly, clears pending state, and exits 0.
    expect(records.map((r) => r.exitCode)).toEqual([1, 1, 0]);
    expect(result.exitCode).toBe(0);
    expect(result.attempts).toBe(3);
    expect(verifiedDays).toHaveLength(2);
    expect(verifiedDays[0]).toHaveLength(2);
    expect(verifiedDays[1]).toEqual(verifiedDays[0]);
    expect(pendingReadEnds.size).toBe(0);
    expect(pendingDays.size).toBe(0);
  });

  it("runPipeline uses the start it is given, and takes its own when it is given none", async () => {
    let seen: Date | null = null;
    hooks.counter = async (_chains: unknown, _summary: unknown, runStart: Date) => { seen = runStart; return []; };
    const given = new Date("2026-01-02T03:04:05Z");
    setClock({ now: () => new Date("2026-06-10T01:00:00Z") });
    setReaderOverride(async (_n, _a, from, to) => ({
      fromBlock: from, toBlock: to, chunksPlanned: 0, chunksOk: 0, skipped: [], errors: [], emptyChunks: [],
      logsSeen: 0, complete: true, sourceKind: "index", sourceId: CELO_READER, enumeratingSources: 1,
      headAtCapture: to + 100, rollbackGuards: [],
    } as FetchResult));
    const opts: PipelineOpts = { mode: "daily", chains: ["CELO"], addresses: [A] };

    await ensureInfraTables();
    sim.rowsOf("IngestionCoverage").push({
      capture_id: "seed-a", run_id: "seed-run", chain_id: CELO_CHAIN_ID, target_table: RAW_LOGS_TABLE,
      contract_address: A, from_block: 1, to_block: 100, status: "complete",
      skipped_ranges: "[]", started_at: "2026-06-01T00:00:00Z",
    });
    setWorkerRunner(async () => ({ ok: true, height: 200_000, ms: 1 }));
    setRpcTransport(makeWireRecorder({ answers: {
      eth_blockNumber: "0x30d40",
      eth_getBlockByNumber: () => ({ number: "0x30d40", hash: hash32("f") }),
      eth_getLogs: () => [],
    } }).transport);
    NETWORKS.CELO.readers.rescanSource = null;
    try {
      await runPipeline({ ...opts, runStart: given });
      expect(seen).not.toBeNull();
      expect((seen as unknown as Date).toISOString()).toBe("2026-01-02T03:04:05.000Z");
      seen = null;
      await runPipeline(opts);
      expect((seen as unknown as Date).toISOString(), "its own clock when no start is given").toBe("2026-06-10T01:00:00.000Z");
    } finally {
      NETWORKS.CELO.readers.rescanSource = "rpc";
    }
  });
});

// --------------------------------------------------------------------------------- 8, 9. runPipeline

/** One chunk holding the given logs, with the transactions and blocks they point at. */
function chunkOf(from: number, to: number, emits: { address: string; block: number; tx: string }[]): ChunkResult {
  const txs = new Map<string, any>();
  const blocks = new Map<number, any>();
  for (const e of emits) {
    if (!txs.has(e.tx)) {
      txs.set(e.tx, {
        hash: hash32(e.tx), blockNumber: e.block, blockHash: hash32(`b${e.block}`), transactionIndex: 0,
        from: "0x0000000000000000000000000000000000000001", to: null, value: "0", nonce: "0",
        gas: "21000", gasUsed: "21000", effectiveGasPrice: "1", input: "0x", kind: 2,
        status: 1, contractAddress: null,
      });
    }
    if (!blocks.has(e.block)) blocks.set(e.block, { number: e.block, hash: hash32(`b${e.block}`), timestamp: TS });
  }
  return {
    fromBlock: from, toBlock: to, ok: true,
    logs: emits.map((e) => ({
      blockNumber: e.block, blockHash: hash32(`b${e.block}`), transactionHash: hash32(e.tx),
      transactionIndex: 0, logIndex: 0, address: e.address,
      data: "0x", topics: [hash32("t0")], removed: false,
    })),
    transactions: [...txs.values()],
    blocks: [...blocks.values()],
    nextBlock: to + 1, archiveHeight: to + 100, rollbackGuard: null,
    sourceKind: "index", sourceId: CELO_READER, attempts: [], ms: 1,
  };
}

/** A reader that hands on the given chunks and reports the range as read, unless told otherwise. */
function readerGiving(chunks: ChunkResult[], result: Partial<FetchResult> = {}): { called: number } {
  const state = { called: 0 };
  setReaderOverride(async (_n, _a, from, to, onChunk) => {
    state.called += 1;
    for (const c of chunks) await onChunk(c);
    return {
      fromBlock: from, toBlock: to, chunksPlanned: chunks.length, chunksOk: chunks.length,
      skipped: [], errors: [], emptyChunks: [],
      logsSeen: chunks.reduce((n, c) => n + c.logs.length, 0), complete: true,
      sourceKind: "index", sourceId: CELO_READER, enumeratingSources: 1,
      headAtCapture: to + 100, rollbackGuards: [],
      ...result,
    } as FetchResult;
  });
  return state;
}

/** A daily run over a named range: no tip, no ledger, no re-scan, no counter check. */
const RANGE: PipelineOpts = { mode: "daily", chains: ["CELO"], addresses: [A, B], fromBlock: FROM, toBlock: TO };
const ONE_EACH = [
  { address: A, block: FROM + 1, tx: "tx-a" },
  { address: B, block: FROM + 2, tx: "tx-b" },
];

const failStatement = (when: (sql: string) => boolean, message: string) => {
  const real = sim.query.bind(sim);
  sim.query = async (request: any) => {
    if (when(String(request.query))) throw new Error(message);
    return real(request);
  };
};

/** The first statement that matches throws once; every later one runs normally. */
const failStatementOnce = (when: (sql: string) => boolean, message: string) => {
  const real = sim.query.bind(sim);
  let armed = true;
  sim.query = async (request: any) => {
    if (armed && when(String(request.query))) {
      armed = false;
      throw new Error(message);
    }
    return real(request);
  };
};

describe("8. an incomplete capture's unit names the reader's error", () => {
  it("carries the cause in the unit text, so it can be classified and shown", async () => {
    const { classifyUnit } = await retry();
    readerGiving([], {
      complete: false, skipped: [[FROM, TO]], chunksPlanned: 1, chunksOk: 0,
      errors: [`chunk ${FROM}..${TO}: attempt 1: HS_TIMEOUT after 120000ms, child killed`],
    });

    const result = await runPipeline({ ...RANGE, addresses: [A] });

    const [u] = result.summary.problems;
    expect(result.summary.problems).toHaveLength(1);
    expect(u.kind).toBe("incomplete");
    expect(u.detail).toContain("HS_TIMEOUT after 120000ms");
    expect(u.detail).toContain("Cause: ");
    expect(u.step).toBe("read");
    expect(u.source).toBe(CELO_READER);
    expect(classifyUnit(u)).toBe("temporary");
    // The text on the coverage row is the same text the unit carries.
    const row = sim.rowsOf("IngestionCoverage").find((r) => r.run_id === RUN_ID && r.target_table === RAW_LOGS_TABLE)!;
    expect(String(row.error_message)).toContain("HS_TIMEOUT after 120000ms");
  });

  it("keeps the whole cause, however long; the stop alert is what bounds it", async () => {
    readerGiving([], {
      complete: false, skipped: [[FROM, TO]], chunksPlanned: 1, chunksOk: 0,
      errors: [`HS_TIMEOUT ${"c".repeat(5_000)}`],
    });

    const result = await runPipeline({ ...RANGE, addresses: [A] });

    const detail = result.summary.problems[0].detail;
    const cause = detail.slice(detail.indexOf("Cause: ") + "Cause: ".length);
    expect(cause).toBe(`HS_TIMEOUT ${"c".repeat(5_000)}`);
  });

  it("says so when no cause was recorded", async () => {
    readerGiving([], { complete: false, skipped: [[FROM, TO]], chunksPlanned: 1, chunksOk: 0, errors: [] });

    const result = await runPipeline({ ...RANGE, addresses: [A] });

    expect(result.summary.problems[0].detail).toContain("Cause: none recorded");
  });
});

describe("9. a reorg suspect sends one warning and does not fail the run", () => {
  const storedUnderAnotherHash = (e: (typeof ONE_EACH)[number]) => rawLogRow({
    chainId: CELO_CHAIN_ID, blockNumber: e.block, blockTimestamp: TS_ISO,
    blockHash: hash32("block-hash-before-reorg"), txHash: hash32(e.tx), logIndex: 0,
    contractAddress: e.address, captureId: "earlier-capture", runId: "earlier-run",
  });

  it("warns once per run, naming the chain, the contract and the count", async () => {
    sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, [storedUnderAnotherHash(ONE_EACH[0])]);
    readerGiving([chunkOf(FROM, TO, ONE_EACH)]);

    const result = await runPipeline(RANGE);

    expect(result.failed, "a reorg suspect is a warning, not a failure").toBe(0);
    expect(captureExitCodeFor(result.summary)).toBe(0);
    const warnings = notifications.map(slackText).filter((t) => /reorgani[sz]ation suspected/i.test(t));
    expect(warnings, "one warning for the run").toHaveLength(1);
    const text = warnings[0];
    expect(text).toContain(":warning:");
    expect(text).toContain("CELO");
    expect(text).toContain(A);
    expect(text).not.toContain(B);
    expect(text).toContain("1 log row(s)");
    expect(text).toContain(RUN_ID);
    expect(text).toContain("stored rows kept their first block facts; check those blocks on chain");
  });

  it("lists every contract that had a suspect in the one warning", async () => {
    sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, ONE_EACH.map(storedUnderAnotherHash));
    readerGiving([chunkOf(FROM, TO, ONE_EACH)]);

    await runPipeline(RANGE);

    const warnings = notifications.map(slackText).filter((t) => /reorgani[sz]ation suspected/i.test(t));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(A);
    expect(warnings[0]).toContain(B);
  });

  it("sends nothing when no stored row disagrees with the chain", async () => {
    readerGiving([chunkOf(FROM, TO, ONE_EACH)]);

    await runPipeline(RANGE);

    expect(notifications.map(slackText).filter((t) => /reorgani[sz]ation/i.test(t))).toHaveLength(0);
  });

  it("a failed warning does not fail the run", async () => {
    sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, [storedUnderAnotherHash(ONE_EACH[0])]);
    readerGiving([chunkOf(FROM, TO, ONE_EACH)]);
    setNotifier({ post: async () => { throw new Error("slack is down"); } });

    const result = await runPipeline(RANGE);

    expect(result.failed).toBe(0);
  });
});

// --------------------------------------------------------------------------------- steps and sources

describe("the units each part of a run makes carry a step and a source", () => {
  const FIRST_BLOCK = 40_000_000;
  const TIP = 40_300_000;

  /** A daily run that reads the tip and the ledger: a worker for the tip, rpc urls for the finalized block. */
  async function arrangeDaily(s: { tipFails?: boolean; finalizedAnswers?: boolean } = {}) {
    await ensureInfraTables();
    for (const address of [A, B]) {
      sim.rowsOf("IngestionCoverage").push({
        capture_id: `seed-${address}`, run_id: "seed-run", chain_id: CELO_CHAIN_ID, target_table: RAW_LOGS_TABLE,
        contract_address: address, from_block: 1, to_block: FIRST_BLOCK, status: "complete",
        skipped_ranges: "[]", started_at: "2026-06-01T00:00:00Z",
      });
    }
    setWorkerRunner(async (req: any) => {
      if (req.op !== "height") throw new Error(`unexpected worker op ${req.op}`);
      return s.tipFails ? { ok: false, error: "HS_TIMEOUT after 120000ms, child killed" } : { ok: true, height: TIP, ms: 1 };
    });
    const hex = (n: number) => "0x" + n.toString(16);
    setRpcTransport(makeWireRecorder({
      answers: {
        eth_getBlockByNumber: () => (s.finalizedAnswers ? { number: hex(TIP - 100), hash: hash32("f") } : null),
      },
    }).transport);
    return readerGiving([]);
  }

  it("a chain tip no reader could give: step chain_tip, the reader as source, temporary", async () => {
    const { classifyUnit } = await retry();
    const reader = await arrangeDaily({ tipFails: true });

    const result = await runPipeline({ mode: "daily", chains: ["CELO"], addresses: [A, B] });

    expect(reader.called, "nothing is read").toBe(0);
    expect(result.summary.problems).toHaveLength(2);
    for (const u of result.summary.problems) {
      expect(u.kind).toBe("failed");
      expect(u.detail).toContain("Chain tip unavailable for CELO");
      expect(u.step).toBe("chain_tip");
      expect(u.source).toBe(CELO_READER);
      expect(classifyUnit(u)).toBe("temporary");
    }
  });

  it("a finalized block no url answered: step chain_tip, the rpc urls as source, temporary", async () => {
    const { classifyUnit } = await retry();
    const reader = await arrangeDaily({ finalizedAnswers: false });

    const result = await runPipeline({ mode: "daily", chains: ["CELO"], addresses: [A, B] });

    expect(reader.called).toBe(0);
    expect(result.summary.problems).toHaveLength(2);
    for (const u of result.summary.problems) {
      expect(u.detail).toContain("Finalized block unavailable for CELO");
      expect(u.step).toBe("chain_tip");
      expect(u.source).toBe(`rpc:${hostsOf(NETWORKS.CELO.readers.rpcUrls)}`);
      expect(classifyUnit(u)).toBe("temporary");
    }
  });

  it("a coverage read that fails: step coverage_read, bigquery as source, classified by the text inside", async () => {
    const { classifyUnit } = await retry();
    const reader = await arrangeDaily({ finalizedAnswers: true });
    failStatement((sql) => /^\s*SELECT[\s\S]*FROM\s+\S*IngestionCoverage/i.test(sql), "Query exceeded limit for bytes billed");

    const result = await runPipeline({ mode: "daily", chains: ["CELO"], addresses: [A, B] });

    expect(reader.called).toBe(0);
    expect(result.summary.problems).toHaveLength(2);
    for (const u of result.summary.problems) {
      expect(u.detail).toContain("COVERAGE_READ_FAILED: Query exceeded limit for bytes billed");
      expect(u.step).toBe("coverage_read");
      expect(u.source).toBe("bigquery");
      expect(classifyUnit(u)).toBe("persistent");
    }
  });

  it("the same coverage read failing with a timeout is temporary", async () => {
    const { classifyUnit } = await retry();
    await arrangeDaily({ finalizedAnswers: true });
    failStatement((sql) => /^\s*SELECT[\s\S]*FROM\s+\S*IngestionCoverage/i.test(sql), "Request timeout");

    const result = await runPipeline({ mode: "daily", chains: ["CELO"], addresses: [A] });

    expect(result.summary.problems.map(classifyUnit)).toEqual(["temporary"]);
  });

  it("a save that is refused: step save, bigquery as source, persistent; the duplicate check beside it is its own step", async () => {
    const { classifyUnit } = await retry();
    failStatement((sql) => /^\s*MERGE\s/i.test(sql), "Query exceeded limit for bytes billed");
    readerGiving([chunkOf(FROM, TO, ONE_EACH)]);

    const result = await runPipeline(RANGE);

    const saves = result.summary.problems.filter((u) => u.detail.includes("SAVE_FAILED"));
    expect(saves).toHaveLength(2);
    for (const u of saves) {
      expect(u.step).toBe("save");
      expect(u.source).toBe("bigquery");
      expect(classifyUnit(u)).toBe("persistent");
    }
    // The save recorded the days it offered rows on before it threw, and the check then finds nothing
    // there; that unit says so in words no pattern covers, so it takes the category of the save
    // failure beside it (a test below).
    const checks = result.summary.problems.filter((u) => u.detail.includes("DUPLICATE_CHECK_FAILED"));
    expect(checks.length).toBeGreaterThan(0);
    for (const u of checks) {
      expect(u.step).toBe("duplicate_check");
      expect(u.source).toBe("bigquery");
    }
  });

  it("a save that fails for a passing reason is temporary, and so is every other problem of that attempt", async () => {
    const { classifyProblems } = await retry();
    failStatement((sql) => /^\s*MERGE\s/i.test(sql), "Backend Error");
    readerGiving([chunkOf(FROM, TO, ONE_EACH)]);

    const result = await runPipeline(RANGE);

    const saves = result.summary.problems.filter((u) => u.detail.includes("SAVE_FAILED"));
    expect(saves.length).toBe(2);
    // Every unit of the attempt, not only the save ones: the duplicate check that read an empty table
    // beside them is part of the same outage.
    expect(result.summary.problems.length).toBeGreaterThan(saves.length);
    expect(classifyProblems(result.summary.problems), result.summary.problems.map((u) => u.detail).join("\n"))
      .toEqual(result.summary.problems.map(() => "temporary"));
  });

  it("a duplicate check that cannot run: step duplicate_check, bigquery as source, classified by its cause", async () => {
    const { classifyUnit } = await retry();
    failStatement((sql) => /AS distinct_keys/.test(sql), "Request timeout");
    readerGiving([chunkOf(FROM, TO, ONE_EACH)]);

    const result = await runPipeline(RANGE);

    const checks = result.summary.problems.filter((u) => u.detail.includes("DUPLICATE_CHECK_FAILED"));
    expect(checks.length).toBeGreaterThan(0);
    for (const u of checks) {
      expect(u.step).toBe("duplicate_check");
      expect(u.source).toBe("bigquery");
      expect(classifyUnit(u)).toBe("temporary");
    }
  });

  it("a duplicate that is found: step duplicate_check, persistent", async () => {
    const { classifyUnit } = await retry();
    const dup = rawLogRow({
      chainId: CELO_CHAIN_ID, blockNumber: 39_999_000, blockTimestamp: TS_ISO, txHash: hash32("dup-tx"),
      logIndex: 0, contractAddress: A,
    });
    sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, [dup, { ...dup }]);
    readerGiving([chunkOf(FROM, TO, ONE_EACH)]);

    const result = await runPipeline(RANGE);

    const found = result.summary.problems.filter((u) => u.detail.startsWith("DUPLICATE_KEYS"));
    expect(found.length).toBeGreaterThan(0);
    for (const u of found) {
      expect(u.step).toBe("duplicate_check");
      expect(u.source).toBe("bigquery");
      expect(classifyUnit(u)).toBe("persistent");
    }
  });

  it("a run-size refusal and a span refusal: step budget, persistent", async () => {
    const { classifyUnit } = await retry();
    const refusedRun = await runPipeline({ mode: "daily", chains: ["CELO"], addresses: [A, B], maxCaptures: 1, fromBlock: FROM, toBlock: TO });
    expect(refusedRun.summary.problems.length).toBeGreaterThan(0);
    for (const u of refusedRun.summary.problems) {
      expect(u.kind).toBe("refused_budget");
      expect(u.step).toBe("budget");
      expect(classifyUnit(u)).toBe("persistent");
    }

    readerGiving([]);
    const refusedSpan = await runPipeline({ mode: "daily", chains: ["CELO"], addresses: [A], fromBlock: 1, toBlock: 500_000_000 });
    expect(refusedSpan.summary.problems.length).toBeGreaterThan(0);
    for (const u of refusedSpan.summary.problems) {
      expect(u.kind).toBe("refused_budget");
      expect(u.step).toBe("budget");
      expect(classifyUnit(u)).toBe("persistent");
    }
  });

  it("a chain outside the release: step startup, persistent", async () => {
    const { classifyUnit } = await retry();
    const result = await runPipeline({ mode: "daily", chains: ["FUSE"] });
    expect(result.summary.problems.length).toBeGreaterThan(0);
    for (const u of result.summary.problems) {
      expect(u.step).toBe("startup");
      expect(classifyUnit(u)).toBe("persistent");
    }
  });

  it("a re-scan that cannot read: step rescan, the rpc urls as source", async () => {
    const { classifyUnit } = await retry();
    setRpcTransport(makeWireRecorder({ answers: {}, failWith: Object.fromEntries(NETWORKS.CELO.readers.rpcUrls.map((u) => [u, 503])) }).transport);

    const { units } = await rescanPreviousDay(NETWORKS.CELO, [], 100, new Date("2026-06-10T01:00:00Z"));

    expect(units).toHaveLength(1);
    expect(units[0].detail).toContain("RESCAN_FAILED");
    expect(units[0].step).toBe("rescan");
    expect(units[0].source).toBe(`rpc:${hostsOf(NETWORKS.CELO.readers.rpcUrls)}`);
    expect(classifyUnit(units[0]), "an outage inside RESCAN_FAILED is temporary").toBe("temporary");
  });

  it("a re-scan source that is not built: step rescan, persistent", async () => {
    const { classifyUnit } = await retry();
    const before = NETWORKS.CELO.readers.rescanSource;
    (NETWORKS.CELO.readers as any).rescanSource = "hypersync";
    try {
      const { units } = await rescanPreviousDay(NETWORKS.CELO, [], 100, new Date("2026-06-10T01:00:00Z"));
      expect(units).toHaveLength(1);
      expect(units[0].detail).toContain("RESCAN_UNSUPPORTED");
      expect(units[0].step).toBe("rescan");
      expect(units[0].source).toBe(`rpc:${hostsOf(NETWORKS.CELO.readers.rpcUrls)}`);
      expect(classifyUnit(units[0])).toBe("persistent");
    } finally {
      (NETWORKS.CELO.readers as any).rescanSource = before;
    }
  });

  const dayVerdict = (day: number, v: DayVerdict["verdict"], oracleCount: number, distinct: number): DayVerdict => ({
    day, verdict: v, oracleCount, oracleAmountRaw: 0n, storedRows: distinct, distinctRows: distinct,
    warehouseAmountRaw: 0n, unreadableRows: 0, countGap: oracleCount - distinct, amountGapRaw: 0n,
  });
  const checkOf = (over: Partial<OracleCheck> = {}): OracleCheck => ({
    chainId: CELO_CHAIN_ID, network: "CELO", contractAddress: UBI, kind: "ubi_daily",
    comparedUnits: 2, matchedUnits: 1, discrepantUnits: 1, unreadableUnits: 0, outcome: "discrepant",
    detail: "", days: [dayVerdict(10, "exact", 1, 1), dayVerdict(11, "missing", 2, 1)], ...over,
  });
  const reportOf = (over: Partial<VerificationReport> = {}): VerificationReport => ({
    outcome: "nothing_to_check", chainsSelected: ["CELO"], chainsWithNoOracle: [], oraclesSelected: 1, checks: [],
    comparedUnits: 0, matchedUnits: 0, discrepantUnits: 0, unreadableUnits: 0, oraclesWithNothingToCompare: 0,
    summary: "", ...over,
  });
  const stateHosts = hostsOf(NETWORKS.CELO.readers.stateRpcUrls);

  it("the counter check's units: step counter_check, the contract's state urls as source", async () => {
    const { classifyUnit } = await retry();
    const mismatch = counterCheckUnits(reportOf({
      outcome: "finding", comparedUnits: 2, matchedUnits: 1, discrepantUnits: 1,
      summary: "1/2 compared units matched, 1 disagreed", checks: [checkOf()],
    }));
    const unreadable = counterCheckUnits(reportOf({
      outcome: "finding", comparedUnits: 2, matchedUnits: 1, unreadableUnits: 1,
      summary: "1/2 compared units matched, 0 disagreed, 1 could not be read, 0 oracle(s) compared nothing",
      checks: [checkOf({ discrepantUnits: 0, unreadableUnits: 1, outcome: "unreadable" })],
    }));
    const nothing = counterCheckUnits(reportOf({ oraclesWithNothingToCompare: 1, summary: "1 oracle(s) selected but nothing was compared" }));

    for (const [owed, category] of [[mismatch, "persistent"], [unreadable, "temporary"], [nothing, "persistent"]] as const) {
      expect(owed).toHaveLength(1);
      expect(owed[0].step).toBe("counter_check");
      expect(owed[0].source).toBe(`oracle:${stateHosts}`);
      expect(classifyUnit(owed[0])).toBe(category);
    }
  });

  /** A run that read the Celo UBIScheme to a block, and a chain whose rpc nodes answer that block's timestamp. */
  const readUbi = (): RunSummary => {
    const s = new RunSummary();
    s.add(unit("completed", RAW_LOGS_TABLE, "done", {
      chainId: NETWORKS.CELO.chainId, address: UBI, fromBlock: 40_000_000, toBlock: 40_100_000,
    }));
    return s;
  };
  const blockTimestampAnswer = { eth_getBlockByNumber: () => ({ number: "0x2625a00", timestamp: "0x" + (Date.parse("2026-06-09T23:00:00Z") / 1000).toString(16) }) };

  it("the counter check that could not start: step counter_check, COUNTER_CHECK_FAILED, persistent", async () => {
    const { classifyUnit } = await retry();
    const { checkCountersAfterDaily } = await vi.importActual<typeof import("../../src/counter-check.js")>("../../src/counter-check.js");
    const oracle = oraclesBefore.find((o) => o.address.toLowerCase() === UBI)!;
    ORACLES.push(oracle);
    hooks.verify = async () => { throw new Error("setup went wrong"); };
    setRpcTransport(makeWireRecorder({ answers: blockTimestampAnswer }).transport);

    const units = await checkCountersAfterDaily([NETWORKS.CELO], readUbi(), new Date("2026-06-10T01:00:00Z"));

    expect(units).toHaveLength(1);
    expect(units[0].detail).toBe("COUNTER_CHECK_FAILED: setup went wrong");
    expect(units[0].step).toBe("counter_check");
    expect(units[0].source).toBe(`oracle:${stateHosts}`);
    expect(classifyUnit(units[0])).toBe("persistent");
  });

  it("a counter check whose contract cannot be reached is COUNTER_CHECK_UNREADABLE and temporary", async () => {
    const { classifyUnit } = await retry();
    const { checkCountersAfterDaily } = await vi.importActual<typeof import("../../src/counter-check.js")>("../../src/counter-check.js");
    ORACLES.push(oraclesBefore.find((o) => o.address.toLowerCase() === UBI)!);
    setRpcTransport(makeWireRecorder({ answers: blockTimestampAnswer, failWith: Object.fromEntries(NETWORKS.CELO.readers.stateRpcUrls.map((u) => [u, 503])) }).transport);

    const units = await checkCountersAfterDaily([NETWORKS.CELO], readUbi(), new Date("2026-06-10T01:00:00Z"));

    expect(units).toHaveLength(1);
    expect(units[0].detail).toContain("COUNTER_CHECK_UNREADABLE");
    expect(units[0].step).toBe("counter_check");
    expect(classifyUnit(units[0]), units[0].detail).toBe("temporary");
  });

  it("rechecks pending days when this attempt has no completed oracle read", async () => {
    const { checkCountersAfterDaily } = await vi.importActual<typeof import("../../src/counter-check.js")>("../../src/counter-check.js");
    const oracle = oraclesBefore.find((o) => o.address.toLowerCase() === UBI)!;
    ORACLES.push(oracle);
    const pending = new Map([[`${CELO_CHAIN_ID}:${UBI}`, [1194, 1195]]]);
    let checkedDays: number[] = [];
    hooks.verify = async (opts: any) => {
      checkedDays = opts.days;
      return {
        outcome: "clean", checks: [{ days: opts.days.map((day: number) => ({ day })), discrepantUnits: 0 }],
        summary: "2 days matched",
      };
    };

    const units = await checkCountersAfterDaily(
      [NETWORKS.CELO], new RunSummary(), new Date("2026-06-10T01:00:00Z"), pending,
    );

    expect(checkedDays).toEqual([1194, 1195]);
    expect(units).toEqual([]);
    expect(pending.size).toBe(0);
  });
});

// --------------------------------------------------------------------------------- review fixes

describe("a duplicate check that read an empty table takes the category of the save failure beside it", () => {
  const EMPTY_READ =
    "DUPLICATE_CHECK_FAILED: the duplicate check on RawLogs on CELO over a to b could not run: it read no rows " +
    "over days this save offered rows on, so it cannot vouch for them";
  const emptyCheck = (chainId = CELO_CHAIN_ID) =>
    unit("failed", RAW_LOGS_TABLE, EMPTY_READ, { chainId, step: "duplicate_check", source: "bigquery" } as Partial<UnitOutcome>);
  const save = (detail: string, chainId = CELO_CHAIN_ID) =>
    unit("failed", RAW_LOGS_TABLE, `StaticOracle ${A} on CELO: SAVE_FAILED: ${detail}`, { chainId, step: "save", source: "bigquery" } as Partial<UnitOutcome>);

  it("is temporary beside a temporary save failure on the same chain", async () => {
    const { classifyProblems } = await retry();
    expect(classifyProblems([save("Backend Error"), emptyCheck()])).toEqual(["temporary", "temporary"]);
  });

  it("is persistent beside a persistent save failure, whatever the order", async () => {
    const { classifyProblems } = await retry();
    expect(classifyProblems([emptyCheck(), save("Query exceeded limit for bytes billed")])).toEqual(["persistent", "persistent"]);
  });

  it("takes the worst category of the save failures on its chain", async () => {
    const { classifyProblems } = await retry();
    expect(classifyProblems([save("Backend Error"), save("something nobody wrote a pattern for"), emptyCheck()]))
      .toEqual(["temporary", "unclassified", "unclassified"]);
  });

  it("stays unclassified with no save failure on its chain", async () => {
    const { classifyProblems } = await retry();
    expect(classifyProblems([emptyCheck()])).toEqual(["unclassified"]);
    expect(classifyProblems([save("Backend Error", 1), emptyCheck()]), "a save failure on another chain is not borrowed")
      .toEqual(["temporary", "unclassified"]);
  });

  it("leaves a duplicate check that failed for a stated reason with that reason's category", async () => {
    const { classifyProblems } = await retry();
    const timeout = unit("failed", RAW_LOGS_TABLE,
      "DUPLICATE_CHECK_FAILED: the duplicate check on RawLogs on CELO over a to b could not run: Request timeout",
      { chainId: CELO_CHAIN_ID } as Partial<UnitOutcome>);
    expect(classifyProblems([save("Query exceeded limit for bytes billed"), timeout])).toEqual(["persistent", "temporary"]);
  });

  it("end to end: a first save that fails once on an empty table is retried and the run succeeds", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    failStatementOnce((sql) => /^\s*MERGE\s/i.test(sql), "Backend Error");
    readerGiving([chunkOf(FROM, TO, ONE_EACH)]);
    const { records, recordAttempt } = recorder();

    const result = await runDailyWithRetries(RANGE, runPipeline, recordAttempt);

    expect(records[0].errorMessage).toContain("SAVE_FAILED");
    expect(records[0].errorMessage).toContain("DUPLICATE_CHECK_FAILED");
    expect(records[0].errorMessage).not.toContain("category=unclassified");
    expect(waits, "one wait of 15 minutes").toEqual([900_000]);
    expect(records.map((r) => r.exitCode), "nothing completed in the first attempt, which is exit 2").toEqual([2, 0]);
    expect(result.exitCode).toBe(0);
    expect(failureAlerts()).toHaveLength(0);
    expect(sim.rowsOf(RAW_LOGS_TABLE).map((r) => r.tx_hash).sort()).toEqual([hash32("tx-a"), hash32("tx-b")].sort());
  });
});

describe("HyperSync's own client errors and node lag are temporary", () => {
  it("classifies the texts the HyperSync client and the nodes give", async () => {
    const { classifyFailure } = await retry();
    const table: [string, string][] = [
      ["HS_NO_RESULT Error: execute http req: http response status code 503", "temporary"],
      ["chunk 1..2: attempt 1: http response status code 429", "temporary"],
      ["chunk 1..2: attempt 1: http response status code 502 Bad Gateway", "temporary"],
      ["attempt 2: error sending request for url (https://celo.hypersync.xyz/query)", "temporary"],
      ["attempt 2: Failed to execute http req", "temporary"],
      ["BAD_JSON <html>", "temporary"],
      ["HS_BAD_JSON Unexpected token < in JSON at position 0", "temporary"],
      ["RPC_ERROR {\"code\":-32000,\"message\":\"header not found\"}", "temporary"],
      ["RPC_ERROR {\"code\":-32000,\"message\":\"missing trie node 0xabc (path ) state is not available\"}", "temporary"],
      ["RPC_ERROR {\"code\":-32000,\"message\":\"unknown block\"}", "temporary"],
      // An RPC error that names no lag stays unclassified, and so does any other HTTP status.
      ["RPC_ERROR {\"code\":-32000,\"message\":\"execution reverted\"}", "unclassified"],
      ["attempt 1: http response status code 400", "unclassified"],
    ];
    for (const [text, expected] of table) expect(classifyFailure(text), text).toBe(expected);
  });

  it("overlap: none of the new patterns is shadowed by a persistent word in the same sentence", async () => {
    const { classifyFailure } = await retry();
    // A persistent word anywhere in a text wins, so each of these has to be free of one.
    for (const text of [
      "HS_NO_RESULT Error: execute http req: error sending request for url (https://celo.hypersync.xyz/query): connection closed",
      "RPC_ERROR {\"code\":-32000,\"message\":\"missing trie node\"} from https://forno.celo.org",
    ]) expect(classifyFailure(text), text).toBe("temporary");
  });
});

describe("a node that answered 401 or 403 does not make a tip or finalized-block refusal persistent when another node failed temporarily", () => {
  it("classifies mixed temporary and 401/403 endpoint refusals as temporary", async () => {
    const { classifyFailure, classifyUnit } = await retry();
    const finalized =
      `StaticOracle ${A} on CELO: Finalized block unavailable for CELO: forno.celo.org: HTTP_401 unauthorized | ` +
      "celo.drpc.org: null result, recorded as a negative requiring confirmation";
    const tip = "Chain tip unavailable for CELO: https://x: HTTP_403 forbidden | https://y: RPC_TIMEOUT aborted";
    expect(classifyFailure(finalized)).toBe("temporary");
    expect(classifyFailure(tip)).toBe("temporary");
    expect(classifyUnit(unit("failed", RAW_LOGS_TABLE, finalized))).toBe("temporary");
  });

  it("classifies all-401/403 endpoint refusals as persistent so credential failures stop at once", async () => {
    const { classifyFailure, classifyUnit } = await retry();
    const singleTip = "Chain tip unavailable for CELO: https://x: HTTP_403 forbidden";
    const allFinalized =
      `StaticOracle ${A} on CELO: Finalized block unavailable for CELO: ` +
      "forno.celo.org: HTTP_401 unauthorized | celo.drpc.org: HTTP_403 forbidden";
    const mixedUnclassified =
      "Finalized block unavailable for CELO: forno.celo.org: RPC_TIMEOUT aborted | celo.drpc.org: unexpected error";
    const credAndUnclassified =
      "Finalized block unavailable for CELO: forno.celo.org: HTTP_401 unauthorized | celo.drpc.org: unexpected error";
    expect(classifyFailure(singleTip)).toBe("persistent");
    expect(classifyFailure(allFinalized)).toBe("persistent");
    expect(classifyUnit(unit("failed", RAW_LOGS_TABLE, allFinalized))).toBe("persistent");
    expect(classifyFailure(mixedUnclassified)).toBe("unclassified");
    expect(classifyFailure(credAndUnclassified)).toBe("persistent");
  });

  it("classifies unusable finalized block answers from getFinalizedBlock as temporary", async () => {
    const { classifyFailure, classifyUnit } = await retry();
    const zeroAndEmpty =
      `StaticOracle ${A} on CELO: Finalized block unavailable for CELO: ` +
      "forno.celo.org: unusable finalized block {\"number\":\"0x0\"} | " +
      "celo.drpc.org: unusable finalized block {\"number\":\"\"}";
    const singleZero = "Finalized block unavailable for CELO: forno.celo.org: unusable finalized block {\"number\":\"0x0\"}";
    const mixedWith401 =
      "Finalized block unavailable for CELO: forno.celo.org: HTTP_401 unauthorized | " +
      "celo.drpc.org: unusable finalized block {\"number\":\"0x0\"}";
    expect(classifyFailure(zeroAndEmpty)).toBe("temporary");
    expect(classifyUnit(unit("failed", RAW_LOGS_TABLE, zeroAndEmpty))).toBe("temporary");
    expect(classifyFailure(singleZero)).toBe("temporary");
    expect(classifyFailure(mixedWith401)).toBe("temporary");
  });

  it("keeps persistent host-less refusals and persistent outer wrappers persistent", async () => {
    const { classifyFailure } = await retry();
    expect(classifyFailure("Chain tip unavailable for CELO: HTTP_401 unauthorized")).toBe("persistent");
    expect(classifyFailure("Finalized block unavailable for CELO: TypeError: Invalid URL")).toBe("persistent");
    expect(classifyFailure("Chain tip unavailable for CELO. Refusing to read.")).toBe("temporary");
    expect(classifyFailure("Access Denied: Chain tip unavailable for CELO: forno.celo.org: RPC_TIMEOUT")).toBe("persistent");
  });

  it("a bare 401 or 403 stays persistent, and so does a permission text beside a refusal in another wrapper", async () => {
    const { classifyFailure } = await retry();
    expect(classifyFailure("https://x: HTTP_401 unauthorized")).toBe("persistent");
    expect(classifyFailure("https://x: HTTP_403 forbidden")).toBe("persistent");
    expect(classifyFailure("SAVE_FAILED: Access Denied: Table x. Chain tip unavailable for CELO")).toBe("persistent");
  });
});

describe("an incomplete capture is classified by its real cause", () => {
  const guard = { blockNumber: FROM, timestamp: TS, hash: hash32("g"), firstBlockNumber: FROM, firstParentHash: hash32("gp") };

  it("a capture incomplete for no recorded cause but a rollback guard is not temporary", async () => {
    const { classifyUnit } = await retry();
    readerGiving([], {
      complete: false, skipped: [[FROM, TO]], chunksPlanned: 1, chunksOk: 0, errors: [], rollbackGuards: [guard],
    });

    const result = await runPipeline({ ...RANGE, addresses: [A] });

    const [u] = result.summary.problems;
    expect(result.summary.problems).toHaveLength(1);
    expect(u.kind).toBe("incomplete");
    expect(u.detail).toContain("Cause: none recorded");
    expect(u.detail).not.toContain("rollback_eligible");
    expect(classifyUnit(u)).toBe("unclassified");
    // The coverage row still carries the guard's note.
    const row = sim.rowsOf("IngestionCoverage").find((r) => r.run_id === RUN_ID && r.target_table === RAW_LOGS_TABLE)!;
    expect(String(row.error_message)).toContain("ROLLBACK_GUARD");
  });

  it("a guard beside a real cause leaves the cause to decide", async () => {
    const { classifyUnit } = await retry();
    readerGiving([], {
      complete: false, skipped: [[FROM, TO]], chunksPlanned: 1, chunksOk: 0,
      errors: [`chunk ${FROM}..${TO}: attempt 1: HS_TIMEOUT after 120000ms, child killed`], rollbackGuards: [guard],
    });

    const result = await runPipeline({ ...RANGE, addresses: [A] });

    expect(classifyUnit(result.summary.problems[0])).toBe("temporary");
    expect(result.summary.problems[0].detail).not.toContain("ROLLBACK_GUARD");
  });

  it("a complete read that a guard holds back is still temporary, by its status", async () => {
    const { classifyUnit } = await retry();
    readerGiving([], { rollbackGuards: [guard] });

    const result = await runPipeline({ ...RANGE, addresses: [A] });

    expect(result.summary.problems).toHaveLength(1);
    expect(result.summary.problems[0].detail).toContain("is rollback_eligible:");
    expect(classifyUnit(result.summary.problems[0])).toBe("temporary");
  });
});

describe("a coverage row that cannot be written is a coverage_write problem, not a read", () => {
  it("names step coverage_write and bigquery as source", async () => {
    const { classifyUnit } = await retry();
    failStatement((sql) => /INSERT INTO\s+`[^`]*\.IngestionCoverage`/.test(sql), "Request timeout");
    readerGiving([chunkOf(FROM, TO, ONE_EACH)]);

    const result = await runPipeline(RANGE);

    const failed = result.summary.problems.filter((u) => u.detail.includes("Request timeout"));
    expect(failed.length).toBeGreaterThan(0);
    for (const u of failed) {
      expect(u.step).toBe("coverage_write");
      expect(u.source).toBe("bigquery");
      expect(classifyUnit(u)).toBe("temporary");
    }
  });

  it("a read that stops short is still step read", async () => {
    readerGiving([], { complete: false, skipped: [[FROM, TO]], chunksPlanned: 1, chunksOk: 0, errors: ["HS_TIMEOUT"] });

    const result = await runPipeline({ ...RANGE, addresses: [A] });

    expect(result.summary.problems[0].step).toBe("read");
    expect(result.summary.problems[0].source).toBe(CELO_READER);
  });

  it("keeps the incomplete reader cause when recording coverage also fails", async () => {
    const { classifyUnit } = await retry();
    failStatement((sql) => /INSERT INTO\s+`[^`]*\.IngestionCoverage`/.test(sql), "Request timeout");
    readerGiving([], {
      complete: false, skipped: [[FROM, TO]], chunksPlanned: 1, chunksOk: 0,
      errors: ["unexpected reader response"],
    });

    const result = await runPipeline({ ...RANGE, addresses: [A] });
    const problems = result.summary.problems;

    expect(problems).toHaveLength(2);
    const coverageFailure = problems.find((u) => u.step === "coverage_write");
    expect(coverageFailure).toBeDefined();
    expect([coverageFailure?.fromBlock, coverageFailure?.toBlock]).toEqual([FROM, TO]);
    const readFailure = problems.find((u) => u.step === "read");
    expect(readFailure?.detail).toContain("unexpected reader response");
    expect(classifyUnit(readFailure!)).toBe("unclassified");
    expect(classifyUnit(problems.find((u) => u.step === "coverage_write")!)).toBe("temporary");
  });
});

describe("the stop alert", () => {
  const ADDRS = Array.from({ length: 12 }, (_, i) => "0x" + (i + 1).toString(16).padStart(40, "0"));
  const lines = (alert: string) => alert.split("\n").filter((l) => l.startsWith("- ["));

  it("lists persistent and unclassified problems first, then temporary", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    const { run } = scripted({
      units: [
        problem("HS_TIMEOUT first temporary"),
        problem("a new kind of error"),
        problem("DUPLICATE_KEYS: RawLogs", { step: "duplicate_check" }),
        problem("HS_TIMEOUT second temporary"),
      ],
    });

    await runDailyWithRetries(DAILY_OPTS, run, async () => {});

    const shown = lines(failureAlerts()[0]);
    expect(shown.map((l) => l.match(/^- \[(\w+)\]/)![1])).toEqual(["unclassified", "persistent", "temporary", "temporary"]);
  });

  it("collapses one problem repeated over many contracts into one line with a count", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    const refusal = (a: string) =>
      `Contract ${a} on CELO: Chain tip unavailable for CELO. Refusing to read: the finalized block cannot be judged without a head`;
    const { run } = scripted({
      units: [...ADDRS.map((a) => problem(refusal(a), { address: a, step: "chain_tip" })), problem("HS_TIMEOUT elsewhere")],
    });

    await runDailyWithRetries(DAILY_OPTS, run, async () => {});

    const alert = failureAlerts()[0];
    const shown = lines(alert);
    expect(shown, "one line for the 12, one for the other problem").toHaveLength(2);
    expect(shown[0]).toContain("(12 times)");
    expect(shown[0]).toContain("Chain tip unavailable for CELO");
    for (const a of ADDRS) expect(alert, "the 12 differing contracts are not listed one by one").not.toContain(a);
    expect(alert).toContain("Problems in the last attempt (13):");
  });

  it("collapses identical texts on one contract and keeps its contract and blocks", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    const { run } = scripted({ units: [problem("HS_TIMEOUT same"), problem("HS_TIMEOUT same"), problem("HS_TIMEOUT other")] });

    await runDailyWithRetries(DAILY_OPTS, run, async () => {});

    const shown = lines(failureAlerts()[0]);
    expect(shown).toHaveLength(2);
    expect(shown[0]).toContain("(2 times)");
    expect(shown[0]).toContain(A);
    expect(shown[0]).toContain("blocks 100..200");
    expect(shown[1]).not.toContain("times");
  });

  it("does not collapse problems whose texts differ, and counts what it leaves out in problems", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    const many = Array.from({ length: 60 }, (_, i) => problem(`HS_TIMEOUT number ${i} ${"y".repeat(900)}`));
    const { run } = scripted({ units: many });

    await runDailyWithRetries(DAILY_OPTS, run, async () => {});

    const alert = failureAlerts()[0];
    const shown = lines(alert);
    const left = Number(alert.match(/\.\.\. and (\d+) more/)![1]);
    expect(shown.length + left).toBe(60);
    expect(alert.length).toBeLessThanOrEqual(2_900);
  });

  it("keeps one line per problem in the PipelineRuns text, collapse or not", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    const { run } = scripted({ units: [problem("HS_TIMEOUT same"), problem("HS_TIMEOUT same")] });
    const { records, recordAttempt } = recorder();

    await runDailyWithRetries(DAILY_OPTS, run, recordAttempt);

    expect(records[0].errorMessage.split("\n")).toHaveLength(2);
  });
});

describe("a run's end-of-run warnings are sent once, after its last attempt", () => {
  const storedUnderAnotherHash = (e: (typeof ONE_EACH)[number]) => rawLogRow({
    chainId: CELO_CHAIN_ID, blockNumber: e.block, blockTimestamp: TS_ISO,
    blockHash: hash32("block-hash-before-reorg"), txHash: hash32(e.tx), logIndex: 0,
    contractAddress: e.address, captureId: "earlier-capture", runId: "earlier-run",
  });
  const reorgWarnings = () => notifications.map(slackText).filter((t) => /reorgani[sz]ation suspected/i.test(t));
  const staleAlerts = () => notifications.map(slackText).filter((t) => t.includes("Data freshness alert"));
  /** An attempt that fails once for a temporary reason after it has saved. */
  const failFirstAttempt = () => failStatementOnce((sql) => /AS distinct_keys/.test(sql), "HTTP_503 bad gateway");
  /** The simulator does not read views, so the freshness query is answered here: the newest row is from June 2026. */
  let freshnessQueries = 0;
  const answerFreshness = () => {
    const real = sim.query.bind(sim);
    sim.query = async (request: any) => {
      if (/MAX\(block_timestamp\)\s+AS\s+max_ts/i.test(String(request.query))) {
        freshnessQueries += 1;
        return [[{ max_ts: { value: TS_ISO } }]] as any;
      }
      return real(request);
    };
  };
  beforeEach(() => { freshnessQueries = 0; answerFreshness(); });

  it("4. one reorg warning for a run of two attempts, sent after the second, with the count of one attempt", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, [storedUnderAnotherHash(ONE_EACH[0])]);
    setNotifier({ post: async (p: Record<string, any>) => { notifications.push(p); if (/reorgani/i.test(slackText(p))) events.push("reorg warning"); } });
    failFirstAttempt();
    readerGiving([chunkOf(FROM, TO, ONE_EACH)]);
    const { records, recordAttempt } = recorder();

    const result = await runDailyWithRetries(RANGE, runPipeline, recordAttempt);

    expect(records.map((r) => r.exitCode), "the first attempt failed, the second passed").toEqual([1, 0]);
    expect(result.exitCode).toBe(0);
    expect(reorgWarnings(), "one warning, not one per attempt").toHaveLength(1);
    expect(reorgWarnings()[0]).toContain(A);
    expect(reorgWarnings()[0], "the same stored row seen twice is one row").toContain("1 log row(s)");
    expect(events).toEqual(["record 1", "wait 15", "record 2", "reorg warning"]);
  });

  it("4. a run that stops failing still sends its one reorg warning", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, [storedUnderAnotherHash(ONE_EACH[0])]);
    failStatement((sql) => /AS distinct_keys/.test(sql), "HTTP_503 bad gateway");
    readerGiving([chunkOf(FROM, TO, ONE_EACH)]);

    const result = await runDailyWithRetries(RANGE, runPipeline, async () => {});

    expect(result.attempts).toBe(3);
    expect(reorgWarnings()).toHaveLength(1);
    expect(failureAlerts()).toHaveLength(1);
  });

  it("4. other modes keep one warning per runPipeline call", async () => {
    sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, [storedUnderAnotherHash(ONE_EACH[0])]);
    readerGiving([chunkOf(FROM, TO, ONE_EACH)]);

    await runPipeline(RANGE);
    await runPipeline(RANGE);

    expect(reorgWarnings()).toHaveLength(2);
  });

  it("7. the freshness check runs once for a run of two attempts", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    failFirstAttempt();
    readerGiving([chunkOf(FROM, TO, ONE_EACH)]);

    const result = await runDailyWithRetries(RANGE, runPipeline, async () => {});

    expect(result.attempts).toBe(2);
    // The rows are from June 2026 and the real clock is later, so every check finds the chain stale.
    expect(staleAlerts(), "one staleness alert for the run").toHaveLength(1);
    expect(freshnessQueries).toBe(1);
  });

  it("7. a plain runPipeline call in daily mode still checks freshness itself", async () => {
    readerGiving([chunkOf(FROM, TO, ONE_EACH)]);

    await runPipeline(RANGE);

    expect(staleAlerts()).toHaveLength(1);
  });
});

describe("a daily run does not check the warehouse before its first attempt", () => {
  it("skips the start-up schema check for daily and keeps it for the other modes", async () => {
    const before = sim.statements.length;
    await cli.ensureInfraBeforeRun("daily");
    expect(sim.statements.length, "daily: nothing was asked of the warehouse").toBe(before);

    await cli.ensureInfraBeforeRun("backfill");
    expect(sim.statements.length, "backfill: the check ran").toBeGreaterThan(before);
  });

  it("a warehouse error at the start of an attempt is retried like any other temporary problem", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    failStatementOnce((sql) => /CREATE TABLE IF NOT EXISTS/i.test(sql), "Backend Error");
    readerGiving([chunkOf(FROM, TO, ONE_EACH)]);
    const { records, recordAttempt } = recorder();

    const result = await runDailyWithRetries(RANGE, runPipeline, recordAttempt);

    expect(records[0].errorMessage).toContain("daily crashed: Backend Error");
    expect(records[0].errorMessage).toContain("category=temporary");
    expect(waits).toEqual([900_000]);
    expect(result.exitCode).toBe(0);
  });
});

describe("the run deadline cannot pass the job's own limit", () => {
  const tsx = resolve(process.cwd(), "node_modules/tsx/dist/cli.mjs");
  const loadConfig = (deadline: string) => spawnSync(
    process.execPath,
    [tsx, "-e", "import('./src/config.ts').then((m) => console.log('deadline=' + m.CONFIG.RUN_DEADLINE_MINUTES))"],
    { env: { ...process.env, ENVIO_API_TOKEN: "x", RUN_DEADLINE_MINUTES: deadline }, encoding: "utf8", cwd: process.cwd() },
  );

  it("loads 340 and exits 2 above it", () => {
    const ok = loadConfig("340");
    expect(ok.stdout, ok.stderr).toContain("deadline=340");
    const refused = loadConfig("341");
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain("RUN_DEADLINE_MINUTES");
    expect(refused.stderr).toContain("340");
  });

  it("still takes the default of 330 when nothing is set", () => {
    const run = spawnSync(
      process.execPath,
      [tsx, "-e", "import('./src/config.ts').then((m) => console.log('deadline=' + m.CONFIG.RUN_DEADLINE_MINUTES))"],
      { env: { ...process.env, ENVIO_API_TOKEN: "x", RUN_DEADLINE_MINUTES: "" }, encoding: "utf8", cwd: process.cwd() },
    );
    expect(run.stdout, run.stderr).toContain("deadline=330");
  });
});

// --------------------------------------------------------------------------------- 10. controls

describe("10. other modes keep a single attempt and alertFailure", () => {
  it("the failure alert the other modes send is unchanged: exit, mode, run and the first 200 characters", async () => {
    const { alertFailure } = await import("../../src/slack.js");

    await alertFailure("run-x", "backfill", 2, "e".repeat(300), 7);

    const text = slackText(notifications[0]);
    expect(text).toContain("*Pipeline failed*");
    expect(text).toContain("*Mode:* backfill | *Exit:* 2 | *Run:* run-x");
    expect(text).toContain("e".repeat(200));
    expect(text).not.toContain("e".repeat(201));
  });

  it("a daily run that succeeds first time is recorded once and sends nothing", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    const { run } = scripted({ units: [] });
    const { records, recordAttempt } = recorder();

    const result = await runDailyWithRetries(DAILY_OPTS, run, recordAttempt);

    expect(result.exitCode).toBe(0);
    expect(records).toHaveLength(1);
    expect(waits).toEqual([]);
    expect(notifications).toHaveLength(0);
  });
});

// --------------------------------------------------------------------------------- 11. second review

describe("11. HyperSync refusing the API token stops the run", () => {
  it("classifies the client's own 401 and 403 texts as persistent, inside its wrappers too", async () => {
    const { classifyFailure } = await retry();
    for (const text of [
      "HS_NO_RESULT Error: execute http req: http response status code 401 Unauthorized",
      "chunk 1..2: attempt 1: Failed to execute http req: http response status code 403 Forbidden",
      "attempt 1: http response status code 401",
    ]) expect(classifyFailure(text), text).toBe("persistent");
  });
});

describe("11. the wrappers around an endpoint failure take the category of what is inside them", () => {
  it("an error nobody wrote a pattern for stays unclassified inside 'every endpoint failed' and HYDRATION_FAILED", async () => {
    const { classifyFailure } = await retry();
    const reverted = "RPC_ERROR {\"code\":-32000,\"message\":\"execution reverted\"}";
    for (const text of [
      `chunk 1..2: every endpoint failed | https://forno.celo.org: ${reverted} | https://celo.drpc.org: ${reverted}`,
      `chunk 1..2: HYDRATION_FAILED block 5: https://forno.celo.org: ${reverted}`,
      `RESCAN_FAILED: 2026-06-09 blocks 1..2: sub-range 1..2: every endpoint failed | https://x: ${reverted}`,
      `RESCAN_FAILED: 2026-06-09 blocks 1..2: HYDRATION_FAILED tx 0xabc: https://x: ${reverted}`,
    ]) expect(classifyFailure(text), text).toBe("unclassified");
  });

  it("a passing cause inside them stays temporary, a node that has not reached the block included", async () => {
    const { classifyFailure } = await retry();
    for (const text of [
      "chunk 1..2: every endpoint failed | https://forno.celo.org: RPC_TIMEOUT The operation was aborted due to timeout",
      "chunk 1..2: every endpoint failed | https://forno.celo.org: HTTP_503 unavailable",
      "chunk 1..2: HYDRATION_FAILED block 5: https://forno.celo.org: returned null, recorded as a negative requiring confirmation",
      "RESCAN_FAILED: 2026-06-09 blocks 1..2: HYDRATION_FAILED tx 0xabc: https://x: returned null, recorded as a negative requiring confirmation",
    ]) expect(classifyFailure(text), text).toBe("temporary");
  });
});

describe("11. a range left unread after a failed chunk takes the category of that failure", () => {
  const stopped = (chainId = CELO_CHAIN_ID) => unit("incomplete", RAW_LOGS_TABLE,
    `Controller ${B} on CELO 3..9 is incomplete: 2 skipped chunk(s), 0 unconfirmed empty range(s), 0 rollback ` +
    "guard(s) holding blocks at or below the start. Cause: STOPPED_AT_FIRST_FAILURE: blocks 3..9 were not read " +
    "(2 chunk(s)) because chunk 1..2 failed, and nothing after a failed chunk is written",
    { chainId, address: B, step: "read" } as Partial<UnitOutcome>);
  const failedChunk = (cause: string, chainId = CELO_CHAIN_ID) => unit("incomplete", RAW_LOGS_TABLE,
    `StaticOracle ${A} on CELO 1..9 is incomplete: 8 skipped chunk(s), 0 unconfirmed empty range(s), 0 rollback ` +
    `guard(s) holding blocks at or below the start. Cause: chunk 1..2: ${cause} | STOPPED_AT_FIRST_FAILURE: blocks ` +
    "3..9 were not read (2 chunk(s)) because chunk 1..2 failed, and nothing after a failed chunk is written",
    { chainId, address: A, step: "read" } as Partial<UnitOutcome>);

  it("is temporary when the chunk that stopped the read timed out", async () => {
    const { classifyProblems } = await retry();
    expect(classifyProblems([failedChunk("attempt 1: HS_TIMEOUT after 120000ms"), stopped()])).toEqual(["temporary", "temporary"]);
  });

  it("is persistent when it was persistent, and stays unclassified with no failed chunk on its chain", async () => {
    const { classifyProblems } = await retry();
    expect(classifyProblems([stopped(), failedChunk("http response status code 401")])).toEqual(["persistent", "persistent"]);
    expect(classifyProblems([stopped()])).toEqual(["unclassified"]);
    expect(classifyProblems([failedChunk("attempt 1: HS_TIMEOUT", 1), stopped()]), "another chain's failure is not borrowed")
      .toEqual(["temporary", "unclassified"]);
  });
});

describe("11. an incomplete capture's unit carries its whole cause", () => {
  it("keeps a persistent cause that comes after a long temporary one, so the run is not retried", async () => {
    const { classifyUnit } = await retry();
    readerGiving([], {
      complete: false, skipped: [[FROM, TO]], chunksPlanned: 1, chunksOk: 0,
      errors: [`chunk ${FROM}..${TO}: attempt 1: HS_TIMEOUT ${"c".repeat(2_500)}`, "http response status code 401 Unauthorized"],
    });

    const result = await runPipeline({ ...RANGE, addresses: [A] });

    const [u] = result.summary.problems;
    expect(u.detail).toContain("http response status code 401 Unauthorized");
    expect(classifyUnit(u)).toBe("persistent");
  });
});

describe("11. the reorganisation warning hears of every save that flagged a suspect", () => {
  const storedUnderAnotherHash = (e: (typeof ONE_EACH)[number]) => rawLogRow({
    chainId: CELO_CHAIN_ID, blockNumber: e.block, blockTimestamp: TS_ISO,
    blockHash: hash32("block-hash-before-reorg"), txHash: hash32(e.tx), logIndex: 0,
    contractAddress: e.address, captureId: "earlier-capture", runId: "earlier-run",
  });
  const reorgWarnings = () => notifications.map(slackText).filter((t) => /reorgani[sz]ation suspected/i.test(t));

  it("a capture whose Transactions save fails after its RawLogs save flagged a suspect still warns", async () => {
    sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, [storedUnderAnotherHash(ONE_EACH[0])]);
    failStatement((sql) => /^\s*MERGE\s+\S*Transactions/i.test(sql), "Backend Error");
    readerGiving([chunkOf(FROM, TO, ONE_EACH)]);

    const result = await runPipeline(RANGE);

    const saveFailure = result.summary.problems.find((u) => u.detail.includes("SAVE_FAILED"));
    expect(saveFailure).toBeDefined();
    expect([saveFailure?.fromBlock, saveFailure?.toBlock]).toEqual([FROM, TO]);
    expect(reorgWarnings()).toHaveLength(1);
    expect(reorgWarnings()[0]).toContain(A);
    expect(reorgWarnings()[0]).not.toContain(B);
  });

  it("warns when the RawLogs merge fails after detecting a suspect", async () => {
    sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, [storedUnderAnotherHash(ONE_EACH[0])]);
    failStatement((sql) => /^\s*MERGE\s+\S*RawLogs/i.test(sql), "Backend Error");
    readerGiving([chunkOf(FROM, TO, ONE_EACH)]);

    const result = await runPipeline(RANGE);

    expect(result.summary.problems.some((u) => u.detail.includes("SAVE_FAILED"))).toBe(true);
    expect(reorgWarnings()).toHaveLength(1);
    expect(reorgWarnings()[0]).toContain(A);
  });

  it("a save of one capture id that holds several contracts' rows names each contract (the re-scan's shape)", async () => {
    const { makeChainWriter, finishDailyRun } = await import("../../src/pipeline.js");
    // The run's lists live in the module; a run's start clears them, and this one matches no chain.
    await runPipeline({ mode: "daily", chains: ["NO_SUCH_CHAIN"] });
    notifications.length = 0;
    sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, ONE_EACH.map(storedUnderAnotherHash));
    const writer = makeChainWriter(NETWORKS.CELO);
    for (const e of ONE_EACH) {
      const row = { ...storedUnderAnotherHash(e), block_hash: hash32(`b${e.block}`), capture_id: "one-capture" };
      writer.offer("one-capture", [row], [], e.address);
    }

    await writer.save();
    await finishDailyRun({ mode: "daily", chains: [] });

    expect(reorgWarnings()).toHaveLength(1);
    expect(reorgWarnings()[0]).toContain(`CELO ${A}: 1 log row(s)`);
    expect(reorgWarnings()[0]).toContain(`CELO ${B}: 1 log row(s)`);
  });
});

describe("11. the reorganisation warning stays inside Slack's section limit", () => {
  it("splits sixty contracts over several sections of one message", async () => {
    const { alertReorgSuspected } = await import("../../src/slack.js");
    const suspects = Array.from({ length: 60 }, (_, i) => ({
      chain: "CELO", contract: `0x${String(i).padStart(40, "0")}`, logs: 1234, transactions: 567,
    }));

    await alertReorgSuspected("run-x", suspects);

    expect(notifications).toHaveLength(1);
    const sections = notifications[0].blocks.filter((b: any) => b.type === "section");
    expect(sections.length).toBeGreaterThan(1);
    for (const s of sections) expect(s.text.text.length).toBeLessThanOrEqual(3_000);
    const all = sections.map((s: any) => s.text.text).join("\n");
    for (const s of suspects) expect(all).toContain(s.contract);
    expect(all).toContain("check those blocks on chain");
  });
});

describe("11. a duplicate check that could not run is run again by the next attempt", () => {
  it("re-checks the days even when the retry saves nothing on them, and finds what the first could not", async () => {
    useFakeTime();
    const { runDailyWithRetries } = await retry();
    // A key stored twice before this run, on a day the first attempt saves on.
    const dup = rawLogRow({
      chainId: CELO_CHAIN_ID, blockNumber: FROM + 5, blockTimestamp: TS_ISO, txHash: hash32("dup-tx"),
      logIndex: 0, contractAddress: A,
    });
    sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, [dup, { ...dup }]);
    failStatementOnce((sql) => /AS distinct_keys/.test(sql), "Request timeout");
    // The first attempt reads and saves the logs; the second reads the same range and finds nothing new.
    let call = 0;
    setReaderOverride(async (_n, _a, from, to, onChunk) => {
      call += 1;
      const chunks = call <= 1 ? [chunkOf(FROM, TO, ONE_EACH)] : [];
      for (const c of chunks) await onChunk(c);
      return {
        fromBlock: from, toBlock: to, chunksPlanned: 1, chunksOk: 1, skipped: [], errors: [], emptyChunks: [],
        logsSeen: chunks.reduce((n, c) => n + c.logs.length, 0), complete: true,
        sourceKind: "index", sourceId: CELO_READER, enumeratingSources: 1, headAtCapture: to + 100, rollbackGuards: [],
      } as FetchResult;
    });
    const { records, recordAttempt } = recorder();

    const result = await runDailyWithRetries(RANGE, runPipeline, recordAttempt);

    expect(records[0].errorMessage).toContain("DUPLICATE_CHECK_FAILED");
    expect(records.length).toBeGreaterThan(1);
    expect(records[1].errorMessage, "the second attempt checked the days again").toContain("DUPLICATE_KEYS");
    expect(result.exitCode).not.toBe(0);
  });
});

describe("11. an endpoint's own answer decides, and the worst answer wins", () => {
  const reverted = "RPC_ERROR {\"code\":-32000,\"message\":\"execution reverted\"}";
  it("a timeout on one url does not hide an unknown answer from another", async () => {
    const { classifyFailure } = await retry();
    for (const text of [
      `chunk 1..2: every endpoint failed | https://forno.celo.org: RPC_TIMEOUT aborted | https://celo.drpc.org: ${reverted}`,
      `chunk 1..2: HYDRATION_FAILED block 5: https://forno.celo.org: RPC_TIMEOUT aborted | https://celo.drpc.org: ${reverted}`,
      `COUNTER_CHECK_UNREADABLE: 1/2 compared units matched; CELO ${UBI}: day 1194: https://forno.celo.org: ${reverted}`,
    ]) expect(classifyFailure(text), text).toBe("unclassified");
  });

  it("keeps explicit counter decoding errors unclassified beside endpoint timeouts", async () => {
    const { classifyFailure } = await retry();
    expect(classifyFailure(
      `COUNTER_CHECK_UNREADABLE: timeout summary; CELO ${UBI}: day 1194: ` +
      "DECODE Cannot convert invalid to a BigInt; forno.celo.org: RPC_TIMEOUT aborted",
    )).toBe("unclassified");
    expect(classifyFailure(
      `COUNTER_CHECK_UNREADABLE: periodStart() on ${UBI} is 1, but config says 2`,
    )).toBe("persistent");
  });

  it("classifies the reader's null wording and endpoint causes separated by pipes or semicolons", async () => {
    const { classifyFailure } = await retry();
    expect(classifyFailure("RESCAN_FAILED: forno.celo.org: null result, recorded as a negative requiring confirmation"))
      .toBe("temporary");
    for (const text of [
      "COUNTER_CHECK_UNREADABLE: timeout summary; forno.celo.org: RPC_TIMEOUT aborted; celo.drpc.org: unknown response",
      "chunk 1..2: every endpoint failed | https://forno.celo.org: timeout | https://celo.drpc.org: unrecognized gateway body",
    ]) expect(classifyFailure(text), text).toBe("unclassified");
  });

  it("classifies every HyperSync attempt and keeps the worst category", async () => {
    const { classifyFailure } = await retry();
    expect(classifyFailure("chunk 1..2: attempt 1: timeout | attempt 2: unknown error")).toBe("unclassified");
    expect(classifyFailure("chunk 1..2: attempt 1: timeout | attempt 2: HTTP_503 down")).toBe("temporary");
  });

  it("a refused key on one url stops the run, and a counter check that names one is persistent", async () => {
    const { classifyFailure } = await retry();
    expect(classifyFailure("chunk 1..2: every endpoint failed | https://a.org: RPC_TIMEOUT x | https://b.org: HTTP_401 unauthorized"))
      .toBe("persistent");
    expect(classifyFailure(`COUNTER_CHECK_UNREADABLE: 1/2 compared units matched; CELO ${UBI}: day 1194: https://forno.celo.org: HTTP_401 unauthorized`))
      .toBe("persistent");
  });

  it("answers that are all temporary stay temporary, and a counter check with no url answer keeps its label's category", async () => {
    const { classifyFailure } = await retry();
    expect(classifyFailure("chunk 1..2: every endpoint failed | https://a.org: RPC_TIMEOUT x | https://b.org:8545: HTTP_503 down"))
      .toBe("temporary");
    expect(classifyFailure(
      "COUNTER_CHECK_UNREADABLE: day 1194 on CELO not compared: the contract read at the pinned block had not closed it " +
      "(a state endpoint behind the chain). 1/2 compared units matched",
    )).toBe("temporary");
  });
});

describe("11. only a range with no cause of its own borrows one", () => {
  const read = (cause: string, address = A) => unit("incomplete", RAW_LOGS_TABLE,
    `X ${address} on CELO 1..9 is incomplete: 8 skipped chunk(s), 0 unconfirmed empty range(s), 0 rollback guard(s) ` +
    `holding blocks at or below the start. Cause: ${cause}`,
    { chainId: CELO_CHAIN_ID, address, step: "read" } as Partial<UnitOutcome>);
  const STOP = "STOPPED_AT_FIRST_FAILURE: blocks 3..9 were not read (2 chunk(s)) because chunk 1..2 failed, and nothing after a failed chunk is written";
  const checkTimeout = unit("failed", RAW_LOGS_TABLE,
    "DUPLICATE_CHECK_FAILED: the duplicate check on RawLogs on CELO over a to b could not run: Request timeout",
    { chainId: CELO_CHAIN_ID, step: "duplicate_check", source: "bigquery" } as Partial<UnitOutcome>);

  it("the failed chunk's own unit keeps its unknown cause beside a temporary duplicate check", async () => {
    const { classifyProblems } = await retry();
    expect(classifyProblems([read(`chunk 1..2: attempt 1: something odd | ${STOP}`), read(STOP, B), checkTimeout]))
      .toEqual(["unclassified", "unclassified", "temporary"]);
  });

  it("a stopped range borrows from the read that stopped it, never from another step", async () => {
    const { classifyProblems } = await retry();
    expect(classifyProblems([read(STOP, B), checkTimeout])).toEqual(["unclassified", "temporary"]);
    expect(classifyProblems([read(`chunk 1..2: HS_TIMEOUT | ${STOP}`), read(STOP, B), checkTimeout]))
      .toEqual(["temporary", "temporary", "temporary"]);
  });
});

describe("11. the resume point moves only after both coverage receipts are written", () => {
  it("a Transactions coverage insert that fails leaves no RawLogs receipt, so the next attempt reads the range again", async () => {
    const real = sim.query.bind(sim);
    sim.query = async (request: any) => {
      if (/INSERT INTO\s+`[^`]*\.IngestionCoverage`/.test(String(request.query)) && request.params?.targetTable === TRANSACTIONS_TABLE) {
        throw new Error("Request timeout");
      }
      return real(request);
    };
    readerGiving([chunkOf(FROM, TO, ONE_EACH)]);

    const result = await runPipeline(RANGE);

    expect(result.summary.problems.some((u) => u.step === "coverage_write")).toBe(true);
    const rawReceipts = sim.rowsOf("IngestionCoverage").filter((r) => r.run_id === RUN_ID && r.target_table === RAW_LOGS_TABLE);
    expect(rawReceipts, "no RawLogs receipt, so the resume point did not move past rows without a Transactions receipt").toHaveLength(0);
  });
});
