/**
 * A chain saves once per table, and reads the coverage ledger once per run.
 *
 * WHY. Each contract used to save its own rows with its own set of statements: a MERGE, two counts
 * and a reorg join per table, and two grade UPDATEs. A normal Celo day touches 16 to 23 contracts,
 * so that was 16 to 23 separate saves into RawLogs and the same into Transactions, each re-reading
 * the same day of the table. BigQuery bills at least 10 MB per table per statement, so the number
 * of statements is the cost. Each contract also read the coverage ledger with a query of its own.
 *
 * WHAT IT IS NOW. The chain collects every contract's rows and saves them once per table, at the
 * end of the read or whenever it holds CHUNK_SIZE_TARGET log rows between chunks. Each contract's
 * own counts come from the keys the save reports back. Grades are raised with one UPDATE per grade
 * per table. The ledger is read once per chain in a daily run. Coverage rows, grades and the resume
 * point stay per contract.
 *
 * Two real Celo seed addresses are used: StaticOracle and Controller. targetsFor sorts by address,
 * so StaticOracle always goes first.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { runPipeline } from "../../src/pipeline.js";
import { stageAndMerge, setCaptureAssurance, ensureInfraTables } from "../../src/bq.js";
import { loadChainCoverage } from "../../src/coverage.js";
import { windowForRows } from "../../src/window.js";
import { log, RUN_ID } from "../../src/log.js";
import {
  CONFIG, NETWORKS, ORACLES, RAW_LOGS_TABLE, RAW_LOGS_SCHEMA, TRANSACTIONS_TABLE,
} from "../../src/config.js";
import {
  setBigQueryClient, setReaderOverride, setRpcTransport, setWorkerRunner, resetAdapters,
} from "../../src/adapters.js";
import { BigQuerySimulator } from "../helpers/bq-simulator.js";
import { makeWireRecorder } from "../helpers/wire-recorder.js";
import {
  rawLogRow, RAW_LOGS_COLUMNS, TRANSACTIONS_COLUMNS, hash32,
} from "../helpers/fixtures.js";
import type { ChunkResult, FetchResult } from "../../src/types.js";

/**
 * The seam for the confirmation of an empty chunk, which is a network probe in production. Left
 * null, the real function runs; a test installs a hook to see what had been recorded when it began.
 */
const confirmation = vi.hoisted(() => ({ hook: null as null | ((...args: any[]) => Promise<any>) }));
vi.mock("../../src/rpc.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/rpc.js")>();
  return {
    ...real,
    confirmEmptyRange: (...args: any[]) =>
      confirmation.hook ? confirmation.hook(...args) : (real.confirmEmptyRange as any)(...args),
  };
});

const CELO_CHAIN_ID = 42220;
/** StaticOracle, the lower address, so the chain's first sink. */
const A = "0x00851a91a3c4e9a4c1b48df827bacc1f884bde28";
/** Controller. */
const B = "0x0be7c592374ee0bd0ccbfc76be758a138bcaec6e";

const FROM = 40_000_000;
const TO = 40_000_010;
const BACKFILL = { mode: "backfill" as const, chains: ["CELO"], addresses: [A, B], fromBlock: FROM, toBlock: TO };
const DAILY = { mode: "daily" as const, chains: ["CELO"], addresses: [A, B] };

/** 2026-06-09 10:13:20 UTC. Every block below carries it. */
const TS = 1_781_000_000;
const TS_ISO = new Date(TS * 1000).toISOString();

let sim: BigQuerySimulator;
let confirmBefore: boolean;
let chunkTargetBefore: number;
let rescanBefore: typeof NETWORKS.CELO.readers.rescanSource;
let oraclesBefore: typeof ORACLES;

beforeEach(() => {
  // These tests are about how a chain saves. A daily run now also re-reads the previous day from
  // Celo's rpc urls (previous-day-rescan.test.ts), which this file has no transport for, so the
  // re-scan is switched off here.
  rescanBefore = NETWORKS.CELO.readers.rescanSource;
  NETWORKS.CELO.readers.rescanSource = null;
  // Likewise the end-of-run check against the contract's own counters (daily-counter-check.test.ts),
  // which asks the contract through a transport this file does not script.
  oraclesBefore = ORACLES.splice(0);
  sim = new BigQuerySimulator();
  sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, []);
  sim.defineTable(TRANSACTIONS_TABLE, TRANSACTIONS_COLUMNS, []);
  setBigQueryClient(sim);
  confirmBefore = CONFIG.CONFIRM_EMPTY_CHUNKS;
  chunkTargetBefore = CONFIG.CHUNK_SIZE_TARGET;
  CONFIG.CONFIRM_EMPTY_CHUNKS = false;
});

afterEach(() => {
  NETWORKS.CELO.readers.rescanSource = rescanBefore;
  ORACLES.push(...oraclesBefore);
  confirmation.hook = null;
  CONFIG.CONFIRM_EMPTY_CHUNKS = confirmBefore;
  CONFIG.CHUNK_SIZE_TARGET = chunkTargetBefore;
  vi.restoreAllMocks();
  resetAdapters();
});

// --------------------------------------------------------------------------------- fixtures

