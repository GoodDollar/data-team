/**
 * pipeline.ts
 *
 * Ingestion for one (contract, chain) capture, and the run orchestration around it.
 *
 * THE THREE DEFECTS THIS FILE IS WRITTEN AGAINST, all measured in production data.
 *
 * DUPLICATION. A block range was written twice, four months apart, producing 43,000 phantom claim
 * rows and 2,167 phantom invite rows. The write path is a MERGE on the target's own key, so
 * re-running a range is free. Under v4 that key carries chain_id rather than a network NAME,
 * which the v4 tables do not declare: all eight of the previous statements were refused against a
 * table built from the shipping DDL, on an unguarded copy as well as a guarded one.
 *
 * OMISSION, which is independent of the duplication and was invisible until the contract was
 * asked. Four real claims are absent from the warehouse, on three days that carried no duplicates
 * at all. The predecessor flushed a fixed 1,000-row batch with no regard for block boundaries, so
 * a run that ended mid-stream left its final block PARTIALLY written, and the next run resumed at
 * MAX(block_number) + 1 and never looked at that block again. A chain now saves between chunks,
 * which are block ranges, so a write never splits a block in the first place.
 *
 * THE HOLE THE WATERMARK CANNOT SEE, which is the one this rewrite closes. A failed chunk was
 * recorded and the loop CONTINUED; later chunks were written during the fetch; the throw came
 * after those writes; and the next run resumed from MAX(block_number), which is above the gap.
 * Measured on a seeded example: a hole at 200 to 299 between two clean captures gives a watermark
 * of 301 and a coverage frontier of 199. So resume is now computed from IngestionCoverage, which
 * can represent a hole, and never from the data. See coverage.ts. The readers now also STOP at
 * the first failed chunk, so nothing after a failure is written at all (hypersync.ts, reader.ts).
 *
 * AND ONE RULE UNDERNEATH ALL OF IT: a chunk that returns nothing is a NEGATIVE, not a result. An
 * identical repeated log query on this project's endpoints returned zero seven times in ten one
 * day and three times in ten the day before, with no errors raised. An unconfirmed empty range
 * does not let the frontier past it.
 */

import {
  CONFIG, NETWORKS, selectedNetworks, RAW_LOGS_TABLE, TRANSACTIONS_TABLE,
  RAW_LOGS_SCHEMA, TRANSACTIONS_SCHEMA,
} from "./config.js";
import { log, RUN_ID } from "./log.js";
import { fetchRange, getChainTip, getFinalizedBlock, readerFor, gradeCapture } from "./reader.js";
import { confirmEmptyRange } from "./rpc.js";
import { targetsFor, eraIndexFor, partitionByReleaseScope } from "./registry.js";
import { rawLogRows, transactionRows, missingTransactionCount } from "./rawrow.js";
import { projectChunk, projectFetchResult, unionRange } from "./batch.js";
import { windowForRows, widen, utcDayOf, windowsForDays } from "./window.js";
import {
  ensureInfraTables, stageAndMerge, recordCoverage, getMaxBlockTimestamp, setCaptureAssurance,
  duplicateReport, mergeKeyOf,
} from "./bq.js";
import { loadChainCoverage, computeResumePoint, type CaptureInterval } from "./coverage.js";
import { checkCaptureSpan, checkRunSize } from "./budget.js";
import { alertStaleness, alertDuplicateKeys, alertReorgSuspected } from "./slack.js";
import { rescanPlanFor, rescanPreviousDay } from "./rescan.js";
import { checkCountersAfterDaily } from "./counter-check.js";
import { now, nowIso } from "./adapters.js";
import { RunSummary, unit, PARENT_GRAIN, type UnitOutcome } from "./outcome.js";
import type {
  PipelineOpts, PipelineResult, CaptureTarget, CoverageRecord, FetchResult, NetworkConfig,
  MergeWindow, ChunkResult, EraMapEntry, Assurance,
} from "./types.js";

export class IncompleteFetchError extends Error {}

/**
 * One capture: one source reading one contract over one block range, ONCE.
 *
 * The sequence number is not decoration and it was added because a live run exposed the defect.
 * Deriving the id from the run and the range alone makes a re-read of the same range inside one
 * run carry the IDENTICAL id, which happens every time repair re-reads a gap. Three captures then
 * share one capture_id, and RawLogs.capture_id joins IngestionCoverage.capture_id, so a row could
 * no longer name the capture that produced it. L0-6 exists precisely because a range was once
 * ingested twice and nobody could tell which run wrote which row.
 */
let captureSeq = 0;
function captureIdFor(target: CaptureTarget, fromBlock: number, toBlock: number): string {
  captureSeq += 1;
  return `${RUN_ID}:${captureSeq}:${target.chainId}:${target.address}:${fromBlock}-${toBlock}`;
}

/**
 * The UTC days each table was offered rows on, per chain, in this run. Read by the duplicate check
 * at the end of each chain's save. Recorded BEFORE the MERGE, so a MERGE that throws after writing
 * is still checked. Per process, like `captureSeq`, and cleared when a run starts.
 */
type SavedDays = { tableId: string; chainId: number; network: string; days: Set<string> };
const savedDays = new Map<string, SavedDays>();
/**
 * The days whose duplicate check could not run, kept across the attempts of one daily run. The next
 * attempt checks them again even if it saves nothing on them: its own save may have nothing left to
 * write (the coverage ledger moved past the range), and a check that never ran must not turn into a
 * clean run. Cleared when a run's first attempt starts.
 */
const uncheckedDays = new Map<string, SavedDays>();

function addDays(into: Map<string, SavedDays>, e: SavedDays): void {
  const k = `${e.tableId}|${e.chainId}`;
  const entry = into.get(k) ?? { tableId: e.tableId, chainId: e.chainId, network: e.network, days: new Set<string>() };
  for (const d of e.days) entry.days.add(d);
  into.set(k, entry);
}

/**
 * The contracts whose saves flagged a reorganisation suspect in this run: stored rows the chain now
 * reports in a different block. The save is insert-only, so those rows keep the block facts they
 * were first written with, and the run does not fail for it; it sends one warning at its end. Per
 * process, like `savedDays`, and cleared when a run starts.
 */
type ReorgSuspect = { chain: string; contract: string; logs: number; transactions: number };
const reorgSuspected = new Map<string, ReorgSuspect>();
/**
 * The same, kept across the attempts of one daily run so that it sends one warning for the run and
 * not one per attempt. An attempt reads the same stored rows again, so the figure kept for a
 * contract is the largest any attempt saw and not the sum. Cleared when a run's first attempt starts.
 */
const reorgSuspectedInRun = new Map<string, ReorgSuspect>();

/**
 * Add one save's reorganisation suspects for one contract to the run's warning. Called by the chain
 * writer right after each table's save, so every save that flags a suspect is counted, whatever
 * happens after it: a capture whose next save fails, and the re-scan, which saves under one capture
 * id for several contracts. Within an attempt the counts add up; across attempts the run keeps the
 * largest any attempt saw, because an attempt reads the same stored rows again.
 */
function noteReorgSuspects(chain: string, chainId: number, contract: string, logs: number, transactions: number): void {
  if (logs === 0 && transactions === 0) return;
  const key = `${chainId}|${contract}`;
  const held = reorgSuspected.get(key) ?? { chain, contract, logs: 0, transactions: 0 };
  held.logs += logs;
  held.transactions += transactions;
  reorgSuspected.set(key, held);
  const kept = reorgSuspectedInRun.get(key);
  reorgSuspectedInRun.set(key, {
    chain, contract,
    logs: Math.max(kept?.logs ?? 0, held.logs),
    transactions: Math.max(kept?.transactions ?? 0, held.transactions),
  });
}

function recordSavedDays(tableId: string, chainId: number, network: string, rows: Record<string, any>[]): void {
  addDays(savedDays, { tableId, chainId, network, days: new Set(rows.map((r) => utcDayOf(r))) });
}

/**
 * The duplicate-key check at the end of a save: for each table a chain's save wrote into, count
 * stored rows against distinct keys over the days written plus one day either side.
 *
 * BigQuery enforces no unique key, so a duplicate never errors; counts just double, which is how the
 * old tables collected 43,000 phantom claim rows. A duplicate here is a FAILED unit, so the run
 * exits nonzero, and it gets its own Slack alert because the general failure alert carries only the
 * first few problems. A check that could not run is a failed unit too, because a check that silently
 * did not run reads exactly like a clean one. A clean check adds no unit.
 *
 * SCOPE, AS AGREED: the days written and a day either side, never all history. A twin further away
 * than that is not looked for here; the full-history check (`verifyMergeKeyUniqueness`) is run by
 * hand. The insert-only MERGE matches over the same window, so this is where a second writer on
 * another machine, which the same-host lease cannot exclude, would show up.
 *
 * COST. The tables are partitioned by month, so each statement reads the monthly partitions its
 * window touches (one for a daily run, two at a month edge), limited to the key columns, block
 * number and block timestamp, and to this chain by the first clustering column. A long backfill
 * is one statement per run of days, so its cost grows with the months it wrote; one run covering
 * several years of a chain could pass the per-job byte ceiling, in which case the check is
 * refused and the run fails with DUPLICATE_CHECK_FAILED rather than passing unchecked.
 *
 * With a chain id, checks and forgets that chain's entries; without one, all of them (repair).
 */
