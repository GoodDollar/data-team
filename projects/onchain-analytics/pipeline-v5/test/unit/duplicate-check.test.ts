/**
 * Every chain's save ends with a duplicate-key check over the days it wrote, plus one day either
 * side. Any duplicate fails the run and sends its own alert.
 *
 * WHY. BigQuery enforces no unique key, so a duplicate never errors: counts double quietly, which
 * is how the old tables collected 43,000 phantom claim rows. The insert-only save matches each key
 * inside a window, and two writers on different machines are not excluded by the same-host write
 * lease, so the save checks its own result.
 *
 * WHY THESE DAYS AND NO MORE. The agreed scope is the days written plus a day or two, never all of
 * history: the check runs every day and must stay cheap. A twin further away is left to the full
 * history check (`verifyMergeKeyUniqueness`), which is run by hand.
 *
 * WHY ONCE PER CHAIN. Each contract writes on its own, so a check per write would be dozens of
 * statements per chain per run. One per table per chain covers the same days.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { runPipeline } from "../../src/pipeline.js";
import { runRepair } from "../../src/repair.js";
import { windowsForDays, utcDayOf } from "../../src/window.js";
import { RAW_LOGS_TABLE, TRANSACTIONS_TABLE } from "../../src/config.js";
import { setBigQueryClient, setReaderOverride, setNotifier, resetAdapters } from "../../src/adapters.js";
import { BigQuerySimulator } from "../helpers/bq-simulator.js";
import {
  rawLogRow, transactionRow, RAW_LOGS_COLUMNS, TRANSACTIONS_COLUMNS, XDC_CHAIN_ID, hash32,
} from "../helpers/fixtures.js";
import type { ChunkResult, FetchResult } from "../../src/types.js";

const AVATAR = "0x21eac3fe218307bee0463f77ebca3b50f452c0ce";
const OPTS = {
  mode: "backfill" as const, chains: ["XDC"], addresses: [AVATAR],
  fromBlock: 100_000_000, toBlock: 100_000_010,
};
/** The block timestamp every chunk below carries: 2026-06-09 10:13:20 UTC. */
const SAVED_TS = 1_781_000_000;
const SAVED_DAY = "2026-06-09";

let sim: BigQuerySimulator;
let alerts: string[];

beforeEach(() => {
  sim = new BigQuerySimulator();
  sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, []);
  sim.defineTable(TRANSACTIONS_TABLE, TRANSACTIONS_COLUMNS, []);
  setBigQueryClient(sim);
  alerts = [];
  setNotifier({ post: async (payload: Record<string, any>) => { alerts.push(JSON.stringify(payload)); } });
});

afterEach(() => resetAdapters());

function chunkFor(from: number, to: number, txSeed = "new-tx"): ChunkResult {
  return {
    fromBlock: from, toBlock: to, ok: true,
    logs: [{
      blockNumber: from, blockHash: hash32(`b${from}`), transactionHash: hash32(txSeed),
      transactionIndex: 0, logIndex: 0, address: AVATAR,
      data: "0x", topics: [hash32("t0")], removed: false,
    }],
    transactions: [{
      hash: hash32(txSeed), blockNumber: from, blockHash: hash32(`b${from}`), transactionIndex: 0,
      from: "0x0000000000000000000000000000000000000001", to: null, value: "0", nonce: "0",
      gas: "21000", gasUsed: "21000", effectiveGasPrice: "1", input: "0x", kind: 2,
      status: 1, contractAddress: null,
    }],
    blocks: [{ number: from, hash: hash32(`b${from}`), timestamp: SAVED_TS }],
    nextBlock: to + 1, archiveHeight: to + 100, rollbackGuard: null,
    sourceKind: "index", sourceId: "hypersync:xdc", attempts: [], ms: 1,
  };
}

function readerReturning(result: Partial<FetchResult> = {}) {
  setReaderOverride(async (_n, _a, from, to, onChunk) => {
    await onChunk(chunkFor(from, to));
    return {
      fromBlock: from, toBlock: to, chunksPlanned: 1, chunksOk: 1,
      skipped: [], errors: [], emptyChunks: [], logsSeen: 1, complete: true,
      sourceKind: "index", sourceId: "hypersync:xdc", enumeratingSources: 1,
      headAtCapture: to + 100, rollbackGuards: [],
      ...result,
    } as FetchResult;
  });
}

/** Two stored RawLogs rows under one key, on a given day: a duplicate the save did not create. */
function seedDuplicateLog(isoTs: string) {
  const key = { txHash: hash32("dup-tx"), logIndex: 0, chainId: XDC_CHAIN_ID, blockNumber: 99_999_000, blockTimestamp: isoTs, contractAddress: AVATAR };
  sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, [rawLogRow(key), rawLogRow(key)]);
}

const problems = (r: Awaited<ReturnType<typeof runPipeline>>) => r.summary.problems.map((u) => u.detail).join(" | ");

