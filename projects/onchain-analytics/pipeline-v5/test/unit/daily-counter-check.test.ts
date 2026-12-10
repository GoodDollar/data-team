/**
 * A daily run ends by comparing the two most recent settled protocol days with the Celo UBI
 * contract's own counters.
 *
 * WHY. Every other check in a daily run compares the warehouse with data this pipeline read itself.
 * The UBIScheme keeps its own per-day claimer count and claim amount in public state, which is the
 * only record that does not pass through our readers. So the run asks it, for the two newest
 * protocol days that have settled, and a day that disagrees fails the run and sends its own alert.
 *
 * WHAT THE TESTS FIX IN PLACE. Which two days (the contract's noon-to-noon days that ended at least
 * COUNTER_CHECK_SETTLE_HOURS before the run), what a mismatch and an unreadable contract do to the
 * run, that the warehouse side reads a literal window and never the all-history view, and when the
 * check must not run: a chain whose capture did not complete or whose re-scan failed, a backfill,
 * and a daily run with an explicit block range.
 *
 * The fake chain is the one the re-scan tests use, plus the contract's four getters. Every state
 * url answers identically, which is what the consensus read requires. The warehouse is the shared
 * simulator, which models the per-day totals statement and refuses a read of RawLogs with no
 * literal window.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { keccak256, toHex } from "viem";
import { runPipeline } from "../../src/pipeline.js";
import { ensureInfraTables } from "../../src/bq.js";
import { log, RUN_ID } from "../../src/log.js";
import { captureExitCodeFor, RunSummary, unit } from "../../src/outcome.js";
import type { DayVerdict, OracleCheck, VerificationReport } from "../../src/reconcile.js";
import { runVerify, topic0Of } from "../../src/reconcile.js";
import { dayOf, dayWindow } from "../../src/oracle.js";
import { CONFIG, NETWORKS, ORACLES, RAW_LOGS_TABLE, TRANSACTIONS_TABLE } from "../../src/config.js";
import {
  setBigQueryClient, setReaderOverride, setRpcTransport, setWorkerRunner, setClock, setNotifier,
  resetAdapters,
} from "../../src/adapters.js";
import { BigQuerySimulator } from "../helpers/bq-simulator.js";
import { makeWireRecorder } from "../helpers/wire-recorder.js";
import { rawLogRow, RAW_LOGS_COLUMNS, TRANSACTIONS_COLUMNS, hash32 } from "../helpers/fixtures.js";
import type { ChunkResult, FetchResult } from "../../src/types.js";

const CELO_CHAIN_ID = 42220;
const UBI = "0x43d72ff17701b2da814620735c39c620ce0ea4a1";
const PERIOD_START = 1_677_672_000; // 2023-03-01T12:00:00Z, noon UTC
/** StaticOracle, the lower address, so the chain's first sink. */
const A = "0x00851a91a3c4e9a4c1b48df827bacc1f884bde28";
/** Controller. */
const B = "0x0be7c592374ee0bd0ccbfc76be758a138bcaec6e";

/** 2026-06-09T00:00:00Z, the start of the previous UTC day for a run at 2026-06-10T01:00:00Z. */
const DAY_START = 1_780_963_200;
const FIRST = 40_012_345;
const DAY_LAST = FIRST + 86_399;
const tsOf = (n: number): number => DAY_START + (n - FIRST);
const hex = (n: number): string => "0x" + n.toString(16);
const MARGIN = NETWORKS.CELO.finality.blocks;
const HEAD = DAY_LAST + MARGIN + 500;
const FRONTIER = FIRST - 1_000;

const RUN_AT = "2026-06-10T01:00:00Z";
/** The daily run reads the UBIScheme too: the check runs only when the run read the contract it compares. */
const DAILY = { mode: "daily" as const, chains: ["CELO"], addresses: [A, B, UBI] };
/** A daily run limited to two other contracts, which never reads the UBIScheme. */
const DAILY_WITHOUT_UBI = { mode: "daily" as const, chains: ["CELO"], addresses: [A, B] };

const sel = (sig: string) => keccak256(toHex(sig)).slice(0, 10);
const SEL = {
  periodStart: sel("periodStart()"),
  currentDay: sel("currentDay()"),
  getClaimerCount: sel("getClaimerCount(uint256)"),
  getClaimAmount: sel("getClaimAmount(uint256)"),
};
const word = (n: bigint | number) => BigInt(n).toString(16).padStart(64, "0");
const TOPIC0 = topic0Of("UBIClaimed(address,uint256)");

/** The protocol day a Unix time falls in. */
const protocolDay = (iso: string) => dayOf(Date.parse(iso) / 1000, PERIOD_START);
const isoOf = (unixSeconds: number) => new Date(unixSeconds * 1000).toISOString();

interface LedgerEntry { claimers: number; amountRaw: bigint }

let sim: BigQuerySimulator;
let alerts: string[];
let confirmBefore: boolean;
let pauseBefore: number;

async function startAt(iso: string): Promise<void> {
  setClock({ now: () => new Date(iso) });
}

beforeEach(async () => {
  sim = new BigQuerySimulator();
  sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, []);
  sim.defineTable(TRANSACTIONS_TABLE, TRANSACTIONS_COLUMNS, []);
  setBigQueryClient(sim);
  alerts = [];
  setNotifier({ post: async (payload: Record<string, any>) => { alerts.push(JSON.stringify(payload)); } });
  await startAt(RUN_AT);
  confirmBefore = CONFIG.CONFIRM_EMPTY_CHUNKS;
  pauseBefore = CONFIG.RPC_PAUSE_MS;
  CONFIG.CONFIRM_EMPTY_CHUNKS = false;
  CONFIG.RPC_PAUSE_MS = 0;
  await ensureInfraTables();
  for (const address of [A, B, UBI]) {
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
  vi.restoreAllMocks();
  resetAdapters();
});

// --------------------------------------------------------------------------------- fixtures

/** One UBIClaimed row of the warehouse: the amount is word 0 of log_data. */
function ubiRow(day: number, n: number, amountRaw: bigint): Record<string, any> {
  const at = dayWindow(day, PERIOD_START)[0] + 600 + n;
  return {
    ...rawLogRow({
      chainId: CELO_CHAIN_ID, contractAddress: UBI, blockTimestamp: isoOf(at),
      txHash: hash32(`ubi-${day}-${n}`), logIndex: 0,
    }),
    topic0: TOPIC0,
    log_data: "0x" + word(amountRaw),
  };
}

