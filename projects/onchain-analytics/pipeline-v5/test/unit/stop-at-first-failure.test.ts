/**
 * A read stops at the first chunk that fails, and nothing after that chunk is written.
 *
 * WHY. Before this rule a failed chunk was recorded in `skipped` and the reader carried on, so the
 * blocks after the failure were read and written while the blocks of the failed chunk were not.
 * The coverage ledger already kept the next run's resume point below the hole, so no data was lost
 * for good, but the table held later days with an unread gap under them until a later run filled
 * it. The rule agreed for the daily save is that an import which fails does not go on to import
 * later blocks.
 *
 * WHAT IS STILL WRITTEN. Chunks BEFORE the failure were read cleanly and are earlier blocks, so
 * they are written as before. The capture is recorded incomplete and the next run starts again
 * from the last clean capture, which re-reads them; that is safe because the write path matches on
 * the row's key.
 *
 * WHY THE REMAINING CHUNKS ARE LISTED AS SKIPPED RATHER THAN DROPPED. `projectFetchResult` in
 * batch.ts decides each contract's completeness from the skipped ranges its own range overlaps.
 * A reader that simply stopped would leave a contract whose range lies wholly after the failure
 * with no overlapping skip, and that contract would be recorded complete without being read.
 */

import { describe, it, expect, afterEach } from "vitest";
import { fetchRange as hsFetchRange } from "../../src/hypersync.js";
import { rpcFetchRange } from "../../src/reader.js";
import { projectFetchResult } from "../../src/batch.js";
import { runPipeline } from "../../src/pipeline.js";
import { NETWORKS } from "../../src/config.js";
import {
  setWorkerRunner, setRpcTransport, setBigQueryClient, resetAdapters,
} from "../../src/adapters.js";
import { makeWireRecorder } from "../helpers/wire-recorder.js";
import { BigQuerySimulator } from "../helpers/bq-simulator.js";
import { RAW_LOGS_COLUMNS, TRANSACTIONS_COLUMNS, hash32 } from "../helpers/fixtures.js";
import type { ChunkResult } from "../../src/types.js";

const XDC = NETWORKS.XDC;
const ETH = NETWORKS.ETHEREUM;

/** A real XDC contract from the shipped seed, so the pipeline-level test passes release scope. */
const AVATAR = "0x21eac3fe218307bee0463f77ebca3b50f452c0ce";

afterEach(() => resetAdapters());

/** Three consecutive chunks of a chain's own chunk size, starting at `start`. */
function threeChunks(start: number, size: number): [number, number][] {
  return [0, 1, 2].map((i) => [start + i * size, start + (i + 1) * size - 1] as [number, number]);
}

/** One log, its transaction and its block, in the shape the index worker returns. */
function indexAnswer(req: any, block: number, seed: string, address = AVATAR): Record<string, any> {
  return {
    ok: true, ms: 1,
    nextBlock: req.toBlock, archiveHeight: req.toBlock + 500, rollbackGuard: null,
    logs: [{
      blockNumber: block, blockHash: hash32(`b${block}`), transactionHash: hash32(seed),
      transactionIndex: 0, logIndex: 0, address, data: "0x", topics: [hash32("t0")], removed: false,
    }],
    transactions: [{
      hash: hash32(seed), blockNumber: block, blockHash: hash32(`b${block}`), transactionIndex: 0,
      from: "0x0000000000000000000000000000000000000001", to: address, value: "0", nonce: "0",
      gas: "21000", gasUsed: "21000", effectiveGasPrice: "1", input: "0x", kind: 2,
      status: 1, contractAddress: null,
    }],
    blocks: [{ number: block, hash: hash32(`b${block}`), timestamp: 1_781_000_000 + (block % 100_000) }],
  };
}

describe("the index reader stops at the first failed chunk", () => {
  it("never requests, and never hands on, a chunk after the one that failed", async () => {
    const [c1, c2, c3] = threeChunks(1_000, XDC.chunkBlocks);
    const requested: number[] = [];
    setWorkerRunner(async (req: any) => {
      requested.push(req.fromBlock);
      if (req.fromBlock === c2[0]) return { ok: false, error: "simulated worker failure", ms: 1 };
      return indexAnswer(req, req.fromBlock, `tx${req.fromBlock}`);
    });
    const handedOn: ChunkResult[] = [];

    const result = await hsFetchRange(XDC, [AVATAR], c1[0], c3[1], async (c) => { handedOn.push(c); });

    expect(requested, "the chunk after the failure must not even be requested").toEqual([c1[0], c2[0]]);
    expect(handedOn.map((c) => [c.fromBlock, c.toBlock]), "only the chunk before the failure is written")
      .toEqual([c1]);
    expect(result.skipped, "the failed chunk and every chunk after it are recorded as not read")
      .toEqual([c2, c3]);
    expect(result.chunksPlanned).toBe(3);
    expect(result.chunksOk).toBe(1);
    expect(result.complete).toBe(false);
    expect(result.errors.join(" | ")).toContain("STOPPED_AT_FIRST_FAILURE");
  });
});