export async function checkSavedDays(chainId?: number): Promise<UnitOutcome[]> {
  const outcomes: UnitOutcome[] = [];
  for (const [k, entry] of [...savedDays.entries()]) {
    if (chainId !== undefined && entry.chainId !== chainId) continue;
    savedDays.delete(k);
    const { tableId, network } = entry;
    let couldNotRun = false;
    for (const w of windowsForDays(entry.days, CONFIG.MERGE_PADDING_DAYS)) {
      const span = `${w.fromTs} to ${w.toTs}`;
      try {
        const report = await duplicateReport(tableId, entry.chainId, w);
        const fields = {
          tableId, network, window: span, storedRows: report.storedRows,
          distinctKeys: report.distinctKeys, phantomRows: report.phantomRows,
        };
        // This save offered rows on these days, so a check that read no rows at all looked in the
        // wrong place (or the save stored nothing), and an empty answer must not pass as a clean one.
        if (report.storedRows === 0) {
          throw new Error("it read no rows over days this save offered rows on, so it cannot vouch for them");
        }
        if (report.phantomRows === 0) {
          log.info(`Duplicate check clean: ${tableId} on ${network}, ${report.distinctKeys} key(s), one row each`, fields);
          continue;
        }
        const detail =
          `DUPLICATE_KEYS: ${tableId} on ${network} holds ${report.storedRows} rows over ` +
          `${report.distinctKeys} keys between ${span}, so ${report.phantomRows} are extra copies, ` +
          `on blocks ${report.minBlock}..${report.maxBlock} (${report.minTs} to ${report.maxTs}). ` +
          `Repair with dedup.`;
        log.error(detail, fields);
        outcomes.push(unit("failed", tableId, detail, {
          chainId: entry.chainId,
          fromBlock: report.minBlock ?? undefined, toBlock: report.maxBlock ?? undefined,
          step: "duplicate_check", source: "bigquery",
        }));
        // The finding is recorded before the alert is sent, so a failed alert cannot replace it.
        try {
          await alertDuplicateKeys(RUN_ID, tableId, network, report.phantomRows, detail);
        } catch (e: any) {
          log.error(`Could not send the duplicate-key alert for ${tableId} on ${network}: ${e.message}`);
        }
      } catch (e: any) {
        const detail = `DUPLICATE_CHECK_FAILED: the duplicate check on ${tableId} on ${network} over ${span} could not run: ${e.message}`;
        log.error(detail);
        couldNotRun = true;
        outcomes.push(unit("failed", tableId, detail, { chainId: entry.chainId, step: "duplicate_check", source: "bigquery" }));
      }
    }
    // The whole entry, not only the failed window: a few more days checked is cheap, a day missed is not.
    if (couldNotRun) addDays(uncheckedDays, entry);
  }
  return outcomes;
}

/** The common part of a coverage row, so no call site can forget a field. */
function baseCoverage(
  target: CaptureTarget,
  captureId: string,
  fromBlock: number,
  toBlock: number,
  startedAt: string
): CoverageRecord {
  return {
    captureId, runId: RUN_ID,
    chainId: target.chainId, network: target.network.name,
    contractAddress: target.address,
    targetTable: RAW_LOGS_TABLE, tableId: RAW_LOGS_TABLE,
    fromBlock, toBlock,
    status: "incomplete",
    chunksPlanned: 0, chunksOk: 0, skippedRanges: "[]",
    rowsMerged: 0, rowsInserted: 0, rowsUpdated: 0, logsSeen: 0,
    sourceKind: "unknown", sourceId: "unknown",
    confirmingSourceKind: null, confirmingSourceId: null,
    confirmationResult: "unavailable",
    assurance: "C",
    headAtCapture: null, missRateCalibrated: null, passesRun: null, gainSeries: null,
    startedAt, completedAt: nowIso(),
    errorMessage: "",
  };
}

/**
 * Record that a chain cannot be read, rather than skipping it.
 *
 * L0-8 in its plainest form. A chain with no adequate reader produces no rows, and a query over
 * those rows returns nothing, and nothing looks exactly like "no activity". A capability gap row
 * is what separates the two, and it claims no coverage while it does so.
 */
async function recordCapabilityGap(network: NetworkConfig, reason: string): Promise<void> {
  const startedAt = nowIso();
  log.error(`CAPABILITY GAP on ${network.name}: ${reason}. No coverage is claimed for this chain.`);
  await recordCoverage({
    captureId: `${RUN_ID}:${network.chainId}:capability_gap`,
    runId: RUN_ID,
    chainId: network.chainId, network: network.name,
    contractAddress: null,
    targetTable: RAW_LOGS_TABLE, tableId: RAW_LOGS_TABLE,
    fromBlock: 0, toBlock: 0,
    status: "capability_gap",
    chunksPlanned: 0, chunksOk: 0, skippedRanges: "[]",
    rowsMerged: 0, rowsInserted: 0, rowsUpdated: 0, logsSeen: 0,
    sourceKind: "unknown", sourceId: "none",
    confirmingSourceKind: null, confirmingSourceId: null,
    confirmationResult: "unavailable",
    assurance: "C",
    headAtCapture: null, missRateCalibrated: null, passesRun: null, gainSeries: null,
    startedAt, completedAt: nowIso(),
    errorMessage: reason.slice(0, 4000),
  });
}

/**
 * Whether a run starts each capture from the coverage ledger: no explicit --from, and not a
 * backfill (which starts at the contract's creation block). The same condition `prepareTarget`
 * branches on, so a chain loads the ledger exactly when its targets are going to need it.
 */
function resumesFromLedger(opts: PipelineOpts): boolean {
  return opts.fromBlock === undefined && opts.mode !== "backfill";
}

/**
 * Whether a read that ends at the chain tip must also stop at the chain's finalized block: the chain
 * publishes the tag and has RPC urls to ask. A run with an explicit --to never reads the tag, and
 * neither does a chain that publishes none (Fuse), which keeps its stated time budget.
 */
function needsFinalizedBlock(network: NetworkConfig, opts: PipelineOpts): boolean {
  return opts.toBlock === undefined
    && network.finality.publishesFinalizedTag
    && network.readers.rpcUrls.length > 0;
}

/**
 * Ingest one contract on one chain. Throws on an incomplete fetch rather than recording a
 * success, because a partial range recorded as a success is precisely how a gap becomes permanent.
 *
 * Exported because repair drives the SAME code path over a named range. The previous repair
 * carried its own copy of the fetch, decode and write loop, about sixty-five lines duplicated
 * almost verbatim, so a fix to one path silently left the other behind.
 *
 * RETURNS A TYPED OUTCOME, NOT A ROW COUNT. That is the C2 fix and it is the whole of it here.
 * The previous signature was `Promise<number>`, and a refusal returned 0, which is the same value
 * a clean capture of an empty range returns. Two different facts, one value, and every caller
 * downstream inherited the ambiguity: the run loop treated any non-throwing return as a success,
 * so a refused contract was counted as processed and the process exited 0.
 *
 * ONE OUTCOME PER GRAIN, WHICH IS FINDING H5. A capture writes coverage rows for two grains,
 * RawLogs and Transactions, and used to return a single outcome describing only the first. The
 * transaction grain therefore inherited a completeness judgement made about logs: the reader
 * returned two logs pointing at two transactions and produced one, the detector at
 * `rawrow.ts` counted the missing one, and the Transactions row was still written `complete` with
 * the count relegated to an error message. Both rows now carry their own status and both grains
 * now return their own outcome, so a grain that did not finish reaches the counters and the exit
 * code instead of stopping at a string nobody reads.
 *
 * PREPARATION IS SEPARATE FROM READING, and that is what closing H2 needed. Resolving a range and
 * declining it against the budget are per contract; the READ is per chain. Splitting them lets
 * many prepared targets share one batched read while each still decides its own range and writes
 * its own verdict. A target refused here never reaches the read at all, so a declined contract
 * costs nothing and still leaves the two coverage rows that say it was declined.
 *
 * THE LEDGER IS HANDED IN, NOT READ HERE. A run that resumes from coverage reads it once for the
 * whole chain (`captureChain`, `loadChainCoverage`) and passes each target its own group, so this
 * function never queries the ledger. There is no per-contract fallback: a caller that needs the
 * ledger and did not load it gets a throw, because a silent fallback is the 53 statements a day
 * this replaced.
 *
 * THE FINALIZED BLOCK IS HANDED IN THE SAME WAY. A read that ends at the tip also stops at the
 * lowest finalized block the chain's rpc urls report, read once per chain by `captureChain`. There
 * is no per-contract fallback here either: about fifty contracts would repeat the same three calls.
 */
async function prepareTarget(
  target: CaptureTarget,
  opts: PipelineOpts,
  captures?: CaptureInterval[],
  finalizedBlock?: number
): Promise<{ sink: CaptureSink } | { outcomes: UnitOutcome[] }> {
  const { network } = target;
  const startedAt = nowIso();
  const label = `${target.contractName} ${target.address} on ${network.name}`;

  // ---------------------------------------------------------------- resolve the block range
  let fromBlock: number;
  if (opts.fromBlock !== undefined) {
    fromBlock = opts.fromBlock;
  } else if (opts.mode === "backfill") {
    fromBlock = target.firstBlock;
  } else {
    if (captures === undefined) {
      throw new Error(
        `COVERAGE_NOT_LOADED: ${label} resumes from the coverage ledger in ${opts.mode} mode, and no ` +
        `ledger was handed in. The ledger is read once per chain by the caller, never per contract.`
      );
    }
    const resume = computeResumePoint(captures, target.firstBlock);
    fromBlock = resume.resumeAt;
    log.info(`Resume ${label} at ${fromBlock}: ${resume.reason}`, {
      capturesConsidered: resume.capturesConsidered,
      capturesClean: resume.capturesClean,
      coveredUpTo: resume.coveredUpTo,
    });
  }

  let toBlock: number;
  let finalizedApplied = false;
  if (opts.toBlock !== undefined) {
    toBlock = opts.toBlock;
  } else {
    const tip = await getChainTip(network);
    if (tip === null) {
      throw new Error(
        `Chain tip unavailable for ${network.name}. Refusing to fetch to an unknown end: ` +
        `an unbounded range cannot be reported complete.`
      );
    }
    // Stay behind the tip so a reorganisation cannot rewrite what was just written, and never
    // read past the chain's own finalized block. The read stops at the lower of the two: the
    // margin (three times the measured gap to the finalized block, provenance in config.ts) and
    // the lowest finalized block the chain's rpc urls report, which is the chain's guarantee
    // rather than our sample of it. On the one chain that publishes no finality tag at all, the
    // margin is a stated time budget rather than a measurement, and every row there carries
    // confirmations_at_capture so a consumer can apply its own threshold instead.
    if (needsFinalizedBlock(network, opts) && finalizedBlock === undefined) {
      throw new Error(
        `FINALIZED_NOT_LOADED: ${label} reads to the chain tip in ${opts.mode} mode, and no finalized ` +
        `block was handed in. It is read once per chain by the caller, never per contract.`
      );
    }
    const byMargin = tip - network.finality.blocks;
    toBlock = finalizedBlock === undefined ? byMargin : Math.min(byMargin, finalizedBlock);
    finalizedApplied = finalizedBlock !== undefined && finalizedBlock < byMargin;
    log.info(
      `Read bound for ${label}: tip ${tip}, margin ${network.finality.blocks}, ` +
      `finalized ${finalizedBlock ?? "not read"}; stops at ${toBlock} ` +
      `(${finalizedApplied ? "finalized block" : "margin"} applied)`
    );
  }

  const captureId = captureIdFor(target, fromBlock, toBlock);
  log.info(`Capture ${captureId}: blocks ${fromBlock}..${toBlock}`, {
    mode: opts.mode, reader: readerFor(network).id,
    finality: network.finality.blocks, finalityTag: network.finality.publishesFinalizedTag,
  });

  if (toBlock < fromBlock) {
    const row = baseCoverage(target, captureId, fromBlock, toBlock, startedAt);
    row.status = "nothing_to_fetch";
    row.sourceKind = readerFor(network).kind === "index" ? "index" : "rpc";
    row.sourceId = readerFor(network).id;
    await writeCoverage(row);
    // Say which bound ended the range early, because a finalized block that lags is a chain
    // condition to look at, while the margin is just a day with nothing new yet.
    const toBlockText = finalizedApplied ? `toBlock ${toBlock} (the chain's finalized block ${finalizedBlock})` : `toBlock ${toBlock}`;
    log.warn(`Nothing to fetch for ${label}: ${toBlockText} is below fromBlock ${fromBlock}`);
    return { outcomes: [unit(
      "nothing_to_fetch", RAW_LOGS_TABLE,
      `${label}: ${toBlockText} is below fromBlock ${fromBlock}, so there was no range to read`,
      {
        chainId: target.chainId, address: target.address, fromBlock, toBlock,
        step: "chain_tip", source: readerFor(network).id,
      },
    )] };
  }

  // The span budget. A refusal is a ROW, not a silence: a range nobody read and nothing recorded
  // is the one state L0-8 exists to prevent, and a guard that produced it would be trading one
  // defect for another.
  //
  // IT IS A ROW PER GRAIN, and that is plan task 6. The previous code returned from this branch
  // before it reached the Transactions coverage row, so the transaction grain carried no record
  // that its range had been declined. An empty Transactions range with no coverage row reads as
  // "no transactions in this range" rather than "nobody looked", which is the single state the
  // coverage ledger exists to make impossible.
  const span = checkCaptureSpan(network, fromBlock, toBlock, opts);
  if (!span.allowed) {
    const reason = (span.reason ?? "").slice(0, 4000);
    const refusals: UnitOutcome[] = [];
    for (const [grain, id] of [[RAW_LOGS_TABLE, captureId], [TRANSACTIONS_TABLE, `${captureId}:tx`]] as const) {
      const row = baseCoverage(target, id, fromBlock, toBlock, startedAt);
      row.targetTable = grain;
      row.tableId = grain;
      row.status = "refused_budget";
      row.sourceKind = readerFor(network).kind === "index" ? "index" : "rpc";
      row.sourceId = readerFor(network).id;
      row.errorMessage = reason;
      await writeCoverage(row);
      refusals.push(unit(
        "refused_budget", grain,
        `${label} blocks ${fromBlock}..${toBlock}: ${span.reason}`,
        { chainId: target.chainId, address: target.address, fromBlock, toBlock, step: "budget" },
      ));
    }
    log.error(`REFUSED ${label}: ${span.reason}`, {
      requestedBlocks: span.requested, limitBlocks: span.limit,
      grainsRecorded: `${RAW_LOGS_TABLE},${TRANSACTIONS_TABLE}`,
    });
    return { outcomes: refusals };
  }

  // --------------------------------------------------------------------- fetch and write
  const eras = eraIndexFor(target.chainId, target.address);
  if (eras.length === 0) {
    // Not fatal. era_resolution 'unresolved' is a permitted and honest value, and a row that does
    // not know its era says so. It is logged because it means the seed does not describe this
    // contract, which is a registry gap rather than an ingestion one.
    log.warn(`No era map for ${label}; every row will carry era_resolution 'unresolved'`);
  }

  return { sink: makeSink({ target, network, captureId, fromBlock, toBlock, startedAt, label, eras }) };
}

