/**
 * A daily run re-reads the previous UTC day from the chain's second source and inserts what is missing.
 *
 * WHY. Any single source can return fewer events than exist, with no error: HyperSync is Celo's
 * only reader in a daily run, and a log it leaves out of a non-empty answer is never looked for
 * again (an empty answer is double-checked, a short one is not). So after a chain's capture, the
 * run asks Celo's public RPC nodes for every log of yesterday, compares their keys with what
 * RawLogs holds, hydrates and inserts only the ones that are missing (insert-only, so anything
 * already stored is skipped), and says how many it found.
 *
 * WHAT THE TESTS FIX IN PLACE. Found-missing logs are NOT a failure (the run exits 0 and an alert
 * is sent). A re-scan that cannot run IS a failure (RESCAN_FAILED, exit 1) and leaves the primary
 * save standing. It runs only in a daily run with no --from/--to, only when the chain's capture
 * left no failed, incomplete or refused unit, and never reads above this run's own capture end.
 *
 * The fake chain gives block n the timestamp DAY_START + (n - FIRST), so the previous UTC day
 * (2026-06-09) is exactly blocks FIRST..FIRST+86,399 and the block search has one right answer.
 * Two real Celo seed addresses are used (StaticOracle and Controller). The primary reader is
 * replaced, the tip comes from the scripted worker, and every RPC call goes through a wire
 * recorder so the exact requests are what the tests read.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { runPipeline } from "../../src/pipeline.js";
import { rescanPreviousDay } from "../../src/rescan.js";
import { targetsFor } from "../../src/registry.js";
import { storedLogKeys, ensureInfraTables } from "../../src/bq.js";
import { windowsForDays } from "../../src/window.js";
import { log, RUN_ID } from "../../src/log.js";
import { captureExitCodeFor } from "../../src/outcome.js";
import { readerFor } from "../../src/reader.js";
import {
  CONFIG, NETWORKS, ORACLES, RAW_LOGS_TABLE, TRANSACTIONS_TABLE,
} from "../../src/config.js";
import {
  setBigQueryClient, setReaderOverride, setRpcTransport, setWorkerRunner, setClock, setNotifier,
  resetAdapters,
} from "../../src/adapters.js";
import { BigQuerySimulator } from "../helpers/bq-simulator.js";
import { makeWireRecorder } from "../helpers/wire-recorder.js";
import { rawLogRow, RAW_LOGS_COLUMNS, TRANSACTIONS_COLUMNS, hash32 } from "../helpers/fixtures.js";
import type { ChunkResult, FetchResult } from "../../src/types.js";

const CELO_CHAIN_ID = 42220;
const CELO_URLS = NETWORKS.CELO.readers.rpcUrls;
/** StaticOracle, the lower address, so the chain's first sink. */
const A = "0x00851a91a3c4e9a4c1b48df827bacc1f884bde28";
/** Controller. */
const B = "0x0be7c592374ee0bd0ccbfc76be758a138bcaec6e";

/** 2026-06-09T00:00:00Z, the start of the previous UTC day for a run at 2026-06-10T01:00:00Z. */
const DAY_START = 1_780_963_200;
const DAY = "2026-06-09";
/** First block at or after DAY_START, and the last block before the next midnight. */
const FIRST = 40_012_345;
const DAY_LAST = FIRST + 86_399;
const tsOf = (n: number): number => DAY_START + (n - FIRST);
const hex = (n: number): string => "0x" + n.toString(16);

const MARGIN = NETWORKS.CELO.finality.blocks;
/** The tip the primary source reports: the day is fully behind the read end. */
const HEAD = DAY_LAST + MARGIN + 500;
const FRONTIER = FIRST - 1_000;

const DAILY = { mode: "daily" as const, chains: ["CELO"], addresses: [A, B] };

interface FakeLog { address: string; block: number; tx: string; logIndex: number }
/** The log the first source (HyperSync) returns. */
const L1: FakeLog = { address: A, block: FIRST + 100, tx: "tx-1", logIndex: 0 };
/** The log the first source missed, on a different contract. */
const L2: FakeLog = { address: B, block: FIRST + 200, tx: "tx-2", logIndex: 0 };

let sim: BigQuerySimulator;
let alerts: string[];
let confirmBefore: boolean;
let pauseBefore: number;
let oraclesBefore: typeof ORACLES;

beforeEach(async () => {
  sim = new BigQuerySimulator();
  sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, []);
  sim.defineTable(TRANSACTIONS_TABLE, TRANSACTIONS_COLUMNS, []);
  setBigQueryClient(sim);
  alerts = [];
  setNotifier({ post: async (payload: Record<string, any>) => { alerts.push(JSON.stringify(payload)); } });
  setClock({ now: () => new Date("2026-06-10T01:00:00Z") });
  confirmBefore = CONFIG.CONFIRM_EMPTY_CHUNKS;
  pauseBefore = CONFIG.RPC_PAUSE_MS;
  CONFIG.CONFIRM_EMPTY_CHUNKS = false;
  // These tests are about the re-scan. The end-of-run check against the contract's own counters
  // (daily-counter-check.test.ts) asks the contract through a transport this file does not script.
  oraclesBefore = ORACLES.splice(0);
  // A day is 18 sub-ranges on three urls; the production pause between calls would make every test
  // here wait for it. The pause is pacing, not behaviour.
  CONFIG.RPC_PAUSE_MS = 0;
  await ensureInfraTables();
  for (const address of [A, B]) {
    sim.rowsOf("IngestionCoverage").push({
      capture_id: `seed-${address}`, run_id: "seed-run", chain_id: CELO_CHAIN_ID,
      target_table: RAW_LOGS_TABLE, contract_address: address, from_block: 1, to_block: FRONTIER,
      status: "complete", skipped_ranges: "[]", started_at: "2026-06-01T00:00:00Z",
    });
  }
});

