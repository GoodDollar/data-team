/**
 * window.ts -- L0-9. The literal window every write puts on its target's partitioning column.
 *
 * THE RULE, AND WHY EACH PART OF IT IS THERE. All three facts below were measured on a fixture
 * built to the shipping column list, and each corresponds to a failure that is silent without it.
 *
 *   1. A MERGE with no predicate on the target SCANS THE WHOLE TARGET. Nothing about the
 *      statement looks wrong. At 719 million rows that is 0.3519 USD per run against 0.0280
 *      scoped, which is 3,083 USD a year against 245 at hourly ingestion. RawLogs and
 *      Transactions therefore carry require_partition_filter, which REFUSES the unscoped form.
 *
 *   2. THE WINDOW HAS TO BE A LITERAL, AND COMPUTING IT IS THE WRITING PROGRAM'S JOB. Deriving
 *      it inside the statement fails two ways and both were measured. A scalar subquery in the ON
 *      clause is refused by BigQuery itself, "Unsupported subquery with table in join predicate",
 *      on a guarded and an unguarded table alike. A predicate correlated to the source row is
 *      refused by the guard, because a filter depending on a joined row cannot eliminate a
 *      partition before the query runs. A scripting variable satisfies the guard but turns the
 *      submission into a statement of type SCRIPT, which retires the one mechanical check that
 *      catches a file that has run away into production. So the program computes it. This module
 *      is that computation.
 *
 *   3. THE PADDING IS NOT DECORATION AND IT HAS A BOUND. A MERGE whose target window does not
 *      cover an already present row inserts a SECOND row under the same merge key. This is
 *      ordinary MERGE semantics rather than a side effect of the guard, and it reproduced on an
 *      unguarded table of the same shape. The case that makes padding necessary is a log whose
 *      timestamp moves between two ingestions, which is what a reorganisation does: unpadded, a
 *      move across the window edge gave 2 rows under one key, padded gave 1.
 *      THE BOUND, SINCE THE SAVE BECAME INSERT-ONLY: the window is the whole UTC days the rows
 *      fall in plus ONE DAY each side, the rule agreed for the daily save. A stored row is a match
 *      candidate when its timestamp is within 1 to 2 days of the incoming row's, depending on the
 *      time of day. A reorganisation moves a log by seconds, so only a re-read that moved a row by
 *      more than a day would insert a twin. The month padding this replaced reached 31 to 62
 *      days, and a row displaced 95 days duplicated even then. A statement that deliberately
 *      rewrites history states its own window through `windowForSpan`.
 *      The cost side: the table is partitioned by month, so a day's save reads the one monthly
 *      partition its rows are in (two at a month edge) instead of three or four. A flush whose
 *      rows span several months reads each of those months.
 *
 * WHERE THE TIMESTAMPS COME FROM, which is the question the window rule turns on.
 * They come from the rows being written. Every row carries the block timestamp the reader
 * returned for its own block, and `block_timestamp` is NOT NULL at L0, so a row with no timestamp
 * cannot be written at all. That makes the window undefined only when there is nothing to write,
 * which is the one case where no window is needed. There is deliberately NO block-height-to-time
 * arithmetic anywhere in this module: one chain in this set changed cadence from five seconds to
 * one second mid-life, so any such conversion is wrong across that boundary.
 */

import type { MergeWindow } from "./types.js";

/** Start of the UTC month containing `d`. */
function startOfMonthUtc(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1, 0, 0, 0, 0));
}

/** Shift a month-start by whole months. Uses Date.UTC month arithmetic, which normalises the year. */
function addMonthsUtc(d: Date, months: number): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1, 0, 0, 0, 0));
}

/** Start of the UTC day containing `d`, shifted by whole days. Date.UTC normalises month ends. */
function dayStartUtc(d: Date, days = 0): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + days, 0, 0, 0, 0));
}

/** `2026-01-01 00:00:00` form, which is what a BigQuery TIMESTAMP literal takes. */
function sqlTs(d: Date): string {
  return d.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "");
}

