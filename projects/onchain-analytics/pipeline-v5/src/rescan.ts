/**
 * rescan.ts -- read the previous UTC day again from the chain's second source, and insert what the
 * first read left out.
 *
 * WHY THIS EXISTS. Any single source can return fewer events than exist, with no error. HyperSync is
 * Celo's reader in a daily run: an empty answer is double-checked (`confirmEmptyRange`), but a log
 * it leaves out of a NON-empty answer is never looked for again, because nothing else reads that
 * block range. So after a chain's capture, a daily run asks the chain's public RPC nodes for every
 * log of yesterday, compares their keys with what RawLogs holds, and inserts only the ones that are
 * missing. The save is insert-only, so anything already stored is skipped and a second look can
 * never overwrite a first one.
 *
 * WHAT IT IS NOT. It is a second look, not proof. forno, one of the three nodes, has been measured
 * returning false zeros on 20 to 90 percent of `eth_getLogs` calls with no error, so a day every url
 * answers short passes as "nothing missing". What it can do is find a log, and a find is sound.
 *
 * WHICH DAY, AND WHICH BLOCKS. The UTC calendar day before the run starts, the unit the save window
 * and the duplicate check already work in. The first and last block of that day are found by binary
 * search on block timestamps, never by arithmetic on a block rate (one chain here changed its block
 * time mid-life). The range is capped at the lowest block this run's own capture reached, so a
 * re-scan never writes above what the capture read, and the capture already stopped at a final
 * block.
 *
 * A FOUND LOG IS NOT A FAILURE and a re-scan that cannot run IS. Finding missing logs means the job
 * the run exists for, a complete day, is now done, and failing it would only send the retry path
 * into a run that had already fixed itself. So it inserts, alerts, and leaves the exit code alone.
 * A re-scan that could not read, hydrate, compare or save leaves the day without its second look
 * and says so with a failed unit, because a check that silently did not run reads exactly like a
 * clean one.
 *
 * THE SAME SAVE CODE. The insert goes through a writer from `makeChainWriter`, the code the capture
 * saves with (its own instance, under the re-scan's capture id). Every writer records the days it
 * saved in the run's saved-days list, so the chain's duplicate check, which runs after this, covers
 * the rows written here too.
 *
 * WHICH HEAD. The block search is bounded by the HIGHEST head the urls report, so one url lagging
 * behind cannot end the day early; a url with no block above its own head answers null and the
 * search moves to the next url. A url whose head is below the range is named in a warning.
 */

import { CONFIG, RAW_LOGS_TABLE, TRANSACTIONS_TABLE } from "./config.js";
import { log, RUN_ID } from "./log.js";
import { nowIso } from "./adapters.js";
import { rpcCall } from "./rpc.js";
import { callRotating, getLogsFrom, hydrateLogs, readerFor, type EndpointAnswer } from "./reader.js";
import { normaliseChunk } from "./normalise.js";
import { projectChunk } from "./batch.js";
import { rawLogRows, transactionRows } from "./rawrow.js";
import { eraIndexFor } from "./registry.js";
import { mergeKeyOf, recordCoverage, storedLogKeys, storedTxHashes } from "./bq.js";
import { windowsForDays } from "./window.js";
import { makeChainWriter, type SaveCounts } from "./pipeline.js";
import { alertRescanFoundMissing } from "./slack.js";
import { unit, type UnitOutcome } from "./outcome.js";
import type { CaptureTarget, ChunkResult, CoverageRecord, NetworkConfig } from "./types.js";

const DAY_SECONDS = 86_400;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

const hexBlock = (n: number): string => "0x" + n.toString(16);

/** The identity of a log: transaction hash and log index, as the stored key is built. */
const keyOfRpcLog = (l: any): string => `${String(l.transactionHash).toLowerCase()}|${Number(l.logIndex)}`;

/** The hosts of a url list, for a source id. */
const hostsOf = (urls: string[]): string => urls.map((u) => new URL(u).host).join("+");

/**
 * Whether a re-scan may run after a chain's capture, and how far it may read.
 *
 * It does not run when the capture left any failed, incomplete or refused unit (the run is already
 * failing, and the range this run reached is not what its units say), or when no RawLogs unit
 * completed (nothing was read to compare against). Otherwise its range ends at the lowest `toBlock`
 * among the completed RawLogs units, never above what this run's own capture reached.
 */