afterEach(() => {
  CONFIG.CONFIRM_EMPTY_CHUNKS = confirmBefore;
  CONFIG.RPC_PAUSE_MS = pauseBefore;
  ORACLES.push(...oraclesBefore);
  vi.restoreAllMocks();
  resetAdapters();
});

// --------------------------------------------------------------------------------- fixtures

interface Scenario {
  /** The tip the primary source reports. */
  tip?: number;
  /** Logs the primary source returns in its one chunk. */
  primaryLogs?: FakeLog[];
  /** Logs that exist on the fake chain, as the RPC nodes see them. */
  rpcLogs?: FakeLog[];
  /** Overrides for what the primary source reports about its own read. */
  primaryResult?: (from: number, to: number) => Partial<FetchResult>;
  /** Methods that fail on every url, by method name. */
  failing?: string[];
  /** Urls whose log requests fail while other urls keep answering. */
  failingLogsUrls?: string[];
  /** The RPC transaction response reports a block different from its log. */
  rpcTransactionBlock?: number;
  /** One url that lags: it reports this head, has no block above it and no finalized block. */
  staleUrl?: { url: string; head: number };
  /** Every url lags: each reports this head and has no block above it (the finalized tag still answers). */
  rpcHead?: number;
}

/** The fake chain over the wire, plus the primary reader and the tip. Returns what each saw. */
function arrange(s: Scenario = {}) {
  const tip = s.tip ?? HEAD;
  const primaryLogs = s.primaryLogs ?? [L1];
  const rpcLogs = s.rpcLogs ?? [L1, L2];
  const failing = new Set(s.failing ?? []);
  const failingLogsUrls = new Set(s.failingLogsUrls ?? []);

  setWorkerRunner(async (req: any) => {
    if (req.op === "height") return { ok: true, height: tip, ms: 1 };
    throw new Error(`unexpected worker op ${req.op}`);
  });

  const guard = (method: string): void => {
    if (failing.has(method)) throw new Error(`simulated ${method} outage`);
  };

  const stale = (url: string): boolean => s.staleUrl !== undefined && url === s.staleUrl.url;
  const headOf = (url: string): number => (stale(url) ? s.staleUrl!.head : s.rpcHead ?? tip);

  const recorder = makeWireRecorder({
    answers: {
      eth_blockNumber: (_params: unknown[], url: string) => {
        guard("eth_blockNumber");
        return hex(headOf(url));
      },
      eth_getBlockByNumber: (params: unknown[], url: string) => {
        guard("eth_getBlockByNumber");
        if (params[0] === "finalized") return stale(url) ? null : { number: hex(tip - 100), hash: hash32("finalized") };
        const n = Number(params[0]);
        if (n > headOf(url)) return null;
        return { number: hex(n), hash: hash32(`b${n}`), timestamp: hex(tsOf(n)) };
      },
      eth_getLogs: (params: unknown[], url: string) => {
        guard("eth_getLogs");
        if (failingLogsUrls.has(url)) throw new Error("RPC_TIMEOUT: simulated eth_getLogs outage");
        const f = params[0] as { address: string | string[]; fromBlock: string; toBlock: string };
        const wanted = new Set((Array.isArray(f.address) ? f.address : [f.address]).map((a) => a.toLowerCase()));
        const lo = Number(f.fromBlock);
        const hi = Number(f.toBlock);
        if (stale(url) && hi > headOf(url)) return [];
        return rpcLogs
          .filter((l) => l.block >= lo && l.block <= hi && wanted.has(l.address))
          .map((l) => ({
            address: l.address, blockNumber: hex(l.block), blockHash: hash32(`b${l.block}`),
            transactionHash: hash32(l.tx), transactionIndex: "0x0", logIndex: hex(l.logIndex),
            data: "0x", topics: [hash32("t0")], removed: false,
          }));
      },
      eth_getTransactionByHash: (params: unknown[]) => {
        guard("eth_getTransactionByHash");
        const l = rpcLogs.find((x) => hash32(x.tx) === params[0])!;
        const block = s.rpcTransactionBlock ?? l.block;
        return {
          hash: hash32(l.tx), blockNumber: hex(block), blockHash: hash32(`b${block}`),
          transactionIndex: "0x0", from: "0x0000000000000000000000000000000000000001", to: l.address,
          value: "0x0", nonce: "0x0", gas: "0x5208", input: "0x", type: "0x2",
        };
      },
      eth_getTransactionReceipt: () => {
        guard("eth_getTransactionReceipt");
        return { status: "0x1", gasUsed: "0x5208", effectiveGasPrice: "0x1", contractAddress: null };
      },
    },
  });
  setRpcTransport(recorder.transport);

  const calls: { addresses: string[]; from: number; to: number }[] = [];
  setReaderOverride(async (_n, addresses, from, to, onChunk) => {
    calls.push({ addresses, from, to });
    const mine = primaryLogs.filter((l) => l.block >= from && l.block <= to);
    if (mine.length > 0) {
      const chunk: ChunkResult = {
        fromBlock: from, toBlock: to, ok: true,
        logs: mine.map((l) => ({
          blockNumber: l.block, blockHash: hash32(`b${l.block}`), transactionHash: hash32(l.tx),
          transactionIndex: 0, logIndex: l.logIndex, address: l.address,
          data: "0x", topics: [hash32("t0")], removed: false,
        })),
        transactions: mine.map((l) => ({
          hash: hash32(l.tx), blockNumber: l.block, blockHash: hash32(`b${l.block}`), transactionIndex: 0,
          from: "0x0000000000000000000000000000000000000001", to: l.address, value: "0", nonce: "0",
          gas: "21000", gasUsed: "21000", effectiveGasPrice: "1", input: "0x", kind: 2, status: 1,
          contractAddress: null,
        })),
        blocks: mine.map((l) => ({ number: l.block, hash: hash32(`b${l.block}`), timestamp: tsOf(l.block) })),
        nextBlock: to + 1, archiveHeight: to + 100, rollbackGuard: null,
        sourceKind: "index", sourceId: "hypersync:celo.hypersync.xyz", attempts: [], ms: 1,
      };
      await onChunk(chunk);
    }
    return {
      fromBlock: from, toBlock: to, chunksPlanned: mine.length > 0 ? 1 : 0, chunksOk: mine.length > 0 ? 1 : 0,
      skipped: [], errors: [], emptyChunks: [], logsSeen: mine.length, complete: true,
      sourceKind: "index", sourceId: "hypersync:celo.hypersync.xyz", enumeratingSources: 1,
      headAtCapture: tip, rollbackGuards: [],
      ...(s.primaryResult ? s.primaryResult(from, to) : {}),
    } as FetchResult;
  });

  return { recorder, calls };
}

