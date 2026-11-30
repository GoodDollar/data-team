/**
 * The save is insert-only, and its match looks a day either side of the rows being written.
 *
 * WHY. The MERGE used to carry `WHEN MATCHED THEN UPDATE SET` every non-key column, so re-reading
 * a range rewrote every row it had already stored, and its target window was a whole month either
 * side. The design agreed for the daily save is that a row already in the table is skipped and
 * never overwritten, and that the match only needs to look a day either side.
 *
 * WHAT A RE-READ DOES NOW. The key is unchanged: (chain_id, tx_hash, log_index) for RawLogs and
 * (chain_id, tx_hash) for Transactions. A key already stored inside the window is a match and the
 * incoming copy is dropped; only keys the table does not hold yet are inserted. So a re-read of a
 * range writes nothing, and a stored row keeps the values and the provenance it was first written
 * with.
 *
 * The simulator reads what happens to a matched row from the statement itself
 * (test/helpers/bq-simulator.ts runMerge), so these tests see the SQL's real behaviour rather than
 * an update the statement no longer asks for.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { stageAndMerge } from "../../src/bq.js";
import { windowForRows, partitionsSpanned } from "../../src/window.js";
import { runPipeline } from "../../src/pipeline.js";
import { RAW_LOGS_TABLE, RAW_LOGS_SCHEMA, TRANSACTIONS_TABLE, MERGE_KEYS } from "../../src/config.js";
import { setBigQueryClient, setReaderOverride, resetAdapters } from "../../src/adapters.js";
import { BigQuerySimulator } from "../helpers/bq-simulator.js";
import {
  rawLogRow, RAW_LOGS_COLUMNS, TRANSACTIONS_COLUMNS, XDC_CHAIN_ID, hash32,
} from "../helpers/fixtures.js";
import type { ChunkResult, FetchResult } from "../../src/types.js";

let sim: BigQuerySimulator;

beforeEach(() => {
  sim = new BigQuerySimulator();
  sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, []);
  sim.defineTable(TRANSACTIONS_TABLE, TRANSACTIONS_COLUMNS, []);
  setBigQueryClient(sim);
});

afterEach(() => resetAdapters());

describe("a key already stored is skipped, never overwritten", () => {
  it("keeps the stored row exactly as it was and inserts nothing", async () => {
    const key = { txHash: hash32("insert-only-1"), logIndex: 0, chainId: XDC_CHAIN_ID, blockNumber: 105_100_000 };
    const stored = rawLogRow({
      ...key, blockTimestamp: "2026-08-05T10:00:00.000Z", runId: "run-first", captureId: "capture-first",
    });
    sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, [{ ...stored }]);

    // The same key read again, with different non-key values, as a later run would produce.
    const incoming = [rawLogRow({
      ...key, blockTimestamp: "2026-08-05T10:00:00.000Z", runId: "run-second", captureId: "capture-second",
    })];
    incoming[0].log_data = "0xdifferent";

    const r = await stageAndMerge(RAW_LOGS_TABLE, incoming, RAW_LOGS_SCHEMA, "run-second", windowForRows(incoming)!);

    const rows = sim.rowsOf(RAW_LOGS_TABLE);
    expect(rows).toHaveLength(1);
    expect(rows[0].ingestion_run_id, "the stored row keeps the run that first wrote it").toBe("run-first");
    expect(rows[0].capture_id).toBe("capture-first");
    expect(rows[0].log_data, "and every value it was first written with").toBe("0x");
    expect(r.inserted).toBe(0);
    expect(r.skipped, "the incoming copy is counted as already present").toBe(1);
  });

  it("inserts the keys the table does not hold yet, beside the ones it skips", async () => {
    const ts = "2026-08-05T10:00:00.000Z";
    const old = rawLogRow({ txHash: hash32("held"), blockTimestamp: ts, runId: "run-first" });
    sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, [{ ...old }]);
    const incoming = [
      rawLogRow({ txHash: hash32("held"), blockNumber: old.block_number, blockTimestamp: ts, runId: "run-second" }),
      rawLogRow({ txHash: hash32("new"), blockTimestamp: ts, runId: "run-second" }),
    ];

    const r = await stageAndMerge(RAW_LOGS_TABLE, incoming, RAW_LOGS_SCHEMA, "run-second", windowForRows(incoming)!);

    expect(r.inserted).toBe(1);
    expect(r.skipped).toBe(1);
    expect(sim.rowsOf(RAW_LOGS_TABLE).map((x) => x.ingestion_run_id).sort()).toEqual(["run-first", "run-second"]);
  });

  it("submits a MERGE with no WHEN MATCHED branch at all", async () => {
    const incoming = [rawLogRow({ blockTimestamp: "2026-08-05T10:00:00.000Z" })];

    await stageAndMerge(RAW_LOGS_TABLE, incoming, RAW_LOGS_SCHEMA, "run-sql", windowForRows(incoming)!);

    const merges = sim.statements.filter((s) => s.kind === "merge").map((s) => s.sql);
    expect(merges).toHaveLength(1);
    expect(merges[0]).not.toMatch(/WHEN\s+MATCHED/i);
    expect(merges[0]).not.toMatch(/UPDATE\s+SET/i);
    expect(merges[0]).toMatch(/WHEN\s+NOT\s+MATCHED\s+THEN\s+INSERT/i);
    // The key is unchanged by this design: chain, transaction hash, log index.
    for (const k of MERGE_KEYS[RAW_LOGS_TABLE]) expect(merges[0]).toContain(`T.${k} = S.${k}`);
  });
});

describe("the match looks a day either side of the rows being written", () => {
  it("covers the days written plus one whole UTC day each side", () => {
    const w = windowForRows([
      rawLogRow({ blockTimestamp: "2026-08-05T13:00:00.000Z" }),
      rawLogRow({ blockTimestamp: "2026-08-06T02:00:00.000Z" }),
    ])!;

    expect(w.fromTs).toBe("2026-08-04 00:00:00");
    // Exclusive: the last day written is 08-06, so the day after it, 08-07, is the last one covered.
    expect(w.toTs).toBe("2026-08-08 00:00:00");
  });

  it("still matches a stored copy from the day before, and does not reach back a month", () => {
    const w = windowForRows([rawLogRow({ blockTimestamp: "2026-08-05T00:30:00.000Z" })])!;

    expect(w.fromTs).toBe("2026-08-04 00:00:00");
    expect(w.toTs).toBe("2026-08-07 00:00:00");
  });

  it("counts the monthly partitions a day window touches, one inside a month and two across an edge", () => {
    // The count used to subtract the two bounds' months, which is right only when both sit on a
    // month start. A day window inside August would have counted 0.
    expect(partitionsSpanned(windowForRows([rawLogRow({ blockTimestamp: "2026-08-05T13:00:00.000Z" })])!)).toBe(1);
    expect(partitionsSpanned(windowForRows([rawLogRow({ blockTimestamp: "2026-07-31T12:00:00.000Z" })])!)).toBe(2);
    // The month windows dedup still uses keep their old count: July and August.
    expect(partitionsSpanned({
      fromTs: "2026-07-01 00:00:00", toTs: "2026-09-01 00:00:00",
      sourceMinTs: "2026-08-05 00:00:00", sourceMaxTs: "2026-08-05 00:00:00",
    })).toBe(2);
  });
});

const AVATAR = "0x21eac3fe218307bee0463f77ebca3b50f452c0ce";
const OPTS = {
  mode: "backfill" as const, chains: ["XDC"], addresses: [AVATAR],
  fromBlock: 100_000_000, toBlock: 100_000_010,
};

/** One chunk holding one log of AVATAR at its first block, under a given block hash. */
function chunkFor(from: number, to: number, blockHash = hash32(`b${from}`), txSeed = "same-tx"): ChunkResult {
  return {
    fromBlock: from, toBlock: to, ok: true,
    logs: [{
      blockNumber: from, blockHash, transactionHash: hash32(txSeed),
      transactionIndex: 0, logIndex: 0, address: AVATAR,
      data: "0x", topics: [hash32("t0")], removed: false,
    }],
    transactions: [{
      hash: hash32(txSeed), blockNumber: from, blockHash, transactionIndex: 0,
      from: "0x0000000000000000000000000000000000000001", to: null, value: "0", nonce: "0",
      gas: "21000", gasUsed: "21000", effectiveGasPrice: "1", input: "0x", kind: 2,
      status: 1, contractAddress: null,
    }],
    blocks: [{ number: from, hash: blockHash, timestamp: 1_781_000_000 }],
    nextBlock: to + 1, archiveHeight: to + 100, rollbackGuard: null,
    sourceKind: "index", sourceId: "hypersync:xdc", attempts: [], ms: 1,
  };
}

