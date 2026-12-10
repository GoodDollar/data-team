/**
 * counter-check.ts -- the check against a contract's own daily counters, at the end of a daily run.
 *
 * WHY IT EXISTS. Every other check in a daily run compares the warehouse with data this pipeline
 * read itself: the duplicate check counts stored keys, the re-scan asks a second source for the
 * same logs. The Celo UBIScheme keeps its own per-day claimer count and claim amount in public
 * state, which does not pass through any of our readers. That makes it the one check that cannot
 * share a blind spot with the pipeline, so the daily run asks it, for the two newest protocol days
 * that have settled, and fails when a day disagrees.
 *
 * It reuses `runVerify` (reconcile.ts) with the days named, so the contract is read at one pinned
 * block, the warehouse is read under a literal window over those days only, and each compared day
 * is appended to OracleReconciliation. What this file adds is the choice of days, the choice of
 * chains, and the mapping of a verification report onto the units and alerts of a run.
 */

import { CONFIG, NETWORKS, ORACLES, RAW_LOGS_TABLE } from "./config.js";
import type { OracleConfig } from "./config.js";
import { dayOf } from "./oracle.js";
import { runVerify } from "./reconcile.js";
import { callRotating } from "./reader.js";
import type { DayVerdict, OracleCheck, VerificationReport } from "./reconcile.js";
import { unit } from "./outcome.js";
import type { RunSummary, UnitOutcome } from "./outcome.js";
import { alertCounterMismatch } from "./slack.js";
import { log, RUN_ID } from "./log.js";
import type { NetworkConfig } from "./types.js";

/**
 * The two most recent protocol days that ended at least `COUNTER_CHECK_SETTLE_HOURS` before `now`.
 *
 * Two days so each day is checked twice: right after it ends, and again the next day, after the
 * previous-day re-scan has looked at the UTC days it spans. The margin is a time and never a
 * block count (no block-to-time arithmetic): the daily read stops about 97 minutes behind the
 * head on Celo, so a day that ended inside the margin may not be fully read and would report
 * claims as missing.
 */
export function counterCheckDays(oracle: OracleConfig, now: Date, readEndSeconds?: number): number[] {
  // The earlier of the time margin and, when given, the timestamp of the block this run's read of
  // the contract ended at: the finality guard accepts a finalized block up to 12 hours behind, so on
  // a bad day the read can end long before "now minus the margin", and a day it did not reach would
  // report its later claims missing.
  const byTime = Math.floor(now.getTime() / 1000) - CONFIG.COUNTER_CHECK_SETTLE_HOURS * 3_600;
  const cutoff = readEndSeconds === undefined ? byTime : Math.min(byTime, readEndSeconds);
  // The day containing the cutoff has not ended by the cutoff; the one before it has.
  const newest = dayOf(cutoff, oracle.periodStart) - 1;
  return [newest - 1, newest];
}

/**
 * The chains this run ingested cleanly: at least one completed RawLogs unit, and no failed,
 * incomplete or refused unit on the chain from any step of the run (the capture, the previous-day
 * re-scan, the duplicate check). A failed or empty capture makes a mismatch expected noise, and a
 * chain that read nothing has nothing to check. This is also how a chain with a frozen source stays
 * out of a run that never read it.
 */
export function chainsIngestedCleanly(summary: RunSummary, networks: NetworkConfig[]): NetworkConfig[] {
  return networks.filter((network) => {
    const mine = summary.units.filter((u) => u.chainId === network.chainId);
    const unfinished = mine.some((u) => u.kind === "failed" || u.kind === "incomplete" || u.kind === "refused_budget");
    const readLogs = mine.some((u) => u.kind === "completed" && u.grain === RAW_LOGS_TABLE);
    return readLogs && !unfinished;
  });
}

/**
 * What the check talked to, as the unit's source: `oracle:` and the hosts of the state urls the
 * contract is read from. The same choice `consensusRead` makes (rpc.ts): the state urls, then the
 * archive urls, then the log urls. A report that compared nothing names no chain id, so the chain
 * the run asked about is found by its name. Null when the chain is not known.
 */