/** Everything one target needs to consume chunks and then write its own verdict. */
interface PreparedCapture {
  target: CaptureTarget;
  network: NetworkConfig;
  captureId: string;
  fromBlock: number;
  toBlock: number;
  startedAt: string;
  label: string;
  eras: EraMapEntry[];
}

/**
 * What a chain's saves did with one capture's rows: the figures that used to be counters inside
 * each sink, now reported per capture_id by the chain writer because one save carries every
 * contract's rows. The save is insert-only, so a row offered to it is either inserted or skipped
 * as already present. Nothing is ever updated, and the coverage rows' rows_updated is written 0.
 */
export interface SaveCounts {
  inserted: number;
  skipped: number;
  distinctOffered: number;
  reorgSuspects: number;
  txInserted: number;
  txSkipped: number;
  txReorgSuspects: number;
}

const noCounts = (): SaveCounts => ({
  inserted: 0, skipped: 0, distinctOffered: 0, reorgSuspects: 0,
  txInserted: 0, txSkipped: 0, txReorgSuspects: 0,
});

/**
 * What one capture earned once its range was read: the verdict, before anything is recorded or
 * graded. `verdict` produces it and `record` turns it into the two coverage rows, with the chain
 * writer's counts for the capture in between.
 */
interface CaptureVerdict {
  fetch: FetchResult;
  status: string;
  txStatus: string;
  assurance: Assurance;
  confirmationResult: string;
  confirmingSourceId: string | null;
  unconfirmed: string[];
  rollbackHeld: FetchResult["rollbackGuards"];
  evidenceGrades: string[];
}

/**
 * The chain's one writer: every contract's rows go in, and one save per table comes out.
 *
 * WHY THE WRITER IS THE CHAIN'S AND NOT THE CONTRACT'S. Each contract used to save its own rows,
 * so a normal Celo day was 16 to 23 saves into RawLogs and as many into Transactions, each one a
 * MERGE, two counts and a reorg join over the same day of the table. BigQuery bills at least 10 MB
 * per table per statement, so the number of statements is the cost. Now `offer` collects what each
 * sink built from its own projected chunk (its own capture_id, unchanged) and `save` writes it all
 * at once: one `stageAndMerge` for RawLogs and one for Transactions.
 *
 * WHEN IT SAVES is the caller's decision (`captureBatch`): between chunks once `size()` reaches
 * CHUNK_SIZE_TARGET, and once more when the read ends, complete or stopped at a failure. A chunk
 * is a block range, so a save between chunks never splits a block.
 *
 * A SHARED TRANSACTION is offered once. Several contracts' logs can point at one transaction and
 * Transactions has no contract column, so the writer keeps the FIRST offered row per key. Sinks
 * are offered in address order (targetsFor sorts), so the stored row carries the capture_id of the
 * lowest address that pointed at it, which is the contract whose flush stored it before.
 *
 * PER-CONTRACT COUNTS COME FROM THE KEYS, because a GROUP BY capture_id cannot attribute a shared
 * transaction. `stageAndMerge` returns the keys already stored and the keys flagged as reorg
 * suspects; a contract's inserted is its distinct offered keys not already stored, its skipped the
 * ones that were, its reorg suspects the ones flagged. A shared transaction counts for every
 * contract that pointed at it, which is what a Transactions coverage row means: transactions this
 * contract's logs point at, and what the save did with them.
 *
 * THE WINDOW IS COMPUTED HERE, FROM THE ROWS THEMSELVES, and this is the only place in the system
 * where that can happen. L0-9: the predicate on the MERGE target has to be a LITERAL, because a
 * subquery in the ON clause is refused by BigQuery outright and a predicate correlated to the
 * source row is refused by the partition guard. The timestamps come from the rows, each of which
 * carries the block timestamp its reader returned, and block_timestamp is NOT NULL, so the window
 * is undefined only when there is nothing to write.
 *
 * Exported because the previous-day re-scan saves through the same writer.
 */