export function rescanPlanFor(outcomes: UnitOutcome[]): { captureEnd: number } | { skip: string } {
  const bad = outcomes.filter((o) => o.kind === "failed" || o.kind === "incomplete" || o.kind === "refused_budget");
  if (bad.length > 0) {
    return {
      skip: `the chain's capture left ${bad.length} failed, incomplete or refused unit(s) ` +
        `(first: ${bad[0].detail.slice(0, 200)}), so the run is already failing and its range is not settled`,
    };
  }
  const ends = outcomes
    .filter((o) => o.kind === "completed" && o.grain === RAW_LOGS_TABLE && o.toBlock !== null)
    .map((o) => o.toBlock as number);
  if (ends.length === 0) return { skip: "no RawLogs unit completed in this run, so nothing was read to re-scan against" };
  return { captureEnd: Math.min(...ends) };
}

/**
 * The chain head as the RPC urls report it: the HIGHEST answer, used only as the upper bound of the
 * block search. The lowest would let one lagging url end the search early and silently shorten the
 * day; with the highest, a url that has no block above its own head answers null and the search's
 * rotation moves past it (`callRotating`). Every url's own head is returned too, so a lagging one can
 * be named. A url that fails or answers something that is not a block number is no answer. Throws
 * when no url answers.
 */
async function rpcHead(network: NetworkConfig): Promise<{ head: number; heads: { host: string; head: number }[] }> {
  const heads: { host: string; head: number }[] = [];
  const errors: string[] = [];
  for (const url of network.readers.rpcUrls) {
    const host = new URL(url).host;
    const r = await rpcCall(url, "eth_blockNumber", []);
    if (r.ok) {
      let n = Number.NaN;
      try { n = Number(BigInt(String(r.result))); } catch { /* counted as unusable below */ }
      if (Number.isFinite(n)) heads.push({ host, head: n });
      else errors.push(`${host}: unusable head ${JSON.stringify(r.result).slice(0, 100)}`);
    } else {
      errors.push(`${host}: ${r.error}`);
    }
    await sleep(CONFIG.RPC_PAUSE_MS);
  }
  if (heads.length === 0) throw new Error(`RPC head unavailable: ${errors.join(" | ")}`);
  return { head: Math.max(...heads.map((h) => h.head)), heads };
}

/**
 * The first block whose timestamp is at or after `unixSeconds`, found by binary search on
 * `eth_getBlockByNumber` between block 1 and `head`, rotating over the chain's rpc urls with
 * `callRotating` (one url, celo.drpc.org, rejects the method and the rotation moves past it).
 * Returns `head + 1` when every block up to the head is earlier than that time.
 *
 * No block-to-time arithmetic: a block's own timestamp is the only thing believed. About 26 calls
 * for a chain of 50 million blocks.
 */
export async function blockAtOrAfter(network: NetworkConfig, unixSeconds: number, head: number): Promise<number> {
  const urls = network.readers.rpcUrls;
  let lo = 1;
  let hi = head + 1;
  let call = 0;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const r = await callRotating(urls, call++, "eth_getBlockByNumber", [hexBlock(mid), false]);
    if (!r.ok) throw new Error(`block search: block ${mid}: ${r.errors.join(" | ")}`);
    const ts = Number(r.result.timestamp);
    if (!Number.isFinite(ts)) throw new Error(`block search: block ${mid} returned no usable timestamp ${JSON.stringify(r.result.timestamp)}`);
    if (ts >= unixSeconds) hi = mid; else lo = mid + 1;
  }
  return lo;
}

/**
 * Re-read the previous UTC day from the chain's second source and insert the logs that are missing.
 * Returns the units the re-scan owes the run: none when it ran (clean, or found and inserted), none
 * when its range was empty, and one failed unit when it could not run.
 *
 * `captureEnd` is the highest block this run's own capture reached on every contract (see
 * `rescanPlanFor`). `targets` are every target of the chain in this run, one address list.
 * `runStart` is when the run began: the day re-scanned is the one before it, fixed before the
 * capture so a capture that runs past midnight cannot move it. `attempt` is which attempt of the
 * run this is (1 for a run that is not retried): it is in the capture id, so a second attempt writes
 * its coverage rows under an id of its own and does not repeat the first one's. `rows` is the RawLogs
 * rows the re-scan saved (inserted plus skipped), for the run's total.
 */
