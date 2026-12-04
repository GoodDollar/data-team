/**
 * A daily read stops at a block that is final, with a wide margin.
 *
 * WHY. The daily read used to stop a fixed 1,930 Celo blocks behind the head, the largest gap to the
 * finalized block seen in one 116-minute sample, and never asked the chain for its finalized block.
 * A day when finality lagged further would have saved blocks that can still be reorganised. Now the
 * margin is three times the measured bound (5,790 blocks), and the read also stops at the lowest
 * finalized block the chain's RPC urls report, read once per chain per run.
 *
 * Two real Celo seed addresses are used (StaticOracle and Controller), the same pair as the
 * once-per-chain save tests. The chain head comes from the scripted worker; the finalized block
 * comes from a wire recorder, so the exact request on the wire is what the tests read.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { runPipeline } from "../../src/pipeline.js";
import { ensureInfraTables } from "../../src/bq.js";
import { RUN_ID, log } from "../../src/log.js";
import { captureExitCodeFor } from "../../src/outcome.js";
import {
  CONFIG, NETWORKS, ORACLES, RAW_LOGS_TABLE, TRANSACTIONS_TABLE,
} from "../../src/config.js";
import {
  setBigQueryClient, setReaderOverride, setRpcTransport, setWorkerRunner, resetAdapters,
} from "../../src/adapters.js";
import { BigQuerySimulator } from "../helpers/bq-simulator.js";
import { makeWireRecorder } from "../helpers/wire-recorder.js";
import { RAW_LOGS_COLUMNS, TRANSACTIONS_COLUMNS } from "../helpers/fixtures.js";
import type { FetchResult } from "../../src/types.js";

const CELO_CHAIN_ID = 42220;
const CELO_URLS = NETWORKS.CELO.readers.rpcUrls;
/** StaticOracle, the lower address, so the chain's first sink. */
const A = "0x00851a91a3c4e9a4c1b48df827bacc1f884bde28";
/** Controller. */
const B = "0x0be7c592374ee0bd0ccbfc76be758a138bcaec6e";

const MARGIN = 5_790;
const HEAD = 50_100_000;
const FRONTIER_A = 50_000_000;
const FRONTIER_B = 50_005_000;

const DAILY = { mode: "daily" as const, chains: ["CELO"], addresses: [A, B] };
const BACKFILL = { mode: "backfill" as const, chains: ["CELO"], addresses: [A, B], fromBlock: 40_000_000, toBlock: 40_000_010 };

let sim: BigQuerySimulator;
let confirmBefore: boolean;
let rescanBefore: typeof NETWORKS.CELO.readers.rescanSource;
let oraclesBefore: typeof ORACLES;

beforeEach(async () => {
  // These tests are about where the capture's read stops. A daily run now also re-reads the
  // previous day from Celo's rpc urls (previous-day-rescan.test.ts), which this file's wire
  // recorder does not answer, so the re-scan is switched off here.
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
  CONFIG.CONFIRM_EMPTY_CHUNKS = false;
  // The chain head is the only thing the worker is asked in a daily run with the reader replaced.
  setWorkerRunner(async (req: any) => {
    if (req.op === "height") return { ok: true, height: HEAD, ms: 1 };
    throw new Error(`unexpected worker op ${req.op}`);
  });
  await ensureInfraTables();
  for (const [address, frontier] of [[A, FRONTIER_A], [B, FRONTIER_B]] as const) {
    sim.rowsOf("IngestionCoverage").push({
      capture_id: `seed-${address}`, run_id: "seed-run", chain_id: CELO_CHAIN_ID,
      target_table: RAW_LOGS_TABLE, contract_address: address, from_block: 1, to_block: frontier,
      status: "complete", skipped_ranges: "[]", started_at: "2026-06-01T00:00:00Z",
    });
  }
});

afterEach(() => {
  NETWORKS.CELO.readers.rescanSource = rescanBefore;
  ORACLES.push(...oraclesBefore);
  CONFIG.CONFIRM_EMPTY_CHUNKS = confirmBefore;
  vi.restoreAllMocks();
  resetAdapters();
});