/** The re-scan's capture id carries the attempt, so a second attempt of one run does not reuse it. */
const rescanCaptureId = (from = FIRST, to = DAY_LAST, attempt = 1) =>
  `${RUN_ID}:rescan:${attempt}:${CELO_CHAIN_ID}:${from}-${to}`;

/** The coverage rows the re-scan wrote: no contract address, this run. */
const rescanCoverage = (grain: string) =>
  sim.rowsOf("IngestionCoverage").filter((r) =>
    r.run_id === RUN_ID && r.target_table === grain && (r.contract_address === null || r.contract_address === undefined));

const getLogsCalls = (recorder: ReturnType<typeof arrange>["recorder"]) =>
  recorder.of("eth_getLogs").map((c) => {
    const f = c.params[0] as { fromBlock: string; toBlock: string };
    return { url: c.url, from: Number(f.fromBlock), to: Number(f.toBlock) };
  });

const rescanAlerts = () => alerts.filter((a) => a.includes("Re-scan found"));

/** Make the first statement that matches throw once, then behave normally. */
function failOnce(shouldFail: (sql: string, params: Record<string, any>) => boolean, message: string): void {
  const real = sim.query.bind(sim);
  let armed = true;
  sim.query = async (request: any) => {
    if (armed && shouldFail(String(request.query), request.params ?? {})) {
      armed = false;
      throw new Error(message);
    }
    return real(request);
  };
}