export function makeChainWriter(network: NetworkConfig, opts: { keepInsertedLogKeys?: boolean } = {}) {
  interface Offer { captureId: string; contract: string; logs: Record<string, any>[]; txs: Record<string, any>[] }
  let offers: Offer[] = [];
  let logRows = 0;
  // The RawLogs keys the saves inserted, kept only on request: the re-scan reports per contract
  // what it actually inserted, and a daily capture's hundreds of thousands of keys are not worth
  // holding when nobody reads them.
  const insertedLogKeys = new Set<string>();
  // The widest window any save of this chain actually wrote under, kept so the grades can be
  // applied afterwards over exactly the partitions the rows landed in and no more.
  let written: MergeWindow | null = null;
  const counts = new Map<string, SaveCounts>();

  const countsFor = (captureId: string): SaveCounts => {
    let c = counts.get(captureId);
    if (!c) { c = noCounts(); counts.set(captureId, c); }
    return c;
  };

  /** The distinct keys one table's rows carry, per capture, in offer order. */
  const keysByCapture = (tableId: string, rowsOf: (o: Offer) => Record<string, any>[], batch: Offer[]) => {
    const out = new Map<string, Set<string>>();
    for (const o of batch) {
      const keys = out.get(o.captureId) ?? new Set<string>();
      for (const r of rowsOf(o)) keys.add(mergeKeyOf(tableId, r));
      out.set(o.captureId, keys);
    }
    return out;
  };

  /**
   * Hand one table's reorganisation suspects to the run's warning, per contract, as soon as that
   * table's save returns: a later save that throws must not lose them. Attributed by offer, not by
   * capture id, because the re-scan offers several contracts' rows under one capture id. A key two
   * contracts offered (a shared transaction) counts for each, as on the coverage rows.
   */
  const noteSuspects = (
    tableId: string, rowsOf: (o: Offer) => Record<string, any>[], batch: Offer[], reorgKeys: ReadonlySet<string>,
  ) => {
    if (reorgKeys.size === 0) return;
    const byContract = new Map<string, Set<string>>();
    for (const o of batch) {
      const keys = byContract.get(o.contract) ?? new Set<string>();
      for (const r of rowsOf(o)) {
        const k = mergeKeyOf(tableId, r);
        if (reorgKeys.has(k)) keys.add(k);
      }
      byContract.set(o.contract, keys);
    }
    for (const [contract, keys] of byContract) {
      noteReorgSuspects(
        network.name, network.chainId, contract,
        tableId === RAW_LOGS_TABLE ? keys.size : 0, tableId === RAW_LOGS_TABLE ? 0 : keys.size,
      );
    }
  };

  /**
   * The aggregate stays the truth: the table's matched count after the MERGE minus before. A gap
   * between it and what the keys say was inserted has two causes: another writer touched the same
   * keys in between, or the window already held a key twice (the count before is of distinct
   * keys, the count after is of rows). It is logged and not failed, because the duplicate check at
   * the end of the chain's save is the guard and it fails the run when a duplicate results.
   */
  const checkAggregate = (tableId: string, r: Awaited<ReturnType<typeof stageAndMerge>>) => {
    const expected = r.distinct - r.presentKeys.size;
    if (r.inserted !== expected) {
      log.error(
        `INSERT_COUNT_MISMATCH: the save into ${tableId} on ${network.name} measured ${r.inserted} ` +
        `row(s) inserted, and its keys say ${expected}. Either another writer touched these keys ` +
        `during the save, or a key was already stored twice in the window (the count before the ` +
        `MERGE is of distinct keys, the count after is of rows). The duplicate check at the end of ` +
        `the chain's save decides whether any harm was done.`,
        { tableId, measured: r.inserted, fromKeys: expected, distinct: r.distinct, present: r.presentKeys.size },
      );
    }
  };

  return {
    /** Take one contract's rows for one chunk, under its capture id. Nothing is written until `save`. */
    offer(captureId: string, logs: Record<string, any>[], txs: Record<string, any>[], contract: string): void {
      if (logs.length === 0 && txs.length === 0) return;
      offers.push({ captureId, contract, logs, txs });
      logRows += logs.length;
    },

    /** RawLogs rows held and not yet saved. */
    size: (): number => logRows,

    /** What the saves so far did with one capture's rows. Zeros for a capture that offered none. */
    countsFor,

    /** The widest window any save wrote under, or null when nothing was saved. */
    writtenWindow: (): MergeWindow | null => written,

    /** The RawLogs merge keys the saves inserted; empty unless `keepInsertedLogKeys` was asked for. */
    insertedLogKeys: (): ReadonlySet<string> => insertedLogKeys,

    /**
     * Save everything offered: one statement set per table. Errors come out as `SAVE_FAILED`, and
     * the counts of what an earlier save of this chain already inserted stay readable, so a capture
     * that throws can still say how many rows it had inserted so far.
     */
    async save(): Promise<void> {
      if (offers.length === 0) return;
      const batch = offers;
      offers = [];
      logRows = 0;

      try {
        const logs = batch.flatMap((o) => o.logs);
        if (logs.length > 0) {
          const logKeys = keysByCapture(RAW_LOGS_TABLE, (o) => o.logs, batch);
          const w = windowForRows(logs, CONFIG.MERGE_PADDING_DAYS);
          if (w === null) throw new Error("L0_9: rows to write but no window could be derived");
          written = widen(written, w);
          recordSavedDays(RAW_LOGS_TABLE, network.chainId, network.name, logs);
          const r = await stageAndMerge(
            RAW_LOGS_TABLE, logs, RAW_LOGS_SCHEMA, RUN_ID, w,
            (keys) => noteSuspects(RAW_LOGS_TABLE, (o) => o.logs, batch, keys),
          );
          checkAggregate(RAW_LOGS_TABLE, r);
          for (const [captureId, keys] of logKeys) {
            const c = countsFor(captureId);
            c.distinctOffered += keys.size;
            for (const k of keys) {
              if (r.presentKeys.has(k)) c.skipped += 1;
              else {
                c.inserted += 1;
                if (opts.keepInsertedLogKeys) insertedLogKeys.add(k);
              }
              if (r.reorgKeys.has(k)) c.reorgSuspects += 1;
            }
          }
        }

        // The first offered row per transaction key. A repeat is another contract's log pointing at
        // the same transaction, and it is counted below but never stored a second time.
        const txByKey = new Map<string, Record<string, any>>();
        for (const o of batch) {
          for (const r of o.txs) {
            const k = mergeKeyOf(TRANSACTIONS_TABLE, r);
            if (!txByKey.has(k)) txByKey.set(k, r);
          }
        }
        const txs = [...txByKey.values()];
        if (txs.length > 0) {
          const txKeys = keysByCapture(TRANSACTIONS_TABLE, (o) => o.txs, batch);
          const w = windowForRows(txs, CONFIG.MERGE_PADDING_DAYS);
          if (w === null) throw new Error("L0_9: transactions to write but no window could be derived");
          written = widen(written, w);
          recordSavedDays(TRANSACTIONS_TABLE, network.chainId, network.name, txs);
          const r = await stageAndMerge(
            TRANSACTIONS_TABLE, txs, TRANSACTIONS_SCHEMA, RUN_ID, w,
            (keys) => noteSuspects(TRANSACTIONS_TABLE, (o) => o.txs, batch, keys),
          );
          checkAggregate(TRANSACTIONS_TABLE, r);
          for (const [captureId, keys] of txKeys) {
            const c = countsFor(captureId);
            for (const k of keys) {
              if (r.presentKeys.has(k)) c.txSkipped += 1; else c.txInserted += 1;
              if (r.reorgKeys.has(k)) c.txReorgSuspects += 1;
            }
          }
        }
      } catch (e: any) {
        throw new Error(`SAVE_FAILED: ${String(e?.message ?? e)}`);
      }
    },
  };
}

/**
 * One target's share of a capture: its counters, and its own verdict at the end.
 *
 * WHY THIS IS AN OBJECT NOW. It used to be a page of local variables inside `processTarget`,
 * which was fine while one target owned one fetch. Closing H2 means ONE fetch feeds MANY targets,
 * so the per-target state has to be something a chunk can be handed to. Extracting it is what
 * keeps a single capture implementation: the single-target path and the batched path run this
 * same code, so a fix to one cannot leave the other behind -- which is the defect the previous
 * repair path shipped, sixty-five lines duplicated almost verbatim.
 *
 * IT DOES NOT SAVE. A sink builds its rows from its own projected chunk and hands them back; the
 * chain's writer (`makeChainWriter`) saves every sink's rows together and reports each capture's
 * counts. A sink reaches its verdict, and only then, with the counts, writes its coverage rows.
 */
