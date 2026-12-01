/**
 * `repair` names what did not come out clean.
 *
 * WHY. Repair used to return one boolean, and the CLI turned any `false` into "repair did not bring
 * every open coverage gap under a clean capture" in Slack and in PipelineRuns. When the gaps closed
 * and the duplicate check failed instead, that message pointed at the wrong cause, and the real
 * one (DUPLICATE_CHECK_FAILED, with its table, window and error) stayed only in the logs.
 *
 * The contract reconciliation at the end of repair reads the chain over RPC, which no unit test
 * reaches, so it is stubbed here to report nothing to compare.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("../../src/reconcile.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/reconcile.js")>()),
  reconcileDaily: async () => null,
}));

import { runRepair } from "../../src/repair.js";
import { RAW_LOGS_TABLE, TRANSACTIONS_TABLE } from "../../src/config.js";
import { setBigQueryClient, setReaderOverride, setNotifier, resetAdapters } from "../../src/adapters.js";
import { BigQuerySimulator } from "../helpers/bq-simulator.js";
import {
  rawLogRow, RAW_LOGS_COLUMNS, TRANSACTIONS_COLUMNS, XDC_CHAIN_ID, hash32,
} from "../helpers/fixtures.js";
import type { ChunkResult, FetchResult } from "../../src/types.js";

const AVATAR = "0x21eac3fe218307bee0463f77ebca3b50f452c0ce";
const OPTS = { mode: "repair" as const, chains: ["XDC"], addresses: [AVATAR] };
/** 2026-06-09 10:13:20 UTC. */
const SAVED_TS = 1_781_000_000;
const SAVED_DAY = "2026-06-09";
const GAPS_NOT_CLOSED = "repair did not bring every open coverage gap under a clean capture";

let sim: BigQuerySimulator;
let alerts: string[];

beforeEach(() => {
  sim = new BigQuerySimulator();
  sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, []);
  sim.defineTable(TRANSACTIONS_TABLE, TRANSACTIONS_COLUMNS, []);
  // A coverage row recording the range as incomplete is what makes repair re-read it.
  sim.defineTable("IngestionCoverage", ["capture_id", "run_id", "chain_id", "target_table",
    "contract_address", "from_block", "to_block", "status", "skipped_ranges", "started_at"], [{
    capture_id: "earlier", run_id: "earlier-run", chain_id: XDC_CHAIN_ID, target_table: RAW_LOGS_TABLE,
    contract_address: AVATAR, from_block: 100_000_000, to_block: 100_000_010,
    status: "incomplete", skipped_ranges: "[]", started_at: "2026-06-09T00:00:00Z",
  }]);
  setBigQueryClient(sim);
  alerts = [];
  setNotifier({ post: async (payload: Record<string, any>) => { alerts.push(JSON.stringify(payload)); } });
  setReaderOverride(async (_n, _a, from, to, onChunk) => {
    await onChunk(chunkFor(from, to));
    return {
      fromBlock: from, toBlock: to, chunksPlanned: 1, chunksOk: 1,
      skipped: [], errors: [], emptyChunks: [], logsSeen: 1, complete: true,
      sourceKind: "index", sourceId: "hypersync:xdc", enumeratingSources: 1,
      headAtCapture: to + 100, rollbackGuards: [],
    } as FetchResult;
  });
});

afterEach(() => resetAdapters());

function chunkFor(from: number, to: number): ChunkResult {
  return {
    fromBlock: from, toBlock: to, ok: true,
    logs: [{
      blockNumber: from, blockHash: hash32(`b${from}`), transactionHash: hash32("new-tx"),
      transactionIndex: 0, logIndex: 0, address: AVATAR,
      data: "0x", topics: [hash32("t0")], removed: false,
    }],
    transactions: [{
      hash: hash32("new-tx"), blockNumber: from, blockHash: hash32(`b${from}`), transactionIndex: 0,
      from: "0x0000000000000000000000000000000000000001", to: null, value: "0", nonce: "0",
      gas: "21000", gasUsed: "21000", effectiveGasPrice: "1", input: "0x", kind: 2,
      status: 1, contractAddress: null,
    }],
    blocks: [{ number: from, hash: hash32(`b${from}`), timestamp: SAVED_TS }],
    nextBlock: to + 1, archiveHeight: to + 100, rollbackGuard: null,
    sourceKind: "index", sourceId: "hypersync:xdc", attempts: [], ms: 1,
  };
}

describe("repair reports what did not come out clean", () => {
  it("is clean when the gap closes and the check finds nothing", async () => {
    const report = await runRepair(OPTS);

    expect(report.outcome).toBe("clean");
  });

  it("names a duplicate check that could not run, not the gaps it did close", async () => {
    const real = sim.query.bind(sim);
    sim.query = async (request) => {
      if (/AS distinct_keys/.test(request.query)) throw new Error("simulated query failure");
      return real(request);
    };

    const report = await runRepair(OPTS);

    expect(report.outcome).toBe("finding");
    expect(report.summary).toContain("DUPLICATE_CHECK_FAILED");
    expect(report.summary).toContain(RAW_LOGS_TABLE);
    expect(report.summary).toContain("simulated query failure");
    expect(report.summary, "the gap closed, so the summary must not say it did not").not.toContain(GAPS_NOT_CLOSED);
  });

  it("names a duplicate found on the days the repair wrote", async () => {
    const key = { txHash: hash32("dup-tx"), logIndex: 0, chainId: XDC_CHAIN_ID, blockNumber: 99_999_000, blockTimestamp: `${SAVED_DAY}T09:00:00.000Z`, contractAddress: AVATAR };
    sim.defineTable(RAW_LOGS_TABLE, RAW_LOGS_COLUMNS, [rawLogRow(key), rawLogRow(key)]);

    const report = await runRepair(OPTS);

    expect(report.outcome).toBe("finding");
    expect(report.summary).toContain("DUPLICATE_KEYS");
    expect(report.summary).not.toContain(GAPS_NOT_CLOSED);
    expect(alerts.find((a) => a.includes("Duplicate") && a.includes(RAW_LOGS_TABLE))).toBeDefined();
  });

  it("still says so when a gap stays open", async () => {
    setReaderOverride(async (_n, _a, from, to) => ({
      fromBlock: from, toBlock: to, chunksPlanned: 1, chunksOk: 0,
      skipped: [[from, to]], errors: [`chunk ${from}..${to}: simulated failure`], emptyChunks: [],
      logsSeen: 0, complete: false, sourceKind: "index", sourceId: "hypersync:xdc",
      enumeratingSources: 1, headAtCapture: to + 100, rollbackGuards: [],
    } as FetchResult));

    const report = await runRepair(OPTS);

    expect(report.outcome).toBe("finding");
    expect(report.summary).toContain(GAPS_NOT_CLOSED);
  });
});