// --------------------------------------------------------------------------------- fixtures

/** A reader that reports the range as read, empty, and returns what it was asked. */
function readerRecording() {
  const calls: { addresses: string[]; from: number; to: number }[] = [];
  setReaderOverride(async (_n, addresses, from, to) => {
    calls.push({ addresses, from, to });
    return {
      fromBlock: from, toBlock: to, chunksPlanned: 0, chunksOk: 0,
      skipped: [], errors: [], emptyChunks: [], logsSeen: 0, complete: true,
      sourceKind: "index", sourceId: "hypersync:celo.hypersync.xyz", enumeratingSources: 1,
      headAtCapture: HEAD, rollbackGuards: [],
    } as FetchResult;
  });
  return calls;
}

const blockAnswer = (n: number) => ({ number: "0x" + n.toString(16), hash: "0x" + "ab".repeat(32) });

/** Every url answers the finalized tag with the block `finalizedFor` names for it. */
function finalizedAnswering(finalizedFor: (url: string) => number | null) {
  const recorder = makeWireRecorder({
    answers: {
      eth_getBlockByNumber: (_params: unknown[], url: string) => {
        const n = finalizedFor(url);
        return n === null ? null : blockAnswer(n);
      },
    },
  });
  setRpcTransport(recorder.transport);
  return recorder;
}

const rawLogsCoverage = (address: string) =>
  sim.rowsOf("IngestionCoverage").filter((r) =>
    r.target_table === RAW_LOGS_TABLE && String(r.contract_address).toLowerCase() === address && r.run_id === RUN_ID);

// --------------------------------------------------------------------------------- the tests

describe("the daily read stops at a final block", () => {
  it("is configured with three times the measured margin on Celo", () => {
    expect(NETWORKS.CELO.finality.blocks).toBe(MARGIN);
    expect(NETWORKS.CELO.finality.publishesFinalizedTag).toBe(true);
  });

  it("1. stops at head minus the margin when the finalized block is above it", async () => {
    finalizedAnswering(() => HEAD - 100);
    const calls = readerRecording();

    const result = await runPipeline(DAILY);

    expect(result.failed).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].to, "head minus 5,790").toBe(HEAD - MARGIN);
    expect(Number(rawLogsCoverage(A)[0].to_block)).toBe(HEAD - MARGIN);
  });

  it("2. stops at the finalized block when it is below head minus the margin", async () => {
    const finalized = HEAD - MARGIN - 3_000;
    finalizedAnswering(() => finalized);
    const calls = readerRecording();

    const result = await runPipeline(DAILY);

    expect(result.failed).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].to, "the chain's own finalized block").toBe(finalized);
    expect(Number(rawLogsCoverage(A)[0].to_block)).toBe(finalized);
    expect(Number(rawLogsCoverage(B)[0].to_block)).toBe(finalized);
  });

  it("3. uses the lowest answer when the urls disagree", async () => {
    // The lowest sits on the middle url, so neither the first nor the last answer is taken by accident.
    const answers = new Map<string, number>([
      [CELO_URLS[0], HEAD - MARGIN - 1_000],
      [CELO_URLS[1], HEAD - MARGIN - 4_000],
      [CELO_URLS[2], HEAD - MARGIN - 2_000],
    ]);
    finalizedAnswering((url) => answers.get(url) ?? null);
    const calls = readerRecording();

    await runPipeline(DAILY);

    expect(calls).toHaveLength(1);
    expect(calls[0].to).toBe(HEAD - MARGIN - 4_000);
  });

  it("3b. ignores a url that answers nothing and uses the lowest of those that do", async () => {
    finalizedAnswering((url) => (url === CELO_URLS[0] ? null : url === CELO_URLS[1] ? HEAD - MARGIN - 500 : HEAD - MARGIN - 700));
    const calls = readerRecording();

    const result = await runPipeline(DAILY);

    expect(result.failed).toBe(0);
    expect(calls[0].to).toBe(HEAD - MARGIN - 700);
  });

  it("4. refuses the capture when no url answers the finalized tag, and reads nothing", async () => {
    const recorder = makeWireRecorder({
      answers: { eth_getBlockByNumber: null },
      failWith: Object.fromEntries(CELO_URLS.map((u) => [u, 503])),
    });
    setRpcTransport(recorder.transport);
    const calls = readerRecording();

    const result = await runPipeline(DAILY);

    expect(calls, "the reader is never called").toHaveLength(0);
    expect(result.failed, "one failed unit per target").toBe(2);
    const details = result.summary.problems.map((u) => u.detail);
    for (const d of details) expect(d).toContain("Finalized block unavailable for CELO:");
    expect(details.join(" | "), "the url errors are in the text").toContain("HTTP_503");
    expect(sim.rowsOf(RAW_LOGS_TABLE), "no RawLogs rows are written").toHaveLength(0);
    expect(rawLogsCoverage(A), "no range was resolved, so no coverage is claimed").toHaveLength(0);
  });

  it("4b. counts a null answer for the tag as no answer", async () => {
    finalizedAnswering(() => null);
    const calls = readerRecording();

    const result = await runPipeline(DAILY);

    expect(calls).toHaveLength(0);
    expect(result.failed).toBe(2);
    expect(result.summary.problems.map((u) => u.detail).join(" | ")).toContain("Finalized block unavailable for CELO:");
  });

  it("5. reads the finalized block once per chain per run, not once per contract", async () => {
    const recorder = finalizedAnswering(() => HEAD - MARGIN - 100);
    readerRecording();

    const result = await runPipeline(DAILY);

    expect(result.failed).toBe(0);
    const reads = recorder.of("eth_getBlockByNumber");
    expect(reads, "two contracts, one call per url").toHaveLength(CELO_URLS.length);
    expect(reads.map((c) => c.url).sort()).toEqual([...CELO_URLS].sort());
    for (const r of reads) expect(r.params).toEqual(["finalized", false]);
  });
});

