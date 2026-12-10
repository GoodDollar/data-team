/**
 * slack.ts -- Webhook alerting. No-op if SLACK_WEBHOOK_URL is empty.
 */

import { CONFIG } from "./config.js";
import { log } from "./log.js";
import { getNotifier } from "./adapters.js";

async function postToSlack(payload: Record<string, any>): Promise<void> {
  // A replaced notifier takes precedence, so a test observes the alert instead of the network.
  const replacement = getNotifier();
  if (replacement) {
    await replacement.post(payload);
    return;
  }
  if (!CONFIG.SLACK_WEBHOOK_URL) return;

  try {
    const response = await fetch(CONFIG.SLACK_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      log.warn(`Slack webhook returned ${response.status}`, { status: response.status });
    }
  } catch (e: any) {
    log.warn(`Slack webhook failed: ${e.message}`);
  }
}

export async function alertFailure(
  runId: string,
  mode: string,
  exitCode: number,
  error: string,
  rowsProcessed: number
): Promise<void> {
  await postToSlack({
    text: `:rotating_light: *Pipeline failed* (exit ${exitCode})`,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: [
            `:rotating_light: *Pipeline failed*`,
            `*Mode:* ${mode} | *Exit:* ${exitCode} | *Run:* ${runId}`,
            `*Rows processed:* ${rowsProcessed}`,
            `*Error:* \`${error.slice(0, 200)}\``,
          ].join("\n"),
        },
      },
    ],
  });
}

/**
 * A duplicate key found by the check at the end of a save. Sent on its own, as well as failing the
 * run, because the general failure alert carries only the first few problems and a duplicate must
 * not be buried under them.
 */
export async function alertDuplicateKeys(
  runId: string,
  tableId: string,
  network: string,
  phantomRows: number,
  detail: string
): Promise<void> {
  await postToSlack({
    text: `:rotating_light: Duplicate keys: ${tableId}/${network} holds ${phantomRows} extra row(s)`,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: [
            `:rotating_light: *Duplicate keys found after a save*`,
            `*Table:* ${tableId} | *Network:* ${network} | *Run:* ${runId}`,
            `*Extra rows:* ${phantomRows}`,
            `*Detail:* ${detail.slice(0, 1500)}`,
            `*Fix:* \`dedup --dry-run\`, then \`dedup\``,
          ].join("\n"),
        },
      },
    ],
  });
}

/**
 * The previous-day re-scan found logs the first read left out, and inserted them. Not a failure:
 * the day is complete after the insert and the run exits as it would have. The alert is what makes
 * the first source's miss visible, so someone can check the day with `verify`.
 */
export async function alertRescanFoundMissing(
  runId: string,
  network: string,
  day: string,
  perContract: Map<string, number> | Record<string, number>,
  primarySource: string
): Promise<void> {
  const entries = perContract instanceof Map ? [...perContract.entries()] : Object.entries(perContract);
  const total = entries.reduce((n, [, count]) => n + count, 0);
  const headline = `:warning: Re-scan found ${total} missing log(s) on ${network} for ${day}`;
  await postToSlack({
    text: headline,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: [
            headline,
            `Run ${runId}`,
            ...entries.map(([address, count]) => `${address}: ${count}`),
            `They were inserted. The first read (${primarySource}) missed them; check the day with verify`,
          ].join("\n"),
        },
      },
    ],
  });
}

/**
 * The end-of-run check against a contract's own daily counters found a day that disagrees. Sent on
 * its own, as well as failing the run, because the general failure alert carries only the first few
 * problems cut short and the day numbers are what someone needs to start from.
 */
export async function alertCounterMismatch(
  runId: string,
  network: string,
  address: string,
  lines: string[]
): Promise<void> {
  const headline = `:rotating_light: Contract counter check failed on ${network}`;
  await postToSlack({
    text: headline,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: [headline, `Contract ${address}`, ...lines, `Run ${runId}`].join("\n"),
        },
      },
    ],
  });
}

/** One problem as the stop alert shows it. Empty fields are written as a dash. */
export interface StoppedProblem {
  category: string;
  step: string | null;
  /** The chain's name, for example CELO. */
  chain: string | null;
  /** The contract address in full. */
  contract: string | null;
  /** The blocks as `a..b`. */
  blocks: string | null;
  source: string | null;
  error: string;
  /** How many identical problems this line stands for. Absent means one. */
  count?: number;
}

/** Slack refuses a section block over 3,000 characters; the alert stays under this. */
const STOP_ALERT_LIMIT = 2_900;
/** Characters of one problem's error kept in the alert. The full text is in PipelineRuns. */
const STOP_ALERT_ERROR_CHARS = 600;

/** "none", "15 min", "15 and 45 min", "2, 3 and 4 min". */
function waitedText(minutes: number[]): string {
  if (minutes.length === 0) return "none";
  if (minutes.length === 1) return `${minutes[0]} min`;
  return `${minutes.slice(0, -1).join(", ")} and ${minutes[minutes.length - 1]} min`;
}