function oracleSourceOf(chainId: number | null, chainName?: string): string | null {
  const network = Object.values(NETWORKS).find((n) => (chainId === null ? n.name === chainName : n.chainId === chainId));
  if (!network) return null;
  const r = network.readers;
  const urls = r.stateRpcUrls.length > 0 ? r.stateRpcUrls : r.archiveRpcUrls.length > 0 ? r.archiveRpcUrls : r.rpcUrls;
  return `oracle:${urls.map((u) => new URL(u).host).join("+")}`;
}

/** What one compared day says, in the words an alert and a unit both use. */
const dayFacts = (d: DayVerdict): string =>
  `contract ${d.oracleCount}, warehouse ${d.distinctRows} distinct (${d.storedRows} stored), ` +
  `amount gap ${d.amountGapRaw}` +
  (d.unreadableRows > 0 ? `, ${d.unreadableRows} row(s) whose amount could not be decoded` : "");

/** The days of a check that disagree with the contract. A day the contract could not be read for is not one. */
const badDays = (check: OracleCheck): DayVerdict[] =>
  (check.days ?? []).filter((d) => d.verdict !== "exact" && d.verdict !== "oracle_unreadable");

/** One line per disagreeing day of a check, for the alert. A check with no itemised days gives its own detail. */
function alertLinesOf(check: OracleCheck): string[] {
  const days = badDays(check);
  return days.length > 0 ? days.map((d) => `day ${d.day}: ${dayFacts(d)}`) : [check.detail];
}

/**
 * Map a verification report onto the units a daily run owes. A clean report owes none.
 *
 *   discrepant day(s)                         one failed unit, COUNTER_CHECK_MISMATCH
 *   a day or the contract unreadable          one failed unit, COUNTER_CHECK_UNREADABLE
 *   oracle selected, nothing compared         one failed unit, COUNTER_CHECK_FAILED
 *   no oracle on the chain                    no unit (the caller logs it)
 *
 * The order matters where two apply: a disagreement is reported as one, and the contract being
 * unreadable is reported as unreadable even when it was unreadable before any day was reached (the
 * report then has `nothing_to_check` with the unreadable oracle counted), because the next run can
 * succeed where a mismatch cannot.
 */
export function counterCheckUnits(report: VerificationReport): UnitOutcome[] {
  if (report.outcome === "clean") return [];

  const chainIds = new Set(report.checks.map((c) => c.chainId));
  const chainId = chainIds.size === 1 ? [...chainIds][0] : null;
  const asked = report.chainsSelected.length === 1 ? report.chainsSelected[0] : undefined;
  const fields = { chainId, step: "counter_check", source: oracleSourceOf(chainId, asked) };
  const failed = (detail: string): UnitOutcome[] => [unit("failed", RAW_LOGS_TABLE, detail, fields)];

  if (report.discrepantUnits > 0) {
    const lines = report.checks
      .filter((c) => c.discrepantUnits > 0)
      .flatMap((c) => {
        const days = badDays(c);
        return days.length > 0 ? days.map((d) => `day ${d.day} ${d.verdict}: ${dayFacts(d)}`) : [c.detail];
      });
    return failed(`COUNTER_CHECK_MISMATCH: ${report.summary}; days: ${lines.join(" | ")}`);
  }

  if (report.unreadableUnits > 0) {
    // Every check with an unreadable unit gives its reason, a check that compared some days too:
    // its text names each unreadable day's error, which is what the retry classifies.
    const why = report.checks
      .filter((c) => c.unreadableUnits > 0)
      .map((c) => `${c.network} ${c.contractAddress}: ${c.detail}`);
    return failed(`COUNTER_CHECK_UNREADABLE: ${report.summary}${why.length > 0 ? `; ${why.join(" | ")}` : ""}`);
  }

  if (report.outcome === "nothing_to_check") {
    return report.oraclesSelected === 0
      ? []
      : failed("COUNTER_CHECK_FAILED: oracle selected but nothing compared");
  }

  // A finding that is neither a disagreement nor unreadable (an oracle that compared nothing next
  // to one that compared something), or any outcome this mapping was not written for. Never a pass.
  return failed(`COUNTER_CHECK_FAILED: ${report.outcome}: ${report.summary}`);
}