export const DEFAULT_PADDING_DAYS = 1;
export const DEFAULT_PADDING_MONTHS = 1;

/**
 * The window for a set of rows about to be merged.
 *
 * The whole UTC days the rows fall in, padded whole days each side: one by default, the rule
 * agreed for the daily save. Returns null when there is nothing to write, which the caller must
 * treat as "do not submit a MERGE" rather than "submit one with no window".
 */
export function windowForRows(
  rows: Record<string, any>[],
  paddingDays = DEFAULT_PADDING_DAYS
): MergeWindow | null {
  if (rows.length === 0) return null;

  let min: number | null = null;
  let max: number | null = null;
  for (const r of rows) {
    if (r.block_timestamp === null || r.block_timestamp === undefined) {
      // block_timestamp is NOT NULL at L0, so this row could never be written. Failing here names
      // the cause; failing at the load job names a column and not the reason.
      throw new Error("L0_9: a row reached the write path with no block_timestamp, so no window can cover it");
    }
    const t = Date.parse(r.block_timestamp);
    if (Number.isNaN(t)) {
      throw new Error(`L0_9: block_timestamp ${r.block_timestamp} is unparsable, so no window can cover it`);
    }
    if (min === null || t < min) min = t;
    if (max === null || t > max) max = t;
  }

  if (!Number.isInteger(paddingDays) || paddingDays < 0) {
    throw new Error(`L0_9: the window padding must be a whole number of days, got ${paddingDays}`);
  }

  const lo = new Date(min as number);
  const hi = new Date(max as number);
  return {
    fromTs: sqlTs(dayStartUtc(lo, -paddingDays)),
    // The upper bound is exclusive, so the day CONTAINING the latest row has to be included
    // whole: one day past its start, then the padding on top of that.
    toTs: sqlTs(dayStartUtc(hi, 1 + paddingDays)),
    sourceMinTs: sqlTs(lo),
    sourceMaxTs: sqlTs(hi),
  };
}

/** The UTC day a row's block_timestamp falls on, as `YYYY-MM-DD`. Throws on a missing or bad value. */
export function utcDayOf(row: Record<string, any>): string {
  const t = Date.parse(row.block_timestamp);
  if (row.block_timestamp === null || row.block_timestamp === undefined || Number.isNaN(t)) {
    throw new Error(`L0_9: block_timestamp ${row.block_timestamp} cannot be placed on a day`);
  }
  return new Date(t).toISOString().slice(0, 10);
}

/**
 * One window per run of consecutive days, each padded whole days either side: the scope of the
 * duplicate check at the end of a save, which is the days written plus a day either side.
 *
 * Split at a gap rather than spanning it, because a repair can write a day in 2024 and a day in
 * 2026, and one window across both would read every month between them. Consecutive days are kept
 * together, so a daily run or a backfill over a contiguous range is one statement.
 *
 * DAYS WHOSE PADDED WINDOWS WOULD OVERLAP OR TOUCH ARE KEPT TOGETHER TOO. Two windows that overlap
 * count a duplicate in the overlap twice, and two that touch miss a pair whose copies sit either
 * side of the shared edge, which is exactly a log that moved across midnight. With one day of
 * padding that means days up to three apart share a window; the days between them are each within
 * a day of a written day, so the scope is unchanged.
 */
export function windowsForDays(days: Iterable<string>, paddingDays = DEFAULT_PADDING_DAYS): MergeWindow[] {
  const sorted = [...new Set(days)].sort();
  const dayMs = 86_400_000;
  const joinWithin = (1 + 2 * paddingDays) * dayMs;
  const runs: [string, string][] = [];
  for (const d of sorted) {
    const last = runs[runs.length - 1];
    if (last && Date.parse(d + "T00:00:00Z") - Date.parse(last[1] + "T00:00:00Z") <= joinWithin) last[1] = d;
    else runs.push([d, d]);
  }
  return runs.map(([first, last]) => {
    const lo = new Date(first + "T00:00:00Z");
    const hi = new Date(last + "T00:00:00Z");
    return {
      fromTs: sqlTs(dayStartUtc(lo, -paddingDays)),
      toTs: sqlTs(dayStartUtc(hi, 1 + paddingDays)),
      sourceMinTs: sqlTs(lo),
      sourceMaxTs: sqlTs(dayStartUtc(hi, 1)),
    };
  });
}