function makeSink(p: PreparedCapture) {
  const { target, network, captureId, fromBlock, toBlock, startedAt, label, eras } = p;

  let missingTx = 0;
  let logsSeen = 0;
  const emptyChunks: [number, number][] = [];
  const ingestedAt = nowIso();

  return {
    member: { address: target.address.toLowerCase(), fromBlock, toBlock },
    captureId,
    label,
    /** Per-member figures the batched FetchResult cannot carry, because they are per address. */
    tally: () => ({ logsSeen, emptyChunks }),

    /**
     * Consume one chunk ALREADY PROJECTED onto this target, and return the rows it produced. The
     * caller offers them to the chain's writer.
     */
    accept: (chunk: ChunkResult): { logs: Record<string, any>[]; txs: Record<string, any>[] } => {
      const ctx = {
        chainId: target.chainId,
        captureId, runId: RUN_ID,
        sourceKind: chunk.sourceKind, sourceId: chunk.sourceId,
        // Provisional. The final grade is decided once the whole range is known, because a grade
        // is a property of the capture and not of one chunk, and `setCaptureAssurance` writes it
        // onto the rows of the captures that earned it once the range is settled. The insert-only
        // MERGE never rewrites a stored row's grade.
        assurance: "C" as const,
        headAtCapture: chunk.archiveHeight,
        ingestedAt,
      };

      logsSeen += chunk.logs.length;
      // Empty FOR THIS TARGET. A batched chunk full of another contract's logs is not empty for
      // the batch and is empty for this one, and it is this one that has to confirm the negative.
      if (chunk.logs.length === 0) emptyChunks.push([chunk.fromBlock, chunk.toBlock]);

      const logs = rawLogRows(chunk, ctx, eras);
      const txs = transactionRows(chunk, ctx);
      missingTx += missingTransactionCount(chunk, txs.length);
      return { logs, txs };
    },

    /**
     * Record that the capture threw part way.
     *
     * If the fetch throws, rows are already in the table and without this no coverage row would
     * exist for the range that produced them. That is the one state L0-8 exists to prevent: data
     * present, and nothing recording that anybody looked. A live run found this by failing here.
     */
    recordThrow: async (e: any, counts: SaveCounts) => {
      const failed = baseCoverage(target, captureId, fromBlock, toBlock, startedAt);
      failed.status = "incomplete";
      failed.rowsInserted = counts.inserted;
      failed.rowsUpdated = 0;
      failed.rowsMerged = counts.distinctOffered;
      failed.sourceKind = readerFor(network).kind === "index" ? "index" : "rpc";
      failed.sourceId = readerFor(network).id;
      failed.errorMessage =
        `CAPTURE_THREW: ${String(e?.message ?? e)}. Any rows already written for this range are ` +
        `present without a clean capture, so the resume point stays at or below ${fromBlock}.`.slice(0, 4000);
      // A failure to record the failure is worse than the failure, so it is logged rather than
      // allowed to replace the original error.
      try { await recordCoverage(failed); } catch (e2: any) {
        log.error(`Could not record the coverage row for a failed capture: ${e2.message}`, { capture: captureId });
      }
    },

    /**
     * Decide this target's verdict and grade, and write nothing. The chain raises the grades of
     * every capture together afterwards, and then each target records itself.
     */
    verdict: async (fetch: FetchResult): Promise<CaptureVerdict> => {
      // ------------------------------------------- every empty chunk is a negative to confirm
      const unconfirmed: string[] = [];
      let confirmationResult = "unavailable";
      let confirmingSourceId: string | null = null;
      // FINDING C6. The admissibility grade the reader put ON its answer, read here rather than
      // re-decided. The worst grade any empty chunk earned is what the capture carries, because a
      // capture is only as corroborated as its weakest unconfirmed range.
      const evidenceGrades: string[] = [];
      if (CONFIG.CONFIRM_EMPTY_CHUNKS && fetch.emptyChunks.length > 0) {
        log.info(`Confirming ${fetch.emptyChunks.length} empty chunk(s) against independent endpoints`, {
          capture: captureId,
        });
        let anyConfirmed = false;
        let refuted = false;
        for (const [lo, hi] of fetch.emptyChunks) {
          const c = await confirmEmptyRange(network, [target.address], lo, hi);
          evidenceGrades.push(c.evidence.grade);
          const corroborating = c.probe.perEndpoint.filter((e) => e.failures === 0 && e.found === 0);
          if (corroborating.length > 0) confirmingSourceId = corroborating.map((e) => new URL(e.url).host).join("+");
          if (c.evidence.grade === "refutation") refuted = true;
          if (!c.confirmed) {
            unconfirmed.push(`${lo}..${hi} [${c.evidence.grade}]: ${c.reason}`);
            // A REFUTATION is an error: the primary reader missed data that demonstrably exists.
            // An uncorroborated empty range is NOT. It is the ordinary result of asking endpoints
            // that this project has measured returning false zeros, and its consequence is already
            // correct and sufficient: the coverage frontier does not move past it and it is read
            // again. Logging it at error level trained readers to ignore the level.
            if (c.evidence.grade === "refutation") {
              log.error(`REFUTED EMPTY RANGE ${lo}..${hi}`, {
                capture: captureId, reason: c.reason, probeErrors: c.probe.errors.slice(0, 5),
              });
            } else {
              log.warn(`UNCORROBORATED EMPTY RANGE ${lo}..${hi}`, {
                capture: captureId, grade: c.evidence.grade, reason: c.reason,
                cleanEndpoints: c.evidence.cleanEndpoints,
                zeroLogAnswers: c.probe.zeroLogAnswers,
                falseZeroSuspects: c.probe.falseZeroSuspects,
                probeErrors: c.probe.errors.slice(0, 5),
              });
            }
          } else anyConfirmed = true;
        }
        // `disagreed` is not produced here any more, and the reason is worth stating: in an
        // emptiness probe, an endpoint finding logs where another found none IS the refutation
        // case, so the two labels named one fact. What the old code actually wrote `disagreed` on
        // was the case where a second endpoint never answered at all, which is a missing opinion,
        // not a conflict -- the same false label reader.ts already corrected on the chunk path.
        confirmationResult = refuted
          ? "refuted_emptiness"
          : unconfirmed.length > 0 ? "uncorroborated"
            : anyConfirmed ? "identical" : "unavailable";
      }

      // FINDING SA-C23a, the remaining half. PR 71 fixed the half that DROPPED the guard, and
      // hs-worker.mjs forwards it now. The half left was that the guard changed nothing: status
      // was computed before the guard was read, and all the guard did was append a sentence to
      // `error_message`. So a range the reader ITSELF says is still reorganisable was recorded
      // `complete`, and because `isClean` in coverage.ts is `status === "complete" && no skips`,
      // the resume frontier moved straight past it and nothing ever read it again.
      //
      // The guard is the reader saying "I am still holding blocks from here down, and they may be
      // replaced". When the block it names is at or below this capture's own start, the whole
      // capture sits inside that window. That is a status, not a note.
      const rollbackHeld = fetch.rollbackGuards.filter((g) => g.firstBlockNumber <= fromBlock);

      const status = !fetch.complete ? "incomplete"
        : rollbackHeld.length > 0 ? "rollback_eligible"
          : unconfirmed.length > 0 ? "unconfirmed_empty"
            : "complete";

      // FINDING H5. The transaction grain gets its own verdict, because it can fail on its own. A
      // reader that returns every log and omits one of the transactions those logs point at has
      // produced a complete RawLogs range and an incomplete Transactions range, and the previous
      // code copied the log verdict onto the transaction row verbatim. The count was detected,
      // written into `error_message`, and contradicted by the `status` column beside it -- and
      // downstream, an absent Transactions row is indistinguishable from one that does not exist.
      const txStatus = missingTx > 0 ? "incomplete" : status;
      const assurance = gradeCapture(network, fetch, confirmationResult);

      // The rows were written with the conservative provisional grade C, because a grade is a
      // property of the whole capture and is not known while the rows are streaming. The chain
      // raises them once the range is settled (`captureBatch`), one UPDATE per grade per table.
      return {
        fetch, status, txStatus, assurance, confirmationResult, confirmingSourceId,
        unconfirmed, rollbackHeld, evidenceGrades,
      };
    },

    /** Write this target's two coverage rows and return its two outcomes. */
    record: async (v: CaptureVerdict, counts: SaveCounts): Promise<UnitOutcome[]> => {
      const {
        fetch, status, txStatus, assurance, confirmationResult, confirmingSourceId,
        unconfirmed, rollbackHeld, evidenceGrades,
      } = v;
      const { inserted, skipped, distinctOffered, reorgSuspects, txInserted, txSkipped, txReorgSuspects } = counts;

      // The run's one warning is fed by the writer itself (`noteReorgSuspects`), at every save, so a
      // capture that fails after a save, and the re-scan's saves, are in it too. These counts go on
      // this capture's coverage rows only.
      const notes = [...fetch.errors, ...unconfirmed];
      if (reorgSuspects > 0) {
        notes.push(
          `REORG_SUSPECTED: ${reorgSuspects} row(s) already stored under a key the chain now reports ` +
          `in a different block. The save is insert-only, so they were kept as stored, with the ` +
          `block_number, block_hash and block_timestamp they were first written with`
        );
      }
      if (missingTx > 0) {
        notes.push(
          `MISSING_TRANSACTIONS: ${missingTx} transaction(s) were pointed at by a captured log and ` +
          `were not returned by the reader, so no Transactions row exists for them`
        );
      }
      for (const g of rollbackHeld) {
        notes.push(
          `ROLLBACK_GUARD: the reader holds blocks from ${g.firstBlockNumber} in memory, which is at ` +
          `or below this capture's start ${fromBlock}, so part of this range is still ` +
          `rollback-eligible at the source. The capture is recorded 'rollback_eligible' rather than ` +
          `complete, so the resume frontier stays at or below ${fromBlock} and this range is read ` +
          `again once it settles`
        );
      }
      if (evidenceGrades.length > 0) {
        notes.push(`EVIDENCE_GRADES: ${[...new Set(evidenceGrades)].sort().join(",")}`);
      }
      const cause = notes.filter((n) => !n.startsWith("ROLLBACK_GUARD:")).join(" | ");
      const readFailure = status === "complete" ? null : new IncompleteFetchError(
        `${label} ${fromBlock}..${toBlock} is ${status}: ${fetch.skipped.length} skipped chunk(s), ` +
        `${unconfirmed.length} unconfirmed empty range(s), ${rollbackHeld.length} rollback ` +
        `guard(s) holding blocks at or below the start. The coverage row records the gap, so the ` +
        `next run resumes at the edge of the last clean capture rather than above it. ` +
        `Cause: ${cause === "" ? "none recorded" : cause}`
      );

      const row = baseCoverage(target, captureId, fromBlock, toBlock, startedAt);
      row.status = status;
      row.chunksPlanned = fetch.chunksPlanned;
      row.chunksOk = fetch.chunksOk;
      row.skippedRanges = JSON.stringify(fetch.skipped);
      // rows_merged is every distinct row offered to the save; the ones not inserted were already
      // present and skipped. rows_updated stays in the table and is always 0 now.
      row.rowsMerged = distinctOffered;
      row.rowsInserted = inserted;
      row.rowsUpdated = 0;
      row.logsSeen = fetch.logsSeen;
      row.sourceKind = fetch.sourceKind;
      row.sourceId = fetch.sourceId;
      row.confirmingSourceKind = confirmingSourceId ? "rpc" : null;
      row.confirmingSourceId = confirmingSourceId;
      row.confirmationResult = confirmationResult;
      row.assurance = assurance;
      row.headAtCapture = fetch.headAtCapture;
      row.completedAt = nowIso();
      row.errorMessage = notes.join(" | ").slice(0, 4000);
      // Written LAST, after the Transactions row below: the next run resumes from the RawLogs rows
      // alone (`captureChain` loads only that ledger), so this row is what moves the resume point. A
      // Transactions row that fails to insert must leave the resume point where it was, or the range
      // would never get its Transactions receipt. A Transactions row written before a RawLogs insert
      // that fails is written again by the re-read, which the append-only ledger tolerates.

      // The transactions written by this capture get their own coverage row, because they are a
      // different grain into a different table and an empty Transactions table for a range has to
      // be interpretable on its own terms.
      const txRow = baseCoverage(target, `${captureId}:tx`, fromBlock, toBlock, startedAt);
      txRow.targetTable = TRANSACTIONS_TABLE;
      txRow.tableId = TRANSACTIONS_TABLE;
      txRow.status = txStatus;
      txRow.chunksPlanned = fetch.chunksPlanned;
      txRow.chunksOk = fetch.chunksOk;
      txRow.skippedRanges = JSON.stringify(fetch.skipped);
      txRow.rowsInserted = txInserted;
      txRow.rowsUpdated = 0;
      txRow.rowsMerged = txInserted + txSkipped;
      txRow.logsSeen = fetch.logsSeen;
      txRow.sourceKind = fetch.sourceKind;
      txRow.sourceId = fetch.sourceId;
      txRow.confirmationResult = confirmationResult;
      txRow.assurance = assurance;
      txRow.headAtCapture = fetch.headAtCapture;
      txRow.completedAt = nowIso();
      const txNotes: string[] = [];
      if (missingTx > 0) {
        txNotes.push(
          `MISSING_TRANSACTIONS: ${missingTx} transaction(s) pointed at by a captured log were not ` +
          `returned by the reader, so this range is NOT complete for the transaction grain`
        );
      }
      // Recorded here and not only on the RawLogs row: a transaction moved into another block
      // usually brings its logs back under NEW keys, so the RawLogs reorg count sees nothing and
      // this is the only row that can say the stored transaction kept stale block facts.
      if (txReorgSuspects > 0) {
        txNotes.push(
          `REORG_SUSPECTED: ${txReorgSuspects} transaction(s) already stored under a hash the chain ` +
          `now reports in a different block. The save is insert-only, so they were kept as stored, ` +
          `with the block_number, block_hash and block_timestamp they were first written with`
        );
      }
      txRow.errorMessage = txNotes.join(" | ").slice(0, 4000);
      try {
        await writeCoverage(txRow);
        await writeCoverage(row);
      } catch (e: any) {
        if (readFailure && e !== null && typeof e === "object") {
          Object.assign(e, { captureReadFailure: readFailure });
        }
        throw e;
      }

      if (readFailure) {
        // THE CAUSE IS IN THE TEXT. The reader's own error ("HS_TIMEOUT after 120000ms", "every
        // endpoint failed") used to stay on the coverage row only, so the unit said that chunks were
        // skipped and not why, and a retry could not tell a node that timed out from a defect. It is
        // the same notes the coverage row carries, WHOLE: the retry classifies this text, and a cut
        // could drop a persistent cause (MISSING_TRANSACTIONS, a refused token) that comes after a
        // long temporary one. The stop alert bounds what it shows; PipelineRuns keeps it all.
        //
        // The count below says "unconfirmed empty", with a space. It used to say "uncorroborated",
        // which is also a word the retry's temporary list matches, so every incomplete capture
        // looked temporary by its own sentence whatever its cause. The status above carries the
        // words the list matches for the two cases that are temporary by status.
        //
        // The rollback-guard note is left out of the cause. It says the capture is "recorded
        // 'rollback_eligible'", which is another word the temporary list matches, so a capture that
        // stopped for an unknown reason with a guard held would have read as temporary on the guard's
        // sentence alone. The count of guards is in the sentence above, and the note is on the coverage
        // row. A capture whose status really is rollback_eligible is temporary by that status.
        throw readFailure;
      }

      if (txStatus !== "complete") {
        log.error(
          `${label} ${fromBlock}..${toBlock}: the RawLogs range is complete and the Transactions ` +
          `range is ${txStatus}. ${missingTx} transaction(s) are missing.`,
          { capture: captureId }
        );
      }

      log.info(
        `Done ${label}: ${inserted} log(s) inserted, ${skipped} already present, ${txInserted} ` +
        `transaction(s) inserted, ${fetch.chunksOk}/${fetch.chunksPlanned} chunks, assurance ${assurance}`,
        { capture: captureId }
      );

      // One outcome per grain, matching the two coverage rows just written. Returning only the
      // first is what let a complete log range speak for an incomplete transaction range.
      return [
        unit(
          "completed", RAW_LOGS_TABLE,
          `${label} ${fromBlock}..${toBlock} complete at assurance ${assurance}`,
          {
            chainId: target.chainId, address: target.address, fromBlock, toBlock,
            rows: inserted + skipped,
          },
        ),
        unit(
          txStatus === "complete" ? "completed" : "incomplete", TRANSACTIONS_TABLE,
          txStatus === "complete"
            ? `${label} ${fromBlock}..${toBlock}: ${txInserted + txSkipped} transaction(s) merged`
            : `${label} ${fromBlock}..${toBlock}: ${missingTx} transaction(s) pointed at by a captured ` +
              `log were not returned by the reader, so the transaction grain is incomplete`,
          {
            chainId: target.chainId, address: target.address, fromBlock, toBlock,
            rows: txInserted + txSkipped,
            // Only an incomplete grain is a problem, and it is one the reader made: it did not
            // return a transaction a captured log points at.
            step: txStatus === "complete" ? undefined : "read",
            source: txStatus === "complete" ? undefined : fetch.sourceId,
          },
        ),
      ];
    },
  };
}