describe("a finalized answer that cannot be trusted is no answer", () => {
  /** 13 hours of Celo blocks at 86,400 a day, past the 12 hours allowed. */
  const STALE = 46_800;

  it("a. ignores a url whose answer is 13 hours behind head and uses the fresh ones", async () => {
    const answers = new Map<string, number>([
      [CELO_URLS[0], HEAD - STALE],
      [CELO_URLS[1], HEAD - MARGIN - 500],
      [CELO_URLS[2], HEAD - MARGIN - 700],
    ]);
    finalizedAnswering((url) => answers.get(url) ?? null);
    const calls = readerRecording();

    const result = await runPipeline(DAILY);

    expect(result.failed).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].to, "min(head - 5,790, the lowest fresh answer)").toBe(HEAD - MARGIN - 700);
  });

  it("a2. warns with the ignored url's reason when another url answered usably", async () => {
    const answers = new Map<string, number>([
      [CELO_URLS[0], HEAD - STALE],
      [CELO_URLS[1], HEAD - MARGIN - 500],
      [CELO_URLS[2], HEAD - MARGIN - 700],
    ]);
    finalizedAnswering((url) => answers.get(url) ?? null);
    readerRecording();
    const warnings = vi.spyOn(log, "warn");

    const result = await runPipeline(DAILY);

    expect(result.failed).toBe(0);
    const text = warnings.mock.calls.map((c) => String(c[0])).join(" | ");
    expect(text).toContain(`Finalized block for CELO is ${HEAD - MARGIN - 700}`);
    expect(text).toContain(`finalized block ${HEAD - STALE} is ${STALE} blocks behind head ${HEAD}`);
    warnings.mockRestore();
  });

  it("b. refuses the chain when every url answers a stale block, and reads nothing", async () => {
    finalizedAnswering(() => HEAD - STALE);
    const calls = readerRecording();

    const result = await runPipeline(DAILY);

    expect(calls, "the reader is never called").toHaveLength(0);
    expect(result.failed).toBe(2);
    const details = result.summary.problems.map((u) => u.detail);
    expect(details).toHaveLength(2);
    for (const d of details) expect(d).toContain("Finalized block unavailable for CELO:");
    expect(details.join(" | ")).toContain(`finalized block ${HEAD - STALE} is ${STALE} blocks behind head ${HEAD}, more than the 43200 allowed`);
    expect(captureExitCodeFor(result.summary), "the run does not exit zero").not.toBe(0);
    expect(rawLogsCoverage(A)).toHaveLength(0);
  });

  it("c. ignores a zero or an empty answer", async () => {
    const recorder = makeWireRecorder({
      answers: {
        eth_getBlockByNumber: (_params: unknown[], url: string) =>
          url === CELO_URLS[0] ? { number: "0x0" }
            : url === CELO_URLS[1] ? { number: "" }
              : blockAnswer(HEAD - MARGIN - 300),
      },
    });
    setRpcTransport(recorder.transport);
    const calls = readerRecording();

    const result = await runPipeline(DAILY);

    expect(result.failed).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].to, "the only usable answer decides").toBe(HEAD - MARGIN - 300);
  });

  it("c2. refuses the chain when the only answers are zero and empty", async () => {
    finalizedAnswering(() => 0);
    const calls = readerRecording();

    const result = await runPipeline(DAILY);

    expect(calls).toHaveLength(0);
    expect(result.summary.problems.map((u) => u.detail).join(" | ")).toContain("Finalized block unavailable for CELO:");
  });

  it("d. names the finalized block when it was the bound that left nothing to fetch", async () => {
    const head = FRONTIER_A + 20_000;
    setWorkerRunner(async (req: any) => {
      if (req.op === "height") return { ok: true, height: head, ms: 1 };
      throw new Error(`unexpected worker op ${req.op}`);
    });
    const finalized = FRONTIER_A - 1_000;
    finalizedAnswering(() => finalized);
    const warnings = vi.spyOn(log, "warn");
    const calls = readerRecording();

    const result = await runPipeline(DAILY);

    expect(calls).toHaveLength(0);
    const nothing = result.summary.units.filter((u) => u.kind === "nothing_to_fetch");
    expect(nothing).toHaveLength(2);
    const detail = nothing.map((u) => u.detail).find((d) => d.includes(A))!;
    expect(detail).toContain(`toBlock ${finalized} (the chain's finalized block ${finalized}) is below fromBlock ${FRONTIER_A}`);
    expect(warnings.mock.calls.map((c) => String(c[0])).join(" | "))
      .toContain(`toBlock ${finalized} (the chain's finalized block ${finalized}) is below fromBlock ${FRONTIER_A}`);
  });

  it("d2. keeps today's message when the margin was the bound", async () => {
    const head = FRONTIER_A + 3_000;
    setWorkerRunner(async (req: any) => {
      if (req.op === "height") return { ok: true, height: head, ms: 1 };
      throw new Error(`unexpected worker op ${req.op}`);
    });
    finalizedAnswering(() => head - 100);
    readerRecording();

    const result = await runPipeline(DAILY);

    const detail = result.summary.units.filter((u) => u.kind === "nothing_to_fetch").map((u) => u.detail).find((d) => d.includes(A))!;
    expect(detail).toContain(`toBlock ${head - MARGIN} is below fromBlock ${FRONTIER_A}`);
    expect(detail).not.toContain("finalized");
  });

  it("e. refuses the chain when the head cannot be read before the finalized read", async () => {
    setWorkerRunner(async (req: any) => {
      if (req.op === "height") return { ok: false, error: "simulated head outage", ms: 1 };
      throw new Error(`unexpected worker op ${req.op}`);
    });
    const recorder = finalizedAnswering(() => HEAD - MARGIN - 100);
    const calls = readerRecording();

    const result = await runPipeline(DAILY);

    expect(calls).toHaveLength(0);
    expect(recorder.of("eth_getBlockByNumber"), "no finalized call without a head to judge it by").toHaveLength(0);
    expect(result.failed).toBe(2);
    const details = result.summary.problems.map((u) => u.detail);
    for (const d of details) expect(d).toContain("Chain tip unavailable for CELO");
    expect(rawLogsCoverage(A)).toHaveLength(0);
  });
});