/**
 * The one alert of a daily run that has stopped failing: after the last retry, on a persistent or
 * unrecognised problem, or because no time was left for another retry. It replaces the general
 * failure alert for a daily run and lists every problem of the last attempt with its step, chain,
 * contract, blocks, source and category, up to 600 characters of each error. Nothing is sent
 * before the run has stopped; a run that succeeds after a retry sends none.
 */
export async function alertRunStopped(args: {
  runId: string;
  exitCode: number;
  attempt: number;
  maxAttempts: number;
  waitedMinutes: number[];
  stopped: string;
  problems: StoppedProblem[];
}): Promise<void> {
  const dash = (v: string | null) => (v === null || v === "" ? "-" : v);
  const head = [
    `:rotating_light: *Daily run failed* (exit ${args.exitCode}, run ${args.runId})`,
    `Attempts: ${args.attempt} of ${args.maxAttempts} (waited ${waitedText(args.waitedMinutes)}). Stopped: ${args.stopped}`,
    `Problems in the last attempt (${args.problems.reduce((n, p) => n + (p.count ?? 1), 0)}):`,
  ];
  const foot = `Full text: PipelineRuns.error_message for run ${args.runId}, and the run log.`;

  // Fill the lines until the section is full, keeping room for the "and k more" line and the footer.
  const reserve = 40;
  let used = [...head, foot].reduce((n, l) => n + l.length + 1, 0);
  const lines: string[] = [];
  const total = args.problems.reduce((n, p) => n + (p.count ?? 1), 0);
  let listed = 0;
  for (const p of args.problems) {
    const count = p.count ?? 1;
    const line =
      `- [${p.category}] ${dash(p.step)} ${dash(p.chain)} ${dash(p.contract)} blocks ${dash(p.blocks)} ` +
      `via ${dash(p.source)}: ${p.error.slice(0, STOP_ALERT_ERROR_CHARS)}${count > 1 ? ` (${count} times)` : ""}`;
    if (used + line.length + 1 > STOP_ALERT_LIMIT - reserve) break;
    lines.push(line);
    used += line.length + 1;
    listed += count;
  }
  if (listed < total) lines.push(`... and ${total - listed} more`);

  const headline = head[0];
  await postToSlack({
    text: headline,
    blocks: [{ type: "section", text: { type: "mrkdwn", text: [...head, ...lines, foot].join("\n") } }],
  });
}

/**
 * A save found stored rows that the chain now reports in a different block. The save is insert-only,
 * so those rows kept the block facts they were first written with, and the day is not failed for it:
 * this one line per run is what makes the trade-off visible. Lists chain, contract and how many rows.
 */
export async function alertReorgSuspected(
  runId: string,
  suspects: { chain: string; contract: string; logs: number; transactions: number }[]
): Promise<void> {
  const headline = `:warning: Reorganisation suspected: stored rows disagree with the chain`;
  const lines = suspects.map((s) => {
    const parts = [
      s.logs > 0 ? `${s.logs} log row(s)` : null,
      s.transactions > 0 ? `${s.transactions} transaction(s)` : null,
    ].filter((p): p is string => p !== null);
    return `${s.chain} ${s.contract}: ${parts.join(", ")}`;
  });
  const foot = `The save is insert-only, so stored rows kept their first block facts; check those blocks on chain`;

  // One message, as many sections as the lines need: Slack refuses a section over 3,000 characters,
  // and a reorganisation across a chain's sixty contracts passes that in one. Slack also refuses a
  // message of more than 50 blocks, so past that the last section says how many contracts it left out.
  const MAX_SECTIONS = 50;
  const sections: string[][] = [[headline, `Run ${runId}`]];
  const size = (s: string[]) => s.reduce((n, l) => n + l.length + 1, 0);
  let listed = 0;
  for (const line of [...lines, foot]) {
    const last = sections[sections.length - 1];
    if (size(last) + line.length + 1 <= STOP_ALERT_LIMIT) { last.push(line); }
    else if (sections.length < MAX_SECTIONS) { sections.push([line]); }
    else {
      if (lines.length > listed) {
        last.push(`... and ${lines.length - listed} more contract(s); the run log lists them all`);
      }
      break;
    }
    if (line !== foot) listed += 1;
  }
  await postToSlack({
    text: headline,
    blocks: sections.map((s) => ({ type: "section", text: { type: "mrkdwn", text: s.join("\n") } })),
  });
}

export async function alertStaleness(
  tableId: string,
  network: string,
  lastTimestamp: Date,
  hoursStale: number
): Promise<void> {
  await postToSlack({
    text: `:warning: Data stale: ${tableId}/${network} is ${Math.round(hoursStale)}h behind`,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: [
            `:warning: *Data freshness alert*`,
            `*Table:* ${tableId} | *Network:* ${network}`,
            `*Last data:* ${lastTimestamp.toISOString()} (${Math.round(hoursStale)}h ago)`,
            `*Threshold:* ${CONFIG.FRESHNESS_THRESHOLD_HOURS}h`,
          ].join("\n"),
        },
      },
    ],
  });
}
