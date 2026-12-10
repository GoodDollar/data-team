# The GoodDollar ingestion pipeline

This is the **only** pipeline in this repository. It reads contract logs from Envio HyperSync,
or over JSON-RPC on the chains no index serves, and writes them into BigQuery **undecoded**, then
checks its own work against the contracts.

> **Status, 2026-10-05:** not yet run against production. The raw-table migrations it depends on
> are approved but not applied, and there is no writer identity or staging dataset yet. Start with
> [`../docs/START_HERE.md`](../docs/START_HERE.md) for current status and the next step.

Two older versions existed, `pipeline/` and `future/pipeline-v4/`, and both are gone. What they
could do that this one could not has been ported, and what they did that was wrong is the reason
several of the rules below exist.

---

## Nothing is decoded here, and that is the point

The warehouse holds one row per log entry, with all four topic slots and the data blob stored
verbatim, for every contract on the chains in the release scope (Celo, XDC and Ethereum; see
[`../docs/release-scope.md`](../docs/release-scope.md)). It does not hold a column per event
field, and it does not try to match a log against an expected event at ingestion time.

That is a deliberate trade with a stated cost. A row carries no meaning until a model joins it to
the event surface reference table. In exchange, a decoding error becomes a change to a view
instead of a fresh read from the chain, a new event on an existing contract needs no schema
change, and a log can never go uncaptured because nobody had defined a column for it yet. A wrong
interface has forced a full re-ingest of this warehouse twice.

The contract list is not in this program. It comes from the `contract_deployments` reference seed,
which also supplies each contract's creation block and the block ranges of its implementation
eras. **Adding a contract is a seed change.**

---

## What makes this one different

The predecessor ingested 2.69 million rows and was wrong in two independent ways, neither of
which any test caught.

**It duplicated.** It appended through BigQuery streaming inserts, whose `insertId`
de-duplication window is minutes. Re-running a block range four months later wrote every event
in it a second time: 43,000 phantom claim rows and 2,167 phantom invite rows, an entire week
stored at exactly double, showing a fake spike followed by a fake crash in the middle of a
growth curve.

**It dropped rows, on days when it was not duplicating anything.** Four real claims are missing
from three days. The mechanism. It flushed a fixed 1,000-row batch with no regard for block
boundaries, so a run that ended mid-stream left its last block written only in part. The next
run resumed at `MAX(block_number) + 1` and never looked at that block again. Block 102,959,090
holds log indices 1, 4, 7, 10, 13, 16, 19 and 22 in the warehouse; the chain also has 25 and 28.

The same shape appears at 103,541,459 and at 105,182,364, and each of those three blocks is the
exact last block of an ingest batch.

The properties below follow from that, and every one of them is load bearing.