/**
 * A window covering an explicit span, for a statement that deliberately rewrites history.
 *
 * The padding bound above covers a reorganisation, which moves a transaction by seconds. It does
 * NOT cover a correction that rewrites a row's timestamp by more than a day, and a rule copied
 * without its failure mode gets applied where it does not hold. Anything doing that names its own
 * range here and says so. Whole months, padded whole months each side; used by `dedupTable`.
 */
export function windowForSpan(from: Date, to: Date, paddingMonths = DEFAULT_PADDING_MONTHS): MergeWindow {
  return {
    fromTs: sqlTs(addMonthsUtc(startOfMonthUtc(from), -paddingMonths)),
    toTs: sqlTs(addMonthsUtc(startOfMonthUtc(to), 1 + paddingMonths)),
    sourceMinTs: sqlTs(from),
    sourceMaxTs: sqlTs(to),
  };
}

/**
 * The window covering exactly `[fromSec, toSecExclusive)`, in Unix seconds, with no padding.
 *
 * For a READ that names its own span, such as the days a contract counter check compares: nothing
 * is written, so there is no moved row to catch at an edge and padding would only read more.
 */
export function windowForSeconds(fromSec: number, toSecExclusive: number): MergeWindow {
  const from = sqlTs(new Date(fromSec * 1000));
  const to = sqlTs(new Date(toSecExclusive * 1000));
  return { fromTs: from, toTs: to, sourceMinTs: from, sourceMaxTs: to };
}

/**
 * The window rendered as the two lines that go into an ON clause, aliased to the target.
 *
 * Returned as SQL text rather than as a parameter because a required partition filter has to be
 * readable by the engine BEFORE the query runs, and a query parameter is not. That is measured,
 * not assumed: a parameterised bound is accepted by BigQuery in general, and refused here.
 */
export function windowPredicate(alias: string, w: MergeWindow): string {
  return `${alias}.block_timestamp >= TIMESTAMP('${w.fromTs}') AND ${alias}.block_timestamp < TIMESTAMP('${w.toTs}')`;
}

/**
 * How many monthly partitions a window touches. A load or query job may modify at most 4,000.
 *
 * Counted from the month of the lower bound to the month of the last instant BEFORE the exclusive
 * upper bound, both included. Subtracting the two bounds' months only works when both sit on a
 * month start; a day window inside one month would count 0.
 */
export function partitionsSpanned(w: MergeWindow): number {
  const a = new Date(w.fromTs + "Z");
  const b = new Date(Date.parse(w.toTs + "Z") - 1);
  return (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth()) + 1;
}

/**
 * The smallest window covering both, for a statement that has to reach every partition a capture
 * wrote into across several flushes.
 *
 * A capture that flushes more than once writes under a different window each time, and a later
 * statement scoped to only the last of them would silently miss the rows the earlier flushes
 * wrote. That is the same shape as a MERGE window that does not cover an existing row, which is
 * the defect the padding rule exists for.
 */
export function widen(a: MergeWindow | null, b: MergeWindow): MergeWindow {
  if (a === null) return b;
  const lo = (x: string, y: string) => (Date.parse(x + "Z") <= Date.parse(y + "Z") ? x : y);
  const hi = (x: string, y: string) => (Date.parse(x + "Z") >= Date.parse(y + "Z") ? x : y);
  return {
    fromTs: lo(a.fromTs, b.fromTs),
    toTs: hi(a.toTs, b.toTs),
    sourceMinTs: lo(a.sourceMinTs, b.sourceMinTs),
    sourceMaxTs: hi(a.sourceMaxTs, b.sourceMaxTs),
  };
}