/** A reader that hands on one chunk and reports the range as given. */
function readerReturning(chunk: (from: number, to: number) => ChunkResult, result: Partial<FetchResult> = {}) {
  setReaderOverride(async (_n, _a, from, to, onChunk) => {
    await onChunk(chunk(from, to));
    return {
      fromBlock: from, toBlock: to, chunksPlanned: 1, chunksOk: 1,
      skipped: [], errors: [], emptyChunks: [], logsSeen: 1, complete: true,
      sourceKind: "index", sourceId: "hypersync:xdc", enumeratingSources: 1,
      headAtCapture: to + 100, rollbackGuards: [],
      ...result,
    } as FetchResult;
  });
}

describe("a second capture of the same range changes nothing", () => {
  it("inserts nothing the second time, updates nothing, and records that on the coverage row", async () => {
    readerReturning((from, to) => chunkFor(from, to));
    const opts = OPTS;

    await runPipeline(opts);
    const firstCapture = sim.rowsOf(RAW_LOGS_TABLE)[0].capture_id;
    await runPipeline(opts);

    expect(sim.rowsOf(RAW_LOGS_TABLE)).toHaveLength(1);
    expect(sim.rowsOf(RAW_LOGS_TABLE)[0].capture_id, "the row still names the capture that first wrote it")
      .toBe(firstCapture);
    expect(sim.rowsOf(TRANSACTIONS_TABLE)).toHaveLength(1);

    const coverage = sim.rowsOf("IngestionCoverage").filter((r) => r.target_table === RAW_LOGS_TABLE);
    expect(coverage).toHaveLength(2);
    const second = coverage[1];
    expect(Number(second.rows_inserted)).toBe(0);
    expect(Number(second.rows_updated), "nothing is ever updated").toBe(0);
    expect(Number(second.rows_merged), "the row was offered, and skipped as already present").toBe(1);
  });
});