type CaptureSink = ReturnType<typeof makeSink>;

/**
 * Write one coverage row, marking a failure as a coverage write. The step of a unit that fails
 * because its coverage row could not be inserted is `coverage_write` against BigQuery, and without
 * the mark it would read as a failed read from the chain's reader.
 */
async function writeCoverage(row: CoverageRecord): Promise<void> {
  try {
    await recordCoverage(row);
  } catch (e: any) {
    if (e !== null && typeof e === "object") e.coverageWrite = true;
    throw e;
  }
}

/**
 * The step and source of a capture that threw. The chain writer wraps every failed save as
 * `SAVE_FAILED: `, so that prefix is what tells a save (BigQuery) from a read (the chain's reader);
 * `writeCoverage` marks a failed coverage insert, which is BigQuery as well.
 */
function stepAndSourceOf(network: NetworkConfig, e: any): { step: string; source: string } {
  if (e?.coverageWrite === true) return { step: "coverage_write", source: "bigquery" };
  return String(e?.message ?? e).startsWith("SAVE_FAILED:")
    ? { step: "save", source: "bigquery" }
    : { step: "read", source: readerFor(network).id };
}

/**
 * Read one block range ONCE for every target in it, and give each target its own verdict.
 *
 * THIS IS THE H2 FIX. Every reader in this codebase has always taken a LIST of addresses; the
 * pipeline only ever handed it one, inside a loop, so a chain with N contracts issued N chunk
 * streams over overlapping ranges. The cost model the project is budgeted against assumes one
 * batched address query per chain range, and the gap between the two was measured in tens of
 * times, not percentages.
 *
 * THE RANGE IS THE UNION of the members' ranges, and the projection back onto each member is what
 * keeps the coverage ledger honest: a contract created late is not told about blocks below its
 * own creation, and a chunk that failed is recorded against exactly the contracts whose declared
 * range it overlaps. `batch.ts` owns that projection and is tested on its own, because a
 * plausible-looking wrong attribution here is invisible in the warehouse afterwards.
 */
async function captureBatch(
  network: NetworkConfig,
  sinks: CaptureSink[],
  opts: PipelineOpts
): Promise<Map<string, UnitOutcome[]>> {
  const results = new Map<string, UnitOutcome[]>();
  if (sinks.length === 0) return results;

  const span = unionRange(sinks.map((s) => s.member))!;
  const addresses = sinks.map((s) => s.member.address);
  const chunkRanges: [number, number][] = [];

  log.info(
    `${network.name}: one batched read of ${addresses.length} address(es) over ` +
    `${span.fromBlock}..${span.toBlock}`,
    { mode: opts.mode, reader: readerFor(network).id, addresses: addresses.length }
  );

  // The chain's one writer. Every sink hands its rows to it and it saves once per table, so the
  // saves are made here, one at a time, never in parallel: two concurrent MERGEs into one table is
  // finding C1, and it is still open, so this loop must not be the thing that starts producing it.
  const writer = makeChainWriter(network);

  let fetch: FetchResult;
  try {
    fetch = await fetchRange(network, addresses, span.fromBlock, span.toBlock, async (chunk) => {
      chunkRanges.push([chunk.fromBlock, chunk.toBlock]);
      // Sink by sink, in address order. Rows from different contracts are therefore not in block
      // order inside the writer, which is why a save happens only between chunks: a chunk is a
      // block range, so the end of one is always a block boundary and a save never splits a block.
      for (const s of sinks) {
        const { logs, txs } = s.accept(projectChunk(chunk, s.member));
        writer.offer(s.captureId, logs, txs, s.member.address);
      }
      if (writer.size() >= CONFIG.CHUNK_SIZE_TARGET) await writer.save();
    });
    // What is left, whether the read finished or stopped at a failed chunk: the rows before the
    // failure are written, and the coverage rows below say the range was not completed.
    await writer.save();
  } catch (e: any) {
    // The batched read failed, so EVERY member of it is incomplete. Recording the failure against
    // only the member being written when it threw would leave the others with rows in the table
    // and no coverage row saying anybody looked. Each carries the rows it had inserted so far.
    for (const s of sinks) await s.recordThrow(e, writer.countsFor(s.captureId));
    throw e;
  }

  // A chunk range the reader never reported is still planned work. `skipped` carries the ranges
  // that failed before a chunk existed, so they are added here or a member could see a skip that
  // overlaps no chunk it knows about and compute chunksOk above chunksPlanned.
  for (const [a, b] of fetch.skipped) {
    if (!chunkRanges.some(([x, y]) => x === a && y === b)) chunkRanges.push([a, b]);
  }

  const failedUnit = (s: CaptureSink, e: any): UnitOutcome[] => {
    const failure = unit(
      e instanceof IncompleteFetchError ? "incomplete" : "failed",
      RAW_LOGS_TABLE, `${s.label}: ${e.message}`,
      {
        chainId: network.chainId, address: s.member.address,
        fromBlock: s.member.fromBlock, toBlock: s.member.toBlock,
        ...stepAndSourceOf(network, e),
      },
    );
    const outcomes = [failure];
    if (e?.captureReadFailure instanceof IncompleteFetchError) {
      outcomes.push(unit(
        "incomplete", RAW_LOGS_TABLE, `${s.label}: ${e.captureReadFailure.message}`,
        {
          chainId: network.chainId, address: s.member.address,
          fromBlock: s.member.fromBlock, toBlock: s.member.toBlock,
          step: "read", source: fetch.sourceId,
        },
      ));
    }
    return outcomes;
  };

  // EACH SINK IN TURN: its verdict, then its coverage rows straight away. A verdict can run a
  // confirmation of its empty chunks, which is a network probe and can take long, and the rows of
  // every contract are already saved by now. If the process dies during one contract's
  // confirmation, the contracts before it have their coverage rows, so no saved rows are left
  // with nothing recording that anybody looked. Deciding every verdict first and recording after
  // would leave all of them unrecorded for the whole confirmation phase.
  const graded: { grade: string; captureId: string }[] = [];
  for (const s of sinks) {
    const mine = projectFetchResult(fetch, s.member, chunkRanges, s.tally());
    let verdict: CaptureVerdict;
    try {
      verdict = await s.verdict(mine);
    } catch (e: any) {
      results.set(s.member.address, failedUnit(s, e));
      continue;
    }
    try {
      results.set(s.member.address, await s.record(verdict, writer.countsFor(s.captureId)));
      if (verdict.assurance !== "C") graded.push({ grade: verdict.assurance, captureId: s.captureId });
    } catch (e: any) {
      results.set(s.member.address, failedUnit(s, e));
    }
  }

  // The rows were written with the conservative provisional grade C, because a grade is a
  // property of the whole capture and is not known while the rows are streaming. Correct them now
  // that every range is settled, or the ledger and the rows disagree, which a live run produced: a
  // capture recorded as grade A over rows that every one of them said were C.
  //
  // THIS COMES AFTER THE COVERAGE ROWS, so between a contract's coverage row and this UPDATE its
  // rows say C while the ledger says the higher grade. That is the under-claiming direction, the
  // same state a failed UPDATE already leaves, and it lasts only until the UPDATE below.
  //
  // ONE UPDATE PER GRADE PER TABLE, naming every capture that earned it, over the widest window
  // the chain wrote under. It used to be two per contract.
  const window = writer.writtenWindow();
  if (window !== null) {
    const byGrade = new Map<string, string[]>();
    for (const { grade, captureId } of graded) byGrade.set(grade, [...(byGrade.get(grade) ?? []), captureId]);
    for (const [grade, captureIds] of byGrade) {
      try {
        await setCaptureAssurance(RAW_LOGS_TABLE, captureIds, grade, window);
        await setCaptureAssurance(TRANSACTIONS_TABLE, captureIds, grade, window);
      } catch (e: any) {
        // Leaving C in place under-claims, which is the only safe direction for this to be wrong.
        log.error(
          `Could not raise the assurance grade on the rows of ${captureIds.length} capture(s) to ` +
          `${grade}: ${e.message}. They keep the conservative grade C while the coverage rows ` +
          `carry ${grade}.`,
          { captures: captureIds }
        );
      }
    }
  }
  return results;
}

/**
 * Ingest ONE contract over its own range. Throws on an incomplete fetch rather than recording a
 * success, because a partial range recorded as a success is precisely how a gap becomes permanent.
 *
 * Exported because repair drives the SAME code path over a named range. The previous repair
 * carried its own copy of the fetch, decode and write loop, about sixty-five lines duplicated
 * almost verbatim, so a fix to one path silently left the other behind. This is a batch of one,
 * so it is not a second implementation either.
 */
export async function processTarget(target: CaptureTarget, opts: PipelineOpts): Promise<UnitOutcome[]> {
  const prepared = await prepareTarget(target, opts);
  if ("outcomes" in prepared) return prepared.outcomes;

  const results = await captureBatch(target.network, [prepared.sink], opts);
  const mine = results.get(prepared.sink.member.address) ?? [];
  // A batch of one that produced an incomplete outcome has to throw, because every existing
  // caller of this function reads a throw as "this target did not finish". `captureBatch` catches
  // per member so one member cannot abort the others; here there is only one, so the catch is
  // rethrown rather than swallowed into a returned outcome.
  const bad = mine.find((o) => o.kind === "incomplete" || o.kind === "failed");
  if (bad && mine.length === 1) throw new IncompleteFetchError(bad.detail);
  return mine;
}