interface Emit { address: string; block: number; tx: string; logIndex?: number; hashSeed?: string }

/** One chunk holding the given logs, with the transactions and blocks they point at. */
function chunkOf(from: number, to: number, emits: Emit[]): ChunkResult {
  const hashOf = (e: Emit) => hash32(e.hashSeed ?? `b${e.block}`);
  const txs = new Map<string, any>();
  const blocks = new Map<number, any>();
  for (const e of emits) {
    if (!txs.has(e.tx)) {
      txs.set(e.tx, {
        hash: hash32(e.tx), blockNumber: e.block, blockHash: hashOf(e), transactionIndex: 0,
        from: "0x0000000000000000000000000000000000000001", to: null, value: "0", nonce: "0",
        gas: "21000", gasUsed: "21000", effectiveGasPrice: "1", input: "0x", kind: 2,
        status: 1, contractAddress: null,
      });
    }
    if (!blocks.has(e.block)) blocks.set(e.block, { number: e.block, hash: hashOf(e), timestamp: TS });
  }
  return {
    fromBlock: from, toBlock: to, ok: true,
    logs: emits.map((e) => ({
      blockNumber: e.block, blockHash: hashOf(e), transactionHash: hash32(e.tx),
      transactionIndex: 0, logIndex: e.logIndex ?? 0, address: e.address,
      data: "0x", topics: [hash32("t0")], removed: false,
    })),
    transactions: [...txs.values()],
    blocks: [...blocks.values()],
    nextBlock: to + 1, archiveHeight: to + 100, rollbackGuard: null,
    sourceKind: "index", sourceId: "hypersync:celo.hypersync.xyz", attempts: [], ms: 1,
  };
}

/** A reader that hands on the given chunks and reports the range as read. Returns what it was asked. */
function readerGiving(
  chunks: ChunkResult[] | ((from: number, to: number) => ChunkResult[]),
  result: Partial<FetchResult> = {},
) {
  const calls: { addresses: string[]; from: number; to: number }[] = [];
  setReaderOverride(async (_n, addresses, from, to, onChunk) => {
    calls.push({ addresses, from, to });
    const list = typeof chunks === "function" ? chunks(from, to) : chunks;
    for (const c of list) await onChunk(c);
    return {
      fromBlock: from, toBlock: to, chunksPlanned: list.length, chunksOk: list.length,
      skipped: [], errors: [], emptyChunks: [],
      logsSeen: list.reduce((n, c) => n + c.logs.length, 0), complete: true,
      sourceKind: "index", sourceId: "hypersync:celo.hypersync.xyz", enumeratingSources: 1,
      headAtCapture: to + 100, rollbackGuards: [],
      ...result,
    } as FetchResult;
  });
  return calls;
}

/** A stored RawLogs row for one of the logs `chunkOf` produces, at the same block hash by default. */
function storedLog(e: Emit, over: Record<string, any> = {}): Record<string, any> {
  return rawLogRow({
    chainId: CELO_CHAIN_ID, blockNumber: e.block, blockTimestamp: TS_ISO,
    blockHash: hash32(e.hashSeed ?? `b${e.block}`), txHash: hash32(e.tx), logIndex: e.logIndex ?? 0,
    contractAddress: e.address, captureId: "earlier-capture", runId: "earlier-run", ...over,
  });
}

/** Same day, one log each, different transactions. */
const ONE_EACH: Emit[] = [
  { address: A, block: FROM + 1, tx: "tx-a" },
  { address: B, block: FROM + 2, tx: "tx-b" },
];

const coverageRows = (grain: string, address: string) =>
  sim.rowsOf("IngestionCoverage").filter((r) =>
    r.target_table === grain && String(r.contract_address).toLowerCase() === address && r.run_id === RUN_ID);

const mergesInto = (table: string) =>
  sim.statements.filter((s) => s.kind === "merge" && new RegExp(`MERGE\\s+\`[^\`]*\\.${table}\`\\s+AS T`).test(s.sql));

/** The coverage ledger a daily run reads: made by the real create statement, then seeded. */
async function seedLedger(rows: Record<string, any>[]) {
  await ensureInfraTables();
  sim.rowsOf("IngestionCoverage").push(...rows);
}

const ledgerRow = (address: string | null, from: number, to: number, over: Record<string, any> = {}) => ({
  capture_id: `seed-${address ?? "none"}-${from}-${to}`, run_id: "seed-run",
  chain_id: CELO_CHAIN_ID, target_table: RAW_LOGS_TABLE, contract_address: address,
  from_block: from, to_block: to, status: "complete", skipped_ranges: "[]",
  started_at: "2026-06-01T00:00:00Z", ...over,
});

// --------------------------------------------------------------------------------- the save