| Property | Why |
| - | - |
| The write path is a staging table plus an **insert-only** `MERGE` on the target's own key, `(chain_id, tx_hash, log_index)` for logs and `(chain_id, tx_hash)` for transactions. A key already stored is skipped, never overwritten. **A chain saves once per table**, after every contract's rows for the chunk are in, and coverage still records each contract on its own | Re-running a range is free and changes nothing already stored, which is the precondition for everything else here. One save per chain rather than one per contract because BigQuery bills at least 10 MB per table per statement, so the number of statements is the cost. Each contract's inserted and skipped counts come from the keys the save reports back, and the coverage ledger is read once per chain in a daily run |
| Every `MERGE` carries a **literal window** on `block_timestamp`, derived from the rows being written: the whole UTC days they fall in, padded one day each side | An unscoped `MERGE` scans the whole target. A window that does not cover an already present row inserts a duplicate under the same merge key, which no uniqueness test can see. Both measured. A stored row is matched when it sits within 1 to 2 days of the incoming one. The table is partitioned by month, so a day's save reads one monthly partition, two at a month edge, and a write spanning several months reads each of them |
| Resume comes from the **coverage ledger**, never from `MAX(block_number)` | A watermark meaning "the furthest row I happen to hold" cannot represent a hole, and this pipeline has already created one |
| A read **stops at the first failed chunk**, and nothing after it is written | A failed import must not go on to write later blocks above an unread gap. Chunks before the failure are kept, the coverage row lists the rest as not read, and the next run starts again from the last clean capture |
| Each chain's save ends with a **duplicate-key check** over the days it wrote, plus a day either side | BigQuery enforces no unique key, so a duplicate never errors and counts just double. The check counts stored rows against distinct keys in `RawLogs` and `Transactions`. A duplicate fails the run and sends its own Slack alert (`DUPLICATE_KEYS`). A check that cannot run, or that reads no rows, fails the run too (`DUPLICATE_CHECK_FAILED`), and the run's failure alert carries it. It reads only those days, never all history. `repair` runs the same check once, at the end, over every day its re-reads wrote |
| A save happens **between chunks**, never inside one | A chunk is a block range, so a write never splits a block in the first place. The chain saves once it holds `CHUNK_SIZE_TARGET` log rows (100,000 by default, counted across all its contracts), and once more when the read ends |
| A daily read stops at the **lower of head minus three times the measured finality margin and the chain's finalized block**. On Celo the margin is 5,790 blocks, about 97 minutes, and the finalized block is the lowest `eth_getBlockByNumber("finalized")` answer among the chain's rpc urls, read once per chain per run. No url answering refuses the chain's read (`Finalized block unavailable`). A run with an explicit `--to` never reads the tag | Only blocks the chain itself calls final are saved, because a stored row is never rewritten and a reorganised block would keep its first block facts. The run is daily, so a delay of an hour and a half costs nothing, and the finalized tag is the chain's own guarantee rather than our sample of it. The measurement behind the margin is in `src/config.ts` |
| Each daily run **re-reads the previous UTC day from the chain's second source** (Celo: its public RPC nodes) and inserts only what is missing. The day is the one before the run started, fixed before the capture, and a log counts as stored only when its transaction is stored too, so a save that failed between `RawLogs` and `Transactions` is filled in by the next attempt. If the rpc urls' highest head is below the capture's end the re-scan fails rather than reading a shorter range. For each sub-range, only a successful response from a url whose reported head reaches that sub-range's last block counts; if no caught-up url answers, the re-scan fails. Before saving missing logs, it checks that every log has a writable transaction row at the same block; a missing or mismatched row fails the re-scan before the save. It runs after the chain's capture and saves with the same save code, whose saved days feed the chain's duplicate check, so the check covers what it writes. Logs it finds are inserted, logged and alerted (`RESCAN_FOUND_MISSING`) before complete coverage is written, and do not fail the run. If a coverage insert fails after the save, the finding remains logged, the alert has already been attempted, incomplete coverage is recorded for any grain without a complete row, and the run fails (`RESCAN_FAILED`) | Any single source can return fewer events than exist, with no error, and a log HyperSync leaves out of a non-empty answer is otherwise never looked for again. The insert-only save makes the second read safe: anything already stored is skipped. Only the missing logs are hydrated, because a whole Celo day is about 56,000 RPC calls, and its range never goes above what this run's own capture read. It is skipped, with a warning and no unit, when the capture left a failed, incomplete or refused unit, and in `backfill`, `repair` and any run with `--from` or `--to` |
| A chunk that returns nothing is a **negative to confirm**, not a result | An identical repeated log query on these endpoints returned zero seven times in ten one day and three times in ten the day before, with no errors raised |
| A short collection is a **failure**, not an empty one | HyperSync announces truncation through `nextBlock`. A caller that ignores it reads truncation as absence |

Two more rules the write path enforces, both silent when broken. **Every hex identifier is
lowercased at the point a reader's output enters the pipeline**, because two spellings of one
transaction hash are two different merge keys, so the same log lands twice under keys a
uniqueness test on the key cannot flag. And **a stored row is never rewritten**, so it keeps the
values and the run that first wrote it. The cost of that is stated rather than hidden: a
reorganisation that moved an already stored log to another block leaves the stored row with its
first block number, block hash and block timestamp. Every capture stays behind its chain's
finality margin, which makes that rare, but the reader can still report a range as
`rollback_eligible`, and the re-read of such a range no longer corrects what was stored. When it
happens the save logs `REORG SUSPECTED` and records the count on the capture's coverage row, and
the row is left as stored.

And one thing that is new rather than fixed: **the contracts keep their own ledgers, and now we
ask them.** `getClaimerCount(day)` and `getClaimAmount(day)` on the UBIScheme, and `stats()` on
the Invites contract, are public getters over live mappings. `verify` reconciles the warehouse
against them per protocol day, to the raw unit, and every daily run ends by doing the same for
the Celo UBIScheme's two most recent settled days. Every correctness argument this warehouse had
before that compared the warehouse against itself. Two contracts out of 146 publish a ledger of
this kind, so this is the only external check available and it covers a small part of the
surface; `coverage` answers the same question for the rest.

---

## Setup, once per machine

```
cd projects/onchain-analytics/pipeline-v5
npm install
cp .env.example .env          # then fill in ENVIO_API_TOKEN
gcloud auth application-default login
```

A personal login is enough for `plan`, the tests, and sandbox work. It is not a production writer;
production ingestion runs under a separately approved writer identity.

The BigQuery tables are created by allowlisted migrations in `../warehouse/L1/`, not by the
pipeline. The multi-statement `06_L0Contract_v4.sql` is a reference, not a deployment command.
Before production commissioning, run the labelled-sandbox validator described in
`../docs/03_OPERATIONS.md`. The pipeline refuses to write a column the live table does not have,
and checks at startup that bookkeeping tables carry the columns it is about to write, rather than
failing part way into a backfill.