describe("the JSON-RPC reader stops at the first failed chunk", () => {
  // The reader has three separate ways to fail a chunk, and each one has to stop the read.
  const failures = [
    { how: "every endpoint fails the log query", expect: "every endpoint failed" },
    { how: "an answer reaches the per-response cap", expect: "may be truncated" },
    { how: "a block lookup fails during hydration", expect: "HYDRATION_FAILED" },
  ] as const;

  it.each(failures)("stops when $how, and never queries or hands on a later chunk", async ({ how, expect: reason }) => {
    const [c1, c2, c3] = threeChunks(21_000_000, ETH.chunkBlocks);
    const hex = (n: number) => "0x" + n.toString(16);
    const logAt = (block: number, seed: string) => ({
      blockNumber: hex(block), blockHash: hash32(`b${block}`), transactionHash: hash32(seed),
      transactionIndex: "0x0", logIndex: "0x0", address: "0x" + "11".repeat(20),
      data: "0x", topics: [hash32("t0")], removed: false,
    });
    // The cap is set to 2 only for the truncation case; chunk 2 then returns 2 logs, the others 1.
    const network = how === failures[1].how
      ? { ...ETH, readers: { ...ETH.readers, rpcLogResultCap: 2 } }
      : ETH;
    const recorder = makeWireRecorder({
      answers: {
        eth_blockNumber: hex(c3[1] + 500),
        eth_getLogs: (params: unknown[]) => {
          const from = Number((params[0] as { fromBlock: string }).fromBlock);
          if (from === c2[0] && how === failures[0].how) return "not a list of logs";
          if (from === c2[0] && how === failures[1].how) return [logAt(from, `tx${from}a`), logAt(from + 1, `tx${from}b`)];
          return [logAt(from, `tx${from}`)];
        },
        eth_getBlockByNumber: (params: unknown[]) => {
          const block = Number(params[0]);
          // A null block is a negative the reader retries on every endpoint, then fails on.
          if (block === c2[0] && how === failures[2].how) return null;
          return { number: params[0], hash: hash32(`b${block}`), timestamp: "0x68000000" };
        },
        eth_getTransactionByHash: (params: unknown[]) => ({
          hash: params[0], blockNumber: hex(c1[0]), blockHash: hash32(`b${c1[0]}`),
          transactionIndex: "0x0", from: "0x" + "22".repeat(20), to: "0x" + "11".repeat(20),
          value: "0x0", nonce: "0x1", gas: "0x5208", input: "0x", type: "0x2",
        }),
        eth_getTransactionReceipt: {
          status: "0x1", gasUsed: "0x5208", effectiveGasPrice: "0x1", contractAddress: null,
        },
      },
    });
    setRpcTransport(recorder.transport);
    const handedOn: ChunkResult[] = [];

    const result = await rpcFetchRange(network, ["0x" + "11".repeat(20)], c1[0], c3[1],
      async (c) => { handedOn.push(c); });

    const queriedFrom = [...new Set(recorder.of("eth_getLogs")
      .map((call) => Number((call.params[0] as { fromBlock: string }).fromBlock)))];
    expect(queriedFrom, "the chunk after the failure must not even be queried").toEqual([c1[0], c2[0]]);
    expect(handedOn.map((c) => [c.fromBlock, c.toBlock])).toEqual([c1]);
    expect(result.skipped).toEqual([c2, c3]);
    expect(result.chunksOk).toBe(1);
    expect(result.complete).toBe(false);
    expect(result.errors[0]).toContain(reason);
    expect(result.errors.join(" | ")).toContain("STOPPED_AT_FIRST_FAILURE");
  });
});