const isCoverageInsertFor = (captureId: string) => (sql: string, params: Record<string, any>) =>
  /INSERT INTO\s+`[^`]*\.IngestionCoverage`/.test(sql) && params.captureId === captureId;

// --------------------------------------------------------------------------------- the re-scan

describe("a daily run re-reads the previous UTC day from the second source", () => {
  it("1. inserts a log the first source missed on the previous UTC day", async () => {
    arrange();

    const result = await runPipeline(DAILY);

    const rows = sim.rowsOf(RAW_LOGS_TABLE);
    expect(rows.map((r) => r.tx_hash).sort(), "L1 from the primary read and L2 from the re-scan")
      .toEqual([hash32(L1.tx), hash32(L2.tx)].sort());
    const l2 = rows.find((r) => r.tx_hash === hash32(L2.tx))!;
    expect(l2.source_kind).toBe("rpc");
    expect(l2.capture_id).toBe(rescanCaptureId());
    expect(l2.contract_address).toBe(B);
    expect(l2.assurance, "one source enumerated it, so grade C").toBe("C");
    expect(rows.find((r) => r.tx_hash === hash32(L1.tx))!.source_kind, "L1 keeps the primary read").toBe("index");

    const [cov] = rescanCoverage(RAW_LOGS_TABLE);
    expect(rescanCoverage(RAW_LOGS_TABLE), "one re-scan row for RawLogs").toHaveLength(1);
    expect(cov.contract_address).toBeNull();
    expect(cov.capture_id).toBe(rescanCaptureId());
    expect(Number(cov.rows_inserted)).toBe(1);
    expect(Number(cov.rows_merged)).toBe(1);
    expect(Number(cov.logs_seen), "the RPC union").toBe(2);
    expect(cov.status).toBe("complete");
    expect(cov.source_kind).toBe("rpc");
    expect(Number(cov.from_block)).toBe(FIRST);
    expect(Number(cov.to_block)).toBe(DAY_LAST);
    expect(cov.error_message).toBe(
      `RESCAN of ${DAY} blocks ${FIRST}..${DAY_LAST}: rpc returned 2 log(s), 1 already stored, ` +
      `1 missing, 1 inserted, 1 transaction(s) inserted, 0 stored log(s) no url returned`);

    const [txCov] = rescanCoverage(TRANSACTIONS_TABLE);
    expect(rescanCoverage(TRANSACTIONS_TABLE), "and one for Transactions").toHaveLength(1);
    expect(txCov.capture_id).toBe(`${rescanCaptureId()}:tx`);
    expect(txCov.contract_address).toBeNull();
    expect(Number(txCov.rows_inserted)).toBe(1);
    expect(sim.rowsOf(TRANSACTIONS_TABLE).map((r) => r.tx_hash)).toContain(hash32(L2.tx));

    expect(rescanAlerts(), "one alert").toHaveLength(1);
    const alert = rescanAlerts()[0];
    expect(alert).toContain(`Re-scan found 1 missing log(s) on CELO for ${DAY}`);
    expect(alert).toContain(`${B}: 1`);
    expect(alert).toContain(RUN_ID);
    expect(alert).toContain("hypersync:celo.hypersync.xyz");
    expect(result.failed, "found-missing is not a failure").toBe(0);
    expect(captureExitCodeFor(result.summary), "exit 0").toBe(0);
  });

  it("1b. refuses to save a re-scanned log without a transaction row at the same block", async () => {
    arrange({ rpcTransactionBlock: L2.block + 1 });

    const result = await runPipeline(DAILY);

    expect(result.failed).toBe(1);
    const failed = result.summary.units.filter((u) => u.kind === "failed");
    expect(failed).toHaveLength(1);
    expect(failed[0].detail).toContain("MISSING_TRANSACTIONS");
    expect(sim.rowsOf(RAW_LOGS_TABLE).map((r) => r.tx_hash)).toEqual([hash32(L1.tx)]);
    expect(rescanCoverage(RAW_LOGS_TABLE).map((r) => r.status)).toEqual(["incomplete"]);
    expect(rescanCoverage(TRANSACTIONS_TABLE).map((r) => r.status)).toEqual(["incomplete"]);
    expect(rescanAlerts()).toHaveLength(0);
  });

  it("2. hydrates only the missing logs", async () => {
    const { recorder } = arrange();

    await runPipeline(DAILY);

    const receipts = recorder.of("eth_getTransactionReceipt");
    expect(receipts).toHaveLength(1);
    expect(receipts[0].params[0], "only L2's transaction").toBe(hash32(L2.tx));
    const byHash = recorder.of("eth_getTransactionByHash");
    expect(byHash.map((c) => c.params[0])).toEqual([hash32(L2.tx)]);
  });

  it("3. reads exactly the previous UTC day, in sub-ranges of the chain's log range", async () => {
    const { recorder } = arrange();

    await runPipeline(DAILY);

    const range = NETWORKS.CELO.readers.rpcLogRange;
    expect(range).toBe(5_000);
    const expected: [number, number][] = [];
    for (let lo = FIRST; lo <= DAY_LAST; lo += range) expected.push([lo, Math.min(lo + range - 1, DAY_LAST)]);
    expect(expected).toHaveLength(18);
    expect(expected[0][0], "the first block at or after 2026-06-09T00:00Z").toBe(FIRST);
    expect(expected[expected.length - 1][1], "the last block before 2026-06-10T00:00Z").toBe(DAY_LAST);

    const calls = getLogsCalls(recorder);
    for (const url of CELO_URLS) {
      expect(calls.filter((c) => c.url === url).map((c) => [c.from, c.to]), `every sub-range asked of ${url}`)
        .toEqual(expected);
    }
    expect(calls, "nothing outside the day").toHaveLength(expected.length * CELO_URLS.length);
  });

  it("4. caps the range at this run's own capture end", async () => {
    const readEnd = FIRST + 50_000;
    const { recorder } = arrange({ tip: readEnd + MARGIN });

    const result = await runPipeline(DAILY);

    expect(result.failed).toBe(0);
    const calls = getLogsCalls(recorder);
    expect(calls.length).toBeGreaterThan(0);
    expect(Math.max(...calls.map((c) => c.to)), "never above what the capture read").toBe(readEnd);
    expect(Math.min(...calls.map((c) => c.from))).toBe(FIRST);
    const [cov] = rescanCoverage(RAW_LOGS_TABLE);
    expect(Number(cov.to_block)).toBe(readEnd);
  });

  it("4b. a capture that ended inside the day says the rest of the day was not re-scanned", async () => {
    const readEnd = FIRST + 50_000;
    const warnings = vi.spyOn(log, "warn");
    arrange({ tip: readEnd + MARGIN });

    await runPipeline(DAILY);

    const said = `the capture reached only block ${readEnd}, so the rest of ${DAY} after it is not re-scanned in this run`;
    expect(warnings.mock.calls.map((c) => String(c[0])).join(" | "), "a warning names the unscanned tail").toContain(said);
    expect(rescanCoverage(RAW_LOGS_TABLE)[0].error_message, "and so does the ledger row").toContain(said);
  });

  it("4c. one url lagging behind the head does not shorten the day", async () => {
    // One url reports a head 40,000 blocks into the day and has no block above it. The other urls are
    // current. The day must still be read to its last block.
    const staleHead = FIRST + 40_000;
    const warnings = vi.spyOn(log, "warn");
    const { recorder } = arrange({ staleUrl: { url: CELO_URLS[0], head: staleHead } });

    const result = await runPipeline(DAILY);

    expect(result.failed).toBe(0);
    const calls = getLogsCalls(recorder);
    expect(Math.max(...calls.map((c) => c.to)), "the whole day").toBe(DAY_LAST);
    expect(Number(rescanCoverage(RAW_LOGS_TABLE)[0].to_block)).toBe(DAY_LAST);
    expect(rescanCoverage(RAW_LOGS_TABLE)[0].status).toBe("complete");
    expect(warnings.mock.calls.map((c) => String(c[0])).join(" | "), "the lagging url is named")
      .toContain(`${new URL(CELO_URLS[0]).host} reports head ${staleHead}`);
  });

  it("4f. an empty answer from a lagging url cannot cover a sub-range when current urls fail", async () => {
    const staleHead = FIRST + 40_000;
    const { recorder } = arrange({
      staleUrl: { url: CELO_URLS[0], head: staleHead },
      failingLogsUrls: CELO_URLS.slice(1),
    });

    const result = await runPipeline(DAILY);

    const failures = result.summary.units.filter((u) => u.kind === "failed" && u.detail.includes("RESCAN_FAILED"));
    expect(failures, "the re-scan fails when only the stale url returns a result").toHaveLength(1);
    expect(failures[0].detail).toContain("every endpoint failed or was below its reported head");
    expect(failures[0].detail).toContain(
      `${new URL(CELO_URLS[0]).host} (reported head ${staleHead}, below sub-range end`
    );
    expect(failures[0].detail).toContain("RPC_TIMEOUT");
    expect(captureExitCodeFor(result.summary)).toBe(1);
    expect(recorder.of("eth_getLogs").length).toBeGreaterThan(0);

    const [coverage] = rescanCoverage(RAW_LOGS_TABLE);
    expect(coverage.status).toBe("incomplete");
    expect(coverage.error_message).toContain("below its reported head");
  });

  it("4d. every url's head below this run's capture end fails the re-scan, never shortens it", async () => {
    const rpcHead = FIRST + 40_000;
    const { recorder } = arrange({ rpcHead });

    const result = await runPipeline(DAILY);

    const failed = result.summary.units.filter((u) => u.kind === "failed");
    expect(failed).toHaveLength(1);
    expect(failed[0].detail).toContain(`RESCAN_FAILED: ${DAY}`);
    expect(failed[0].detail).toContain(`the highest head the rpc urls report, ${rpcHead}, is below`);
    expect(captureExitCodeFor(result.summary)).toBe(1);
    expect(recorder.of("eth_getLogs"), "nothing read over a range the urls cannot serve").toHaveLength(0);
  });

  it("4e. the day is the one before the run started, even when the capture crosses midnight", async () => {
    // The run starts at 23:59 on 2026-06-10; the clock passes midnight while the capture reads. The
    // re-scan must look at 2026-06-09, the day before the run started.
    let clock = new Date("2026-06-10T23:59:00Z");
    setClock({ now: () => clock });
    const { recorder } = arrange({
      primaryResult: () => { clock = new Date("2026-06-11T00:01:00Z"); return {}; },
    });

    await runPipeline(DAILY);

    const calls = getLogsCalls(recorder);
    expect(Math.min(...calls.map((c) => c.from)), "starts at 2026-06-09T00:00Z").toBe(FIRST);
    expect(Math.max(...calls.map((c) => c.to)), "ends at the day's last block").toBe(DAY_LAST);
  });

  it("5. a re-scan that cannot read fails the run and keeps the primary save", async () => {
    arrange({ failing: ["eth_getLogs"] });

    const result = await runPipeline(DAILY);

    const failed = result.summary.units.filter((u) => u.kind === "failed");
    expect(failed, "one failed unit").toHaveLength(1);
    expect(failed[0].grain).toBe(RAW_LOGS_TABLE);
    expect(failed[0].detail).toContain(`RESCAN_FAILED: ${DAY} blocks ${FIRST}..${DAY_LAST}:`);
    expect(failed[0].detail, "the full error text").toContain("simulated eth_getLogs outage");
    expect(captureExitCodeFor(result.summary), "the run exits 1, not 0 and not 2").toBe(1);
    expect(sim.rowsOf(RAW_LOGS_TABLE).map((r) => r.tx_hash), "L1 from the primary save stands")
      .toEqual([hash32(L1.tx)]);
    const [cov] = rescanCoverage(RAW_LOGS_TABLE);
    expect(cov.status).toBe("incomplete");
    expect(cov.error_message).toContain("RESCAN_FAILED");
    expect(rescanCoverage(TRANSACTIONS_TABLE)[0].status).toBe("incomplete");
    expect(rescanAlerts(), "nothing was found, so no found-missing alert").toHaveLength(0);
  });

  it("5b. a re-scan whose hydration fails inserts nothing and fails the run", async () => {
    arrange({ failing: ["eth_getTransactionReceipt"] });

    const result = await runPipeline(DAILY);

    const failed = result.summary.units.filter((u) => u.kind === "failed");
    expect(failed).toHaveLength(1);
    expect(failed[0].detail).toContain("RESCAN_FAILED");
    expect(failed[0].detail).toContain(hash32(L2.tx));
    expect(captureExitCodeFor(result.summary)).toBe(1);
    expect(sim.rowsOf(RAW_LOGS_TABLE).map((r) => r.tx_hash), "L2 was not stored").toEqual([hash32(L1.tx)]);
    expect(rescanCoverage(RAW_LOGS_TABLE)[0].status).toBe("incomplete");
    expect(rescanAlerts()).toHaveLength(0);
  });

  it("5c. a block search that cannot run fails the run, with no range to record", async () => {
    arrange({ failing: ["eth_blockNumber"] });

    const result = await runPipeline(DAILY);

    const failed = result.summary.units.filter((u) => u.kind === "failed");
    expect(failed).toHaveLength(1);
    expect(failed[0].detail).toContain(`RESCAN_FAILED: ${DAY}`);
    expect(captureExitCodeFor(result.summary)).toBe(1);
    expect(sim.rowsOf(RAW_LOGS_TABLE).map((r) => r.tx_hash)).toEqual([hash32(L1.tx)]);
    expect(rescanCoverage(RAW_LOGS_TABLE), "the range was never known, so no coverage is claimed").toHaveLength(0);
  });

  it("5f. a log range below one block fails the re-scan instead of hanging the run", async () => {
    const before = NETWORKS.CELO.readers.rpcLogRange;
    NETWORKS.CELO.readers.rpcLogRange = 0;
    try {
      const { recorder } = arrange();

      const result = await runPipeline(DAILY);

      const failed = result.summary.units.filter((u) => u.kind === "failed");
      expect(failed).toHaveLength(1);
      expect(failed[0].detail).toContain("RESCAN_FAILED");
      expect(failed[0].detail).toContain("rpc log range is 0");
      expect(recorder.of("eth_getLogs")).toHaveLength(0);
    } finally {
      NETWORKS.CELO.readers.rpcLogRange = before;
    }
  });

  it("5d. logs inserted before a failed coverage write still get a coverage row", async () => {
    // The RawLogs row is written; the Transactions row fails. The Transactions grain must still get a
    // row (incomplete), and the RawLogs grain must not get a second, contradicting one.
    arrange();
    failOnce(isCoverageInsertFor(`${rescanCaptureId()}:tx`), "simulated ledger outage");

    const result = await runPipeline(DAILY);

    expect(sim.rowsOf(RAW_LOGS_TABLE).map((r) => r.tx_hash), "L2 was inserted").toContain(hash32(L2.tx));
    const failed = result.summary.units.filter((u) => u.kind === "failed");
    expect(failed).toHaveLength(1);
    expect(failed[0].detail).toContain("RESCAN_FAILED");
    expect(failed[0].detail).toContain("simulated ledger outage");
    expect(rescanCoverage(RAW_LOGS_TABLE).map((r) => r.status), "the RawLogs row stands alone").toEqual(["complete"]);
    expect(rescanCoverage(TRANSACTIONS_TABLE).map((r) => r.status), "the Transactions grain is recorded")
      .toEqual(["incomplete"]);
    expect(rescanAlerts(), "the finding is reported before coverage writes").toHaveLength(1);
  });

  it("5e. a failed first coverage write records both grains incomplete", async () => {
    arrange();
    failOnce(isCoverageInsertFor(rescanCaptureId()), "simulated ledger outage");

    const result = await runPipeline(DAILY);

    expect(sim.rowsOf(RAW_LOGS_TABLE).map((r) => r.tx_hash)).toContain(hash32(L2.tx));
    expect(captureExitCodeFor(result.summary)).toBe(1);
    const covIds = new Set(sim.rowsOf("IngestionCoverage").map((r) => r.capture_id));
    for (const row of sim.rowsOf(RAW_LOGS_TABLE)) {
      expect(covIds.has(row.capture_id), `a coverage row names ${row.capture_id}`).toBe(true);
    }
    expect(rescanCoverage(RAW_LOGS_TABLE).map((r) => r.status)).toEqual(["incomplete"]);
    expect(rescanCoverage(TRANSACTIONS_TABLE).map((r) => r.status)).toEqual(["incomplete"]);
  });

  it("6. the duplicate check covers the day the re-scan wrote", async () => {
    // The primary read returns nothing at all, so the ONLY rows written are the re-scan's. Without
    // the re-scan inside the chain's save there would be no saved day and no check.
    arrange({ primaryLogs: [], rpcLogs: [L2] });

    const result = await runPipeline(DAILY);

    expect(result.failed).toBe(0);
    expect(sim.rowsOf(RAW_LOGS_TABLE).map((r) => r.tx_hash)).toEqual([hash32(L2.tx)]);
    const [w] = windowsForDays([DAY], CONFIG.MERGE_PADDING_DAYS);
    const checks = sim.statements.filter((s) => s.kind === "duplicate_report");
    expect(checks.length, "a check on RawLogs and one on Transactions").toBe(2);
    for (const c of checks) {
      expect(c.sql).toContain(`TIMESTAMP('${w.fromTs}')`);
      expect(c.sql).toContain(`TIMESTAMP('${w.toTs}')`);
    }
    expect(w.fromTs <= `${DAY} 00:00:00` && w.toTs > `${DAY} 23:59:59`, "the window holds the whole day").toBe(true);
  });

  it("7. config names a re-scan source different from the primary reader", () => {
    const expected: Record<string, "rpc" | "hypersync" | null> = { CELO: "rpc", XDC: null, FUSE: null, ETHEREUM: null };
    expect(Object.keys(NETWORKS).sort()).toEqual(Object.keys(expected).sort());
    for (const [name, network] of Object.entries(NETWORKS)) {
      expect(network.readers.rescanSource, `${name} re-scan source`).toBe(expected[name]);
      const primary = readerFor(network).kind === "index" ? "hypersync" : "rpc";
      expect(network.readers.rescanSource, `${name} must not re-scan from its own primary reader`).not.toBe(primary);
    }
  });

  it("names why it skipped when the capture left an unfinished unit", async () => {
    const warnings = vi.spyOn(log, "warn");
    arrange({ primaryResult: (from, to) => ({ complete: false, skipped: [[from, to]], chunksOk: 0 }) });

    await runPipeline(DAILY);

    expect(warnings.mock.calls.map((c) => String(c[0])).join(" | "))
      .toMatch(/Re-scan of the previous day skipped on CELO: .*(failed|incomplete|refused)/);
  });

  it("3. a second attempt of the same run writes its re-scan rows under its own capture id", async () => {
    arrange();
    const targets = targetsFor(NETWORKS.CELO, { addresses: [A, B] });
    const runStart = new Date("2026-06-10T01:00:00Z");

    await rescanPreviousDay(NETWORKS.CELO, targets, DAY_LAST + 100, runStart, 1);
    await rescanPreviousDay(NETWORKS.CELO, targets, DAY_LAST + 100, runStart, 2);

    expect(rescanCoverage(RAW_LOGS_TABLE).map((r) => r.capture_id).sort())
      .toEqual([rescanCaptureId(FIRST, DAY_LAST, 1), rescanCaptureId(FIRST, DAY_LAST, 2)]);
    expect(rescanCoverage(TRANSACTIONS_TABLE).map((r) => r.capture_id).sort())
      .toEqual([`${rescanCaptureId(FIRST, DAY_LAST, 1)}:tx`, `${rescanCaptureId(FIRST, DAY_LAST, 2)}:tx`]);
  });

  it("3. a run's own attempt number reaches the re-scan's capture id", async () => {
    arrange();

    await runPipeline({ ...DAILY, attempt: 2 });

    const [cov] = rescanCoverage(RAW_LOGS_TABLE);
    expect(cov.capture_id).toBe(rescanCaptureId(FIRST, DAY_LAST, 2));
  });

  it("11. logs inserted before the Transactions save failed are still announced, beside the failed unit", async () => {
    // The RawLogs MERGE lands (L2 is stored), then the re-scan's Transactions MERGE fails. The logs
    // are in the table, so the alert for them goes out from the failure path as well.
    arrange();
    const real = sim.query.bind(sim);
    let transactionMerges = 0;
    sim.query = async (request: any) => {
      if (/MERGE\s+`[^`]*\.Transactions`/i.test(String(request.query)) && ++transactionMerges === 2) {
        throw new Error("simulated Transactions outage");
      }
      return real(request);
    };

    const result = await runPipeline(DAILY);

    expect(sim.rowsOf(RAW_LOGS_TABLE).map((r) => r.tx_hash), "L2 was inserted").toContain(hash32(L2.tx));
    const failed = result.summary.units.filter((u) => u.kind === "failed");
    expect(failed).toHaveLength(1);
    expect(failed[0].detail).toContain("RESCAN_FAILED");
    expect(failed[0].detail).toContain("simulated Transactions outage");
    expect(rescanAlerts(), "the inserted log is announced").toHaveLength(1);
    expect(rescanAlerts()[0]).toContain(`Re-scan found 1 missing log(s) on CELO for ${DAY}`);
    expect(rescanAlerts()[0]).toContain(`${B}: 1`);
  });

  it("11. a failed re-scan that inserted nothing announces nothing", async () => {
    arrange({ failing: ["eth_getTransactionReceipt"] });

    await runPipeline(DAILY);

    expect(rescanAlerts()).toHaveLength(0);
  });

  it("records the re-scan on the ledger even when nothing was missing", async () => {
    arrange({ rpcLogs: [L1] });

    await runPipeline(DAILY);

    const [cov] = rescanCoverage(RAW_LOGS_TABLE);
    expect(cov.status).toBe("complete");
    expect(Number(cov.rows_inserted)).toBe(0);
    expect(cov.error_message).toBe(
      `RESCAN of ${DAY} blocks ${FIRST}..${DAY_LAST}: rpc returned 1 log(s), 1 already stored, ` +
      `0 missing, 0 inserted, 0 transaction(s) inserted, 0 stored log(s) no url returned`);
    expect(rescanCoverage(TRANSACTIONS_TABLE)).toHaveLength(1);
  });

  it("counts stored logs that no url returned, for the record only", async () => {
    // RPC returns only L2; L1 is stored by the primary read and is not in the RPC answer.
    arrange({ rpcLogs: [L2] });

    const result = await runPipeline(DAILY);

    expect(result.failed).toBe(0);
    expect(rescanCoverage(RAW_LOGS_TABLE)[0].error_message).toContain("1 stored log(s) no url returned");
    expect(sim.rowsOf(RAW_LOGS_TABLE), "a stored log is never removed").toHaveLength(2);
  });
});