### Two datasets, and why staging is not one of them

The pipeline needs **two** BigQuery datasets and will refuse to compose a staging table name if
they are configured to the same value.

| Variable | Default | Holds |
| - | - | - |
| `DATASET_ID` | `BlockchainEvents` | The production tables. Written by MERGE, never dropped |
| `STAGING_DATASET_ID` | `BlockchainEvents_Staging` | One short-lived table per run, created and dropped |

**This is a permission boundary, not a naming preference.** Every write stages its rows into a
temporary table and merges from it, then drops it. Wherever that table lives, the writer identity
needs permission to DELETE tables -- and while staging lived inside the production dataset, that
meant holding delete permission on the raw layer this warehouse is built on.

The ordering makes it worse than a standing grant. Staging cleanup happens AFTER the MERGE, so a
run without that permission fails having already written production rows, and the quickest way out
in that moment is to grant delete on production. Separating the datasets moves the destructive
permission onto a dataset that holds nothing anyone would miss.

Grant the writer, on `STAGING_DATASET_ID`: create, delete, `getData` and `updateData`. On
`DATASET_ID`: `tables.create`, `tables.get`, `tables.getData` and `tables.updateData`, and **no**
`tables.delete` and **no** `datasets.delete`.

### Cost ceiling

Every query and DML statement the pipeline submits carries `maximumBytesBilled`, set by
`MAX_BYTES_BILLED_PER_JOB` and defaulting to 10 GiB. BigQuery refuses a job whose estimate exceeds
it before running it, so an over-ceiling statement costs nothing rather than raising an alarm
after the money is spent. Load jobs are outside it -- they bill storage, and the API rejects the
setting on a load configuration -- as are queries a dashboard submits on its own behalf, which
never pass through this process and are bounded instead by the size of the tables exposed to them.

### One writer at a time

A cross-process lease excludes a second writer on the same host from writing to the same table.
Two concurrent captures of one range previously produced two rows per key while both processes
exited zero and both recorded the range as completely captured. A writer that cannot take the
lease within `WRITE_LOCK_WAIT_MS` is refused, exits nonzero, and records the range as incomplete
so the next run reads it again. A dead same-host process is detected and its lease reclaimed
immediately. A lease older than `WRITE_LOCK_STALE_MS` (60 minutes by default) can also be
reclaimed by age, even if a same-host process still exists; another host's process cannot be
checked directly. The production workload has not tested this timeout boundary, so a run that
reaches it should be treated as a safety incident and checked before retrying. This file lock
does not coordinate writers on separate hosts.

---

## The eight modes

```
npx tsx src/index.ts <mode> [options]
```

| Mode | What it does | Writes |
| - | - | - |
| `plan` | Says exactly what a run would do and checks it against the budgets. Reads no chain | Nothing |
| `daily` | Ingests from each contract's coverage frontier to the chain tip, minus the finality margin, then checks the two most recent settled protocol days against the contract counters where one exists (Celo UBI) | `RawLogs`, `Transactions`, and a reconciliation record for the days checked |
| `backfill` | Ingests a named range. `--from` and `--to` are both required | `RawLogs`, `Transactions` |
| `verify` | Reconciles the warehouse against a contract's own ledger, per protocol day | Nothing except a reconciliation record |
| `coverage` | Reports every block range not covered by a clean capture, and every contract with no capture at all | Nothing |
| `dedup` | Collapses repeated natural keys, in place | `RawLogs`, `Transactions` |
| `repair` | Re-reads every range the coverage ledger records as not covered, then re-checks | `RawLogs`, `Transactions` |
| `calibrate` | Repeats one identical query against every source and reports each one's miss rate | Nothing |

Every mode except `plan` also checks the bookkeeping tables at startup and records a
`PipelineRuns` row.

Options: `--chains=A,B`, `--addresses=0x..`, `--from=N --to=N`, `--days=N,N`, `--dry-run`,
`--max-capture-blocks=N`, `--max-captures=N`.

Budgets: a run may attempt at most 12 contracts and one capture at most 30 days of blocks, unless
raised with the last two options or, for the span, named with `--from` and `--to` (capped at
100,000,000 blocks). A one-sided range is refused. Always pass `--chains`: the default selection
includes Fuse, which is outside the release scope and is reported as unsupported.

Exit codes: `0` everything attempted completed and reconciled, `1` partial, `2` nothing
succeeded or the arguments were wrong. For `daily` the exit code is the last attempt's (see
"Retries" below). Every mode fails closed. A run that skipped a chunk, or
that found an empty range it could not confirm, does **not** exit zero, and the coverage row it
leaves behind holds the next run's resume point at or below the gap.

