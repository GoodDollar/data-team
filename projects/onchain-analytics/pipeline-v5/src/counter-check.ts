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
export function counterCheckDays(oracle: OracleConfig, now: Date): number[] {
  const cutoff = Math.floor(now.getTime() / 1000) - CONFIG.COUNTER_CHECK_SETTLE_HOURS * 3_600;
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
    const why = report.checks
      .filter((c) => c.unreadableUnits > 0 && c.comparedUnits === 0)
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
 * Check each given chain against its contract's counters, and return the units the run owes.
 *
 * `chains` are the chains the run ingested cleanly (`chainsIngestedCleanly`), and `runStartedAt` is
 * when the run began: the settle margin is counted from the start, because the daily read ended at
 * a head taken then, and a run that took hours must not pull in a day that read never reached.
 * One call to `runVerify` per chain, because the days are a chain's own (each contract's protocol
 * day opens at its own periodStart). A chain with no daily counter is logged and skipped.
 *
 * A mismatch is also sent as its own alert, after its unit exists, so a failed alert cannot lose
 * the finding.
 */
export async function checkCountersAfterDaily(chains: NetworkConfig[], runStartedAt: Date): Promise<UnitOutcome[]> {
  const units: UnitOutcome[] = [];

  for (const network of chains) {
    const oracle = ORACLES.find((o) => o.network.chainId === network.chainId && o.kind === "ubi_daily");
    if (!oracle) {
      log.info(`Counter check: no contract counter on ${network.name}, so nothing to compare`);
      continue;
    }
    const days = counterCheckDays(oracle, runStartedAt);

    let report: VerificationReport;
    try {
      report = await runVerify({ mode: "verify", chains: [network.name], days });
    } catch (e: any) {
      const detail = `COUNTER_CHECK_FAILED: ${String(e?.message ?? e)}`;
      log.error(detail, { chain: network.name, days });
      units.push(unit("failed", RAW_LOGS_TABLE, detail, {
        chainId: network.chainId, step: "counter_check", source: oracleSourceOf(network.chainId),
      }));
      continue;
    }

    const owed = counterCheckUnits(report);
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