/**
 * The two consequences of insert-only that a reviewer will ask about, pinned so they stay
 * deliberate rather than drifting. Both are the price of "a stored row is never overwritten".
 */
describe("what insert-only costs, stated as behaviour", () => {
  it("keeps a stored row's first block facts when the chain now reports another block, and says so", async () => {
    // First capture stores the log under block hash H1. A later re-read sees the same key under H2,
    // which is what a reorganisation of a saved range looks like. Captures stay behind the
    // finality margin, so this is rare, but a range the reader reports as rollback-eligible is
    // read again exactly so it can settle, and that re-read no longer corrects the row.
    const H1 = hash32("block-hash-first");
    const H2 = hash32("block-hash-after-reorg");
    readerReturning((from, to) => chunkFor(from, to, H1));
    await runPipeline(OPTS);
    readerReturning((from, to) => chunkFor(from, to, H2));
    await runPipeline(OPTS);

    const stored = sim.rowsOf(RAW_LOGS_TABLE);
    expect(stored).toHaveLength(1);
    expect(stored[0].block_hash, "the stored row keeps the block facts it was first written with").toBe(H1);

    const second = sim.rowsOf("IngestionCoverage")
      .filter((r) => r.target_table === RAW_LOGS_TABLE)[1];
    expect(String(second.error_message)).toContain("REORG_SUSPECTED: 1 row(s)");
    expect(second.status, "a reorg suspect is reported, it does not fail the capture").toBe("complete");
  });

  it("leaves rows from a capture that later failed at grade C under that capture's id", async () => {
    // A capture writes its row, then fails (a chunk is recorded skipped), so its grade stays the
    // provisional C. The next run reads the same range cleanly and earns A. It skips the stored
    // row, and the final grade is written only onto rows the clean capture itself inserted.
    readerReturning((from, to) => chunkFor(from, to), { skipped: [[100_000_000, 100_000_010]], chunksOk: 0, complete: false });
    await runPipeline(OPTS);
    const failedCapture = sim.rowsOf(RAW_LOGS_TABLE)[0].capture_id;
    readerReturning((from, to) => chunkFor(from, to), { enumeratingSources: 2 });
    await runPipeline(OPTS);

    const coverage = sim.rowsOf("IngestionCoverage").filter((r) => r.target_table === RAW_LOGS_TABLE);
    expect(coverage.map((r) => r.status)).toEqual(["incomplete", "complete"]);
    expect(coverage[1].assurance, "the clean re-read earned A").toBe("A");

    const stored = sim.rowsOf(RAW_LOGS_TABLE);
    expect(stored).toHaveLength(1);
    expect(stored[0].capture_id).toBe(failedCapture);
    expect(stored[0].assurance, "under-claims, the safe direction").toBe("C");
  });

  it("CONTROL: a clean capture's own inserted rows do get the grade it earned", async () => {
    // Without this, the test above would also pass if the simulator could not apply the grade
    // update at all.
    readerReturning((from, to) => chunkFor(from, to), { enumeratingSources: 2 });
    await runPipeline(OPTS);

    expect(sim.rowsOf(RAW_LOGS_TABLE)[0].assurance).toBe("A");
    expect(sim.statements.some((s) => s.kind === "update_assurance")).toBe(true);
  });
});

describe("a transaction already stored in another block is reported on its own coverage row", () => {
  it("records the Transactions reorg suspect even when the logs came back under new keys", async () => {
    // A reorganisation that moves a transaction into another block usually changes its logs'
    // positions in the block, so the logs come back under NEW keys and the RawLogs check has
    // nothing to compare. The transaction keeps its key (chain, hash), is skipped, and keeps its
    // first block facts, so its own coverage row is the only place that can say so.
    const H1 = hash32("tx-block-first");
    const H2 = hash32("tx-block-after-reorg");
    readerReturning((from, to) => chunkFor(from, to, H1));
    await runPipeline(OPTS);
    readerReturning((from, to) => {
      const c = chunkFor(from, to, H2);
      c.logs[0].logIndex = 5;
      return c;
    });
    await runPipeline(OPTS);

    expect(sim.rowsOf(TRANSACTIONS_TABLE)).toHaveLength(1);
    expect(sim.rowsOf(TRANSACTIONS_TABLE)[0].block_hash).toBe(H1);
    const txCoverage = sim.rowsOf("IngestionCoverage").filter((r) => r.target_table === TRANSACTIONS_TABLE);
    expect(String(txCoverage[1].error_message)).toContain("REORG_SUSPECTED: 1 transaction(s)");
  });
});
