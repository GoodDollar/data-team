/**
 * config.ts -- Centralized configuration. Fails fast on missing required env vars.
 */

import { config as loadDotenv } from "dotenv";
import type { NetworkConfig, SchemaField } from "./types.js";

loadDotenv();

// -- Env helpers --

function requireEnv(key: string): string {
  const v = process.env[key];
  if (!v || v.trim() === "") {
    console.error(`[FATAL] Required environment variable ${key} is missing or empty.`);
    process.exit(2);
  }
  return v;
}

function env(key: string, fallback: string): string {
  const v = process.env[key];
  return v && v.trim() !== "" ? v : fallback;
}

function envInt(key: string, fallback: number): number {
  const v = process.env[key];
  if (v === undefined || v === "") return fallback;
  const n = parseInt(v, 10);
  if (Number.isNaN(n)) {
    console.error(`[FATAL] Env ${key} is not a valid integer: "${v}"`);
    process.exit(2);
  }
  return n;
}

/**
 * A comma-separated list of positive whole numbers, or null when the text is anything else.
 * Exported so the rule is testable without starting the process.
 */
export function parsePositiveIntList(raw: string): number[] | null {
  const parts = raw.split(",").map((p) => p.trim());
  if (parts.some((p) => !/^[1-9][0-9]*$/.test(p))) return null;
  return parts.map((p) => parseInt(p, 10));
}

function envPositiveInts(key: string, fallback: string): number[] {
  const v = env(key, fallback);
  const list = parsePositiveIntList(v);
  if (list === null) {
    console.error(`[FATAL] Env ${key} is not a comma-separated list of positive whole numbers: "${v}"`);
    process.exit(2);
  }
  return list;
}

/**
 * The most RUN_DEADLINE_MINUTES may be. The daily workflow's job limit is 350 minutes, and a deadline
 * above 340 would leave no room for checkout, install and the last attempt's own record inside it.
 */
export const RUN_DEADLINE_MAX_MINUTES = 340;

function envRunDeadline(key: string, fallback: number): number {
  const n = envInt(key, fallback);
  if (n > RUN_DEADLINE_MAX_MINUTES) {
    console.error(`[FATAL] Env ${key} is ${n} minutes, and the most allowed is ${RUN_DEADLINE_MAX_MINUTES}: the daily job's own limit is 350.`);
    process.exit(2);
  }
  return n;
}

// -- Core config --