describe("CONTROLS: when the re-scan must not run", () => {
  it("8. no re-scan when the chain's capture did not complete", async () => {
    const { recorder } = arrange({ primaryResult: (from, to) => ({ complete: false, skipped: [[from, to]], chunksOk: 0 }) });

    const result = await runPipeline(DAILY);

    expect(result.summary.units.some((u) => u.kind === "incomplete" || u.kind === "failed")).toBe(true);
    expect(recorder.of("eth_getLogs"), "no eth_getLogs").toHaveLength(0);
    expect(rescanCoverage(RAW_LOGS_TABLE)).toHaveLength(0);
    expect(rescanAlerts()).toHaveLength(0);
  });

  it("9. no re-scan in backfill", async () => {
    const { recorder } = arrange();

    const result = await runPipeline({
      mode: "backfill", chains: ["CELO"], addresses: [A, B], fromBlock: FIRST + 90, toBlock: FIRST + 300,
    });

    expect(result.failed).toBe(0);
    expect(sim.rowsOf(RAW_LOGS_TABLE).map((r) => r.tx_hash), "only the primary read wrote").toEqual([hash32(L1.tx)]);
    expect(recorder.of("eth_getLogs"), "no eth_getLogs").toHaveLength(0);
    expect(rescanAlerts()).toHaveLength(0);
  });

  it("10. nothing missing adds no unit and no alert", async () => {
    arrange({ rpcLogs: [L1] });

    const result = await runPipeline(DAILY);

    expect(result.failed).toBe(0);
    expect(result.summary.units.filter((u) => u.detail.includes("RESCAN"))).toHaveLength(0);
    expect(captureExitCodeFor(result.summary)).toBe(0);
    expect(rescanAlerts()).toHaveLength(0);
    expect(sim.rowsOf(RAW_LOGS_TABLE)).toHaveLength(1);
  });

  it("10b. a log whose key is already stored under another block is not reported as inserted", async () => {
    // L2's key is stored at a block before the day (inside the save window), so the stored-keys read,
    // which is limited to the day's blocks, calls it missing, and the insert-only save skips it.
    const elsewhere = FIRST - 5_000;
    sim.rowsOf(RAW_LOGS_TABLE).push(rawLogRow({
      chainId: CELO_CHAIN_ID, blockNumber: elsewhere, blockTimestamp: new Date(tsOf(elsewhere) * 1000).toISOString(),
      txHash: hash32(L2.tx), logIndex: L2.logIndex, contractAddress: B,
    }));
    arrange();

    await runPipeline(DAILY);

    expect(sim.rowsOf(RAW_LOGS_TABLE).filter((r) => r.tx_hash === hash32(L2.tx)), "still one row").toHaveLength(1);
    expect(rescanAlerts(), "nothing was inserted, so nothing is announced as inserted").toHaveLength(0);
    const [cov] = rescanCoverage(RAW_LOGS_TABLE);
    expect(Number(cov.rows_inserted)).toBe(0);
    expect(cov.error_message).toContain("1 missing, 0 inserted");
  });

  it("10c. a stored log whose transaction is not stored gets its transaction, and no log alert", async () => {
    // An earlier save committed L2's log and failed before its transaction (RawLogs saves first). The
    // re-scan must see the transaction as missing, or the gap is never filled.
    sim.rowsOf(RAW_LOGS_TABLE).push(rawLogRow({
      chainId: CELO_CHAIN_ID, blockNumber: L2.block, blockTimestamp: new Date(tsOf(L2.block) * 1000).toISOString(),
      txHash: hash32(L2.tx), logIndex: L2.logIndex, contractAddress: B,
    }));
    arrange();

    const result = await runPipeline(DAILY);

    expect(result.failed).toBe(0);
    expect(sim.rowsOf(TRANSACTIONS_TABLE).map((r) => r.tx_hash), "the transaction is now stored").toContain(hash32(L2.tx));
    expect(sim.rowsOf(RAW_LOGS_TABLE).filter((r) => r.tx_hash === hash32(L2.tx)), "the log is not stored twice").toHaveLength(1);
    expect(rescanAlerts(), "no log was missing").toHaveLength(0);
    const [txCov] = rescanCoverage(TRANSACTIONS_TABLE);
    expect(Number(txCov.rows_inserted)).toBe(1);
    expect(rescanCoverage(RAW_LOGS_TABLE)[0].error_message).toContain("0 inserted, 1 transaction(s) inserted");
  });

  it("10d. the alert counts per contract only the logs the save inserted", async () => {
    // L3 on A is stored under another block, so the save skips it; L2 on B is new.
    const L3: FakeLog = { address: A, block: FIRST + 300, tx: "tx-3", logIndex: 0 };
    const elsewhere = FIRST - 5_000;
    sim.rowsOf(RAW_LOGS_TABLE).push(rawLogRow({
      chainId: CELO_CHAIN_ID, blockNumber: elsewhere, blockTimestamp: new Date(tsOf(elsewhere) * 1000).toISOString(),
      txHash: hash32(L3.tx), logIndex: L3.logIndex, contractAddress: A,
    }));
    arrange({ rpcLogs: [L1, L2, L3] });

    await runPipeline(DAILY);

    expect(rescanAlerts()).toHaveLength(1);
    const alert = rescanAlerts()[0];
    expect(alert).toContain("Re-scan found 1 missing log(s)");
    expect(alert).toContain(`${B}: 1`);
    expect(alert, "A's log was not inserted").not.toContain(`${A}:`);
  });

  it("10e. the re-scan's inserted logs count in the run's row total", async () => {
    arrange({ primaryLogs: [], rpcLogs: [L2] });

    const result = await runPipeline(DAILY);

    expect(result.totalRows, "the one log the re-scan saved").toBe(1);
  });

  it("10f. a BigQuery failure during the re-scan attributes the failed unit to bigquery", async () => {
    arrange({ primaryLogs: [], rpcLogs: [L2] });
    failOnce((sql) => sql.includes("SELECT tx_hash, log_index FROM"), "timeout reading stored keys");

    const result = await runPipeline(DAILY);

    const rescanUnit = result.summary.units.find((u) => u.step === "rescan");
    expect(rescanUnit).toBeDefined();
    expect(rescanUnit?.source).toBe("bigquery");
  });
});