describe("a chain saves once per table, not once per contract", () => {
  it("saves a chain once per table, not once per contract", async () => {
    readerGiving([chunkOf(FROM, TO, ONE_EACH)]);

    const result = await runPipeline(BACKFILL);

    expect(result.failed).toBe(0);
    const merges = sim.statements.filter((s) => s.kind === "merge");
    expect(merges, "one MERGE into RawLogs and one into Transactions, for both contracts together")
      .toHaveLength(2);
    expect(mergesInto(RAW_LOGS_TABLE)).toHaveLength(1);
    expect(mergesInto(TRANSACTIONS_TABLE)).toHaveLength(1);
    expect(sim.rowsOf(RAW_LOGS_TABLE)).toHaveLength(2);
    expect(sim.rowsOf(TRANSACTIONS_TABLE)).toHaveLength(2);
  });

  it("saves only between chunks", async () => {
    // A target of one row makes every chunk a save point. Rows now arrive sink by sink inside a
    // chunk, so a save may fall between chunks and never inside one.
    CONFIG.CHUNK_SIZE_TARGET = 1;
    readerGiving([
      chunkOf(FROM, FROM + 4, [
        { address: A, block: FROM + 1, tx: "tx-a1" }, { address: B, block: FROM + 2, tx: "tx-b1" },
      ]),
      chunkOf(FROM + 5, TO, [
        { address: A, block: FROM + 6, tx: "tx-a2" }, { address: B, block: FROM + 7, tx: "tx-b2" },
      ]),
    ]);

    const result = await runPipeline(BACKFILL);

    expect(result.failed).toBe(0);
    expect(mergesInto(RAW_LOGS_TABLE), "one save per chunk, never one per contract per chunk").toHaveLength(2);
    expect(mergesInto(TRANSACTIONS_TABLE)).toHaveLength(2);
    expect(sim.rowsOf(RAW_LOGS_TABLE)).toHaveLength(4);
  });
});

describe("each contract gets its own counts from the keys the save reports", () => {
  it("gives each contract its own inserted and skipped counts", async () => {
    // Contract A's log is already stored. B's is new.
    sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, [storedLog(ONE_EACH[0])]);
    readerGiving([chunkOf(FROM, TO, ONE_EACH)]);

    await runPipeline(BACKFILL);

    const [a] = coverageRows(RAW_LOGS_TABLE, A);
    const [b] = coverageRows(RAW_LOGS_TABLE, B);
    expect(Number(a.rows_merged)).toBe(1);
    expect(Number(a.rows_inserted), "A's log was already stored").toBe(0);
    expect(Number(b.rows_merged)).toBe(1);
    expect(Number(b.rows_inserted), "B's log was new").toBe(1);
  });

  it("stores a shared transaction once and counts it on both contracts' Transactions rows", async () => {
    // One transaction emitted a log from each contract.
    readerGiving([chunkOf(FROM, TO, [
      { address: A, block: FROM + 1, tx: "shared-tx", logIndex: 0 },
      { address: B, block: FROM + 1, tx: "shared-tx", logIndex: 1 },
    ])]);

    await runPipeline(BACKFILL);

    expect(sim.rowsOf(TRANSACTIONS_TABLE), "the transaction is stored once").toHaveLength(1);
    const [aLogs] = coverageRows(RAW_LOGS_TABLE, A);
    expect(sim.rowsOf(TRANSACTIONS_TABLE)[0].capture_id,
      "and carries the capture of the lowest address that pointed at it").toBe(aLogs.capture_id);
    const [aTx] = coverageRows(TRANSACTIONS_TABLE, A);
    const [bTx] = coverageRows(TRANSACTIONS_TABLE, B);
    // "Transactions this contract's logs point at, and what the save did with them", so a shared
    // one counts for every contract that pointed at it, in both columns.
    expect(Number(aTx.rows_merged)).toBe(1);
    expect(Number(bTx.rows_merged)).toBe(1);
    expect(Number(aTx.rows_inserted)).toBe(1);
    expect(Number(bTx.rows_inserted)).toBe(1);
  });

  it("names a contract's reorg suspects on its own coverage row", async () => {
    // A's log is stored under another block hash, which is what a reorganised range looks like.
    sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, [
      storedLog(ONE_EACH[0], { blockHash: hash32("block-hash-before-reorg") }),
    ]);
    readerGiving([chunkOf(FROM, TO, ONE_EACH)]);

    await runPipeline(BACKFILL);

    const [a] = coverageRows(RAW_LOGS_TABLE, A);
    const [b] = coverageRows(RAW_LOGS_TABLE, B);
    expect(String(a.error_message)).toContain("REORG_SUSPECTED: 1 row(s)");
    expect(String(b.error_message)).not.toContain("REORG_SUSPECTED");
    expect(a.status, "a reorg suspect is reported, it does not fail the capture").toBe("complete");
  });

  it("names both causes of INSERT_COUNT_MISMATCH when the window already holds a duplicate key", async () => {
    // The key is stored twice already. The save counts distinct keys before and rows after, so the
    // two disagree with no other writer involved, and the message must not blame one.
    sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, [storedLog(ONE_EACH[0]), storedLog(ONE_EACH[0])]);
    const errors = vi.spyOn(log, "error");
    readerGiving([chunkOf(FROM, TO, [ONE_EACH[0]])]);

    await runPipeline({ ...BACKFILL, addresses: [A] });

    const message = errors.mock.calls.map((c) => String(c[0])).find((m) => m.includes("INSERT_COUNT_MISMATCH"));
    expect(message, "the mismatch is logged").toBeDefined();
    expect(message).toContain("another writer touched these keys during the save");
    expect(message).toContain("a key was already stored twice in the window");
    expect(message).toContain("duplicate check at the end of the chain's save decides");
  });

  it("logs INSERT_COUNT_MISMATCH when the table gained more rows than the save inserted", async () => {
    // Another writer inserting the same key between the save's two counts is what this guards.
    // The per-contract counts come from keys and stay right; the aggregate gap is logged.
    let injected = false;
    sim.onMergeSnapshotTaken = async () => {
      if (injected) return;
      const staging = [...sim.tables.keys()].find((k) => k.startsWith(`_staging_${RAW_LOGS_TABLE}`));
      if (!staging) return;
      injected = true;
      sim.rowsOf(RAW_LOGS_TABLE).push({ ...sim.rowsOf(staging)[0], capture_id: "another-writer" });
    };
    const errors = vi.spyOn(log, "error");
    readerGiving([chunkOf(FROM, TO, [ONE_EACH[0]])]);

    await runPipeline({ ...BACKFILL, addresses: [A] });

    expect(injected, "precondition: the other writer's row was injected").toBe(true);
    expect(errors.mock.calls.map((c) => String(c[0])).join("\n")).toContain("INSERT_COUNT_MISMATCH");
    const [a] = coverageRows(RAW_LOGS_TABLE, A);
    expect(Number(a.rows_inserted), "this contract's own count comes from its keys").toBe(1);
  });
});

