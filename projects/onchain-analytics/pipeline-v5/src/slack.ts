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