A failed chunk ends that chain's read. The chunks after it are neither read nor written, and each
contract's coverage row lists the ones its range overlaps as skipped, next to the one that failed;
the run log and the error message of every contract overlapping the unread span name the stop
(`STOPPED_AT_FIRST_FAILURE`). Chunks before the failure are written as normal, and the next run
starts again from the end of the last clean capture, so it reads them again. Other chains in the
same run still run. An empty range that cannot be confirmed is judged after the read finishes, so
it fails the run without stopping the read early.

## Retries

Only `daily` retries, and it retries the whole run. A failed attempt is sorted by its error text
(`classifyFailure` in `src/retry.ts`, checked persistent first, case-insensitive):

| Category | Examples | What happens |
| - | - | - |
| temporary | `Finalized block unavailable`, `Chain tip unavailable`, `COUNTER_CHECK_UNREADABLE`, the re-scan's "highest head the rpc urls report ... below this run's capture end", HTTP 429 and 5xx, timeouts, `UNCORROBORATED`, HyperSync's own client errors (`http response status code 429` or `5xx`, `error sending request`, `execute http req`), `BAD_JSON` and `HS_BAD_JSON` (an answer that was not JSON), and a node that lags (`header not found`, `missing trie node`, `unknown block`, a block or transaction that `returned null`, or `null result, recorded as a negative requiring confirmation`) | The run waits and starts again |
| persistent | `COUNTER_CHECK_MISMATCH`, `COUNTER_CHECK_FAILED`, `RESCAN_UNSUPPORTED`, `DUPLICATE_KEYS`, a refused budget, an unsupported or out-of-scope chain, `SAVE_FAILED` for a permission or schema reason, HyperSync refusing the API token (`http response status code 401` or `403`) | The run stops at once |
| unclassified | Any text neither list matches (for example an `RPC_ERROR` that names none of the lag texts above, such as `execution reverted`) | The run stops at once, so a new kind of failure is seen by a person instead of being retried |

`RESCAN_FAILED`, `SAVE_FAILED`, `COVERAGE_READ_FAILED`, and the readers' `every endpoint failed` and
`HYDRATION_FAILED`, only wrap another error, so they take the category of the text inside them. Where
a text lists endpoint answers as URLs or bare hosts, joined with ` | ` or `; `, each answer is sorted
on its own and the worst wins, so a timeout from one endpoint cannot hide an unknown answer from
another; the counter check's `COUNTER_CHECK_UNREADABLE` names each unreadable day's own error the same
way, so a refused key there is persistent. HyperSync's `attempt N: ...` messages are also sorted per
attempt, and an unknown or persistent attempt cause wins over a temporary one. Wrapper summaries do
not override those endpoint or attempt causes. A temporary problem beside a persistent or
unclassified one is not retried. Four texts are decided by more than their own words:

- A `Finalized block unavailable` or `Chain tip unavailable` refusal is temporary when at least one
  url failed temporarily (including `unusable finalized block` answers) and every other url was
  temporary or `HTTP_401` / `HTTP_403`: the other urls may answer on the next attempt. If every url
  refused credentials with `HTTP_401` or `HTTP_403`, or a bare 401/403 appears anywhere else, it
  stays persistent.
- The duplicate check that reports "it read no rows over days this save offered rows on" is what a
  failed save leaves behind on an empty table. When the same attempt has a `SAVE_FAILED` on the same
  chain, the check takes the worst category of those save failures (so a temporary save failure is
  retried); with no `SAVE_FAILED` on its chain it stays unclassified and stops the run.
- A contract whose range lies wholly after a failed chunk carries only `STOPPED_AT_FIRST_FAILURE`,
  not the chunk's own error. It takes the worst category of the other reads on its chain (step
  `read`, with a cause of their own), which include the failed chunk's, so one timed-out chunk is
  retried rather than stopped by the contracts after it, and an unknown chunk error still stops the
  run. It never borrows from another step; with no such read it stays unclassified.
- An incomplete capture is classified by the cause the reader recorded. The rollback-guard note is
  not part of that cause, so a capture that stopped for an unknown reason with a guard held reads
  as "Cause: none recorded", which is unclassified. A capture whose status is `rollback_eligible` or
  `unconfirmed_empty` is temporary by that status.