/**
 * Ingest every target on one chain with ONE batched read per chain, which is finding H2.
 *
 * Targets that resolve to the same reader are read together; a target the budget declines never
 * reaches the read and returns its refusal outcomes directly.
 */
async function captureChain(
  network: NetworkConfig,
  targets: CaptureTarget[],
  opts: PipelineOpts
): Promise<UnitOutcome[]> {
  const outcomes: UnitOutcome[] = [];
  const sinks: CaptureSink[] = [];

  // ONE LEDGER READ FOR THE CHAIN, before any target is prepared, when this run resumes from
  // coverage. It used to be one per contract. If it fails, every target on the chain fails with
  // the reason and nothing is read: no range was resolved, so no coverage row is written, and
  // none is claimed. Other chains carry on.
  let ledger: Map<string, CaptureInterval[]> | undefined;
  if (resumesFromLedger(opts)) {
    try {
      ledger = await loadChainCoverage(network.chainId, RAW_LOGS_TABLE);
    } catch (e: any) {
      log.error(`Could not read the coverage ledger for ${network.name}: ${e.message}`, { targets: targets.length });
      return targets.map((t) => unit(
        "failed", RAW_LOGS_TABLE,
        `${t.contractName} ${t.address} on ${network.name}: COVERAGE_READ_FAILED: ${e.message}`,
        { chainId: t.chainId, address: t.address, step: "coverage_read", source: "bigquery" },
      ));
    }
  }

  // ONE FINALIZED-BLOCK READ FOR THE CHAIN, after the ledger and before any target is prepared, when
  // the read ends at the tip on a chain that publishes the tag. The head is read first, once, as the
  // reference that tells a stale answer from a fresh one. No head, or no usable answer, refuses the
  // whole chain, the same way an unknown tip does: no range was resolved, so no coverage row is
  // written and none is claimed, and nothing is read. Other chains carry on.
  let finalizedBlock: number | undefined;
  if (needsFinalizedBlock(network, opts)) {
    // Each read can return nothing or throw (a worker error, a malformed answer). Either one refuses
    // this chain with a failed unit per target. A throw must not leave this function: it would skip
    // the run summary and every chain after this one, which the tip read inside `prepareTarget`
    // never did because it sat under the per-target catch.
    let refusal: string | null = null;
    try {
      const head = await getChainTip(network);
      if (head === null) {
        refusal = `Chain tip unavailable for ${network.name}. Refusing to read: the finalized block cannot be judged without a head`;
      } else {
        try {
          const finalized = await getFinalizedBlock(network, head);
          if (finalized.block === null) {
            refusal = `Finalized block unavailable for ${network.name}: ${finalized.errors.join(" | ")}`;
          } else {
            finalizedBlock = finalized.block;
            // An endpoint that failed or answered a stale block is ignored when another one answered,
            // and its reason would otherwise vanish. Kept as a warning so a node going bad is seen
            // before it is the last one left.
            if (finalized.errors.length > 0) {
              log.warn(
                `Finalized block for ${network.name} is ${finalized.block}, from the endpoints that ` +
                `answered usably; ignored: ${finalized.errors.join(" | ")}`
              );
            }
          }
        } catch (e: any) {
          refusal = `Finalized block unavailable for ${network.name}: ${e.message}`;
        }
      }
    } catch (e: any) {
      refusal = `Chain tip unavailable for ${network.name}: ${e.message}`;
    }
    if (refusal !== null) {
      log.error(`${refusal}. Refusing to read: a bound that cannot be known is not a bound.`, { targets: targets.length });
      // The tip comes from the chain's reader; the finalized block from its rpc urls.
      const source = refusal.startsWith("Chain tip unavailable")
        ? readerFor(network).id
        : `rpc:${network.readers.rpcUrls.map((u) => new URL(u).host).join("+")}`;
      return targets.map((t) => unit(
        "failed", RAW_LOGS_TABLE,
        `${t.contractName} ${t.address} on ${network.name}: ${refusal}`,
        { chainId: t.chainId, address: t.address, step: "chain_tip", source },
      ));
    }
  }

  for (const target of targets) {
    try {
      // A contract with no row in the ledger has no coverage, the same answer an empty read gave.
      const captures = ledger ? (ledger.get(target.address.toLowerCase()) ?? []) : undefined;
      const prepared = await prepareTarget(target, opts, captures, finalizedBlock);
      if ("outcomes" in prepared) outcomes.push(...prepared.outcomes);
      else sinks.push(prepared.sink);
    } catch (e: any) {
      log.error(`Failed to prepare ${target.contractName} ${target.address} on ${network.name}: ${e.message}`);
      // A target fails here when its range could not be resolved: the chain tip, or a coverage row
      // that could not be written for a range it declined (`coverage_write`). `read` is the reader's
      // step for the rest.
      const tip = String(e?.message ?? e).startsWith("Chain tip unavailable");
      outcomes.push(unit(
        "failed", RAW_LOGS_TABLE,
        `${target.contractName} ${target.address} on ${network.name}: ${e.message}`,
        {
          chainId: target.chainId, address: target.address,
          ...(tip ? { step: "chain_tip", source: readerFor(network).id } : stepAndSourceOf(network, e)),
        },
      ));
    }
  }

  if (sinks.length === 0) return outcomes;

  try {
    for (const list of (await captureBatch(network, sinks, opts)).values()) outcomes.push(...list);
  } catch (e: any) {
    // The batched read itself threw, so no member got a verdict. Every one of them has had its
    // failure recorded by `recordThrow`; this turns that into an outcome per member so the run
    // record and the exit code see the same number of failures the ledger does.
    log.error(`Batched read failed on ${network.name}: ${e.message}`, { targets: sinks.length });
    for (const s of sinks) {
      outcomes.push(unit(
        e instanceof IncompleteFetchError ? "incomplete" : "failed",
        RAW_LOGS_TABLE, `${s.label}: ${e.message}`,
        {
          chainId: network.chainId, address: s.member.address,
          fromBlock: s.member.fromBlock, toBlock: s.member.toBlock,
          ...stepAndSourceOf(network, e),
        },
      ));
    }
  }
  return outcomes;
}

/** Alert when a chain's newest captured block is older than the threshold. */
async function checkFreshness(networks: NetworkConfig[]): Promise<void> {
  const threshold = CONFIG.FRESHNESS_THRESHOLD_HOURS;
  const now = Date.now();

  for (const network of networks) {
    try {
      const maxTs = await getMaxBlockTimestamp(RAW_LOGS_TABLE, network.chainId);
      if (!maxTs) continue;
      const hoursStale = (now - maxTs.getTime()) / (1000 * 60 * 60);
      if (hoursStale > threshold) {
        log.warn(`Data stale: ${RAW_LOGS_TABLE}/${network.name} is ${Math.round(hoursStale)}h behind`);
        await alertStaleness(RAW_LOGS_TABLE, network.name, maxTs, hoursStale);
      }
    } catch (e: any) {
      log.warn(`Freshness check failed for ${network.name}: ${e.message}`);
    }
  }
}

/**
 * Record that a run declined to start, rather than returning in silence.
 *
 * The global guard's receipt in the readiness audit is that a bare `daily` planned 142 targets,
 * logged REFUSED, and left NOTHING behind: no coverage row, no run row with a real planned count,
 * exit 0. So the refusal is now a parent row per selected chain, with no contract address and no
 * block range, because a run-level refusal covers no range and must not pretend to.
 *
 * One row per chain rather than one per target: 142 targets would be 284 rows announcing a single
 * decision, and plan task 6 explicitly allows one parent refusal whose target set names both
 * grains. `PARENT_GRAIN` is that target set.
 */
async function recordGlobalRefusal(
  networks: NetworkConfig[],
  reason: string,
  plannedTargets: number,
): Promise<void> {
  const startedAt = nowIso();
  for (const network of networks) {
    await recordCoverage({
      captureId: `${RUN_ID}:${network.chainId}:refused_budget`,
      runId: RUN_ID,
      chainId: network.chainId, network: network.name,
      contractAddress: null,
      targetTable: PARENT_GRAIN, tableId: PARENT_GRAIN,
      fromBlock: 0, toBlock: 0,
      status: "refused_budget",
      chunksPlanned: 0, chunksOk: 0, skippedRanges: "[]",
      rowsMerged: 0, rowsInserted: 0, rowsUpdated: 0, logsSeen: 0,
      sourceKind: "unknown", sourceId: "none",
      confirmingSourceKind: null, confirmingSourceId: null,
      confirmationResult: "unavailable",
      assurance: "C",
      headAtCapture: null, missRateCalibrated: null, passesRun: null, gainSeries: null,
      startedAt, completedAt: nowIso(),
      errorMessage:
        `RUN_REFUSED (${plannedTargets} target(s) planned across ${networks.length} chain(s)): ${reason}`
          .slice(0, 4000),
    });
  }
}

/**
 * Main pipeline entry. Every selected chain, every contract the registry lists on it.
 *
 * The contract list comes from the reference seed rather than from this file, which is what makes
 * "adding the 147th contract needs no code change" true rather than aspirational. The previous
 * configuration hard coded two addresses, and as a direct consequence had an entire chain
 * commented out with nothing to notice it.
 *
 * EVERY EXIT FROM THIS FUNCTION NOW CARRIES A SUMMARY. It used to have three early returns that
 * each produced `{ succeeded: 0, failed: 0 }`: no chain matched, the run was globally refused,
 * and the implicit one where every chain had zero targets. All three read as a clean run to the
 * exit mapping. They are now distinct typed outcomes and every one of them is nonzero.
 */