describe("each contract is recorded before the next contract's confirmation starts", () => {
  it("has the first contract's coverage rows in the ledger when the second one's confirmation begins", async () => {
    // A has a log. B gets an empty chunk, so B's verdict runs a confirmation, which is a network
    // probe in production and can take long. A process killed during it must not leave saved rows
    // with no coverage row: the rows of A are in the table by then, so A's coverage has to be too.
    CONFIG.CONFIRM_EMPTY_CHUNKS = true;
    let seenWhenBConfirms: string[] | null = null;
    confirmation.hook = async (_network: unknown, addresses: string[]) => {
      if (String(addresses[0]).toLowerCase() === B) {
        seenWhenBConfirms = sim.rowsOf("IngestionCoverage")
          .filter((r) => r.run_id === RUN_ID)
          .map((r) => `${String(r.contract_address).toLowerCase()}:${r.target_table}`);
      }
      return {
        confirmed: true, reason: "",
        evidence: { grade: "corroborated_absence", cleanEndpoints: 2 },
        probe: { perEndpoint: [], errors: [], zeroLogAnswers: {}, falseZeroSuspects: [] },
      };
    };
    readerGiving([chunkOf(FROM, TO, [ONE_EACH[0]])]);

    const result = await runPipeline(BACKFILL);

    expect(seenWhenBConfirms, "precondition: B's empty chunk was confirmed").not.toBeNull();
    expect(seenWhenBConfirms).toContain(`${A}:${RAW_LOGS_TABLE}`);
    expect(seenWhenBConfirms).toContain(`${A}:${TRANSACTIONS_TABLE}`);
    expect(result.failed).toBe(0);
    expect(coverageRows(RAW_LOGS_TABLE, B)).toHaveLength(1);
  });
});

describe("grades are raised once per grade per table", () => {
  it("raises grades with one UPDATE per grade per table", async () => {
    // Two sources enumerated the range, so both contracts earn grade A.
    readerGiving([chunkOf(FROM, TO, ONE_EACH)], { enumeratingSources: 2 });

    await runPipeline(BACKFILL);

    const updates = sim.statements.filter((s) => s.kind === "update_assurance");
    expect(updates, "one for RawLogs and one for Transactions").toHaveLength(2);
    const [aLogs] = coverageRows(RAW_LOGS_TABLE, A);
    const [bLogs] = coverageRows(RAW_LOGS_TABLE, B);
    for (const u of updates) {
      expect([...(u.params?.captureIds as string[])].sort(), "each names both captures")
        .toEqual([aLogs.capture_id, bLogs.capture_id].sort());
      expect(u.params?.assurance).toBe("A");
    }
    expect(sim.rowsOf(RAW_LOGS_TABLE).map((r) => r.assurance)).toEqual(["A", "A"]);
    expect(sim.rowsOf(TRANSACTIONS_TABLE).map((r) => r.assurance)).toEqual(["A", "A"]);
  });
});