Waits are 15 minutes, then 45 (`RUN_RETRY_WAITS_MINUTES`, so at most three attempts), and the whole
run, waits included, must fit in 330 minutes (`RUN_DEADLINE_MINUTES`). Before waiting, the run checks
that the wait plus the longest attempt so far still fits; if not it stops with "no time left for
another retry". Worst case is three attempts plus 60 minutes of waits: with 35-minute attempts that
is 165 minutes. `RUN_DEADLINE_MINUTES` above 340 is refused when the program starts (exit 2), so the
deadline always sits inside the workflow's 350-minute job limit. The check only bounds the waits:
the last attempt itself has no time limit, so one that runs longer than the time left is ended by
the job's 350-minute limit, and then there is no final `PipelineRuns` row and no Slack alert for it
(the earlier attempts are already recorded). Every attempt reads from the coverage frontier again, so
an attempt writes only what the earlier ones did not, and every attempt uses the first attempt's start
time, so a retry that crosses midnight UTC still re-scans the same previous day and carries forward
counter-check days and unresolved read-end blocks left unreadable by earlier attempts, even when
its finalized read crosses protocol noon or regresses (`runStart`, `pendingCounterCheckDays`, and
`pendingCounterCheckReadEnds` in the pipeline options). The schema check that `daily` used
to make before the loop is now made at the start
of each attempt only, so a warehouse error there is retried like any other temporary problem.
A duplicate check that could not run is run again by the next attempt over the same days, even when
that attempt saves nothing on them, so a check that never ran cannot end in a clean run. An incomplete
capture's text carries the reader's whole cause, never cut, because the retry classifies it.
Each capture writes its Transactions coverage row before its RawLogs row, because the next attempt
resumes from the RawLogs rows alone: a failed Transactions insert leaves the resume point in place, so
the range is read again and gets both receipts.

Every attempt writes its own `PipelineRuns` row under the same `run_id`. Its `error_message` has one
line per problem, with the full error text and no cut:

```
ATTEMPT 2/3 step=read chain=CELO(42220) contract=0x... blocks=100..200 source=rpc:forno.celo.org category=temporary kind=failed error=<full text>
```

`step` is one of `coverage_read`, `coverage_write`, `chain_tip`, `budget`, `read`, `save`,
`duplicate_check`, `rescan`, `counter_check`, `startup`. A coverage row that could not be inserted is
`coverage_write` with source `bigquery`. The counter check's `source` is `oracle:<state hosts>` and
the re-scan's is `rpc:<hosts>`. The re-scan's capture id is `<run>:rescan:<attempt>:<chain>:<from>-<to>`,
so a second attempt does not reuse the first one's.

When the run stops failing, one Slack message goes out (not one per attempt): exit code, run id,
attempts used and waited, why it stopped, and the problems of the last attempt. Persistent and
unclassified problems are listed first and temporary ones after them. Problems of the same category,
step, chain, source and text collapse into one line with a count ("(12 times)"); the contract
label at the start of the text is set aside for that comparison, so one failure repeated over many
contracts is one line, and a line that stands for several contracts or block ranges shows a dash
for them. Each error is cut at 600 characters, and the list ends with "... and k more" past about
2,900 characters in all. The full text, one line per problem and never collapsed, is in
`PipelineRuns.error_message`.

Two things belong to the run and are done once, after its last attempt and before that alert, and
not once per attempt: the freshness check (one "Data freshness alert" at most), and the reorganisation
warning (one "Reorganisation suspected" message, with the largest count any attempt saw for each
contract, since every attempt reads the same stored rows). The warning hears of every save as it
returns, the re-scan's included and a capture's whose later save failed, and lists each contract on
its own line, over as many sections of the one message as Slack's 3,000-character limit needs. A
`runPipeline` that is not part of a retry loop does both at its own end, as before.

---

## The normal day

```
npx tsx src/index.ts daily
npx tsx src/index.ts coverage
npx tsx src/index.ts verify
```

`daily` is the incremental run, and it ends with the `verify` check for the two most recent
settled protocol days on each chain it ingested cleanly, so on Celo there is nothing to run by
hand after it. `coverage` says what the warehouse does and does not cover, which is the question
an empty query result cannot answer on its own. The standalone `verify` stays for named days
(`--days=...`, for example after a repair) and for the whole warehouse window; it is cheap
relative to being wrong, and the contract counters are the only check here that consults
something outside the warehouse. Pass `--chains` to each.

## Adding a contract

Add a row to the `contract_deployments` seed, with the chain, the proxy address, the creation
block, and one row per implementation era with its block range. Nothing in this program changes,
and no table changes either. If the contract exposes a counter that can settle its own event
count, add it to `ORACLES` in `src/config.ts`, because a contract with an oracle can be
reconciled against the chain and one without it can only be checked for coverage.

## Adding a chain

Add an entry to `NETWORKS` in `src/config.ts` with its chain id, its readers, and a finality
margin **that states where the number came from**. A bare constant records no evidence: The
previous Celo value was wrong by a factor of thirty and nothing in the file could be used to
check it. Where a chain publishes no finality tag at all, say so in the entry, because the margin
is then a stated time budget rather than a measurement, and every row carries
`confirmations_at_capture` so a consumer can apply its own threshold instead.

A chain with no adequate reader is **not** skipped. It records a `capability_gap` capture naming
what is missing and claims no coverage, so an empty result over it can be read correctly.

## When something is wrong