export async function runPipeline(opts: PipelineOpts): Promise<PipelineResult> {
  // Taken before anything is read, so a capture that runs past midnight cannot move the previous-day
  // re-scan onto a different day, and the counter check's settle margin is measured from the run's
  // start.
  // A run that is one attempt of several is handed the first attempt's start instead (retry.ts).
  const runStart = opts.runStart ?? now();
  await ensureInfraTables();
  savedDays.clear();
  reorgSuspected.clear();
  // The first attempt of a run starts the run's reorganisation list; a later attempt adds to it.
  if ((opts.attempt ?? 1) === 1) reorgSuspectedInRun.clear();
  // A later attempt starts with the days an earlier one could not check, so its chain's duplicate
  // check covers them whether or not it saves on them; they come back if the check fails again.
  if ((opts.attempt ?? 1) === 1) uncheckedDays.clear();
  else {
    for (const e of uncheckedDays.values()) addDays(savedDays, e);
    uncheckedDays.clear();
  }

  const summary = new RunSummary();
  const networks = selectedNetworks(opts.chains);
  if (networks.length === 0) {
    const asked = opts.chains?.join(", ") ?? "(none)";
    log.error(`No chain matched filter: ${asked}`);
    summary.add(unit(
      "unsupported", PARENT_GRAIN,
      `no configured chain matched --chains=${asked}; known chains are ` +
      `${Object.values(NETWORKS).map((n) => n.name).join(", ")}`,
      { step: "startup" },
    ));
    return resultOf(summary, 0);
  }

  // A chain outside the frozen release scope is REPORTED and skipped, never captured and never
  // silently dropped. `targetsFor` refuses it unconditionally as a backstop; this is what turns
  // that refusal into an outcome the run record carries, the same shape `plan` mode uses. Without
  // it a bare `daily` would abort on the first out-of-scope chain in the configuration and do
  // none of the work it could have done.
  const { usable: inScope, refused: outOfScope } = partitionByReleaseScope(networks);
  for (const r of outOfScope) {
    log.error(`UNSUPPORTED: ${r.detail}`, { chainId: r.network.chainId });
    summary.add(unit("unsupported", RAW_LOGS_TABLE, r.detail, { chainId: r.network.chainId, step: "startup" }));
  }

  // The run size budget, checked before anything is written, including a capability gap row. A
  // refusal halfway through leaves a warehouse partly covered by a run whose own record says it
  // failed, which is harder to reason about afterwards than either outcome on its own.
  const plannedTargets = inScope
    .filter((n) => n.ingestEnabled && readerFor(n).kind !== "none")
    .reduce((sum, n) => sum + targetsFor(n, { addresses: opts.addresses }).length, 0);

  // Declared BEFORE the guard runs, because plan task 4 requires the persisted run record to
  // carry the REAL planned count of a refused run and that number does not exist afterwards.
  summary.plan(RAW_LOGS_TABLE, plannedTargets);

  const runSize = checkRunSize(plannedTargets, opts);
  if (!runSize.allowed) {
    log.error(`REFUSED: ${runSize.reason}`, {
      plannedContracts: runSize.requested, limit: runSize.limit,
      chains: inScope.map((n) => n.name).join(","),
    });
    await recordGlobalRefusal(inScope, runSize.reason ?? "", plannedTargets);
    // One refused unit per planned target. The run declined all of them, and a count of 1 would
    // under-report the decision by a factor of the whole registry.
    for (const network of inScope) {
      for (const target of targetsFor(network, { addresses: opts.addresses })) {
        summary.add(unit(
          "refused_budget", RAW_LOGS_TABLE,
          `${target.contractName} ${target.address} on ${network.name} was never attempted: ${runSize.reason}`,
          { chainId: target.chainId, address: target.address, step: "budget" },
        ));
      }
    }
    return resultOf(summary, 0);
  }

  let totalRows = 0;

  for (const network of inScope) {
    const reader = readerFor(network);
    if (!network.ingestEnabled || reader.kind === "none") {
      const reason = network.disabledReason ?? reader.reason;
      await recordCapabilityGap(network, reason);
      summary.add(unit(
        "unsupported", RAW_LOGS_TABLE,
        `${network.name} has no adequate reader: ${reason}`,
        { chainId: network.chainId, step: "startup" },
      ));
      continue;
    }

    const targets = targetsFor(network, { addresses: opts.addresses });
    if (targets.length === 0) {
      // Plan task 7: zero selected targets is not a quiet skip. An `--addresses` filter that
      // matches nothing on any chain leaves the run with nothing to do, and a run with nothing to
      // do must not report success.
      const filter = opts.addresses ? `--addresses=${opts.addresses.join(",")}` : "(no filter)";
      log.warn(`No contract in the registry for ${network.name} matched this run's filter ${filter}`);
      summary.add(unit(
        "unsupported", RAW_LOGS_TABLE,
        `no contract in the control plane for ${network.name} matched ${filter}`,
        { chainId: network.chainId, step: "startup" },
      ));
      continue;
    }
    log.info(`${network.name}: ${targets.length} contract(s) to capture via ${reader.id}`, {
      reason: reader.reason,
    });

    // ONE batched read for the whole chain, which is finding H2. The loop that used to sit here
    // called the reader once per contract over overlapping ranges, while every reader in this
    // codebase has always accepted a list of addresses.
    try {
      const captured = await captureChain(network, targets, opts);
      for (const outcome of captured) {
        summary.add(outcome);
        // Only the log grain feeds this counter. It is persisted as `totalRowsMerged` and has
        // always meant RawLogs rows; adding the transaction rows to it would change what a
        // shipped column means rather than report a new fact.
        if (outcome.grain === RAW_LOGS_TABLE) totalRows += outcome.rows;
      }

      // THE PREVIOUS DAY, READ AGAIN FROM THE CHAIN'S SECOND SOURCE, inside this try so the duplicate
      // check below covers the rows it writes. Only a daily run with no explicit range, on a chain
      // that names a second source, and only when the capture left nothing unfinished: a run that is
      // already failing, or that read nothing, has no settled range to look again at. A skip is
      // logged and adds no unit. A re-scan that finds logs is not a failure; one that cannot run is
      // (rescan.ts).
      if (
        opts.mode === "daily" && opts.fromBlock === undefined && opts.toBlock === undefined &&
        network.readers.rescanSource !== null
      ) {
        const plan = rescanPlanFor(captured);
        const captureFailed = captured.some((outcome) =>
          outcome.kind === "failed" || outcome.kind === "incomplete" || outcome.kind === "refused_budget");
        const pendingCaptureEnd = opts.pendingRescanCaptureEnds?.get(network.chainId);
        const planCaptureEnd = "captureEnd" in plan ? plan.captureEnd : undefined;
        const captureEnd = pendingCaptureEnd !== undefined && planCaptureEnd !== undefined
          ? Math.max(pendingCaptureEnd, planCaptureEnd)
          : (pendingCaptureEnd ?? planCaptureEnd);
        if ((captureFailed && pendingCaptureEnd === undefined) || captureEnd === undefined) {
          const reason = "skip" in plan ? plan.skip : "the chain's capture left an unfinished unit";
          log.warn(`Re-scan of the previous day skipped on ${network.name}: ${reason}`);
        } else {
          opts.pendingRescanCaptureEnds?.set(network.chainId, captureEnd);
          const rescan = await rescanPreviousDay(network, targets, captureEnd, runStart, opts.attempt ?? 1);
          const failed = rescan.units.some((outcome) =>
            outcome.kind === "failed" || outcome.kind === "incomplete" || outcome.kind === "refused_budget");
          if (!failed) opts.pendingRescanCaptureEnds?.delete(network.chainId);
          for (const outcome of rescan.units) summary.add(outcome);
          // Its RawLogs rows count in the run's total the way a capture unit's do (inserted plus
          // skipped), without a unit of its own: a re-scan that ran is not a capture.
          totalRows += rescan.rows;
        }
      }
    } finally {
      // The chain's save ends with the duplicate check over the days it wrote, whether or not the
      // read finished: rows written before a failed chunk are the ones most worth checking.
      for (const outcome of await checkSavedDays(network.chainId)) summary.add(outcome);
    }
  }

  // A run that is one attempt of several leaves the freshness check to `finishDailyRun`, so the run
  // checks once and not once per attempt.
  if (opts.mode === "daily" && !opts.deferEndOfRun) await checkFreshness(networks);

  // THE CONTRACT'S OWN COUNTERS, last, so it sees every chain's capture, re-scan and duplicate check.
  // Only a daily run with no explicit range, and only the chains this run ingested cleanly: a
  // chain that failed or read nothing would report a mismatch that is expected noise. A mismatch
  // or an unreadable contract is a failed unit, so the run exits nonzero (counter-check.ts).
  if (opts.mode === "daily" && opts.fromBlock === undefined && opts.toBlock === undefined) {
    for (const outcome of await checkCountersAfterDaily(
      inScope, summary, runStart, opts.pendingCounterCheckDays, opts.pendingCounterCheckReadEnds,
    )) {
      summary.add(outcome);
    }
  }

  // THE ONE WARNING FOR THE INSERT-ONLY TRADE-OFF. A save that finds a stored row under a key the
  // chain now reports in another block keeps the stored row, and says so on the coverage row. That
  // is accepted, and the run does not fail for it; this is the single line per run that makes it
  // visible to someone who is not reading coverage rows. A failed alert is logged and nothing more.
  // An attempt of a daily run with retries leaves it to `finishDailyRun`: one warning for the run.
  if (!opts.deferEndOfRun) await warnReorgSuspected();

  return resultOf(summary, totalRows);
}

/** Send the one reorganisation warning for the run, if any save flagged a suspect. Never throws. */
async function warnReorgSuspected(): Promise<void> {
  if (reorgSuspectedInRun.size === 0) return;
  const suspects = [...reorgSuspectedInRun.values()].sort((x, y) =>
    x.chain === y.chain ? (x.contract < y.contract ? -1 : x.contract > y.contract ? 1 : 0) : (x.chain < y.chain ? -1 : 1));
  // Said once: what was sent is not kept for a later run in the same process.
  reorgSuspectedInRun.clear();
  log.warn(
    `REORG_SUSPECTED on ${suspects.length} contract(s): stored rows kept their first block facts`,
    { suspects },
  );
  try {
    await alertReorgSuspected(RUN_ID, suspects);
  } catch (e: any) {
    log.error(`Could not send the reorg warning: ${e.message}`);
  }
}

/**
 * What a daily run does once, after its last attempt, because it belongs to the run and not to one
 * attempt: the freshness check, and the one reorganisation warning with the suspects any attempt saw.
 * The retry loop calls it; a run that is not retried does the same two things at the end of
 * `runPipeline` itself.
 */
export async function finishDailyRun(opts: PipelineOpts): Promise<void> {
  await checkFreshness(selectedNetworks(opts.chains));
  await warnReorgSuspected();
}

/**
 * The flattened two-number projection the warehouse columns and the CLI have always used.
 *
 * DERIVED, never incremented in parallel. `succeeded` is completions and nothing else, and
 * `failed` is every unit that did not complete and was not a no-op, which is what makes a refused
 * or unsupported unit reach the exit code at all. A no-op is neither: it is counted, and the
 * "zero completed" arm of the exit mapping is what stops a run of pure no-ops exiting 0.
 */
function resultOf(summary: RunSummary, totalRows: number): PipelineResult {
  const t = summary.totals;
  return {
    succeeded: t.completed,
    failed: t.refused + t.unsupported + t.incomplete + t.failed,
    totalRows,
    summary,
  };
}

