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