/** A protocol day on which the contract and the warehouse agree: one claim per listed amount. */
function agreeingDay(day: number, amounts: bigint[], ledger: Map<number, LedgerEntry>): void {
  ledger.set(day, { claimers: amounts.length, amountRaw: amounts.reduce((a, b) => a + b, 0n) });
  amounts.forEach((a, n) => sim.rowsOf(RAW_LOGS_TABLE).push(ubiRow(day, n, a)));
}

interface Scenario {
  ledger?: Map<number, LedgerEntry>;
  /** Methods that fail on every url, by method name. */
  failing?: string[];
  /** One counter day fails during the first synthetic attempt. */
  failCounterDay?: number;
  /** Overrides for what the primary source reports about its own read. */
  primaryResult?: (from: number, to: number) => Partial<FetchResult>;
  /** What the contract answers for currentDay(), when a lagging state endpoint is simulated. */
  currentDay?: number;
  /** Makes only the currentDay() getter fail; periodStart() and daily counters remain readable. */
  failingCurrentDay?: boolean;
  /** What the contract answers for periodStart(), to simulate a config-origin mismatch. */
  periodStart?: number;
}

/** The fake chain over the wire, the primary reader and the tip. */
function arrange(s: Scenario = {}) {
  const ledger = s.ledger ?? new Map<number, LedgerEntry>();
  const failing = new Set(s.failing ?? []);
  let counterAttempt = 1;
  const guard = (method: string): void => {
    if (failing.has(method)) throw new Error(`simulated ${method} outage`);
  };
  const currentDay = s.currentDay ?? dayOf(Date.parse(RUN_AT) / 1000, PERIOD_START);

  setWorkerRunner(async (req: any) => {
    if (req.op === "height") return { ok: true, height: HEAD, ms: 1 };
    throw new Error(`unexpected worker op ${req.op}`);
  });

  const recorder = makeWireRecorder({
    answers: {
      eth_blockNumber: () => { guard("eth_blockNumber"); return hex(HEAD); },
      eth_getBlockByNumber: (params: unknown[]) => {
        guard("eth_getBlockByNumber");
        if (params[0] === "finalized") return { number: hex(HEAD - 100), hash: hash32("finalized") };
        const n = Number(params[0]);
        return { number: hex(n), hash: hash32(`b${n}`), timestamp: hex(tsOf(n)) };
      },
      eth_getLogs: () => { guard("eth_getLogs"); return []; },
      eth_call: (params: unknown[]) => {
        guard("eth_call");
        const data = String((params[0] as { data: string }).data);
        if (data.startsWith(SEL.periodStart)) return "0x" + word(s.periodStart ?? PERIOD_START);
        if (data.startsWith(SEL.currentDay)) {
          if (s.failingCurrentDay) throw new Error("simulated currentDay() outage");
          return "0x" + word(currentDay);
        }
        const day = Number(BigInt("0x" + data.slice(10)));
        if (data.startsWith(SEL.getClaimerCount) && counterAttempt === 1 && day === s.failCounterDay) {
          throw new Error("RPC_TIMEOUT: simulated counter read timeout");
        }
        const entry = ledger.get(day) ?? { claimers: 0, amountRaw: 0n };
        if (data.startsWith(SEL.getClaimerCount)) return "0x" + word(entry.claimers);
        if (data.startsWith(SEL.getClaimAmount)) return "0x" + word(entry.amountRaw);
        throw new Error(`unexpected eth_call data ${data}`);
      },
    },
  });
  setRpcTransport(recorder.transport);

  setReaderOverride(async (_n, _addresses, from, to, onChunk) => {
    const at = FIRST + 100;
    if (from <= at && at <= to) {
      const chunk: ChunkResult = {
        fromBlock: from, toBlock: to, ok: true,
        logs: [{
          blockNumber: at, blockHash: hash32(`b${at}`), transactionHash: hash32("tx-1"),
          transactionIndex: 0, logIndex: 0, address: A, data: "0x", topics: [hash32("t0")], removed: false,
        }],
        transactions: [{
          hash: hash32("tx-1"), blockNumber: at, blockHash: hash32(`b${at}`), transactionIndex: 0,
          from: "0x0000000000000000000000000000000000000001", to: A, value: "0", nonce: "0",
          gas: "21000", gasUsed: "21000", effectiveGasPrice: "1", input: "0x", kind: 2, status: 1,
          contractAddress: null,
        }],
        blocks: [{ number: at, hash: hash32(`b${at}`), timestamp: tsOf(at) }],
        nextBlock: to + 1, archiveHeight: to + 100, rollbackGuard: null,
        sourceKind: "index", sourceId: "hypersync:celo.hypersync.xyz", attempts: [], ms: 1,
      };
      await onChunk(chunk);
    }
    return {
      fromBlock: from, toBlock: to, chunksPlanned: 1, chunksOk: 1,
      skipped: [], errors: [], emptyChunks: [], logsSeen: 1, complete: true,
      sourceKind: "index", sourceId: "hypersync:celo.hypersync.xyz", enumeratingSources: 1,
      headAtCapture: HEAD, rollbackGuards: [],
      ...(s.primaryResult ? s.primaryResult(from, to) : {}),
    } as FetchResult;
  });

  return { recorder, ledger, currentDay, setCounterAttempt: (attempt: number) => { counterAttempt = attempt; } };
}

type Recorder = ReturnType<typeof arrange>["recorder"];

/** The protocol days getClaimerCount was asked about, over every url. */
const claimerDaysAsked = (recorder: Recorder): number[] =>
  [...new Set(recorder.of("eth_call")
    .map((c) => String((c.params[0] as { data: string }).data))
    .filter((d) => d.startsWith(SEL.getClaimerCount))
    .map((d) => Number(BigInt("0x" + d.slice(10)))))].sort((a, b) => a - b);

const counterAlerts = () => alerts.filter((a) => a.includes("Contract counter check failed"));
const counterUnits = (summary: RunSummary) => summary.units.filter((u) => u.detail.startsWith("COUNTER_CHECK"));

// --------------------------------------------------------------------------------- the check