describe("a save over days that hold a duplicate key fails the run", () => {
  it("reports the RawLogs duplicate as a failed unit and sends its own alert", async () => {
    seedDuplicateLog(`${SAVED_DAY}T09:00:00.000Z`);
    readerReturning();

    const result = await runPipeline(OPTS);

    expect(result.failed, "a duplicate must reach the exit code").toBeGreaterThanOrEqual(1);
    expect(problems(result)).toContain("DUPLICATE_KEYS");
    expect(problems(result)).toContain(RAW_LOGS_TABLE);
    const alert = alerts.find((a) => a.includes("Duplicate"));
    expect(alert, "the duplicate gets an alert of its own, not only the general failure one").toBeDefined();
    expect(alert).toContain(RAW_LOGS_TABLE);
    expect(alert).toContain("XDC");
  });

  it("checks Transactions as well", async () => {
    const tx = { txHash: hash32("dup-tx"), chainId: XDC_CHAIN_ID, blockNumber: 99_999_000, blockTimestamp: `${SAVED_DAY}T09:00:00.000Z` };
    sim.defineTable(TRANSACTIONS_TABLE, TRANSACTIONS_COLUMNS, [transactionRow(tx), transactionRow(tx)]);
    readerReturning();

    const result = await runPipeline(OPTS);

    expect(problems(result)).toContain("DUPLICATE_KEYS");
    expect(problems(result)).toContain(TRANSACTIONS_TABLE);
  });

  it("still checks what was written when the chain's read stopped at a failure", async () => {
    // The rows before a failed chunk are written, and those are the rows most worth checking.
    seedDuplicateLog(`${SAVED_DAY}T09:00:00.000Z`);
    readerReturning({ skipped: [[100_000_000, 100_000_010]], chunksOk: 0, complete: false });

    const result = await runPipeline(OPTS);

    expect(problems(result)).toContain("DUPLICATE_KEYS");
  });

  it("fails the run when the check itself cannot run", async () => {
    // A check that silently did not run reads exactly like a clean one.
    const real = sim.query.bind(sim);
    sim.query = async (request) => {
      if (/AS distinct_keys/.test(request.query)) throw new Error("simulated query failure");
      return real(request);
    };
    readerReturning();

    const result = await runPipeline(OPTS);

    expect(problems(result)).toContain("DUPLICATE_CHECK_FAILED");
    expect(result.failed).toBeGreaterThanOrEqual(1);
  });
});

describe("the check looks at the days written plus one day either side, never all history", () => {
  it("reads the table over exactly that window, through no all-history view", async () => {
    readerReturning();

    const result = await runPipeline(OPTS);

    expect(result.failed, "a clean save passes the check").toBe(0);
    const checks = sim.statements.filter((s) => s.kind === "duplicate_report");
    expect(checks, "one check per table for the chain").toHaveLength(2);
    for (const c of checks) {
      expect(c.sql).toContain("T.block_timestamp >= TIMESTAMP('2026-06-08 00:00:00')");
      expect(c.sql).toContain("T.block_timestamp < TIMESTAMP('2026-06-11 00:00:00')");
      expect(c.sql).not.toMatch(/AllHistory/i);
    }
  });

  it("does not look at a duplicate five days before the days written", async () => {
    seedDuplicateLog("2026-06-04T09:00:00.000Z");
    readerReturning();

    const result = await runPipeline(OPTS);

    expect(problems(result)).not.toContain("DUPLICATE_KEYS");
    expect(result.failed).toBe(0);
  });
});

describe("repair ends with the same check", () => {
  it("reports a duplicate on the days a repair re-read", async () => {
    // A coverage row recording the range as incomplete is what makes repair re-read it.
    sim.defineTable("IngestionCoverage", ["capture_id", "run_id", "chain_id", "target_table",
      "contract_address", "from_block", "to_block", "status", "skipped_ranges", "started_at"], [{
      capture_id: "earlier", run_id: "earlier-run", chain_id: XDC_CHAIN_ID, target_table: RAW_LOGS_TABLE,
      contract_address: AVATAR, from_block: 100_000_000, to_block: 100_000_010,
      status: "incomplete", skipped_ranges: "[]", started_at: "2026-06-09T00:00:00Z",
    }]);
    seedDuplicateLog(`${SAVED_DAY}T09:00:00.000Z`);
    readerReturning();

    // Repair's last step reconciles against the contract over RPC, which this suite blocks, so the
    // call throws there. The duplicate check runs before that step, and the alert proves it ran.
    await expect(runRepair({ mode: "repair", chains: ["XDC"], addresses: [AVATAR] }))
      .rejects.toThrow(/Cannot pin a block on XDC/);

    expect(alerts.find((a) => a.includes("Duplicate") && a.includes(RAW_LOGS_TABLE))).toBeDefined();
  });
});