describe("a head read that throws refuses its own chain and nothing else", () => {
  const XDC_CHAIN_ID = 50;
  const XDC_CONTRACT = "0x22867567e2d80f2049200e25c6f31cb6ec2f0faf";
  const XDC_URLS = NETWORKS.XDC.readers.rpcUrls;
  const XDC_HEAD = 100_000_000;
  const XDC_FRONTIER = 99_990_000;

  it("f. resolves, fails every Celo target naming the tip, never reads Celo, and still runs the other chain", async () => {
    sim.rowsOf("IngestionCoverage").push({
      capture_id: `seed-${XDC_CONTRACT}`, run_id: "seed-run", chain_id: XDC_CHAIN_ID,
      target_table: RAW_LOGS_TABLE, contract_address: XDC_CONTRACT, from_block: 1, to_block: XDC_FRONTIER,
      status: "complete", skipped_ranges: "[]", started_at: "2026-06-01T00:00:00Z",
    });
    // Celo's head read throws, the way a worker error does. XDC's answers.
    setWorkerRunner(async (req: any) => {
      if (req.op !== "height") throw new Error(`unexpected worker op ${req.op}`);
      if (String(req.url).includes("celo")) throw new Error("simulated head outage");
      return { ok: true, height: XDC_HEAD, ms: 1 };
    });
    const recorder = makeWireRecorder({
      answers: {
        eth_getBlockByNumber: (_params: unknown[], url: string) =>
          blockAnswer(XDC_URLS.includes(url) ? XDC_HEAD - 3 : HEAD - MARGIN - 100),
      },
    });
    setRpcTransport(recorder.transport);
    const calls = readerRecording();

    const result = await runPipeline({ mode: "daily", chains: ["CELO", "XDC"], addresses: [A, B, XDC_CONTRACT] });

    const celo = result.summary.problems.filter((u) => u.chainId === CELO_CHAIN_ID);
    expect(celo, "one failed unit per Celo target").toHaveLength(2);
    for (const u of celo) {
      expect(u.kind).toBe("failed");
      expect(u.detail).toContain("Chain tip unavailable for CELO: simulated head outage");
    }
    expect(calls.some((c) => c.addresses.some((a) => a.toLowerCase() === A || a.toLowerCase() === B)),
      "the Celo reader is never called").toBe(false);
    expect(recorder.of("eth_getBlockByNumber").filter((c) => CELO_URLS.includes(c.url)),
      "and the finalized tag is not asked on Celo").toHaveLength(0);
    expect(rawLogsCoverage(A)).toHaveLength(0);
    const xdcRead = calls.find((c) => c.addresses.some((a) => a.toLowerCase() === XDC_CONTRACT));
    expect(xdcRead, "XDC still ran").toBeDefined();
    expect(xdcRead!.to, "XDC stops at its own 15-block margin").toBe(XDC_HEAD - NETWORKS.XDC.finality.blocks);
  });
});

describe("CONTROL: an explicit range never reads the finalized tag", () => {
  it("backfill with --from and --to makes no finalized call", async () => {
    // No answer is supplied for the method, so a call would throw WIRE_NO_ANSWER and be seen as a failure.
    const recorder = makeWireRecorder({ answers: {} });
    setRpcTransport(recorder.transport);
    const calls = readerRecording();

    const result = await runPipeline(BACKFILL);

    expect(result.failed).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].to).toBe(40_000_010);
    expect(recorder.of("eth_getBlockByNumber")).toHaveLength(0);
    expect(recorder.calls).toHaveLength(0);
  });
});