describe("the coverage ledger is read once per chain in a daily run", () => {
  const FRONTIER_A = 50_000_000;
  const FRONTIER_B = 50_005_000;
  const NEW_TO = 50_020_000;
  const TIP = NEW_TO + 5_790;

  beforeEach(() => {
    // The chain tip is the only thing the worker is asked in a daily run with the reader replaced.
    setWorkerRunner(async (req: any) => {
      if (req.op === "height") return { ok: true, height: TIP, ms: 1 };
      throw new Error(`unexpected worker op ${req.op}`);
    });
    // A daily run on Celo also asks every rpc url for the finalized block. Here it is at the margin.
    setRpcTransport(makeWireRecorder({
      answers: { eth_getBlockByNumber: { number: "0x" + NEW_TO.toString(16), hash: hash32("finalized") } },
    }).transport);
  });

  it("reads the ledger once per chain in a daily run", async () => {
    await seedLedger([
      ledgerRow(A, 1, FRONTIER_A),
      ledgerRow(B, 1, FRONTIER_B),
      // A refusal or capability gap names no contract and must never become anybody's coverage.
      ledgerRow(null, 0, 0, { status: "capability_gap" }),
    ]);
    readerGiving((from, to) => [chunkOf(from, to, [
      { address: A, block: FRONTIER_A + 100, tx: "tx-a" },
      { address: B, block: FRONTIER_B + 100, tx: "tx-b" },
    ])]);

    const result = await runPipeline(DAILY);

    expect(result.failed).toBe(0);
    const reads = sim.statements.filter((s) => s.kind === "select_coverage");
    expect(reads, "one ledger read for the chain, not one per contract").toHaveLength(1);
    const [a] = coverageRows(RAW_LOGS_TABLE, A);
    const [b] = coverageRows(RAW_LOGS_TABLE, B);
    expect(Number(a.from_block), "A resumes at its own frontier").toBe(FRONTIER_A);
    expect(Number(b.from_block), "B resumes at its own frontier").toBe(FRONTIER_B);
    expect(Number(a.to_block)).toBe(NEW_TO);
  });

  it("a failed ledger read fails every contract on the chain and reads nothing", async () => {
    const real = sim.query.bind(sim);
    sim.query = async (request) => {
      if (/^\s*SELECT[\s\S]*FROM\s+\S*IngestionCoverage/i.test(request.query)) {
        throw new Error("simulated ledger outage");
      }
      return real(request);
    };
    const calls = readerGiving([]);

    const result = await runPipeline(DAILY);

    expect(calls, "nothing is read when the ledger cannot be").toHaveLength(0);
    expect(result.summary.problems, "one failed unit per target").toHaveLength(2);
    expect(result.summary.problems.every((u) => u.kind === "failed")).toBe(true);
    expect(result.failed).toBe(2);
    expect(result.summary.problems.map((u) => u.detail).join(" | ")).toContain("simulated ledger outage");
    expect(sim.rowsOf("IngestionCoverage").filter((r) => r.run_id === RUN_ID),
      "no coverage row is written: nothing was read, so nothing is claimed").toHaveLength(0);
  });

  it("names the failed ledger read as COVERAGE_READ_FAILED on each target", async () => {
    const real = sim.query.bind(sim);
    sim.query = async (request) => {
      if (/^\s*SELECT[\s\S]*FROM\s+\S*IngestionCoverage/i.test(request.query)) {
        throw new Error("simulated ledger outage");
      }
      return real(request);
    };
    readerGiving([]);

    const result = await runPipeline(DAILY);

    const details = result.summary.problems.map((u) => u.detail);
    expect(details).toHaveLength(2);
    for (const d of details) expect(d).toContain("COVERAGE_READ_FAILED: simulated ledger outage");
    expect(details.some((d) => d.includes(A))).toBe(true);
    expect(details.some((d) => d.includes(B))).toBe(true);
  });
});

describe("a save that throws", () => {
  const failTheMerge = () => {
    const real = sim.query.bind(sim);
    sim.query = async (request) => {
      if (/^\s*MERGE\s/i.test(request.query)) throw new Error("simulated save outage");
      return real(request);
    };
  };

  it("a save that throws records every contract incomplete", async () => {
    failTheMerge();
    readerGiving([chunkOf(FROM, TO, ONE_EACH)]);

    const result = await runPipeline(BACKFILL);

    // At least the two contracts. The duplicate check adds its own failed unit, because the save
    // recorded the days it offered rows on before it threw and the check then finds nothing there.
    expect(result.failed).toBeGreaterThanOrEqual(2);
    for (const address of [A, B]) {
      const [row] = coverageRows(RAW_LOGS_TABLE, address);
      expect(row.status).toBe("incomplete");
      expect(String(row.error_message)).toContain("CAPTURE_THREW");
      expect(String(row.error_message)).toContain("simulated save outage");
      expect(Number(row.rows_inserted)).toBe(0);
    }
  });

  it("names the failed save as SAVE_FAILED on every contract", async () => {
    failTheMerge();
    readerGiving([chunkOf(FROM, TO, ONE_EACH)]);

    await runPipeline(BACKFILL);

    for (const address of [A, B]) {
      expect(String(coverageRows(RAW_LOGS_TABLE, address)[0].error_message))
        .toContain("SAVE_FAILED: simulated save outage");
    }
  });
});

// ------------------------------------------------------------ recovery after a partial save