describe("the edges of what the check reads", () => {
  it("finds a duplicate on the day before the days written, and ignores one two days before", async () => {
    seedDuplicateLog("2026-06-08T00:00:00.000Z");
    readerReturning();
    expect(problems(await runPipeline(OPTS))).toContain("DUPLICATE_KEYS");

    seedDuplicateLog("2026-06-07T23:59:59.000Z");
    readerReturning();
    expect(problems(await runPipeline(OPTS))).not.toContain("DUPLICATE_KEYS");
  });

  it("ignores a duplicate on another chain on the same day", async () => {
    const key = { txHash: hash32("other-chain"), logIndex: 0, chainId: 42220, blockNumber: 99_999_000, blockTimestamp: `${SAVED_DAY}T09:00:00.000Z` };
    sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, [rawLogRow(key), rawLogRow(key)]);
    readerReturning();

    expect(problems(await runPipeline(OPTS))).not.toContain("DUPLICATE_KEYS");
  });

  it("fails the run when the check reads no rows at all over days the save wrote", async () => {
    // An empty answer is what a check reading the wrong place returns, and it must not pass as clean.
    const real = sim.query.bind(sim);
    sim.query = async (request) => {
      if (/AS distinct_keys/.test(request.query)) return [[{ stored_rows: 0, distinct_keys: 0 }]];
      return real(request);
    };
    readerReturning();

    expect(problems(await runPipeline(OPTS))).toContain("DUPLICATE_CHECK_FAILED");
  });

  it("keeps the duplicate finding when the alert itself fails", async () => {
    seedDuplicateLog(`${SAVED_DAY}T09:00:00.000Z`);
    setNotifier({ post: async () => { throw new Error("simulated Slack outage"); } });
    readerReturning();

    const p = problems(await runPipeline(OPTS));
    expect(p).toContain("DUPLICATE_KEYS");
    expect(p).not.toContain("DUPLICATE_CHECK_FAILED");
  });
});

describe("how written days become check windows", () => {
  it("places a row on its UTC day, at both edges of the day", () => {
    expect(utcDayOf({ block_timestamp: "2026-06-09T23:59:59.999Z" })).toBe("2026-06-09");
    expect(utcDayOf({ block_timestamp: "2026-06-10T00:00:00.000Z" })).toBe("2026-06-10");
    expect(() => utcDayOf({ block_timestamp: null })).toThrow(/cannot be placed on a day/);
  });

  it("keeps days whose padded windows would overlap or touch in one window", () => {
    // Two days apart: the windows would overlap and count a duplicate twice.
    expect(windowsForDays(["2026-06-10", "2026-06-12"]).map((w) => [w.fromTs, w.toTs]))
      .toEqual([["2026-06-09 00:00:00", "2026-06-14 00:00:00"]]);
    // Three days apart: the windows would touch, and miss a pair either side of midnight on 06-12.
    expect(windowsForDays(["2026-06-10", "2026-06-13"]).map((w) => [w.fromTs, w.toTs]))
      .toEqual([["2026-06-09 00:00:00", "2026-06-15 00:00:00"]]);
  });

  it("splits days far enough apart into separate windows, so a scattered repair reads no month between them", () => {
    expect(windowsForDays(["2026-06-10", "2026-06-14"]).map((w) => [w.fromTs, w.toTs])).toEqual([
      ["2026-06-09 00:00:00", "2026-06-12 00:00:00"],
      ["2026-06-13 00:00:00", "2026-06-16 00:00:00"],
    ]);
    expect(windowsForDays(["2024-01-05", "2026-06-10"])).toHaveLength(2);
  });

  it("finds a pair either side of midnight when the days written are three apart", async () => {
    // The days written are 06-10 and 06-13; the twin copies sit at 06-11 23:59 and 06-12 00:01.
    const key = { txHash: hash32("midnight"), logIndex: 0, chainId: XDC_CHAIN_ID, blockNumber: 99_999_000, contractAddress: AVATAR };
    sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, [
      rawLogRow({ ...key, blockTimestamp: "2026-06-11T23:59:00.000Z" }),
      rawLogRow({ ...key, blockTimestamp: "2026-06-12T00:01:00.000Z" }),
    ]);
    setReaderOverride(async (_n, _a, from, to, onChunk) => {
      const one = chunkFor(from, to, "day-10");
      one.blocks[0].timestamp = Date.parse("2026-06-10T12:00:00Z") / 1000;
      const two = chunkFor(from + 1, to, "day-13");
      two.blocks[0].timestamp = Date.parse("2026-06-13T12:00:00Z") / 1000;
      await onChunk({ ...one, toBlock: from });
      await onChunk({ ...two, fromBlock: from + 1 });
      return {
        fromBlock: from, toBlock: to, chunksPlanned: 2, chunksOk: 2,
        skipped: [], errors: [], emptyChunks: [], logsSeen: 2, complete: true,
        sourceKind: "index", sourceId: "hypersync:xdc", enumeratingSources: 1,
        headAtCapture: to + 100, rollbackGuards: [],
      } as FetchResult;
    });

    const result = await runPipeline(OPTS);

    expect(problems(result)).toContain("DUPLICATE_KEYS");
    const checks = sim.statements.filter((s) => s.kind === "duplicate_report" && s.sql.includes("RawLogs"));
    expect(checks, "one window for both days, so the pair is counted once").toHaveLength(1);
  });
});