export const CONFIG = {
  GCP_PROJECT_ID: env("GCP_PROJECT_ID", "gooddollar"),
  DATASET_ID: env("DATASET_ID", "BlockchainEvents"),

  /**
   * Where per-run staging tables are created and dropped. SEPARATE FROM THE PRODUCTION DATASET,
   * and that separation is a safety control rather than tidiness.
   *
   * The write path creates one staging table per run and drops it afterwards, so a writer
   * identity needs `tables.delete` wherever staging lives. While staging lived inside
   * `DATASET_ID` that meant granting `tables.delete` on the production raw layer -- one of the
   * five permissions whose ABSENCE is the whole point of the current lockdown. And the failure
   * ordering made it worse than a stale grant: an ingestion run reaches its staging cleanup only
   * AFTER the MERGE has already written production rows, so the run fails having already
   * mutated production, and the cheapest-looking remedy in that moment is to grant the very
   * permission the lockdown removed.
   *
   * Splitting the datasets moves the destructive permission onto a dataset that holds nothing
   * durable. `assertStagingIsSeparate` below refuses to compose a staging name at all if the two
   * ids are ever configured to the same value, so this cannot be undone by an environment
   * variable.
   */
  STAGING_DATASET_ID: env("STAGING_DATASET_ID", "BlockchainEvents_Staging"),

  ENVIO_API_TOKEN: requireEnv("ENVIO_API_TOKEN"),
  SLACK_WEBHOOK_URL: env("SLACK_WEBHOOK_URL", ""),
  LOG_FILE: env("LOG_FILE", "pipeline.log"),

  /** Written onto every PipelineRuns row, so a defect is attributable to the code that wrote it. */
  PIPELINE_VERSION: env("PIPELINE_VERSION", "6.0.0-l0v4"),

  /**
   * The release this binary was built from, and the remediation plan it is bound to.
   *
   * Plan section 1.1: every executable writer is bound to an immutable plan hash. Both are NULL
   * until a release process sets them, and NULL is the honest value: a hash invented by the
   * program it is supposed to bind would bind nothing. Phase 13 sets `RELEASE_SHA` at publish and
   * `PLAN_HASH` is the 64-character lowercase hex SHA-256 of the plan file, which is
   * 9dcde225459127c4da2beadf9094fd894fe193010f39cb70c0753dd874853e26 today.
   */
  RELEASE_SHA: env("RELEASE_SHA", "") || null,
  PLAN_HASH: env("PLAN_HASH", "") || null,

  /**
   * RawLogs rows a chain holds before it saves. The rows are counted per CHAIN, across every
   * contract in the batched read, and the save happens between chunks, so a save never splits a
   * block. That makes this a threshold and not a ceiling: a save carries at least one whole chunk,
   * however many rows it holds, and exceeds the target by up to a chunk's worth. 100,000 puts a
   * normal Celo day (about 57,000 logs) in one save per table instead of two; the cost is about
   * 150 MB of rows held in the process (an estimate, not measured).
   */
  CHUNK_SIZE_TARGET: envInt("CHUNK_SIZE_TARGET", 100_000),

  /**
   * L0-9. Whole UTC days of padding each side of the literal MERGE window.
   *
   * One day, the rule agreed for the daily save: the save is insert-only, and its match looks at
   * the days the rows fall in plus a day either side. A stored row is a match candidate when its
   * timestamp is within 1 to 2 days of the incoming row's; window.ts states the bound and why it
   * holds. An unpadded source-derived window duplicates the merge key when a log moves across the
   * window edge between ingestions: 2 rows against 1. Raising this widens what a re-read can match
   * and costs partitions read; lowering it to zero reintroduces the duplicate at a day edge.
   */
  MERGE_PADDING_DAYS: envInt("MERGE_PADDING_DAYS", 1),

  /**
   * The hard ceiling on bytes a single BigQuery job may bill, in bytes. 10 GiB.
   *
   * WHY A CEILING AND NOT A BUDGET ALARM. BigQuery refuses a job whose estimate exceeds
   * `maximumBytesBilled` BEFORE running it, and a refused job bills nothing. An alarm fires
   * after the money is spent. Every statement this pipeline submits goes through `bqQuery`, so
   * the ceiling is attached at that one chokepoint and no call site can forget it.
   *
   * WHAT IT DOES NOT COVER, named rather than left to be discovered. Load jobs bill storage
   * rather than query bytes and the jobs API rejects this setting on a load configuration, so
   * the two `table.load` calls in `bq.ts` are outside it by construction. Queries that Looker
   * Studio submits on its own behalf never pass through this process at all and are bounded
   * instead by the size of the tables exposed to it.
   */
  MAX_BYTES_BILLED_PER_JOB: envInt("MAX_BYTES_BILLED_PER_JOB", 10 * 1024 * 1024 * 1024),

  /**
   * The cross-process write lease. See `writelock.ts` for why a file and not a table.
   *
   * WAIT_MS is how long a second writer blocks before it is refused rather than queued for ever;
   * STALE_MS is how old a lease has to be before it is treated as abandoned by a killed process.
   * STALE_MS is deliberately far longer than any single MERGE: reclaiming a lease that is merely
   * slow would reintroduce the concurrent write it exists to prevent.
   */
  WRITE_LOCK_DIR: env("WRITE_LOCK_DIR", ""),
  WRITE_LOCK_WAIT_MS: envInt("WRITE_LOCK_WAIT_MS", 15 * 60_000),
  WRITE_LOCK_STALE_MS: envInt("WRITE_LOCK_STALE_MS", 60 * 60_000),

  BQ_RETRIES: envInt("BQ_RETRIES", 5),
  HYPERSYNC_RETRIES: envInt("HYPERSYNC_RETRIES", 5),
  FRESHNESS_THRESHOLD_HOURS: envInt("FRESHNESS_THRESHOLD_HOURS", 36),

  /**
   * How long a daily run waits before each retry after a failure that is all temporary, in
   * minutes. The count of numbers is the count of retries: "15,45" is a first attempt, a wait of 15
   * minutes, a second attempt, a wait of 45, and a third. Long enough to outlast a free-tier rate
   * limit window or a node restart (not measured), short enough to stay inside one job.
   */
  RUN_RETRY_WAITS_MINUTES: envPositiveInts("RUN_RETRY_WAITS_MINUTES", "15,45"),

  /**
   * The most a daily run, retries and waits included, may take, in minutes. 330 sits under the
   * workflow's 350-minute job limit (and GitHub's 360) with room for checkout, install and the final
   * record. Before each wait the run checks that the time used, the wait, and the longest attempt so
   * far still fit; if they do not it stops and says so. A value above 340 is refused at load (exit 2).
   * Only the waits are bounded by this: the last attempt itself is not, so one that runs longer than
   * the time left is ended by the job's 350-minute limit with no final record or alert.
   */
  RUN_DEADLINE_MINUTES: envRunDeadline("RUN_DEADLINE_MINUTES", 330),

  /**
   * Hours a protocol day must have ended before a daily run checks it against the contract's own
   * counters. The daily read stops about 97 minutes behind the head on Celo (the finality margin,
   * 5,790 blocks at one second), so a day that ended less than that before the run may not be fully
   * read yet and would be reported as missing claims. Three hours clears the lag with room. A time
   * margin, not a block conversion: no block-to-time arithmetic.
   */
  COUNTER_CHECK_SETTLE_HOURS: envInt("COUNTER_CHECK_SETTLE_HOURS", 3),

  // B7. Every network read is time bounded. Node's fetch has no default timeout and the
  // HyperSync client retries internally without bound, so a hung socket is indistinguishable
  // from slow work. One backfill in this project hung indefinitely on exactly that.
  /** Hard wall-clock deadline per HyperSync chunk. The child process is SIGKILLed at it. */
  HS_CHUNK_TIMEOUT_MS: envInt("HS_CHUNK_TIMEOUT_MS", 120_000),
  /** Hard deadline for one contract's whole block range. Bounds a run instead of hanging it. */
  HS_RANGE_DEADLINE_MS: envInt("HS_RANGE_DEADLINE_MS", 90 * 60_000),
  /** AbortController deadline on every JSON-RPC call. */
  RPC_TIMEOUT_MS: envInt("RPC_TIMEOUT_MS", 30_000),
  /**
   * How far behind the chain head a reported finalized block may be before it is not believed.
   * The daily read takes the LOWEST finalized answer, so one node reporting a very old block would
   * pull the end of every range below its start and the run would read nothing without failing.
   * Converted to blocks with the chain's `blocksPerDay`. 12 hours is far above Celo's normal lag
   * (1,187 to 1,930 blocks, 20 to 32 minutes) and far below a node that is days behind.
   */
  FINALIZED_MAX_LAG_SECONDS: envInt("FINALIZED_MAX_LAG_SECONDS", 43_200),

  // B4. Inter-chunk pacing, applied on success as well as on failure. An unpaced wide scan
  // draws sustained 429s, which the client answers by retrying forever.
  HS_CHUNK_PAUSE_MS: envInt("HS_CHUNK_PAUSE_MS", 900),
  RPC_PAUSE_MS: envInt("RPC_PAUSE_MS", 250),

  /**
   * A chunk that returns no logs is a NEGATIVE, not a result. When true, every empty chunk is
   * confirmed against an independent JSON-RPC source before the watermark is allowed to move.
   * Turning this off is how a false zero becomes a permanent gap.
   */
  CONFIRM_EMPTY_CHUNKS: env("CONFIRM_EMPTY_CHUNKS", "true") !== "false",
  /** Repetitions used by calibrate mode to measure a source's false-zero rate in session. */
  CALIBRATION_REPEATS: envInt("CALIBRATION_REPEATS", 10),
};