describe("recovery after a save that committed only part of its work", () => {
  // A and B each emit a log of their own, and one transaction carries a log from each of them.
  const SHARED = "shared-tx";
  const PARTIAL: Emit[] = [
    { address: A, block: FROM + 1, tx: "tx-a" },
    { address: A, block: FROM + 3, tx: SHARED, logIndex: 0 },
    { address: B, block: FROM + 3, tx: SHARED, logIndex: 1 },
    { address: B, block: FROM + 2, tx: "tx-b" },
  ];

  /**
   * Make one statement throw until `clear` is called. `shouldFail` sees the SQL and may count, so a
   * test can fail "the second RawLogs MERGE" and not only the first.
   */
  function failStatement(shouldFail: (sql: string) => boolean, message: string) {
    const real = sim.query.bind(sim);
    let armed = true;
    sim.query = async (request) => {
      if (armed && shouldFail(request.query)) throw new Error(message);
      return real(request);
    };
    return { clear: () => { armed = false; } };
  }

  const isMergeInto = (table: string) => (sql: string) =>
    new RegExp(`^\\s*MERGE\\s+\`[^\`]*\\.${table}\`\\s+AS T`).test(sql);
  const isCountOver = (table: string) => (sql: string) =>
    new RegExp(`COUNT\\(\\*\\) AS n\\s+FROM\\s+\`[^\`]*\\.${table}\``).test(sql);

  /** One row per key in both tables, read from the simulator itself and not from the pipeline. */
  const noDuplicates = () => {
    expect(sim.distinctKeys(RAW_LOGS_TABLE, ["chain_id", "tx_hash", "log_index"]).size,
      "RawLogs: one row per key").toBe(sim.rowsOf(RAW_LOGS_TABLE).length);
    expect(sim.distinctKeys(TRANSACTIONS_TABLE, ["chain_id", "tx_hash"]).size,
      "Transactions: one row per key").toBe(sim.rowsOf(TRANSACTIONS_TABLE).length);
  };
  const checks = () => sim.statements.filter((s) => s.kind === "duplicate_report").length;
  const problemText = (result: Awaited<ReturnType<typeof runPipeline>>) =>
    result.summary.problems.map((u) => u.detail).join(" | ");
  /** The run's own duplicate check: it ran, and it found no duplicate key. */
  const duplicateCheckClean = (result: Awaited<ReturnType<typeof runPipeline>>, checksBefore: number) => {
    expect(checks(), "the chain's duplicate check ran in this run").toBeGreaterThan(checksBefore);
    expect(problemText(result)).not.toContain("DUPLICATE_KEYS");
  };

  it("keeps RawLogs rows and the counts when the Transactions MERGE throws, and a re-run completes without duplicates", async () => {
    const fault = failStatement(isMergeInto(TRANSACTIONS_TABLE), "simulated Transactions outage");
    readerGiving([chunkOf(FROM, TO, PARTIAL)]);

    const first = await runPipeline(BACKFILL);

    // The RawLogs save had committed, and its counts were taken from it before the next save threw.
    expect(sim.rowsOf(RAW_LOGS_TABLE), "the RawLogs rows are stored").toHaveLength(4);
    expect(sim.rowsOf(TRANSACTIONS_TABLE)).toHaveLength(0);
    for (const address of [A, B]) {
      const rows = coverageRows(RAW_LOGS_TABLE, address);
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe("incomplete");
      expect(String(rows[0].error_message)).toContain("SAVE_FAILED: simulated Transactions outage");
      expect(Number(rows[0].rows_inserted), "what the RawLogs save reported is kept").toBe(2);
      expect(Number(rows[0].rows_merged)).toBe(2);
    }
    expect(first.failed).toBeGreaterThanOrEqual(2);
    expect(problemText(first)).not.toContain("DUPLICATE_KEYS");
    noDuplicates();

    // Run again with the fault gone.
    fault.clear();
    const before = checks();
    readerGiving([chunkOf(FROM, TO, PARTIAL)]);
    const second = await runPipeline(BACKFILL);

    expect(second.failed).toBe(0);
    duplicateCheckClean(second, before);
    noDuplicates();
    expect(sim.rowsOf(RAW_LOGS_TABLE)).toHaveLength(4);
    expect(sim.rowsOf(TRANSACTIONS_TABLE), "tx-a, the shared one, and tx-b, each once").toHaveLength(3);
    for (const address of [A, B]) {
      const [, again] = coverageRows(RAW_LOGS_TABLE, address);
      expect(again.status).toBe("complete");
      expect(Number(again.rows_inserted), "the logs were already there").toBe(0);
      expect(Number(again.rows_merged)).toBe(2);
      const [txAgain] = coverageRows(TRANSACTIONS_TABLE, address);
      expect(txAgain.status).toBe("complete");
      // Two transactions each, one of them the shared one, and every one of them new this time.
      expect(Number(txAgain.rows_merged)).toBe(2);
      expect(Number(txAgain.rows_inserted)).toBe(2);
    }
  });

  it("reports unknown counts as zero when the count after the MERGE throws, and a re-run skips the stored rows", async () => {
    // The RawLogs MERGE really inserted its rows, and the count that would say how many failed. The
    // save throws before it returns anything, so the contract's coverage row carries what earlier
    // completed saves reported, which here is nothing: rows_inserted 0 and rows_merged 0.
    const fault = failStatement(isCountOver(RAW_LOGS_TABLE), "simulated count outage");
    readerGiving([chunkOf(FROM, TO, PARTIAL)]);

    const first = await runPipeline(BACKFILL);

    expect(sim.rowsOf(RAW_LOGS_TABLE), "the rows really were inserted").toHaveLength(4);
    expect(sim.rowsOf(TRANSACTIONS_TABLE), "the Transactions save never started").toHaveLength(0);
    for (const address of [A, B]) {
      const [row] = coverageRows(RAW_LOGS_TABLE, address);
      expect(row.status).toBe("incomplete");
      expect(String(row.error_message)).toContain("SAVE_FAILED: simulated count outage");
      expect(Number(row.rows_inserted), "unknown, so only what earlier saves reported: nothing").toBe(0);
      expect(Number(row.rows_merged)).toBe(0);
    }
    expect(problemText(first)).not.toContain("DUPLICATE_KEYS");
    noDuplicates();

    fault.clear();
    const before = checks();
    readerGiving([chunkOf(FROM, TO, PARTIAL)]);
    const second = await runPipeline(BACKFILL);

    expect(second.failed).toBe(0);
    duplicateCheckClean(second, before);
    noDuplicates();
    expect(sim.rowsOf(RAW_LOGS_TABLE)).toHaveLength(4);
    expect(sim.rowsOf(TRANSACTIONS_TABLE)).toHaveLength(3);
    for (const address of [A, B]) {
      const [, again] = coverageRows(RAW_LOGS_TABLE, address);
      expect(again.status).toBe("complete");
      expect(Number(again.rows_merged), "both of its logs were offered").toBe(2);
      expect(Number(again.rows_inserted), "and both were already stored, so skipped").toBe(0);
    }
  });

  it("keeps the first save's counts when a later save in the same run throws, and a re-run completes without duplicates", async () => {
    // A target of one row saves after every chunk. The first chunk saves in full; the second chunk's
    // RawLogs MERGE throws.
    CONFIG.CHUNK_SIZE_TARGET = 1;
    let rawLogsMerges = 0;
    const fault = failStatement((sql) => isMergeInto(RAW_LOGS_TABLE)(sql) && ++rawLogsMerges === 2,
      "simulated second save outage");
    const twoChunks = () => [
      chunkOf(FROM, FROM + 4, [
        { address: A, block: FROM + 1, tx: "tx-a1" },
        { address: A, block: FROM + 2, tx: SHARED, logIndex: 0 },
        { address: B, block: FROM + 2, tx: SHARED, logIndex: 1 },
        { address: B, block: FROM + 3, tx: "tx-b1" },
      ]),
      chunkOf(FROM + 5, TO, [
        { address: A, block: FROM + 6, tx: "tx-a2" },
        { address: B, block: FROM + 7, tx: "tx-b2" },
      ]),
    ];
    readerGiving(twoChunks());

    const first = await runPipeline(BACKFILL);

    expect(rawLogsMerges, "the second RawLogs save is the one that failed").toBe(2);
    expect(sim.rowsOf(RAW_LOGS_TABLE), "the first chunk's logs are stored, the second's are not").toHaveLength(4);
    expect(sim.rowsOf(TRANSACTIONS_TABLE), "and so are the first chunk's transactions").toHaveLength(3);
    for (const address of [A, B]) {
      const [row] = coverageRows(RAW_LOGS_TABLE, address);
      expect(row.status).toBe("incomplete");
      expect(String(row.error_message)).toContain("SAVE_FAILED: simulated second save outage");
      expect(Number(row.rows_inserted), "the first save's count is kept").toBe(2);
      expect(Number(row.rows_merged)).toBe(2);
    }
    expect(problemText(first)).not.toContain("DUPLICATE_KEYS");
    noDuplicates();

    fault.clear();
    const before = checks();
    readerGiving(twoChunks());
    const second = await runPipeline(BACKFILL);

    expect(second.failed).toBe(0);
    duplicateCheckClean(second, before);
    noDuplicates();
    expect(sim.rowsOf(RAW_LOGS_TABLE)).toHaveLength(6);
    expect(sim.rowsOf(TRANSACTIONS_TABLE), "tx-a1, the shared one, tx-b1, tx-a2 and tx-b2").toHaveLength(5);
    for (const address of [A, B]) {
      const [, again] = coverageRows(RAW_LOGS_TABLE, address);
      expect(again.status).toBe("complete");
      expect(Number(again.rows_merged), "three logs offered across the two saves").toBe(3);
      expect(Number(again.rows_inserted), "the two from the first chunk were skipped, one is new").toBe(1);
    }
  });
});