describe("a failure in the last chunk", () => {
  it("records only that chunk, because nothing comes after it", async () => {
    const [c1, c2, c3] = threeChunks(1_000, XDC.chunkBlocks);
    setWorkerRunner(async (req: any) => req.fromBlock === c3[0]
      ? { ok: false, error: "simulated worker failure", ms: 1 }
      : indexAnswer(req, req.fromBlock, `tx${req.fromBlock}`));
    const handedOn: ChunkResult[] = [];

    const result = await hsFetchRange(XDC, [AVATAR], c1[0], c3[1], async (c) => { handedOn.push(c); });

    expect(handedOn.map((c) => [c.fromBlock, c.toBlock])).toEqual([c1, c2]);
    expect(result.skipped).toEqual([c3]);
    expect(result.chunksOk).toBe(2);
    expect(result.complete).toBe(false);
    expect(result.errors.join(" | ")).not.toContain("STOPPED_AT_FIRST_FAILURE");
  });
});

describe("each contract in a batched read gets the verdict its own range earned", () => {
  it("projects the unread chunks onto a contract whose range lies after the failure", async () => {
    // The guard on the reason the remaining chunks are LISTED. A reader that stopped without
    // listing them would leave this contract with no overlapping skip, and it would be recorded
    // complete over blocks nobody read.
    const [c1, c2, c3] = threeChunks(1_000, XDC.chunkBlocks);
    setWorkerRunner(async (req: any) => req.fromBlock === c2[0]
      ? { ok: false, error: "simulated worker failure", ms: 1 }
      : indexAnswer(req, req.fromBlock, `tx${req.fromBlock}`));
    const chunkRanges: [number, number][] = [];

    const fetch = await hsFetchRange(XDC, [AVATAR], c1[0], c3[1],
      async (c) => { chunkRanges.push([c.fromBlock, c.toBlock]); });
    for (const s of fetch.skipped) chunkRanges.push(s);

    const late = projectFetchResult(fetch, { address: AVATAR, fromBlock: c3[0], toBlock: c3[1] },
      chunkRanges, { logsSeen: 0, emptyChunks: [] });

    expect(late.complete).toBe(false);
    expect(late.skipped).toEqual([c3]);
    expect(late.chunksOk).toBe(0);

    // The other two shapes. A contract wholly before the failure was read cleanly and is complete;
    // one spanning it is incomplete over exactly the chunks it did not get.
    const early = projectFetchResult(fetch, { address: AVATAR, fromBlock: c1[0], toBlock: c1[1] },
      chunkRanges, { logsSeen: 1, emptyChunks: [] });
    expect(early.complete).toBe(true);
    expect(early.skipped).toEqual([]);
    expect(early.errors).toEqual([]);

    const spanning = projectFetchResult(fetch, { address: AVATAR, fromBlock: c1[0], toBlock: c3[1] },
      chunkRanges, { logsSeen: 1, emptyChunks: [] });
    expect(spanning.complete).toBe(false);
    expect(spanning.skipped).toEqual([c2, c3]);
    expect(spanning.chunksPlanned).toBe(3);
    expect(spanning.chunksOk).toBe(1);
  });
});

describe("the pipeline writes nothing after the first failed chunk", () => {
  it("keeps the row before the failure, writes none after it, and records the capture incomplete", async () => {
    const [c1, c2, c3] = threeChunks(100_000_000, XDC.chunkBlocks);
    setWorkerRunner(async (req: any) => {
      if (req.op !== "collect") throw new Error(`unexpected worker op ${req.op}`);
      if (req.fromBlock === c2[0]) return { ok: false, error: "simulated worker failure", ms: 1 };
      return indexAnswer(req, req.fromBlock, `tx${req.fromBlock}`);
    });
    const sim = new BigQuerySimulator();
    sim.defineTable("RawLogs", RAW_LOGS_COLUMNS, []);
    sim.defineTable("Transactions", TRANSACTIONS_COLUMNS, []);
    setBigQueryClient(sim);

    const result = await runPipeline({
      mode: "backfill", chains: ["XDC"], addresses: [AVATAR],
      fromBlock: c1[0], toBlock: c3[1],
    });

    const logs = sim.tables.get("RawLogs")?.rows ?? [];
    const txs = sim.tables.get("Transactions")?.rows ?? [];
    expect(logs.map((r) => Number(r.block_number)), "only the block before the failure is in RawLogs")
      .toEqual([c1[0]]);
    expect(txs.map((r) => Number(r.block_number)), "and only its transaction is in Transactions")
      .toEqual([c1[0]]);

    const coverage = (sim.tables.get("IngestionCoverage")?.rows ?? [])
      .filter((r) => r.contract_address === AVATAR && r.target_table === "RawLogs");
    expect(coverage).toHaveLength(1);
    expect(coverage[0].status).toBe("incomplete");
    expect(JSON.parse(String(coverage[0].skipped_ranges))).toEqual([c2, c3]);
    expect(result.failed, "a stopped read reaches the exit code").toBeGreaterThanOrEqual(1);
  });
});