describe("CONTROL: the stored-keys statement is read from the statement itself", () => {
  it("11. returns only keys of this chain, inside the block range and the window", async () => {
    const day = "2026-06-09T10:00:00.000Z";
    const inRange = rawLogRow({ chainId: CELO_CHAIN_ID, blockNumber: 100, blockTimestamp: day, txHash: hash32("in"), logIndex: 3 });
    const belowRange = rawLogRow({ chainId: CELO_CHAIN_ID, blockNumber: 49, blockTimestamp: day, txHash: hash32("below") });
    const aboveRange = rawLogRow({ chainId: CELO_CHAIN_ID, blockNumber: 201, blockTimestamp: day, txHash: hash32("above") });
    const outsideWindow = rawLogRow({
      chainId: CELO_CHAIN_ID, blockNumber: 100, blockTimestamp: "2026-07-20T10:00:00.000Z", txHash: hash32("late"),
    });
    const otherChain = rawLogRow({ chainId: 50, blockNumber: 100, blockTimestamp: day, txHash: hash32("xdc") });
    const edgeLow = rawLogRow({ chainId: CELO_CHAIN_ID, blockNumber: 50, blockTimestamp: day, txHash: hash32("edge-low") });
    const edgeHigh = rawLogRow({ chainId: CELO_CHAIN_ID, blockNumber: 200, blockTimestamp: day, txHash: hash32("edge-high") });
    sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, [inRange, belowRange, aboveRange, outsideWindow, otherChain, edgeLow, edgeHigh]);
    const [window] = windowsForDays([DAY], 1);

    const keys = await storedLogKeys(CELO_CHAIN_ID, 50, 200, window);

    expect([...keys].sort()).toEqual([
      `${hash32("edge-high")}|0`, `${hash32("edge-low")}|0`, `${hash32("in")}|3`,
    ].sort());
    const statements = sim.statements.filter((s) => s.kind === "select_stored_keys");
    expect(statements, "one statement").toHaveLength(1);
    expect(statements[0].sql).toContain("BETWEEN @from AND @to");
  });
});