// -- Networks --
//
// FINALITY IS MEASURED AND CARRIES ITS SOURCE. The previous configuration held two bare numbers,
// one of which was wrong by a factor of thirty, and nothing recorded where either came from so
// nobody could check them. Every figure below states the measurement behind it, which is the only
// thing that makes it checkable rather than inheritable.
//
// blocksPerDay is used for range sizing only. The authoritative end of any range is the chain
// tip, never this number. It is NEVER used to convert a block height to a time: one chain here
// changed cadence from five seconds to one second mid-life, so that arithmetic is wrong across
// the boundary, and the block's own timestamp is carried on every row precisely so it is never
// needed.

export const NETWORKS: Record<string, NetworkConfig> = {
  XDC: {
    name: "XDC",
    chainId: 50,
    finality: {
      blocks: 15,
      publishesFinalizedTag: true,
      source:
        "A2 sampled the finalized tag 33 times over 116 minutes and found it AT head, at 2.335 " +
        "seconds per block, with zero reorganisations observed. Any positive margin is therefore " +
        "conservative; 15 blocks is about 35 seconds and is retained rather than lowered, because " +
        "re-reading a settled block is free under MERGE and missing an unsettled one is not.",
    },
    // MEASURED from the warehouse's own data: protocol day 210 spans blocks 102,909,791 to
    // 102,949,369 and day 211 spans 102,949,373 to 102,988,782, so 39,400 to 40,300 blocks a day.
    // 43,200 is the two-second bound and is used deliberately: this figure sizes ranges, so an
    // overestimate costs time while an underestimate loses data.
    blocksPerDay: 43_200,
    chunkBlocks: envInt("XDC_CHUNK_BLOCKS", 20_000),
    ingestEnabled: true,
    readers: {
      hypersyncUrl: "https://xdc.hypersync.xyz",
      // MEASURED 2026-09-23: rpc.ankr.com/xdc and xdc.public-rpc.com are archive capable and
      // agreed on every one of roughly 1,500 calls. rpc.xdcrpc.com serves head and accepts wider
      // eth_getLogs ranges than the other two.
      rpcUrls: ["https://rpc.ankr.com/xdc", "https://xdc.public-rpc.com", "https://rpc.xdcrpc.com"],
      stateRpcUrls: ["https://rpc.ankr.com/xdc", "https://xdc.public-rpc.com"],
      archiveRpcUrls: ["https://rpc.ankr.com/xdc", "https://xdc.public-rpc.com"],
      rpcLogRange: envInt("XDC_RPC_LOG_RANGE", 1_000),
      rpcLogResultCap: null,
      hasIndependentConfirmingReader: true,
      // No re-scan designed for this chain yet.
      rescanSource: null,
      notes:
        "HyperSync answers. Two archive RPC operators agreed on every call in a 1,500 call run, so " +
        "grade A is obtainable here. rpc.xinfin.network and erpc.xinfin.network now answer HTTP 403.",
    },
  },

  CELO: {
    name: "CELO",
    chainId: 42220,
    finality: {
      blocks: 5_790,
      publishesFinalizedTag: true,
      source:
        "A2 sampled the finalized tag 33 times over 116 minutes and found it 1,187 to 1,930 blocks " +
        "behind head at 1.000 second per block, which is about 32 minutes. The value used is three " +
        "times that measured UPPER bound, 5,790 blocks or about 97 minutes, because an " +
        "underestimate ingests a block that can still be reorganised while an overestimate only " +
        "delays it, and the daily read has hours to spare. The daily read also stops at the " +
        "finalized block the chain's rpc urls report when that is lower. The value was 1,930 " +
        "(the measured bound itself) until Dec 4 and 64 before that, wrong by a factor of thirty, " +
        "and recorded no source.",
    },
    // Roughly 86,400 since the five-second to one-second block time change at block 31,056,500.
    blocksPerDay: 86_400,
    chunkBlocks: envInt("CELO_CHUNK_BLOCKS", 20_000),
    ingestEnabled: true,
    readers: {
      hypersyncUrl: "https://celo.hypersync.xyz",
      // forno is archive capable and is frequently the ONLY endpoint that answers old ranges. It
      // also returns FALSE ZEROS on eth_getLogs, measured between 20 and 90 percent depending on
      // range age, with no error on any occasion. It is listed because it answers; it is never
      // trusted alone, and R7 forbids reading any absence from a log scan regardless.
      rpcUrls: ["https://forno.celo.org", "https://celo.drpc.org", "https://celo.blockscout.com/api/eth-rpc"],
      // Recent-pin state. MEASURED 2026-09-29 across two separate OS processes: these four all
      // serve `eth_call` at a recent pinned block, and all four are free. `celo.drpc.org` is
      // absent deliberately -- it served `eth_call` 0 of 6 and `eth_blockNumber` 2 of 6, so it
      // contributes errors rather than answers and would only make agreement harder to reach.
      stateRpcUrls: [
        "https://forno.celo.org",
        "https://celo.blockscout.com/api/eth-rpc",
        "https://rpc.ankr.com/celo",
        "https://1rpc.io/celo",
      ],
      // DEEP archive, below the L1-to-L2 migration at block 31,056,500. Genuinely one endpoint,
      // and that limitation is left recorded rather than papered over: `rpc.ankr.com/celo` holds
      // no state below the migration block, so it qualifies for the recent-pin list above and
      // not for this one. Nothing shipped reads below that block today.
      archiveRpcUrls: ["https://forno.celo.org"],
      rpcLogRange: envInt("CELO_RPC_LOG_RANGE", 5_000),
      rpcLogResultCap: null,
      hasIndependentConfirmingReader: true,
      // The previous UTC day is re-read from the public rpc urls above after each daily capture
      // (rescan.ts). They are the only other free source, and forno's false zeros above mean the
      // re-scan can miss what HyperSync missed: it is a second look, not proof.
      rescanSource: "rpc",
      notes:
        "HyperSync answers. forno's false-zero rate is a function of RANGE AGE, not width and not " +
        "answer size, and was measured at 30 percent one day and 70 percent the next on the " +
        "identical query. rpc.ankr.com/celo holds no state before block 31,056,500, the L1 to L2 " +
        "migration block. " +
        "ARCHIVE QUORUM, MEASURED 2026-09-29, five attempts per question per endpoint: only ONE " +
        "of the three previously listed endpoints qualifies for DEEP archive. forno passed " +
        "everything, including an eth_getCode tripwire across the UBIScheme's own creation block " +
        "(1,446 bytes after, 0 before), which is what proves genuine archive state rather than " +
        "latest state answering a historical call. celo.drpc.org answered eth_chainId 5 of 5 and " +
        "rejected eth_getBlockByNumber, eth_getCode AND eth_call with -32601 'method does not " +
        "exist', so it is not intermittent, it is RESTRICTED, and a liveness probe would score " +
        "it 5 of 5 and put it in the quorum. celo.blockscout.com rate-limits with HTTP 429. " +
        "THAT MEASUREMENT WAS THEN ASKED THE WRONG QUESTION, and re-measuring the right one " +
        "removed a spend request. Nothing shipped reads state below the migration block; every " +
        "state read this pipeline performs is an eth_call at a RECENT pin. Re-measured across " +
        "two separate OS processes on 2026-09-29, four free endpoints serve that: forno, " +
        "blockscout, ankr and 1rpc. So the two needs are now two lists. The deep-archive list is " +
        "genuinely one endpoint and that limitation stands -- it is simply not on any path in " +
        "use, and it is recorded here rather than resolved by spending.",
    },
  },

  FUSE: {
    name: "FUSE",
    chainId: 122,
    finality: {
      blocks: 256,
      publishesFinalizedTag: false,
      source:
        "A2 found NO finalized and NO safe tag on any Fuse endpoint, so finality cannot be read " +
        "here at all and this number is not a measurement of finality. It is a stated time budget: " +
        "256 blocks is about 21 minutes at the measured 4.997 seconds per block. Because the budget " +
        "is a choice rather than an observation, every Fuse row also carries " +
        "confirmations_at_capture, so a consumer can apply its own threshold after the fact rather " +
        "than inheriting this one.",
    },
    blocksPerDay: 17_280,
    // Fuse caps by RESULT SIZE, not block span, so the chunk is sized against the measured
    // workable window rather than against a block-count limit.
    chunkBlocks: envInt("FUSE_CHUNK_BLOCKS", 50_000),
    ingestEnabled: true,
    readers: {
      // MEASURED: fuse.hypersync.xyz does not resolve. The client retries forever, so its absence
      // presents as a timeout rather than as a 404, which is why it read as "slow" for a while.
      hypersyncUrl: null,
      rpcUrls: ["https://rpc.fuse.io", "https://fuse.liquify.com"],
      // The ONLY archive-capable Fuse endpoint in existence that this project has found. It
      // publishes its own quota in headers at 10 reads per 11.08 minutes, which is about 54
      // archive reads an hour, so it is listed for STATE reads and is not used for enumeration.
      stateRpcUrls: ["https://explorer.fuse.io/api/eth-rpc"],
      archiveRpcUrls: ["https://explorer.fuse.io/api/eth-rpc"],
      rpcLogRange: envInt("FUSE_RPC_LOG_RANGE", 50_000),
      // MEASURED: both enumerating readers cap at 20,000 logs per RESPONSE and refuse a
      // 200,000-block window on the GD anchor with "Too many logs requested". The largest workable
      // window measured was 50,000 blocks returning 9,669 logs in about 2.5 seconds.
      rpcLogResultCap: 20_000,
      hasIndependentConfirmingReader: true,
      // No re-scan designed for this chain yet.
      rescanSource: null,
      notes:
        "No HyperSync index exists. Enumeration is by RPC, and the two operators agreed exactly at " +
        "every workable window tested, 9669/9669, 2666/2666 and 241/241, so their independence " +
        "stands and grade A is obtainable for LOGS. Historical STATE is a different matter: exactly " +
        "one archive endpoint exists, so the two-endpoint rule is unsatisfiable and every historical " +
        "state reading here is grade C permanently. An earlier record claiming rpc.fuse.io serves " +
        "genesis to head in one request is FALSE and was refuted by measurement.",
    },
  },

  ETHEREUM: {
    name: "ETHEREUM",
    chainId: 1,
    finality: {
      blocks: 94,
      publishesFinalizedTag: true,
      source:
        "A2 sampled the finalized tag 33 times over 116 minutes and found it 63 to 94 blocks behind " +
        "head at 12.079 seconds per block. The upper bound is used, for the same reason as Celo.",
    },
    blocksPerDay: 7_200,
    chunkBlocks: envInt("ETH_CHUNK_BLOCKS", 50_000),
    ingestEnabled: true,
    readers: {
      // MEASURED: eth.hypersync.xyz does not resolve, same shape as Fuse.
      hypersyncUrl: null,
      // MEASURED: both serve the full range in one request and agreed exactly. drpc, blastapi and
      // pokt all cap between 10 and 10,000 blocks on their free tiers.
      rpcUrls: ["https://eth.blockscout.com/api/eth-rpc", "https://gateway.tenderly.co/public/mainnet"],
      stateRpcUrls: ["https://eth.blockscout.com/api/eth-rpc", "https://gateway.tenderly.co/public/mainnet"],
      archiveRpcUrls: ["https://eth.blockscout.com/api/eth-rpc", "https://gateway.tenderly.co/public/mainnet"],
      rpcLogRange: envInt("ETH_RPC_LOG_RANGE", 50_000),
      rpcLogResultCap: null,
      hasIndependentConfirmingReader: true,
      // No re-scan designed for this chain yet.
      rescanSource: null,
      notes:
        "No HyperSync index. Two independent full-range RPC readers agreed exactly. Several " +
        "endpoints on this chain PRUNE THE TRANSACTION INDEX, returning null from both transaction " +
        "lookups on old hashes, so a transaction row here can be less assured than the log that " +
        "pointed at it. The chains seed marks this chain inactive; it is addressable and it matters " +
        "only for pre-2024 history.",
    },
  },
};