export async function rescanPreviousDay(
  network: NetworkConfig,
  targets: CaptureTarget[],
  captureEnd: number,
  runStart: Date,
  attempt = 1
): Promise<{ units: UnitOutcome[]; rows: number }> {
  const startedAt = nowIso();
  const run = runStart;
  const dayStartMs = Date.UTC(run.getUTCFullYear(), run.getUTCMonth(), run.getUTCDate() - 1);
  const day = new Date(dayStartMs).toISOString().slice(0, 10);
  const dayStart = dayStartMs / 1000;

  if (network.readers.rescanSource !== "rpc") {
    // Only the rpc source is built. A chain configured for another one must say so, not skip.
    const detail =
      `RESCAN_UNSUPPORTED: ${network.name} names the re-scan source ${JSON.stringify(network.readers.rescanSource)}, ` +
      `and only "rpc" is built`;
    log.error(detail);
    return {
      units: [unit("unsupported", RAW_LOGS_TABLE, detail, {
        chainId: network.chainId, step: "rescan", source: `rpc:${hostsOf(network.readers.rpcUrls)}`,
      })],
      rows: 0,
    };
  }

  const urls = network.readers.rpcUrls;
  let range: { from: number; to: number } | null = null;
  let captureId = "";
  let head: number | null = null;
  let sourceId = `rpc:${hostsOf(urls)}`;
  let failureSource = sourceId;
  let logsSeen = 0;
  let chunksPlanned = 0;
  let chunksOk = 0;
  let skipped: [number, number][] = [];
  let tail = "";
  let writer: ReturnType<typeof makeChainWriter> | null = null;
  /** The RawLogs rows offered to the writer, so the alert can count per contract what it inserted. */
  const offeredLogs: Record<string, any>[] = [];
  /** The grains whose coverage row was written, so a failure records only the ones still missing. */
  const recorded = new Set<string>();
  let insertedAnnounced = false;
  const countsNow = (): SaveCounts | null => (writer && captureId ? writer.countsFor(captureId) : null);
  /** The result, with the RawLogs rows saved so far, also when the re-scan failed after a save. */
  const done = (units: UnitOutcome[]) => ({ units, rows: countsNow()?.distinctOffered ?? 0 });

  /** The two coverage rows, with this re-scan's own capture ids and no contract address. */
  const coverageRows = (status: string, message: string): CoverageRecord[] => {
    const c = countsNow();
    return ([[RAW_LOGS_TABLE, captureId], [TRANSACTIONS_TABLE, `${captureId}:tx`]] as const).map(([grain, id]) => ({
      captureId: id, runId: RUN_ID,
      chainId: network.chainId, network: network.name,
      contractAddress: null,
      targetTable: grain, tableId: grain,
      fromBlock: range!.from, toBlock: range!.to,
      status,
      chunksPlanned, chunksOk, skippedRanges: JSON.stringify(skipped),
      rowsMerged: c === null ? 0 : grain === RAW_LOGS_TABLE ? c.distinctOffered : c.txInserted + c.txSkipped,
      rowsInserted: c === null ? 0 : grain === RAW_LOGS_TABLE ? c.inserted : c.txInserted,
      rowsUpdated: 0, logsSeen,
      sourceKind: "rpc" as const, sourceId,
      confirmingSourceKind: null, confirmingSourceId: null,
      confirmationResult: "unavailable",
      assurance: "C" as const,
      headAtCapture: head, missRateCalibrated: null, passesRun: null, gainSeries: null,
      startedAt, completedAt: nowIso(),
      errorMessage: message.slice(0, 4000),
    }));
  };

  /**
   * Say which logs the re-scan inserted, per contract, in the log and in Slack: only the logs the save
   * actually inserted, because a log the compare called missing can still be skipped by it. Called when
   * the re-scan finishes, and also when it fails after a save that already inserted logs, so those logs
   * are never in the table unannounced. The finding is logged before the alert is sent, so a failed
   * alert cannot replace it. Returns nothing and never throws.
   */
  const announceInserted = async (message: string): Promise<void> => {
    const inserted = countsNow()?.inserted ?? 0;
    if (inserted === 0 || writer === null || insertedAnnounced) return;
    insertedAnnounced = true;
    const insertedKeys = writer.insertedLogKeys();
    const perContract = new Map<string, number>();
    for (const row of offeredLogs) {
      if (!insertedKeys.has(mergeKeyOf(RAW_LOGS_TABLE, row))) continue;
      const a = String(row.contract_address).toLowerCase();
      perContract.set(a, (perContract.get(a) ?? 0) + 1);
    }
    const sorted = new Map([...perContract.entries()].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
    log.error(
      `RESCAN_FOUND_MISSING: ${inserted} log(s) on ${network.name} for ${day} were not stored by the ` +
      `first read and have been inserted. ${message}`,
      { captureId, perContract: Object.fromEntries(sorted) },
    );
    try {
      await alertRescanFoundMissing(RUN_ID, network.name, day, sorted, readerFor(network).id);
    } catch (e: any) {
      log.error(`Could not send the re-scan alert for ${network.name} on ${day}: ${e.message}`);
    }
  };

  try {
    const heads = await rpcHead(network);
    head = heads.head;
    // The capture's end is a final block, so a url set that cannot reach it is broken or far behind.
    // Bounding the search by such a head would end the range early and still report success.
    if (head < captureEnd) {
      throw new Error(
        `the highest head the rpc urls report, ${head}, is below this run's capture end ${captureEnd}, so ` +
        `they cannot serve the range the capture read: ${heads.heads.map((h) => `${h.host} ${h.head}`).join(", ")}`
      );
    }
    const from = await blockAtOrAfter(network, dayStart, head);
    const nextDayFrom = await blockAtOrAfter(network, dayStart + DAY_SECONDS, head);
    // `head + 1` means no block up to the head is in the next day yet, so the day goes on past it.
    const dayEndFound = nextDayFrom <= head;
    const to = Math.min(nextDayFrom - 1, captureEnd);
    if (to < from) {
      log.warn(
        `Re-scan of ${day} skipped on ${network.name}: its range ${from}..${to} is empty ` +
        `(this run's capture reached block ${captureEnd}, the day starts at block ${from})`
      );
      return done([]);
    }
    range = { from, to };
    // The capture stopped inside the day (a run started too early, or a chain far behind): the tail
    // is not looked at again by this run, and the next run re-scans its own previous day. Said in the
    // log and on the ledger row, so a partial second look never reads as a whole one.
    tail = !dayEndFound || nextDayFrom - 1 > captureEnd
      ? `; the capture reached only block ${captureEnd}, so the rest of ${day} after it is not re-scanned in this run`
      : "";
    if (tail) log.warn(`Re-scan of ${day} on ${network.name}${tail}`);
    // A url whose own head is below the range cannot answer for the blocks above it; its empty answer
    // there is a false zero, covered only by the other urls.
    for (const h of heads.heads.filter((x) => x.head < to)) {
      log.warn(
        `Re-scan of ${day} on ${network.name}: ${h.host} reports head ${h.head}, below the range's last ` +
        `block ${to}; only the other urls answer for the blocks above it`
      );
    }
    captureId = `${RUN_ID}:rescan:${attempt}:${network.chainId}:${from}-${to}`;
    log.info(`Re-scan of ${day} on ${network.name}: blocks ${from}..${to} from ${hostsOf(urls)}`, {
      captureId, captureEnd, head,
    });

    // ------------------------------------------------------------------------------- read
    const addresses = targets.map((t) => t.address);
    // A range below one block would never advance the loop below: the run would hang instead of failing.
    if (!Number.isInteger(network.readers.rpcLogRange) || network.readers.rpcLogRange < 1) {
      throw new Error(
        `the chain's rpc log range is ${network.readers.rpcLogRange}, and it must be a whole number of at ` +
        `least 1 block (CELO_RPC_LOG_RANGE and the like)`
      );
    }
    const subRanges: [number, number][] = [];
    for (let lo = from; lo <= to; lo += network.readers.rpcLogRange) {
      subRanges.push([lo, Math.min(lo + network.readers.rpcLogRange - 1, to)]);
    }
    chunksPlanned = subRanges.length;

    const union = new Map<string, any>();
    const answered = new Set<string>();
    const cap = network.readers.rpcLogResultCap;
    const headByHost = new Map(heads.heads.map(({ host, head: endpointHead }) => [host, endpointHead]));
    for (const [lo, hi] of subRanges) {
      const answers: EndpointAnswer[] = [];
      for (const url of urls) {
        answers.push(await getLogsFrom(url, addresses, lo, hi));
        await sleep(CONFIG.RPC_PAUSE_MS);
      }
      const good = answers.filter((a) => {
        const endpointHead = headByHost.get(new URL(a.url).host);
        return a.ok && endpointHead !== undefined && endpointHead >= hi;
      });
      if (good.length === 0) {
        skipped = [[lo, to]];
        const excluded = answers
          .filter((a) => a.ok)
          .map((a) => {
            const host = new URL(a.url).host;
            const endpointHead = headByHost.get(host);
            return endpointHead === undefined
              ? `${host} (no usable head was reported)`
              : `${host} (reported head ${endpointHead}, below sub-range end ${hi})`;
          });
        const errors = answers
          .filter((a) => !a.ok)
          .map((a) => `${a.url}: ${a.error}`)
          .join(" | ");
        throw new Error(
          `sub-range ${lo}..${hi}: every endpoint failed or was below its reported head; ` +
          `excluded successful responses: ${excluded.join(", ") || "none"}; endpoint errors: ${errors || "none"}`
        );
      }
      // A result at or above the measured per-response cap is a truncation, not an answer.
      if (cap !== null && good.some((a) => a.logs.length >= cap)) {
        skipped = [[lo, to]];
        throw new Error(
          `sub-range ${lo}..${hi}: an endpoint returned ${Math.max(...good.map((a) => a.logs.length))} logs ` +
          `against a measured per-response cap of ${cap}, so the answer may be truncated and is refused`
        );
      }
      for (const a of good) {
        answered.add(a.url);
        for (const l of a.logs) union.set(keyOfRpcLog(l), l);
      }
      chunksOk += 1;
    }
    const answeredUrls = urls.filter((u) => answered.has(u));
    sourceId = `rpc:${hostsOf(answeredUrls)}`;
    logsSeen = union.size;

    // ---------------------------------------------------------------------------- compare
    const [window] = windowsForDays([day], CONFIG.MERGE_PADDING_DAYS);
    failureSource = "bigquery";
    const stored = await storedLogKeys(network.chainId, from, to, window);
    // A log counts as stored only when its transaction is stored too. RawLogs saves before
    // Transactions, so a save that failed between the two leaves logs whose transactions are missing,
    // and a retry that looked at RawLogs alone would never fill them in. Offering such a log again is
    // safe: the insert-only save skips its stored log row and inserts only the transaction.
    const storedTx = await storedTxHashes(network.chainId, from, to, window);
    failureSource = `rpc:${hostsOf(urls)}`;
    const missing = [...union.entries()]
      .filter(([k, l]) => !stored.has(k) || !storedTx.has(String(l.transactionHash).toLowerCase()))
      .map(([, l]) => l);
    const alreadyStored = union.size - missing.length;
    // For the record only: stored logs in the range that no url returned, a measure of RPC false
    // zeros. A run limited with --addresses counts the other contracts' stored logs here too.
    let noUrlReturned = 0;
    for (const k of stored) if (!union.has(k)) noUrlReturned += 1;

    // ----------------------------------------------------------------------------- insert
    if (missing.length > 0) {
      const hydrated = await hydrateLogs(answeredUrls, missing);
      if (!hydrated.ok) throw new Error(`HYDRATION_FAILED ${hydrated.reason}`);

      const chunk: ChunkResult = {
        fromBlock: from, toBlock: to, ok: true,
        logs: missing.map((l) => ({
          blockNumber: Number(l.blockNumber),
          blockHash: l.blockHash,
          transactionHash: l.transactionHash,
          transactionIndex: Number(l.transactionIndex),
          logIndex: Number(l.logIndex),
          address: l.address,
          data: l.data,
          topics: Array.isArray(l.topics) ? l.topics : [],
          removed: typeof l.removed === "boolean" ? l.removed : null,
        })),
        transactions: hydrated.transactions, blocks: hydrated.blocks,
        nextBlock: to + 1, archiveHeight: head, rollbackGuard: null,
        sourceKind: "rpc", sourceId, attempts: [], ms: 0,
      };
      normaliseChunk(chunk);

      const ctx = {
        chainId: network.chainId, captureId, runId: RUN_ID,
        sourceKind: "rpc" as const, sourceId,
        // One source enumerated these rows, so C. Under-claiming is the safe direction.
        assurance: "C" as const,
        headAtCapture: head, ingestedAt: nowIso(),
      };
      writer = makeChainWriter(network, { keepInsertedLogKeys: true });
      for (const t of targets) {
        const mine = projectChunk(chunk, { address: t.address, fromBlock: from, toBlock: to });
        if (mine.logs.length === 0) continue;
        const rows = rawLogRows(mine, ctx, eraIndexFor(t.chainId, t.address));
        const txRows = transactionRows(mine, ctx);
        const txRowsByHash = new Map(txRows.map((row) => [String(row.tx_hash).toLowerCase(), row]));
        for (const entry of mine.logs) {
          const txHash = String(entry.transactionHash).toLowerCase();
          const txRow = txRowsByHash.get(txHash);
          if (!txRow || Number(txRow.block_number) !== Number(entry.blockNumber)) {
            throw new Error(
              `MISSING_TRANSACTIONS: log ${txHash} at block ${entry.blockNumber} has no writable transaction row`
            );
          }
        }
        offeredLogs.push(...rows);
        writer.offer(captureId, rows, txRows, t.address);
      }
      failureSource = "bigquery";
      await writer.save();
    }

    // ---------------------------------------------------------------------------- record
    // "Inserted" is what the save reports, not what the compare predicted: a key stored under another
    // block (outside the day's block range, inside the save window) is called missing by the compare
    // and skipped by the insert-only save.
    const inserted = countsNow()?.inserted ?? 0;
    const txInserted = countsNow()?.txInserted ?? 0;
    const message =
      `RESCAN of ${day} blocks ${from}..${to}: rpc returned ${union.size} log(s), ${alreadyStored} already ` +
      `stored, ${missing.length} missing, ${inserted} inserted, ${txInserted} transaction(s) inserted, ` +
      `${noUrlReturned} stored log(s) no url returned` +
      tail;
    if (inserted === 0) {
      if (missing.length > 0) {
        log.warn(
          `${message}. No log was inserted: the ${missing.length} log(s) the compare called missing were ` +
          `already stored, under another block or with only their transaction missing`,
          { captureId }
        );
      } else {
        log.info(message, { captureId });
      }
    } else {
      await announceInserted(message);
    }

    // Each grain is marked only once its row is written, so a failure part way records the grain
    // still missing a row and never writes a second, contradicting row for one already written.
    failureSource = "bigquery";
    for (const row of coverageRows("complete", message)) {
      await recordCoverage(row);
      recorded.add(row.targetTable);
    }
    return done([]);
  } catch (e: any) {
    const where = range ? `${range.from}..${range.to}` : "unknown";
    const detail = `RESCAN_FAILED: ${day} blocks ${where}: ${String(e?.message ?? e)}`;
    log.error(detail);
    await announceInserted(detail);
    if (range) {
      // The range is known, so say it was looked at and not finished, for every grain whose row is
      // not written yet: rows may already be inserted, and every inserted row needs a coverage row
      // naming its capture. A grain whose success row was written keeps it alone; a second row under
      // the same capture id would contradict it. A failure to record the failure is logged and never
      // allowed to replace it.
      try {
        for (const row of coverageRows("incomplete", detail)) {
          if (!recorded.has(row.targetTable)) await recordCoverage(row);
        }
      } catch (e2: any) {
        log.error(`Could not record the coverage rows for a failed re-scan: ${e2.message}`, { capture: captureId });
      }
    }
    return done([unit("failed", RAW_LOGS_TABLE, detail, {
      chainId: network.chainId, fromBlock: range?.from, toBlock: range?.to,
      step: "rescan", source: failureSource,
    })]);
  }
}