| Symptom | What to run |
| - | - |
| `coverage` reports open gaps | `repair`, which re-reads exactly those ranges and re-checks the ledger afterwards |
| `coverage` reports a contract with no capture at all | `backfill --chains=.. --addresses=0x.. --from=N --to=N`, because no range has ever been read for it |
| `verify` reports days as `missing` | `repair`, then `verify --days=...` |
| `verify` reports days as `duplicated` | `dedup --dry-run`, then `dedup` |
| A `DUPLICATE_KEYS` alert, run exits nonzero | `dedup --dry-run`, then `dedup`. The check only looks at the days a save wrote plus a day either side, so once later runs move past the duplicated day it stops alerting while the duplicate is still there |
| `DUPLICATE_CHECK_FAILED` | The check's query failed, for example on permissions or the cost ceiling, and the run failed rather than pass unchecked. Fix the cause and run again |
| `verify` reports days as `amount_unreadable` | A value in `log_data` exceeded what the decoder can represent. It is reported rather than summed as a zero |
| A run exits 1 with skipped chunks | The coverage row already holds the exact ranges. `repair` is the route; `backfill --from --to` is the manual one |
| A range looks empty and you do not believe it | `calibrate --from --to`, which repeats the identical query against every source |
| `Finalized block unavailable for CELO` in a failed unit | No rpc url gave a usable answer to `eth_getBlockByNumber("finalized")`, so the chain was not read and nothing was written or claimed. An answer is unusable when the call fails, returns null, returns block 0 or an empty number, or is stale: more than `FINALIZED_MAX_LAG_SECONDS` behind the chain head (default 43,200, 12 hours; 43,200 blocks on Celo), because the lowest answer wins and one node stuck in the past would otherwise end every range before it starts. It is temporary: run the day again. If it repeats, check the three Celo rpc urls in `src/config.ts`; the error text names each url and what it returned or how far behind it was. `Chain tip unavailable for CELO` in the same place means the head could not be read first, so the finalized answers could not be judged |
| `REORG SUSPECTED` in the log, and a Slack warning "Reorganisation suspected: stored rows disagree with the chain" | A key already stored now sits in a different block on chain. The save is insert-only, so the stored row kept the block facts it was first written with, and the coverage row records the count (`REORG_SUSPECTED`). The warning lists chain, contract and row counts and does not fail the run, and a retried run can send it again. Check the block on chain before trusting those rows' block number, hash and timestamp |
| A Slack alert "Daily run failed" | The run stopped failing: a persistent or unclassified error, the retries used up, or no time left. Read the `category` of each line. `temporary` after the last retry means the cause was still there (check the source named on the line); `persistent` and `unclassified` need a person. The full text of every attempt is in `PipelineRuns.error_message` for the run id |
| `RESCAN_FOUND_MISSING` in the log, and a Slack alert "Re-scan found N missing log(s)" | The previous-day re-scan found logs the first read had left out and inserted them under a capture id of the form `<run>:rescan:<attempt>:<chain>:<from>-<to>`. The run is not failed. Run `verify --days=...` for the day named in the alert, and look at the re-scan row in `IngestionCoverage` (`contract_address` empty, `source_kind` `rpc`), whose `error_message` gives the counts |
| `COUNTER_CHECK_MISMATCH` in a failed unit, and a Slack alert "Contract counter check failed on CELO" | At the end of the run, a settled protocol day disagreed with the UBIScheme's own claimer count or claim amount. The alert has one line per day: the contract's count, the distinct and stored rows the warehouse holds, and the amount gap in raw units. `missing` days are repaired with `repair` (or `backfill` over the day's blocks), `duplicated` ones with `dedup --dry-run` then `dedup`; then run `verify --days=...` for the days named. The same days are checked again by the next run. Each compared day is stored in `OracleReconciliation` |
| `COUNTER_CHECK_UNREADABLE` in a failed unit | The check could not read `periodStart()` or `currentDay()` at its pinned block, those origins disagree with the configured period start, or it could not read a requested day's counters. It cannot safely choose settled days in any of those cases, so the run exits 1 before comparing daily counters. Check the state urls and configured origin for the chain in `src/config.ts`, then run `verify --days=...` for the days, or let the next run check again |
| `COUNTER_CHECK_FAILED` in a failed unit | An oracle was selected and nothing was compared (for example no frozen protocol day was left to check), or the check could not be set up; the text says which. The run exits 1 |
| `RESCAN_FAILED` in a failed unit | The re-scan could not finish cleanly. A missing or mismatched writable transaction row stops it before save and records incomplete coverage. If a coverage insert fails after missing logs are committed, `RESCAN_FOUND_MISSING` has already been logged and its Slack alert attempted; incomplete coverage is recorded for each grain without a complete row. The run exits 1. Fix the cause named in the error text (the Celo rpc urls in `src/config.ts` are the usual one). The day is **not re-scanned again automatically**: the next run re-scans its own yesterday only |

---

## The tables this writes besides the L0 tables

| Table | Answers |
| - | - |
| `IngestionCoverage` | Which source read which range of which contract, what it found, what it failed on, and how far the result can be trusted. Written for every attempted range including failed ones. **This is where resume comes from** |
| `OracleReconciliation` | What did the contract say, what does the warehouse hold, per protocol day, per run |
| `PipelineRuns` | One row per invocation, with its exit code and its capture counts. A `daily` invocation writes one row per attempt under the same `run_id`, with one full-text line per problem in `error_message` |

`IngestionCoverage` exists because an absence of rows is not an absence of events. A block range
with no coverage row **was never scanned**, and any model that reads its emptiness as a
measurement is wrong.

A contract's `Transactions` coverage row counts the transactions that contract's logs point at, and
what the save did with them. A transaction several contracts' logs point at is stored once in
`Transactions` and counted on the row of every contract that pointed at it, in `rows_merged` and
`rows_inserted`.

`IngestionStatus` is no longer written. It recorded one row per contract per run and nothing ever
read it, so it could not answer the resume question and did not answer any other. Its existing
rows are left where they are; this program simply no longer adds to them.

---

## Scheduling

There is no scheduled ingestion. `.github/workflows/pipeline-daily.yml` runs only on manual
dispatch, requires a target dataset and a typed confirmation, and refuses `BlockchainEvents`,
`Staging`, `Semantic` and `Marts`. It is for sandbox runs only, but is not ready to dispatch: it
still expects a `GCP_SA_KEY` secret, whose absence was last measured on 2026-09-28. Reconcile its
authentication with the keyless identity design before use. The job timeout is 350 minutes, to fit
a run with its retries (330 minutes) plus setup. Do not add a long-lived service-account
key for convenience. Scheduling production ingestion is a separate decision that follows a
successful production canary.

---

## Known limits, stated rather than discovered later

- **No historical backfill has been run, and nothing has been run against production.** The
  pipeline has been exercised over small ranges on XDC and Ethereum against a sandbox dataset.
  The full history is a separate, larger piece of work with its own cost and access decisions.
- **XDC and Ethereum also publish the finalized tag**, so their daily reads now need one of their
  rpc urls to answer it, or the chain's read is refused (`Finalized block unavailable`). That was
  not run for either chain; only Celo is in the trial.
- **Ethereum has no index.** `eth.hypersync.xyz` does not resolve (nor does `fuse.hypersync.xyz`,
  for the dropped Fuse chain), so Ethereum is enumerated over JSON-RPC, which costs two calls per
  transaction and one per block on top of the log query. Hydration rotates across the available
  endpoints and backs off hard on a rate limit, but a wide range there is slow by construction.
- **Assurance grade A needs two independent readers that both answer.** A complete capture from a
  single index earns C, because one source is one source however good it is. That is the
  definition rather than a judgement on the reader, and it means Ethereum, with no index, can
  reach a higher grade than Celo and XDC, which have one. Raising the index chains to B means
  confirming non-empty ranges against a second source, which is real cost and is not done today.
- **`era_resolution` is `era_map_lookup` or `unresolved`, never `slot_read_at_block`.** The era
  is resolved from the reference seed's block ranges rather than by reading the proxy slot at
  each row's own block, which would be one archive call per log. A block the seed does not cover
  yields `unresolved` with a null era index, which is a real answer and is not era 1.
- **Rows first written by a capture that later failed keep that capture's id and grade C.** The
  save never rewrites a stored row, so when the next run re-reads the range cleanly it skips those
  rows, and the final grade is written only onto the rows the clean capture itself inserted. This
  under-claims, which is the safe direction. The coverage ledger records the clean capture over
  the same range; read the grade from there when it matters.
- **A stored row is not corrected by a re-read.** That covers the reorganisation case above, and
  there is no mode for correcting stored rows. Doing it by hand is more than a delete: deleting a
  block range removes every contract's rows in that range on that chain, and leaves the coverage
  ledger saying the range is covered, so no `daily` run or `repair` reads it again. Every affected
  contract then needs an explicit `backfill --chains=.. --addresses=0x.. --from=N --to=N` over the
  range, and `verify`, or a row count against the chain, to confirm the rows came back.
- **A shared transaction carries the capture_id of the lowest contract address that pointed at
  it.** `Transactions` has no contract column and stores one row per transaction, so when logs from
  several contracts point at one transaction the stored row names the capture of the contract with
  the lowest address, because the chain's save keeps the first row offered and contracts are offered
  in address order. The other contracts' Transactions coverage rows still count it.
- **A save is bounded by chunks, not by rows.** The chain saves only between chunks, so one save
  holds at least one whole chunk however many rows it carries (a Celo chunk is 20,000 blocks), and
  `CHUNK_SIZE_TARGET` is a threshold rather than a ceiling. The save builds its upload as one
  string, so a single chunk of very roughly 700,000 or more log rows would exceed the process's
  string limit (an estimate, not measured; the busiest recorded Celo day was 252,000 logs). For an
  unusually dense backfill range, lower `CELO_CHUNK_BLOCKS`.
- **The re-scan is a second look, not proof, and it runs on Celo only.** forno, one of Celo's three rpc urls, has been
  measured returning false zeros on 20 to 90 percent of `eth_getLogs` calls with no error, so a day every url answers short
  passes as "nothing missing" and the re-scan can miss what HyperSync missed. Its range ends at the lowest block this run's
  own capture reached, which sits about 97 minutes behind the head, so run the daily job after about 01:40 UTC (the
  trial runs between 02:00 and 11:00 UTC) or the last minutes of yesterday are not re-scanned that day; when that
  happens a warning and the re-scan's ledger row name the block where it stopped. The day's blocks are found by binary
  search up to the highest head any url reports, so one url lagging behind cannot shorten the day; it is named in a
  warning, and its log response is ignored for any sub-range ending above its reported head. If no caught-up url answers
  that sub-range, the re-scan fails instead of recording it as covered. Every missing log is hydrated with about three
  RPC calls, with no cap, so a day the first read got badly wrong makes a long re-scan. Its count of stored logs that no url returned includes other contracts'
  logs when a run is limited with `--addresses`. XDC, Fuse and Ethereum have no re-scan source configured
  (`readers.rescanSource` is `null`).
- **The counter check compares what the warehouse holds, not what the run wrote.** It looks at the two most recent
  protocol days that ended at least `COUNTER_CHECK_SETTLE_HOURS` (default 3) before the run started, which is longer than
  the 97 minute read lag, so a day still being read is not judged. When this run's read of the UBIScheme ended earlier
  than that (the finalized block can lag by up to 12 hours), the days are chosen from the timestamp of the block the read
  ended at instead. Before reading daily counters, the check requires successful `periodStart()` and `currentDay()` reads
  at the same pinned block, and requires the contract's `periodStart()` to match the configured origin. A failed
  `currentDay()` read or an origin mismatch makes the run `COUNTER_CHECK_UNREADABLE` before it compares any daily counters.
  Standalone `verify` still uses the contract's origin and warns if it differs from config. Both days must be compared:
  a day the contract read leaves out (a state endpoint behind the chain)
  fails the run as `COUNTER_CHECK_UNREADABLE`. A warehouse that has never held those two days (a
  fresh sandbox, or a run that is more than a day behind) reports them `missing` and the run fails until they are read.
  It runs only in a `daily` run with no `--from` and `--to`, and only for a chain whose capture, re-scan and duplicate
  check left no failed, incomplete or refused unit, and that read the UBIScheme itself in this run (a run limited with
  `--addresses` that leaves it out is not checked). A chain skipped for either reason is named in a warning with the
  reason. Only the chain's daily counter is checked; XDC's invite statistics, which read all history, stay with the
  standalone `verify`. A chain with no UBIScheme counter (Fuse, Ethereum) is logged and skipped. The check is built and
  tested for Celo, and an XDC daily run that ingests cleanly would check the XDC UBIScheme the same way. If the
  `OracleReconciliation` record cannot be written, the error is logged and the day verdicts still decide the run.
- **A reverted transaction is absent by construction.** It emits no logs, so a log filter can
  never reach it. Absence from `Transactions` means "produced no captured log", never "did not
  happen".
- **The duplicate check sees the days a save wrote plus a day either side, and no further.** A
  second copy of a key stored further away is not looked for at the end of a save. The
  full-history check, `verifyMergeKeyUniqueness`, is run by hand after a migration or a large
  backfill. The tables are partitioned by month, so the check reads every month a run wrote into:
  one or two for a daily run, and for a backfill one statement per run of days, which a single
  run covering several years of one chain could push past the 10 GiB per-job ceiling. The check
  would then be refused and the run would fail with `DUPLICATE_CHECK_FAILED`; split such a
  backfill into shorter runs.
- **Empty-chunk confirmation is expensive on sparse ranges.** Each empty chunk costs one
  JSON-RPC query per endpoint per sub-range. `CONFIRM_EMPTY_CHUNKS=false` turns it off, and
  turning it off is how a false zero becomes a permanent gap.
- **A `daily` run over a contract with no coverage would be a full backfill of that contract.** The
  coverage ledger is the only thing that can say a range was read, so a contract with no coverage
  row resumes from its creation block, and the run-size and span budgets then refuse the run
  rather than start a history read nobody asked for. Capture history with explicit `backfill`
  ranges. Inferring coverage from the rows that happen to be present is the defect this pipeline
  was rewritten to remove.