describe("a daily run ends with the contract counter check", () => {
  it("1. checks the two most recent settled protocol days", async () => {
    const D = protocolDay(RUN_AT);
    const { recorder, ledger } = arrange();
    agreeingDay(D - 2, [100n, 200n], ledger);
    agreeingDay(D - 1, [50n], ledger);

    const result = await runPipeline(DAILY);

    expect(claimerDaysAsked(recorder), "exactly the two days before the one still open").toEqual([D - 2, D - 1]);
    const rows = sim.rowsOf("OracleReconciliation");
    expect(rows.map((r) => Number(r.protocol_day))).toEqual([D - 2, D - 1]);
    expect(rows.every((r) => r.verdict === "exact")).toBe(true);
    expect(rows.every((r) => Number(r.chain_id) === CELO_CHAIN_ID && r.contract_address === UBI)).toBe(true);
    expect(counterUnits(result.summary), "a clean check adds no unit").toHaveLength(0);
    expect(result.failed).toBe(0);
    expect(captureExitCodeFor(result.summary), "exit 0").toBe(0);
    expect(counterAlerts()).toHaveLength(0);
  });

  it("2. a mismatch fails the run and sends its own alert", async () => {
    const D = protocolDay(RUN_AT);
    const { ledger } = arrange();
    agreeingDay(D - 2, [100n, 200n], ledger);
    // The contract counts 2 claimers on D - 1, the warehouse holds 1.
    ledger.set(D - 1, { claimers: 2, amountRaw: 150n });
    sim.rowsOf(RAW_LOGS_TABLE).push(ubiRow(D - 1, 0, 50n));

    const result = await runPipeline(DAILY);

    const units = counterUnits(result.summary);
    expect(units, "one failed unit").toHaveLength(1);
    expect(units[0].kind).toBe("failed");
    expect(units[0].grain).toBe(RAW_LOGS_TABLE);
    expect(units[0].detail.startsWith("COUNTER_CHECK_MISMATCH:")).toBe(true);
    expect(units[0].detail).toContain(`day ${D - 1}`);
    expect(units[0].detail, "the good day is not listed").not.toContain(`day ${D - 2}`);
    expect(captureExitCodeFor(result.summary), "exit 1").toBe(1);

    expect(counterAlerts(), "one alert").toHaveLength(1);
    const alert = counterAlerts()[0];
    expect(alert).toContain("Contract counter check failed on CELO");
    expect(alert).toContain(`Contract ${UBI}`);
    expect(alert).toContain(`day ${D - 1}: contract 2, warehouse 1 distinct (1 stored), amount gap 100`);
    expect(alert).not.toContain(`day ${D - 2}:`);
    expect(alert).toContain(`Run ${RUN_ID}`);
    expect(sim.rowsOf("OracleReconciliation").map((r) => r.verdict)).toEqual(["exact", "missing"]);
  });

  it("3. an unreadable contract fails the run as COUNTER_CHECK_UNREADABLE", async () => {
    arrange({ failing: ["eth_call"] });

    const result = await runPipeline(DAILY);

    const units = counterUnits(result.summary);
    expect(units, "one failed unit").toHaveLength(1);
    expect(units[0].kind).toBe("failed");
    expect(units[0].detail.startsWith("COUNTER_CHECK_UNREADABLE:")).toBe(true);
    expect(captureExitCodeFor(result.summary), "exit 1").toBe(1);
    expect(counterAlerts(), "the run's own failure alert carries it").toHaveLength(0);
  });

  it("3b. a failed currentDay() getter is unreadable before daily counters are read", async () => {
    const { recorder } = arrange({ failingCurrentDay: true });

    const result = await runPipeline(DAILY);

    const units = counterUnits(result.summary);
    expect(units, "one failed unit").toHaveLength(1);
    expect(units[0].detail.startsWith("COUNTER_CHECK_UNREADABLE:")).toBe(true);
    expect(units[0].detail).toContain("currentDay()");
    expect(claimerDaysAsked(recorder), "no day counter is read without a current day").toEqual([]);
    expect(captureExitCodeFor(result.summary), "exit 1").toBe(1);
  });

  it("4. the warehouse side reads a literal window, not the all-history view", async () => {
    const D = protocolDay(RUN_AT);
    const { ledger } = arrange();
    agreeingDay(D - 2, [100n], ledger);
    agreeingDay(D - 1, [100n], ledger);

    await runPipeline(DAILY);

    const totals = sim.statements.filter((s) => s.kind === "protocol_day_totals");
    expect(totals, "one statement for the two days").toHaveLength(1);
    const sql = totals[0].sql;
    expect(sql, "the table itself, with a window").toMatch(/RawLogs`\s+T\s+WHERE/);
    expect(sql).toMatch(/T\.block_timestamp >= TIMESTAMP\('[^']+'\)\s+AND\s+T\.block_timestamp < TIMESTAMP\('[^']+'\)/);
    expect(sql).not.toContain("RawLogsAllHistory");
    // The window is exactly the two protocol days: noon UTC on 7 June to noon UTC on 9 June.
    expect(sql).toContain("TIMESTAMP('2026-06-07 12:00:00')");
    expect(sql).toContain("TIMESTAMP('2026-06-09 12:00:00')");
  });

  it("5. a protocol day that ended less than 3 hours before the run is not checked", async () => {
    expect(CONFIG.COUNTER_CHECK_SETTLE_HOURS, "the default must exceed the ~97 minute read lag").toBe(3);
    const at = "2026-06-10T13:00:00Z";
    await startAt(at);
    const D = protocolDay(at);
    const { recorder, ledger } = arrange();
    // Day D - 1 ended at 12:00, one hour before the run, so it is still open to the check's margin.
    agreeingDay(D - 3, [100n], ledger);
    agreeingDay(D - 2, [100n], ledger);

    const result = await runPipeline(DAILY);

    const asked = claimerDaysAsked(recorder);
    expect(asked).toEqual([D - 3, D - 2]);
    const cutoff = Date.parse(at) / 1000 - 3 * 3_600;
    for (const d of asked) {
      expect(dayWindow(d, PERIOD_START)[1], `day ${d} ends before 10:00 UTC`).toBeLessThanOrEqual(cutoff);
    }
    expect(dayWindow(D - 1, PERIOD_START)[1], "the skipped day ended inside the margin").toBeGreaterThan(cutoff);
    expect(captureExitCodeFor(result.summary)).toBe(0);
  });

  it("5b. the margin is counted from the run's start, not from when the check runs", async () => {
    // Started at 14:30 UTC, the day that ended at 12:00 UTC is 2.5 hours old and is not checked. The
    // clock then moves on 4 hours once the re-scan has read, as it would in a run that took hours;
    // the check must still use the start, or it would take in a day the read had not settled.
    const startedAt = "2026-06-10T14:30:00Z";
    await startAt(startedAt);
    const D = protocolDay(startedAt);
    const { recorder, ledger } = arrange();
    agreeingDay(D - 3, [100n], ledger);
    agreeingDay(D - 2, [100n], ledger);
    setClock({
      now: () => new Date(Date.parse(startedAt) + (recorder.of("eth_getLogs").length > 0 ? 4 * 3_600_000 : 0)),
    });

    await runPipeline(DAILY);

    expect(recorder.of("eth_getLogs").length, "the clock did move on").toBeGreaterThan(0);
    expect(claimerDaysAsked(recorder), "the days settled at the START of the run").toEqual([D - 3, D - 2]);
  });

  it("4b. a claim in the last second of a protocol day counts in that day", async () => {
    const D = protocolDay(RUN_AT);
    const { ledger } = arrange();
    agreeingDay(D - 2, [100n], ledger);
    ledger.set(D - 1, { claimers: 1, amountRaw: 70n });
    sim.rowsOf(RAW_LOGS_TABLE).push({
      ...ubiRow(D - 1, 0, 70n), block_timestamp: isoOf(dayWindow(D - 1, PERIOD_START)[1] - 1),
    });

    const result = await runPipeline(DAILY);

    expect(counterUnits(result.summary)).toHaveLength(0);
    expect(sim.rowsOf("OracleReconciliation").map((r) => r.verdict)).toEqual(["exact", "exact"]);
  });

  it("4c. a mismatch still fails the run and alerts when the reconciliation ledger cannot be written", async () => {
    const D = protocolDay(RUN_AT);
    const { ledger } = arrange();
    agreeingDay(D - 2, [100n], ledger);
    ledger.set(D - 1, { claimers: 2, amountRaw: 150n });
    sim.rowsOf(RAW_LOGS_TABLE).push(ubiRow(D - 1, 0, 50n));
    const realDataset = sim.dataset.bind(sim);
    (sim as any).dataset = (id: string, o?: any) => {
      const d: any = realDataset(id, o);
      const realTable = d.table.bind(d);
      d.table = (t: string) => {
        const tb = realTable(t);
        if (t === "OracleReconciliation") tb.load = async () => { throw new Error("simulated ledger load outage"); };
        return tb;
      };
      return d;
    };

    const result = await runPipeline(DAILY);

    const units = counterUnits(result.summary);
    expect(units).toHaveLength(1);
    expect(units[0].detail.startsWith("COUNTER_CHECK_MISMATCH:"), units[0].detail).toBe(true);
    expect(counterAlerts()).toHaveLength(1);
    expect(captureExitCodeFor(result.summary)).toBe(1);
  });

  it("5c. a day the run's own read of the contract did not reach is not checked", async () => {
    // The run starts at 15:30 UTC, so the time margin alone would allow the day that ended at noon.
    // But this run's read of the UBIScheme ended at the fixture's finalized block, about 01:43 UTC
    // the same day (a finalized block hours behind, which the finality guard accepts up to 12 hours),
    // so that day's claims after 01:43 were not read and must not be judged.
    const at = "2026-06-10T15:30:00Z";
    await startAt(at);
    const D = protocolDay(at);
    const { recorder, ledger } = arrange();
    agreeingDay(D - 3, [100n], ledger);
    agreeingDay(D - 2, [100n], ledger);

    const result = await runPipeline(DAILY);

    const readEnd = tsOf(HEAD - 100);
    expect(dayWindow(D - 1, PERIOD_START)[1], "day D - 1 ended after the read end").toBeGreaterThan(readEnd);
    expect(claimerDaysAsked(recorder), "only days that ended before this run's read end").toEqual([D - 3, D - 2]);
    expect(counterUnits(result.summary)).toHaveLength(0);
  });

  it("5d. a requested day the contract read did not compare fails the run as unreadable", async () => {
    // A lagging state endpoint pins the contract while day D - 1 is still its current day, so the
    // comparison drops D - 1. The older day matching must not let the run pass unchecked.
    const D = protocolDay(RUN_AT);
    const { ledger } = arrange({ currentDay: D - 1 });
    agreeingDay(D - 2, [100n], ledger);

    const result = await runPipeline(DAILY);

    const units = counterUnits(result.summary);
    expect(units).toHaveLength(1);
    expect(units[0].detail.startsWith("COUNTER_CHECK_UNREADABLE:"), units[0].detail).toBe(true);
    expect(units[0].detail).toContain(`day ${D - 1}`);
    expect(captureExitCodeFor(result.summary)).toBe(1);
  });

  it("5e. a retry checks earlier selected days after the read end crosses protocol noon", async () => {
    const D = protocolDay(RUN_AT);
    const { recorder, ledger, setCounterAttempt } = arrange({ failCounterDay: D - 3 });
    for (const day of [D - 3, D - 2, D - 1]) agreeingDay(day, [100n], ledger);
    const pending = new Map<string, number[]>();
    const summaryAt = (toBlock: number) => {
      const summary = new RunSummary();
      summary.add(unit("completed", RAW_LOGS_TABLE, "done", {
        chainId: CELO_CHAIN_ID, address: UBI, fromBlock: FIRST, toBlock,
      }));
      return summary;
    };
    const { checkCountersAfterDaily } = await import("../../src/counter-check.js");
    const runStartedAt = new Date(RUN_AT);

    const first = await checkCountersAfterDaily(
      [NETWORKS.CELO], summaryAt(FIRST + 43_199), runStartedAt, pending,
    );
    expect(first).toHaveLength(1);
    expect(first[0].detail.startsWith("COUNTER_CHECK_UNREADABLE:"), first[0].detail).toBe(true);
    expect(claimerDaysAsked(recorder)).toEqual([D - 3, D - 2]);
    expect(pending.get(`${CELO_CHAIN_ID}:${UBI}`)).toEqual([D - 3, D - 2]);

    const callsBeforeRetry = recorder.of("eth_call").length;
    setCounterAttempt(2);
    const second = await checkCountersAfterDaily(
      [NETWORKS.CELO], summaryAt(FIRST + 43_201), runStartedAt, pending,
    );
    const retryDays = [...new Set(recorder.of("eth_call").slice(callsBeforeRetry)
      .map((c) => String((c.params[0] as { data: string }).data))
      .filter((data) => data.startsWith(SEL.getClaimerCount))
      .map((data) => Number(BigInt("0x" + data.slice(10)))))].sort((a, b) => a - b);

    expect(second).toEqual([]);
    expect(retryDays, "the later read end must not drop the day that failed").toEqual([D - 3, D - 2, D - 1]);
    expect(pending.has(`${CELO_CHAIN_ID}:${UBI}`), "cleanly compared days are no longer pending").toBe(false);
  });

  it("5f. a daily counter check refuses mismatched configured and contract period origins", async () => {
    const { recorder } = arrange({ periodStart: PERIOD_START + 86_400 });

    const result = await runPipeline(DAILY);

    const units = counterUnits(result.summary);
    expect(units).toHaveLength(1);
    expect(units[0].detail.startsWith("COUNTER_CHECK_UNREADABLE:"), units[0].detail).toBe(true);
    expect(units[0].detail).toContain(`periodStart() on ${UBI}`);
    expect(claimerDaysAsked(recorder), "do not compare day numbers against the wrong origin").toEqual([]);
    expect(captureExitCodeFor(result.summary)).toBe(1);
  });

  it("6a. the verify command with named days does not scan for the newest timestamp", async () => {
    const D = protocolDay(RUN_AT);
    const { ledger } = arrange();
    agreeingDay(D - 2, [100n], ledger);

    const report = await runVerify({ mode: "verify", chains: ["CELO"], days: [D - 2] });

    expect(report.outcome).toBe("clean");
    expect(sim.statements.filter((s) => s.kind === "select_max_ts"), "an all-history scan for a log line").toHaveLength(0);
  });
});

// --------------------------------------------------------------------------------- the table tests

const emptyReport = (over: Partial<VerificationReport> = {}): VerificationReport => ({
  outcome: "nothing_to_check", chainsSelected: ["CELO"], chainsWithNoOracle: [], oraclesSelected: 1, checks: [],
  comparedUnits: 0, matchedUnits: 0, discrepantUnits: 0, unreadableUnits: 0, oraclesWithNothingToCompare: 0,
  summary: "", ...over,
});

const verdict = (
  day: number, v: DayVerdict["verdict"], oracleCount: number, distinct: number, stored: number, gap: bigint,
): DayVerdict => ({
  day, verdict: v, oracleCount, oracleAmountRaw: 0n, storedRows: stored, distinctRows: distinct,
  warehouseAmountRaw: 0n, unreadableRows: 0, countGap: oracleCount - distinct, amountGapRaw: gap,
});

const checkOf = (over: Partial<OracleCheck> = {}): OracleCheck => ({
  chainId: CELO_CHAIN_ID, network: "CELO", contractAddress: UBI, kind: "ubi_daily",
  comparedUnits: 2, matchedUnits: 1, discrepantUnits: 1, unreadableUnits: 0, outcome: "discrepant",
  detail: "", days: [verdict(10, "exact", 1, 1, 1, 0n), verdict(11, "missing", 2, 1, 1, 100n)], ...over,
});

describe("counterCheckUnits maps a verification report to the run's units", () => {
  it("6. clean, mismatch, unreadable, and nothing to check with and without an oracle", async () => {
    const { counterCheckUnits } = await import("../../src/counter-check.js");

    expect(counterCheckUnits(emptyReport({
      outcome: "clean", comparedUnits: 2, matchedUnits: 2, summary: "2/2 compared units matched against the contract",
      checks: [checkOf({ discrepantUnits: 0, matchedUnits: 2, outcome: "exact" })],
    })), "clean: no unit").toEqual([]);

    const mismatch = counterCheckUnits(emptyReport({
      outcome: "finding", comparedUnits: 2, matchedUnits: 1, discrepantUnits: 1,
      summary: "1/2 compared units matched, 1 disagreed", checks: [checkOf()],
    }));
    expect(mismatch).toHaveLength(1);
    expect(mismatch[0].kind).toBe("failed");
    expect(mismatch[0].grain).toBe(RAW_LOGS_TABLE);
    expect(mismatch[0].chainId).toBe(CELO_CHAIN_ID);
    expect(mismatch[0].detail).toBe(
      "COUNTER_CHECK_MISMATCH: 1/2 compared units matched, 1 disagreed; " +
      "days: day 11 missing: contract 2, warehouse 1 distinct (1 stored), amount gap 100");

    const unreadable = counterCheckUnits(emptyReport({
      outcome: "finding", comparedUnits: 2, matchedUnits: 1, unreadableUnits: 1,
      summary: "1/2 compared units matched, 0 disagreed, 1 could not be read, 0 oracle(s) compared nothing",
      checks: [checkOf({ discrepantUnits: 0, unreadableUnits: 1, outcome: "unreadable" })],
    }));
    expect(unreadable).toHaveLength(1);
    expect(unreadable[0].kind).toBe("failed");
    expect(unreadable[0].detail.startsWith("COUNTER_CHECK_UNREADABLE: 1/2 compared units matched")).toBe(true);

    expect(counterCheckUnits(emptyReport({
      oraclesSelected: 0, summary: "no oracle exists on [FUSE], so nothing was compared",
    })), "no oracle on the chain: no unit").toEqual([]);

    const selected = counterCheckUnits(emptyReport({
      summary: "1 oracle(s) selected but nothing was compared", oraclesWithNothingToCompare: 1,
    }));
    expect(selected).toHaveLength(1);
    expect(selected[0].kind).toBe("failed");
    expect(selected[0].detail).toBe("COUNTER_CHECK_FAILED: oracle selected but nothing compared");

    // The contract could not be read at all (pin, periodStart): nothing compared, one unreadable.
    const setup = counterCheckUnits(emptyReport({
      unreadableUnits: 1, summary: "1 oracle(s) selected but nothing was compared",
      checks: [checkOf({ comparedUnits: 0, matchedUnits: 0, discrepantUnits: 0, unreadableUnits: 1, outcome: "unreadable", days: undefined })],
    }));
    expect(setup).toHaveLength(1);
    expect(setup[0].detail.startsWith("COUNTER_CHECK_UNREADABLE:")).toBe(true);
  });
});

describe("counterCheckDays", () => {
  it("returns the two protocol days that ended at least the settle margin before the run", async () => {
    const { counterCheckDays } = await import("../../src/counter-check.js");
    const oracle = ORACLES.find((o) => o.address === UBI)!;

    const at = new Date("2026-06-10T01:00:00Z");
    const D = protocolDay(at.toISOString());
    expect(counterCheckDays(oracle, at)).toEqual([D - 2, D - 1]);

    // One second before the margin has passed on D - 1, which ended at 12:00 UTC: 14:59:59.
    expect(counterCheckDays(oracle, new Date("2026-06-09T14:59:59Z"))).toEqual([protocolDay("2026-06-09T14:59:59Z") - 3, protocolDay("2026-06-09T14:59:59Z") - 2]);
    // And at exactly 15:00:00 the day that ended at 12:00 is in.
    expect(counterCheckDays(oracle, new Date("2026-06-09T15:00:00Z"))).toEqual([protocolDay("2026-06-09T15:00:00Z") - 2, protocolDay("2026-06-09T15:00:00Z") - 1]);
  });
});

describe("only chains this run ingested cleanly are checked", () => {
  const celo = NETWORKS.CELO;
  const xdc = NETWORKS.XDC;
  const done = (chainId: number, grain = RAW_LOGS_TABLE) => unit("completed", grain, "done", { chainId, address: A });
  const summaryOf = (...units: ReturnType<typeof unit>[]) => {
    const s = new RunSummary();
    for (const u of units) s.add(u);
    return s;
  };

  it("keeps a chain with a completed RawLogs unit and nothing wrong", async () => {
    const { chainsIngestedCleanly } = await import("../../src/counter-check.js");
    const s = summaryOf(done(celo.chainId), done(celo.chainId, TRANSACTIONS_TABLE));
    expect(chainsIngestedCleanly(s, [celo, xdc]).map((n) => n.name)).toEqual(["CELO"]);
  });

  it("drops a chain with any failed, incomplete or refused unit, whichever grain or step produced it", async () => {
    const { chainsIngestedCleanly } = await import("../../src/counter-check.js");
    const bad = [
      unit("failed", RAW_LOGS_TABLE, "RESCAN_FAILED: 2026-06-09 blocks 1..2: boom", { chainId: celo.chainId }),
      unit("failed", RAW_LOGS_TABLE, "DUPLICATE_KEYS: RawLogs", { chainId: celo.chainId }),
      unit("incomplete", TRANSACTIONS_TABLE, "transactions short", { chainId: celo.chainId, address: A }),
      unit("refused_budget", RAW_LOGS_TABLE, "too big", { chainId: celo.chainId, address: B }),
    ];
    for (const b of bad) {
      const s = summaryOf(done(celo.chainId), b);
      expect(chainsIngestedCleanly(s, [celo]), b.detail).toEqual([]);
    }
  });

  it("does not let another chain's problem, or a unit bound to no chain, drop this one", async () => {
    const { chainsIngestedCleanly } = await import("../../src/counter-check.js");
    const s = summaryOf(
      done(celo.chainId),
      unit("failed", RAW_LOGS_TABLE, "XDC broke", { chainId: xdc.chainId }),
      unit("failed", RAW_LOGS_TABLE, "no chain", {}),
    );
    expect(chainsIngestedCleanly(s, [celo, xdc]).map((n) => n.name)).toEqual(["CELO"]);
  });

  it("drops a chain whose units are all no-ops, or that has none", async () => {
    const { chainsIngestedCleanly } = await import("../../src/counter-check.js");
    const s = summaryOf(unit("nothing_to_fetch", RAW_LOGS_TABLE, "empty by arithmetic", { chainId: xdc.chainId, address: A }));
    expect(chainsIngestedCleanly(s, [celo, xdc])).toEqual([]);
  });

  it("a completed Transactions unit alone is not an ingestion of logs", async () => {
    const { chainsIngestedCleanly } = await import("../../src/counter-check.js");
    const s = summaryOf(done(celo.chainId, TRANSACTIONS_TABLE));
    expect(chainsIngestedCleanly(s, [celo])).toEqual([]);
  });
});

// --------------------------------------------------------------------------------- controls

describe("CONTROLS: when the counter check must not run", () => {
  it("7. no counter check when the chain's capture did not complete", async () => {
    const { recorder } = arrange({ primaryResult: (from, to) => ({ complete: false, skipped: [[from, to]], chunksOk: 0 }) });

    const result = await runPipeline(DAILY);

    expect(result.summary.units.some((u) => u.kind === "incomplete" || u.kind === "failed")).toBe(true);
    expect(recorder.of("eth_call"), "no eth_call").toHaveLength(0);
    expect(sim.rowsOf("OracleReconciliation")).toHaveLength(0);
  });

  it("7b. no counter check when the previous-day re-scan failed", async () => {
    const { recorder } = arrange({ failing: ["eth_getLogs"] });

    const result = await runPipeline(DAILY);

    expect(result.summary.units.some((u) => u.detail.startsWith("RESCAN_FAILED"))).toBe(true);
    expect(recorder.of("eth_call"), "no eth_call").toHaveLength(0);
    expect(counterUnits(result.summary)).toHaveLength(0);
  });

  it("8. no counter check in backfill", async () => {
    const { recorder } = arrange();

    const result = await runPipeline({
      mode: "backfill", chains: ["CELO"], addresses: [A, B], fromBlock: FIRST + 90, toBlock: FIRST + 300,
    });

    expect(result.failed).toBe(0);
    expect(recorder.of("eth_call"), "no eth_call").toHaveLength(0);
    expect(sim.rowsOf("OracleReconciliation")).toHaveLength(0);
  });

  it("7c. no counter check when the run did not read the contract, and a warning says why", async () => {
    const warnings = vi.spyOn(log, "warn");
    const D = protocolDay(RUN_AT);
    const { recorder, ledger } = arrange();
    // The contract counts claims the warehouse does not hold, because this run never read the contract.
    ledger.set(D - 1, { claimers: 3, amountRaw: 300n });

    const result = await runPipeline(DAILY_WITHOUT_UBI);

    expect(recorder.of("eth_call"), "no eth_call").toHaveLength(0);
    expect(counterUnits(result.summary)).toHaveLength(0);
    expect(captureExitCodeFor(result.summary)).toBe(0);
    expect(warnings.mock.calls.map((c) => String(c[0])).join(" | "))
      .toContain(`Counter check skipped on CELO: this run did not read the contract ${UBI}`);
  });

  it("7d. a chain skipped because its run was not clean is named in a warning", async () => {
    const warnings = vi.spyOn(log, "warn");
    arrange({ primaryResult: (from, to) => ({ complete: false, skipped: [[from, to]], chunksOk: 0 }) });

    await runPipeline(DAILY);

    expect(warnings.mock.calls.map((c) => String(c[0])).join(" | "))
      .toMatch(/Counter check skipped on CELO: the run left a (incomplete|failed) unit/);
  });

  it("7e. a chain with other oracles is checked against its daily counter alone", async () => {
    // XDC has two oracles: its UBIScheme's daily counter and the invite contract's lifetime stats,
    // which read all history. The daily check must ask the first and never the second.
    const { checkCountersAfterDaily, counterCheckDays } = await import("../../src/counter-check.js");
    const xdcUbi = ORACLES.find((o) => o.network.chainId === NETWORKS.XDC.chainId && o.kind === "ubi_daily")!;
    const invites = ORACLES.find((o) => o.network.chainId === NETWORKS.XDC.chainId && o.kind === "invites_stats")!;
    expect(invites, "the fixture needs XDC's second oracle").toBeDefined();
    const expectedDays = counterCheckDays(xdcUbi, new Date(RUN_AT), tsOf(HEAD - 100));
    const currentDay = dayOf(Date.parse(RUN_AT) / 1000, xdcUbi.periodStart);
    const { recorder } = arrange({ periodStart: xdcUbi.periodStart, currentDay });
    const summary = new RunSummary();
    summary.add(unit("completed", RAW_LOGS_TABLE, "done", {
      chainId: NETWORKS.XDC.chainId, address: xdcUbi.address, fromBlock: FIRST, toBlock: HEAD - 100,
    }));

    const units = await checkCountersAfterDaily([NETWORKS.XDC], summary, new Date(RUN_AT));

    const contractsAsked = new Set(recorder.of("eth_call").map((c) => String((c.params[0] as { to: string }).to).toLowerCase()));
    expect(contractsAsked.has(xdcUbi.address), "the daily counter is read").toBe(true);
    expect(contractsAsked.has(invites.address), "the invite stats are not").toBe(false);
    expect(units, "the XDC daily counters are compared successfully").toEqual([]);
    expect(claimerDaysAsked(recorder)).toEqual(expectedDays);
    expect(sim.statements.some((st) => st.sql.includes("RawLogsAllHistory")), "no all-history read").toBe(false);
  });

  it("9. no counter check in a daily run with an explicit block range", async () => {
    const { recorder } = arrange();

    await runPipeline({ ...DAILY, fromBlock: FIRST + 90, toBlock: FIRST + 300 });

    expect(recorder.of("eth_call"), "no eth_call").toHaveLength(0);
    expect(sim.rowsOf("OracleReconciliation")).toHaveLength(0);
  });

  it("10. skips pending counter-check days when a retry attempt left an unfinished unit on the chain", async () => {
    const { checkCountersAfterDaily } = await import("../../src/counter-check.js");
    const celoUbi = ORACLES.find((o) => o.network.chainId === NETWORKS.CELO.chainId && o.kind === "ubi_daily")!;
    const { recorder } = arrange();
    const pendingKey = `${NETWORKS.CELO.chainId}:${celoUbi.address.toLowerCase()}`;
    const pending = new Map<string, number[]>([[pendingKey, [1194, 1195]]]);
    const summary = new RunSummary();
    summary.add(unit("completed", RAW_LOGS_TABLE, "done", {
      chainId: NETWORKS.CELO.chainId, address: celoUbi.address, fromBlock: FIRST, toBlock: HEAD - 100,
    }));
    summary.add(unit("failed", RAW_LOGS_TABLE, "DUPLICATE_KEYS: extra rows", {
      chainId: NETWORKS.CELO.chainId, step: "duplicate_check", source: "bigquery",
    }));

    const units = await checkCountersAfterDaily([NETWORKS.CELO], summary, new Date(RUN_AT), pending);

    expect(units).toEqual([]);
    expect(recorder.of("eth_call"), "no contract read on an unclean retry").toHaveLength(0);
    expect(pending.get(pendingKey), "pending days stay queued for the next clean attempt").toEqual([1194, 1195]);
  });

  it("11. preserves an unresolved read-end block across attempts and retries timestamp lookup when no new oracle capture completes", async () => {
    const { checkCountersAfterDaily } = await import("../../src/counter-check.js");
    const celoUbi = ORACLES.find((o) => o.network.chainId === NETWORKS.CELO.chainId && o.kind === "ubi_daily")!;
    const D = protocolDay(RUN_AT);
    const ledger = new Map<number, LedgerEntry>();
    for (const day of [D - 2, D - 1]) agreeingDay(day, [100n], ledger);

    let failTimestamp = true;
    let failCounter = true;
    const targetBlock = FIRST + 43_201;
    const recorder = makeWireRecorder({
      answers: {
        eth_blockNumber: () => hex(HEAD),
        eth_getBlockByNumber: (params: unknown[]) => {
          const n = Number(params[0]);
          if (n === targetBlock && failTimestamp) throw new Error("RPC_TIMEOUT: block timestamp unavailable");
          return { number: hex(n), hash: hash32(`b${n}`), timestamp: hex(tsOf(n)) };
        },
        eth_call: (params: unknown[]) => {
          const data = String((params[0] as { data: string }).data);
          if (data.startsWith(SEL.periodStart)) return "0x" + word(PERIOD_START);
          if (data.startsWith(SEL.currentDay)) return "0x" + word(D);
          const day = Number(BigInt("0x" + data.slice(10)));
          if (data.startsWith(SEL.getClaimerCount) && failCounter) {
            throw new Error("RPC_TIMEOUT: counter read unavailable");
          }
          const entry = ledger.get(day) ?? { claimers: 0, amountRaw: 0n };
          if (data.startsWith(SEL.getClaimerCount)) return "0x" + word(entry.claimers);
          if (data.startsWith(SEL.getClaimAmount)) return "0x" + word(entry.amountRaw);
          throw new Error(`unexpected eth_call data ${data}`);
        },
      },
    });
    setRpcTransport(recorder.transport);

    const pendingKey = `${NETWORKS.CELO.chainId}:${celoUbi.address.toLowerCase()}`;
    const pendingDays = new Map<string, number[]>();
    const pendingReadEnds = new Map<string, number>();
    const runStartedAt = new Date(RUN_AT);

    // Attempt 1: oracle captured cleanly, timestamp lookup fails before pending days are saved.
    const summary1 = new RunSummary();
    summary1.add(unit("completed", RAW_LOGS_TABLE, "done", {
      chainId: NETWORKS.CELO.chainId, address: celoUbi.address, fromBlock: FIRST, toBlock: targetBlock,
    }));
    const first = await checkCountersAfterDaily([NETWORKS.CELO], summary1, runStartedAt, pendingDays, pendingReadEnds);
    expect(first).toHaveLength(1);
    expect(first[0].detail).toContain(`could not read the timestamp of block ${targetBlock}`);
    expect(pendingReadEnds.get(pendingKey)).toBe(targetBlock);
    expect(pendingDays.has(pendingKey)).toBe(false);

    // Unclean retry: must still skip while keeping pending read-end queued.
    const unclean = new RunSummary();
    unclean.add(unit("failed", RAW_LOGS_TABLE, "RESCAN_FAILED: timeout", {
      chainId: NETWORKS.CELO.chainId, step: "rescan",
    }));
    const callsBeforeUnclean = recorder.of("eth_getBlockByNumber").length;
    const skipped = await checkCountersAfterDaily([NETWORKS.CELO], unclean, runStartedAt, pendingDays, pendingReadEnds);
    expect(skipped).toEqual([]);
    expect(recorder.of("eth_getBlockByNumber").length).toBe(callsBeforeUnclean);
    expect(pendingReadEnds.get(pendingKey)).toBe(targetBlock);

    // Clean retry with no new oracle capture (e.g. finalized regressed -> nothing_to_fetch), timestamp still fails.
    const noNewCapture = new RunSummary();
    noNewCapture.add(unit("nothing_to_fetch", RAW_LOGS_TABLE, "bound regressed", {
      chainId: NETWORKS.CELO.chainId, address: celoUbi.address,
    }));
    noNewCapture.add(unit("completed", RAW_LOGS_TABLE, "other chain done", {
      chainId: NETWORKS.XDC.chainId, address: A,
    }));
    const second = await checkCountersAfterDaily([NETWORKS.CELO], noNewCapture, runStartedAt, pendingDays, pendingReadEnds);
    expect(second).toHaveLength(1);
    expect(second[0].detail).toContain(`could not read the timestamp of block ${targetBlock}`);
    expect(pendingReadEnds.get(pendingKey)).toBe(targetBlock);

    // Clean retry with no new oracle capture: timestamp succeeds, counter read fails -> moves resolved days to pendingDays.
    failTimestamp = false;
    const third = await checkCountersAfterDaily([NETWORKS.CELO], noNewCapture, runStartedAt, pendingDays, pendingReadEnds);
    expect(third).toHaveLength(1);
    expect(third[0].detail.startsWith("COUNTER_CHECK_UNREADABLE:")).toBe(true);
    expect(pendingReadEnds.has(pendingKey), "read-end cleared once resolved into pending days").toBe(false);
    expect(pendingDays.get(pendingKey)).toEqual([D - 2, D - 1]);

    // Clean retry with no new oracle capture: counter read now succeeds -> clears pendingDays.
    failCounter = false;
    const fourth = await checkCountersAfterDaily([NETWORKS.CELO], noNewCapture, runStartedAt, pendingDays, pendingReadEnds);
    expect(fourth).toEqual([]);
    expect(pendingReadEnds.size).toBe(0);
    expect(pendingDays.size).toBe(0);
  });

  it("12. uses the higher read-end block when a later clean attempt captures further before timestamp lookup succeeds", async () => {
    const { checkCountersAfterDaily } = await import("../../src/counter-check.js");
    const celoUbi = ORACLES.find((o) => o.network.chainId === NETWORKS.CELO.chainId && o.kind === "ubi_daily")!;
    const D = protocolDay(RUN_AT);
    const { recorder, ledger } = arrange();
    for (const day of [D - 3, D - 2, D - 1]) agreeingDay(day, [100n], ledger);

    const pendingKey = `${NETWORKS.CELO.chainId}:${celoUbi.address.toLowerCase()}`;
    const pendingDays = new Map<string, number[]>();
    const pendingReadEnds = new Map<string, number>([[pendingKey, FIRST + 43_199]]);
    const higherBlock = FIRST + 43_201;
    const summary = new RunSummary();
    summary.add(unit("completed", RAW_LOGS_TABLE, "done", {
      chainId: NETWORKS.CELO.chainId, address: celoUbi.address, fromBlock: FIRST, toBlock: higherBlock,
    }));

    const units = await checkCountersAfterDaily([NETWORKS.CELO], summary, new Date(RUN_AT), pendingDays, pendingReadEnds);

    expect(units).toEqual([]);
    expect(recorder.of("eth_getBlockByNumber").map((c) => Number(c.params[0]))).toContain(higherBlock);
    expect(claimerDaysAsked(recorder), "days chosen from the higher read-end block").toEqual([D - 2, D - 1]);
    expect(pendingReadEnds.size).toBe(0);
    expect(pendingDays.size).toBe(0);
  });

  it("13. queues a completed oracle read-end when a re-scan or duplicate check fails, then validates on a clean nothing_to_fetch retry", async () => {
    const { checkCountersAfterDaily } = await import("../../src/counter-check.js");
    const celoUbi = ORACLES.find((o) => o.network.chainId === NETWORKS.CELO.chainId && o.kind === "ubi_daily")!;
    const D = protocolDay(RUN_AT);
    const { recorder, ledger } = arrange();
    for (const day of [D - 3, D - 2, D - 1]) agreeingDay(day, [100n], ledger);

    const pendingKey = `${NETWORKS.CELO.chainId}:${celoUbi.address.toLowerCase()}`;
    const pendingDays = new Map<string, number[]>();
    const pendingReadEnds = new Map<string, number>();
    const runStartedAt = new Date(RUN_AT);
    const capturedBlock = FIRST + 43_201; // 40055546
    const smallerBlock = FIRST + 43_199;  // 40055544

    // Attempt 1: oracle RawLogs completed, but re-scan failed on the chain.
    const rescanFailed = new RunSummary();
    rescanFailed.add(unit("completed", RAW_LOGS_TABLE, "done", {
      chainId: NETWORKS.CELO.chainId, address: celoUbi.address, fromBlock: FIRST, toBlock: capturedBlock,
    }));
    rescanFailed.add(unit("failed", RAW_LOGS_TABLE, "RESCAN_FAILED: timeout", {
      chainId: NETWORKS.CELO.chainId, step: "rescan",
    }));
    const first = await checkCountersAfterDaily(
      [NETWORKS.CELO], rescanFailed, runStartedAt, pendingDays, pendingReadEnds,
    );
    expect(first).toEqual([]);
    expect(recorder.of("eth_call"), "deferred while chain is unclean").toHaveLength(0);
    expect(pendingReadEnds.get(pendingKey)).toBe(capturedBlock);

    // Attempt 2: duplicate check failed with a smaller oracle capture; larger pending read-end is kept.
    const dupCheckFailed = new RunSummary();
    dupCheckFailed.add(unit("completed", RAW_LOGS_TABLE, "done", {
      chainId: NETWORKS.CELO.chainId, address: celoUbi.address, fromBlock: FIRST, toBlock: smallerBlock,
    }));
    dupCheckFailed.add(unit("failed", RAW_LOGS_TABLE, "DUPLICATE_CHECK_FAILED: timeout", {
      chainId: NETWORKS.CELO.chainId, step: "duplicate_check", source: "bigquery",
    }));
    const second = await checkCountersAfterDaily(
      [NETWORKS.CELO], dupCheckFailed, runStartedAt, pendingDays, pendingReadEnds,
    );
    expect(second).toEqual([]);
    expect(recorder.of("eth_call"), "still deferred while chain is unclean").toHaveLength(0);
    expect(pendingReadEnds.get(pendingKey), "preserves the larger pending read-end").toBe(capturedBlock);

    // Attempt 3: clean retry with only nothing_to_fetch runs using the preserved read-end and clears it.
    const cleanNoop = new RunSummary();
    cleanNoop.add(unit("nothing_to_fetch", RAW_LOGS_TABLE, "bound regressed", {
      chainId: NETWORKS.CELO.chainId, address: celoUbi.address,
    }));
    const third = await checkCountersAfterDaily(
      [NETWORKS.CELO], cleanNoop, runStartedAt, pendingDays, pendingReadEnds,
    );
    expect(third).toEqual([]);
    expect(recorder.of("eth_getBlockByNumber").map((c) => Number(c.params[0]))).toContain(capturedBlock);
    expect(claimerDaysAsked(recorder)).toEqual([D - 2, D - 1]);
    expect(pendingReadEnds.size).toBe(0);
    expect(pendingDays.size).toBe(0);
  });
});