/** The chains this run may touch, honouring --chains and the per-chain enable flag. */
export function selectedNetworks(chains?: string[]): NetworkConfig[] {
  const wanted = chains?.map((c) => c.toUpperCase());
  return Object.values(NETWORKS)
    .filter((n) => (wanted ? wanted.includes(n.name) : true))
    .sort((a, b) => a.chainId - b.chainId);
}

export function networkByChainId(chainId: number): NetworkConfig | undefined {
  return Object.values(NETWORKS).find((n) => n.chainId === chainId);
}

// -- The L0 v4 target tables --
//
// ONE universal schema, not one per contract. v3 declared a column set per domain table and a
// decoder per contract, so a new event needed a schema change and ingestion depended on
// modelling. Under v4 nothing is decoded at L0 at all: the selector is stored, nothing is matched
// at ingestion time, and the 147th contract needs a seed row rather than a column.
//
// The field lists below are the SOURCE of the staging schema and of the MERGE column list, so
// they are declared once and in the target's own order. Order matters: a mismatch against the
// target is silent at review time and only surfaces as an arity error, or worse, as values
// written into the wrong columns.

export const RAW_LOGS_TABLE = "RawLogs";
export const TRANSACTIONS_TABLE = "Transactions";

export const RAW_LOGS_SCHEMA: SchemaField[] = [
  { name: "chain_id", type: "INTEGER", mode: "REQUIRED" },
  { name: "block_number", type: "INTEGER", mode: "REQUIRED" },
  { name: "block_timestamp", type: "TIMESTAMP", mode: "REQUIRED" },
  { name: "block_hash", type: "STRING", mode: "REQUIRED" },
  { name: "tx_hash", type: "STRING", mode: "REQUIRED" },
  { name: "tx_index", type: "INTEGER", mode: "REQUIRED" },
  { name: "log_index", type: "INTEGER", mode: "REQUIRED" },
  { name: "contract_address", type: "STRING", mode: "REQUIRED" },
  { name: "implementation_address", type: "STRING" },
  { name: "era_index", type: "INTEGER" },
  { name: "era_resolution", type: "STRING", mode: "REQUIRED" },
  { name: "topic0", type: "STRING" },
  { name: "topic1", type: "STRING" },
  { name: "topic2", type: "STRING" },
  { name: "topic3", type: "STRING" },
  { name: "topic_count", type: "INTEGER", mode: "REQUIRED" },
  { name: "log_data", type: "STRING", mode: "REQUIRED" },
  { name: "removed", type: "BOOLEAN" },
  { name: "source_kind", type: "STRING", mode: "REQUIRED" },
  { name: "source_id", type: "STRING", mode: "REQUIRED" },
  { name: "assurance", type: "STRING", mode: "REQUIRED" },
  { name: "confirmations_at_capture", type: "INTEGER" },
  { name: "capture_id", type: "STRING", mode: "REQUIRED" },
  { name: "ingestion_run_id", type: "STRING", mode: "REQUIRED" },
  { name: "ingested_at", type: "TIMESTAMP", mode: "REQUIRED" },
];