// ----------------------------------------------------- the simulator models each new statement

describe("CONTROL: the simulator models each statement shape this change added", () => {
  const key = (txSeed: string, logIndex = 0) => `${CELO_CHAIN_ID}|${hash32(txSeed)}|${logIndex}`;
  const row = (txSeed: string, over: Record<string, any> = {}) => rawLogRow({
    chainId: CELO_CHAIN_ID, txHash: hash32(txSeed), blockTimestamp: TS_ISO, ...over,
  });
  const save = (offered: Record<string, any>[]) =>
    stageAndMerge(RAW_LOGS_TABLE, offered, RAW_LOGS_SCHEMA, "run-control", windowForRows(offered)!);

  it("the before statement returns the keys stored inside the window and none outside it", async () => {
    const inside = row("held-inside");
    const outside = row("held-outside", { blockTimestamp: "2026-06-04T10:00:00.000Z" });
    sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, [{ ...inside }, { ...outside }]);

    const r = await save([row("held-inside"), row("held-outside"), row("brand-new")]);

    expect([...r.presentKeys]).toEqual([key("held-inside")]);
    expect(r.skipped).toBe(1);
    const before = sim.statements.filter((s) => s.kind === "select_present_keys");
    expect(before).toHaveLength(1);
    expect(before[0].sql, "it selects keys, not a count").not.toMatch(/COUNT\(\*\)/);
    expect(before[0].sql).toMatch(/SELECT\s+T\.chain_id/);
  });

  it("the reorg statement returns the keys under another block hash, inside the window only", async () => {
    sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, [
      row("same-hash", { blockHash: hash32("h-same") }),
      row("moved", { blockHash: hash32("h-old") }),
      row("moved-outside", { blockHash: hash32("h-old"), blockTimestamp: "2026-06-04T10:00:00.000Z" }),
    ]);

    const r = await save([
      row("same-hash", { blockHash: hash32("h-same") }),
      row("moved", { blockHash: hash32("h-new") }),
      row("moved-outside", { blockHash: hash32("h-new") }),
    ]);

    expect([...r.reorgKeys]).toEqual([key("moved")]);
    expect(r.reorgSuspects).toBe(1);
    const joins = sim.statements.filter((s) => s.kind === "select_reorg_keys");
    expect(joins).toHaveLength(1);
    expect(joins[0].sql).not.toMatch(/COUNT\(\*\)/);
  });

  it("a key BigQuery hands back as a string is the same key as the number that was offered", async () => {
    // INT64 can arrive as a string. The key is built with String() from both sides.
    sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, [
      { ...row("as-text"), chain_id: String(CELO_CHAIN_ID), log_index: "0" },
    ]);

    const r = await save([row("as-text")]);

    expect([...r.presentKeys]).toEqual([key("as-text")]);
    expect(r.inserted).toBe(0);
    expect(r.skipped).toBe(1);
  });

  it("the grade UPDATE raises the rows of the named captures in the window and no others", async () => {
    const graded = (capture: string, over: Record<string, any> = {}) => row(`g-${capture}`, { captureId: capture, ...over });
    sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, [
      graded("c1"), graded("c2"), graded("c3"),
      graded("c1", { blockTimestamp: "2026-06-04T10:00:00.000Z" }),
    ]);
    const window = windowForRows([row("anything")])!;

    await setCaptureAssurance(RAW_LOGS_TABLE, ["c1", "c2"], "A", window);

    expect(sim.rowsOf(RAW_LOGS_TABLE).map((r) => `${r.capture_id}:${r.assurance}`))
      .toEqual(["c1:A", "c2:A", "c3:C", "c1:C"]);
    const [update] = sim.statements.filter((s) => s.kind === "update_assurance");
    expect(update.sql).toContain("IN UNNEST(@captureIds)");
    expect(update.params).toEqual({ assurance: "A", captureIds: ["c1", "c2"] });
  });

  it("the chain's ledger read returns every contract's rows, grouped by lowercase address, none without one", async () => {
    await seedLedger([
      ledgerRow(A, 1, 100),
      ledgerRow(A, 101, 200),
      ledgerRow(B.toUpperCase().replace("0X", "0x"), 1, 300),
      ledgerRow(null, 0, 0, { status: "capability_gap" }),
      ledgerRow(A, 1, 50, { chain_id: 50 }),
      ledgerRow(A, 1, 60, { target_table: TRANSACTIONS_TABLE }),
    ]);

    const byAddress = await loadChainCoverage(CELO_CHAIN_ID, RAW_LOGS_TABLE);

    expect([...byAddress.keys()].sort()).toEqual([A, B]);
    expect(byAddress.get(A)!.map((c) => [c.fromBlock, c.toBlock])).toEqual([[1, 100], [101, 200]]);
    expect(byAddress.get(B)!.map((c) => [c.fromBlock, c.toBlock])).toEqual([[1, 300]]);
    const reads = sim.statements.filter((s) => s.kind === "select_coverage");
    expect(reads).toHaveLength(1);
    expect(reads[0].params, "no address is asked for").toEqual({ chainId: CELO_CHAIN_ID, targetTable: RAW_LOGS_TABLE });
    expect(reads[0].sql).toMatch(/contract_address\s+IS\s+NOT\s+NULL/);
  });

  it("the simulator drops rows with no contract address only when the statement says so", async () => {
    await seedLedger([ledgerRow(A, 1, 100), ledgerRow(null, 0, 0, { status: "capability_gap" })]);
    const select = (extra: string) => sim.query({
      query: `SELECT capture_id, contract_address, from_block\n FROM \`p.d.IngestionCoverage\`\n WHERE chain_id = @chainId ${extra}`,
      params: { chainId: CELO_CHAIN_ID },
    });

    const [without] = await select("");
    const [withFilter] = await select("AND contract_address IS NOT NULL");

    expect(without).toHaveLength(2);
    expect(withFilter).toHaveLength(1);
  });
});