/**
 * Check the chains of a daily run against their contracts' daily counters, and return the units the
 * run owes.
 *
 * `networks` are the run's chains and `summary` what the run did with them. A chain is checked only
 * when it was ingested cleanly (`chainsIngestedCleanly`) AND this run read its daily-counter contract
 * itself with a completed RawLogs unit: a run limited with --addresses that left the contract out has
 * not read the claims the counter counts, and would report them missing. A chain with a counter that
 * is skipped says why in a warning, because a check that silently did not run reads like a clean one.
 *
 * `runStartedAt` is when the run began: the settle margin is counted from the start, because the
 * daily read ended at a head taken then, and a run that took hours must not pull in a day that read
 * never reached. One call to `runVerify` per chain, narrowed to that chain's daily counter alone, so a
 * chain's other oracles (XDC's invite stats, which read all history) never run here.
 *
 * A mismatch is also sent as its own alert, after its unit exists, so a failed alert cannot lose
 * the finding.
 */
export async function checkCountersAfterDaily(
  networks: NetworkConfig[],
  summary: RunSummary,
  runStartedAt: Date,
  pendingCounterCheckDays?: Map<string, number[]>,
  pendingCounterCheckReadEnds?: Map<string, number>,
): Promise<UnitOutcome[]> {
  const units: UnitOutcome[] = [];

  for (const network of networks) {
    const oracle = ORACLES.find((o) => o.network.chainId === network.chainId && o.kind === "ubi_daily");
    if (!oracle) {
      log.info(`Counter check: no contract counter on ${network.name}, so nothing to compare`);
      continue;
    }
    const pendingKey = `${network.chainId}:${oracle.address.toLowerCase()}`;
    const pendingDays = pendingCounterCheckDays?.get(pendingKey) ?? [];
    const pendingReadEnd = pendingCounterCheckReadEnds?.get(pendingKey);
    const hasPending = pendingDays.length > 0 || pendingReadEnd !== undefined;
    const readEnds = summary.units
      .filter((u) =>
        u.kind === "completed" && u.grain === RAW_LOGS_TABLE && u.chainId === network.chainId &&
        (u.address ?? "").toLowerCase() === oracle.address && u.toBlock !== null)
      .map((u) => u.toBlock as number);
    if (pendingReadEnd !== undefined) readEnds.push(pendingReadEnd);
    const unfinished = summary.units.find((u) =>
      u.chainId === network.chainId && (u.kind === "failed" || u.kind === "incomplete" || u.kind === "refused_budget"));
    if (unfinished || (!hasPending && chainsIngestedCleanly(summary, [network]).length === 0)) {
      if (unfinished && readEnds.length > 0) {
        pendingCounterCheckReadEnds?.set(pendingKey, Math.max(...readEnds));
      }
      log.warn(
        `Counter check skipped on ${network.name}: ` +
        (unfinished
          ? `the run left a ${unfinished.kind} unit on the chain (first: ${unfinished.detail.slice(0, 200)})`
          : "the run completed no RawLogs read on the chain")
      );
      continue;
    }
    if (readEnds.length === 0 && pendingDays.length === 0) {
      log.warn(
        `Counter check skipped on ${network.name}: this run did not read the contract ${oracle.address} ` +
        `(a run limited with --addresses, or nothing left to fetch for it), so its claims were not read`
      );
      continue;
    }
    let selectedDays: number[] = [];
    if (readEnds.length > 0) {
      // Where this run's read of the contract ended, as a time: the block's own timestamp, never a
      // block-rate conversion. Not knowing it means not knowing which days were read.
      const readEnd = Math.max(...readEnds);
      const endBlock = await callRotating(
        network.readers.rpcUrls, 0, "eth_getBlockByNumber", ["0x" + readEnd.toString(16), false],
      );
      const readEndSeconds = endBlock.ok ? Number(endBlock.result?.timestamp) : Number.NaN;
      if (!Number.isFinite(readEndSeconds)) {
        pendingCounterCheckReadEnds?.set(pendingKey, readEnd);
        const detail =
          `COUNTER_CHECK_UNREADABLE: could not read the timestamp of block ${readEnd}, where this run's read of ` +
          `${oracle.address} on ${network.name} ended: ${endBlock.errors.join(" | ") || "no usable timestamp"}`;
        log.error(detail);
        units.push(unit("failed", RAW_LOGS_TABLE, detail, {
          chainId: network.chainId, step: "counter_check",
          source: `rpc:${network.readers.rpcUrls.map((u) => new URL(u).host).join("+")}`,
        }));
        continue;
      }
      selectedDays = counterCheckDays(oracle, runStartedAt, readEndSeconds);
      if (readEndSeconds < Math.floor(runStartedAt.getTime() / 1000) - CONFIG.COUNTER_CHECK_SETTLE_HOURS * 3_600) {
        log.warn(
          `Counter check on ${network.name}: this run's read of ${oracle.address} ended at block ${readEnd} ` +
          `(${new Date(readEndSeconds * 1000).toISOString()}), earlier than the settle margin, so the days are ` +
          `chosen from the read end: ${selectedDays.join(", ")}`
        );
      }
    }
    const days = [...new Set([...pendingDays, ...selectedDays])].sort((a, b) => a - b);
    if (days.length === 0) continue;
    pendingCounterCheckDays?.set(pendingKey, days);
    if (pendingCounterCheckDays) pendingCounterCheckReadEnds?.delete(pendingKey);

    let report: VerificationReport;
    try {
      report = await runVerify({ mode: "verify", chains: [network.name], days }, (o) => o === oracle, true);
    } catch (e: any) {
      const cause = String(e?.message ?? e);
      const detail = cause.startsWith("COUNTER_CHECK_UNREADABLE:")
        ? cause
        : `COUNTER_CHECK_FAILED: ${cause}`;
      log.error(detail, { chain: network.name, days });
      units.push(unit("failed", RAW_LOGS_TABLE, detail, {
        chainId: network.chainId, step: "counter_check", source: oracleSourceOf(network.chainId),
      }));
      continue;
    }

    const owed = counterCheckUnits(report);
    // Every requested day must have been compared. A lagging state endpoint can pin the contract
    // while a requested day is still its current day, and the comparison then drops that day without
    // an error; a clean report on the other day alone would pass a day nobody checked.
    if (owed.length === 0) {
      const compared = new Set(report.checks.flatMap((c) => (c.days ?? []).map((d) => d.day)));
      const notCompared = days.filter((d) => !compared.has(d));
      if (notCompared.length > 0) {
        owed.push(unit("failed", RAW_LOGS_TABLE,
          `COUNTER_CHECK_UNREADABLE: ${notCompared.map((d) => `day ${d}`).join(", ")} on ${network.name} not ` +
          `compared: the contract read at the pinned block had not closed ${notCompared.length === 1 ? "it" : "them"} ` +
          `(a state endpoint behind the chain). ${report.summary}`,
          { chainId: network.chainId, step: "counter_check", source: oracleSourceOf(network.chainId) }));
      }
    }
    if (owed.length === 0) {
      pendingCounterCheckDays?.delete(pendingKey);
      pendingCounterCheckReadEnds?.delete(pendingKey);
    } else {
      pendingCounterCheckDays?.set(pendingKey, days);
    }
    units.push(...owed);
    if (owed.length === 0) {
      log.info(`Counter check on ${network.name} over protocol days ${days.join(", ")}: ${report.summary}`);
    } else {
      log.error(owed[0].detail, { chain: network.name, days });
    }

    for (const check of report.checks.filter((c) => c.discrepantUnits > 0)) {
      try {
        await alertCounterMismatch(RUN_ID, check.network, check.contractAddress, alertLinesOf(check));
      } catch (e: any) {
        log.error(`Could not send the counter check alert for ${check.network}: ${e.message}`);
      }
    }
  }

  return units;
}