export const TRANSACTIONS_SCHEMA: SchemaField[] = [
  { name: "chain_id", type: "INTEGER", mode: "REQUIRED" },
  { name: "block_number", type: "INTEGER", mode: "REQUIRED" },
  { name: "block_timestamp", type: "TIMESTAMP", mode: "REQUIRED" },
  { name: "block_hash", type: "STRING", mode: "REQUIRED" },
  { name: "tx_hash", type: "STRING", mode: "REQUIRED" },
  { name: "tx_index", type: "INTEGER", mode: "REQUIRED" },
  { name: "from_address", type: "STRING", mode: "REQUIRED" },
  { name: "to_address", type: "STRING" },
  { name: "contract_created", type: "STRING" },
  { name: "value_raw", type: "STRING", mode: "REQUIRED" },
  { name: "input_selector", type: "STRING" },
  { name: "nonce", type: "INTEGER" },
  { name: "status", type: "INTEGER" },
  { name: "gas_used", type: "INTEGER" },
  { name: "gas_limit", type: "INTEGER" },
  { name: "effective_gas_price", type: "STRING" },
  { name: "tx_type", type: "INTEGER" },
  { name: "source_kind", type: "STRING", mode: "REQUIRED" },
  { name: "source_id", type: "STRING", mode: "REQUIRED" },
  { name: "assurance", type: "STRING", mode: "REQUIRED" },
  { name: "capture_id", type: "STRING", mode: "REQUIRED" },
  { name: "ingestion_run_id", type: "STRING", mode: "REQUIRED" },
  { name: "ingested_at", type: "TIMESTAMP", mode: "REQUIRED" },
];

/** The merge key per target table. RawLogs is keyed per log; a transaction has one row. */
export const MERGE_KEYS: Record<string, readonly string[]> = {
  [RAW_LOGS_TABLE]: ["chain_id", "tx_hash", "log_index"],
  [TRANSACTIONS_TABLE]: ["chain_id", "tx_hash"],
};

/**
 * The all-history views. require_partition_filter refuses a bare COUNT, a GROUP BY over the whole
 * table and dbt's own incremental pattern; a view carrying the wide filter in its definition
 * satisfies the guard and its consumers need no filter at all. Measured, including the GROUP BY
 * correctly finding a seeded duplicate through the view.
 */
export const ALL_HISTORY_VIEWS: Record<string, string> = {
  [RAW_LOGS_TABLE]: "RawLogsAllHistory",
  [TRANSACTIONS_TABLE]: "TransactionsAllHistory",
};

// -- Contract oracles --
//
// The protocol keeps its own ledgers in public state, and until 2026-09-23 nobody had asked
// them. These are the first source of truth this warehouse has ever had that is external to
// itself: every correctness argument before them was internal consistency, including the one
// that drove a shipped production fix.
//
// getClaimerCount(day) and getClaimAmount(day) are public getters over live mappings on the
// UBIScheme. stats() returns lifetime totals on the Invites contract. Past protocol days are
// FROZEN, proven on both contracts at blocks 1.5 million apart, which is what makes a daily
// reconciliation reproducible rather than a moving target.
//
// WHAT CHANGED UNDER v4. An oracle used to name a decoded domain table and rely on its
// event_name column. RawLogs decodes nothing, so an oracle now names the CONTRACT and the EVENT
// SIGNATURE, and the reconciliation counts logs whose topic0 matches. The topic0 is COMPUTED from
// the signature at runtime and is never a recalled constant: a hand-written ABI with one wrong
// parameter type changes the selector completely and returns a confident zero, which has already
// produced a false "no activity" finding in this project.
//
// THE ORACLE ROUTE IS NO LONGER THE ONLY ROUTE TO A RE-READ. It covers two contracts out of 146,
// because the other 144 publish no comparable ledger. It stays because it is the only EXTERNAL
// check that exists; repair is driven by IngestionCoverage instead. See repair.ts.

export interface OracleConfig {
  network: NetworkConfig;
  /** Lowercase. */
  address: string;
  /** periodStart(), Unix seconds. Protocol day d spans [periodStart + d*86400, +86400). */
  periodStart: number;
  kind: "ubi_daily" | "invites_stats";
  /**
   * The event whose logs this oracle reconciles against. A SIGNATURE, not a hash: the hash is
   * computed from it. L0-3 binds on topic0 and never on an event name.
   */
  eventSignature: string;
  /**
   * Which 32-byte word of log_data carries the amount, for the value reconciliation. Only the
   * non-indexed parameters appear in log_data, in declaration order.
   */
  amountWordIndex: number;
}

export const ORACLES: OracleConfig[] = [
  {
    network: NETWORKS.CELO,
    address: "0x43d72ff17701b2da814620735c39c620ce0ea4a1",
    // MEASURED from the contract at a pinned block, three endpoints agreeing, zero errors:
    // periodStart() = 1677672000 = 2023-03-01T12:00:00Z. Exactly noon UTC, so a comparison keyed
    // on the calendar date of a log's timestamp disagrees with the contract on every claim made
    // before noon, and does so quietly.
    periodStart: 1_677_672_000,
    kind: "ubi_daily",
    // Same event as XDC, and the layout is taken from the event surface seed rather than recalled:
    // claimer is the only indexed parameter, so amount is word 0 of log_data.
    eventSignature: "UBIClaimed(address,uint256)",
    amountWordIndex: 0,
  },
  {
    network: NETWORKS.XDC,
    address: "0x22867567e2d80f2049200e25c6f31cb6ec2f0faf",
    // MEASURED the same way: periodStart() = 1761393600 = 2025-10-25T12:00:00Z, also noon UTC.
    periodStart: 1_761_393_600,
    kind: "ubi_daily",
    // UBIClaimed(address indexed claimer, uint256 amount): claimer is indexed so it occupies
    // topic1, and amount is the only non-indexed parameter so it is word 0 of log_data.
    eventSignature: "UBIClaimed(address,uint256)",
    amountWordIndex: 0,
  },
  {
    network: NETWORKS.XDC,
    address: "0x6bd698566632bf2e81e2278f1656cb24aaf06d2e",
    periodStart: 1_761_393_600,
    kind: "invites_stats",
    // InviterBounty(address indexed inviter, address indexed invitee, uint256 bountyPaid,
    // uint256 inviterLevel, bool earnedLevel): both addresses are indexed, so bountyPaid is
    // word 0 of log_data.
    eventSignature: "InviterBounty(address,address,uint256,uint256,bool)",
    amountWordIndex: 0,
  },
];

export function oracleFor(chainId: number, address: string): OracleConfig | undefined {
  const a = address.toLowerCase();
  return ORACLES.find((o) => o.network.chainId === chainId && o.address === a);
}

/**
 * Every oracle whose chain is in this run's selection.
 *
 * Pass networks that have ALREADY been filtered by release scope, through
 * `releaseScopedNetworks()`. This function cannot do it itself: the scope module lives in
 * `registry.ts`, which imports this file, so calling it from here would be a cycle. The
 * obligation is therefore on the caller, and both callers now honour it.
 */
export function oraclesFor(networks: NetworkConfig[]): OracleConfig[] {
  const ids = new Set(networks.map((n) => n.chainId));
  return ORACLES.filter((o) => ids.has(o.network.chainId));
}

// -- Helpers --

export function fullTableName(tableId: string): string {
  return `\`${CONFIG.GCP_PROJECT_ID}.${CONFIG.DATASET_ID}.${tableId}\``;
}

export function stagingTableId(tableId: string, runId: string): string {
  return `_staging_${tableId}_${runId.replace(/-/g, "")}`;
}

/**
 * Refuse to treat the production dataset as a staging dataset.
 *
 * The staging dataset is the one place this pipeline needs `tables.delete`. Pointing it back at
 * production would silently re-create the requirement to hold that permission on the raw layer,
 * which is the exact thing the split exists to remove -- and it would do so through an
 * environment variable, leaving the code looking correct. So the refusal lives on the path that
 * composes every staging name, where nothing can route around it.
 */
export function assertStagingIsSeparate(): void {
  if (CONFIG.STAGING_DATASET_ID.trim().toLowerCase() === CONFIG.DATASET_ID.trim().toLowerCase()) {
    throw new Error(
      `STAGING_NOT_SEPARATE: STAGING_DATASET_ID and DATASET_ID are both "${CONFIG.DATASET_ID}". ` +
      `Staging tables are created and dropped, so this would require tables.delete on the ` +
      `production dataset. Point STAGING_DATASET_ID at its own dataset.`
    );
  }
}

/** A staging table's fully qualified name, composed from the STAGING dataset, never production. */
export function stagingTableName(stagingTableId: string): string {
  assertStagingIsSeparate();
  return `\`${CONFIG.GCP_PROJECT_ID}.${CONFIG.STAGING_DATASET_ID}.${stagingTableId}\``;
}
