# Replication Metrics — low-level design

## Table of contents

1. [Overview](#1-overview)
2. [Ownership model](#2-ownership-model)
3. [Two paths](#3-two-paths)
4. [No-executor mode (scan and copy in the bg-workers pod)](#4-no-executor-mode-scan-and-copy-in-the-bg-workers-pod)
5. [Data flow (queue / executor mode)](#5-data-flow-queue--executor-mode)
6. [RPC routing — reaching the owner, not looping back](#6-rpc-routing--reaching-the-owner-not-looping-back)
7. [Aggregation on the owner](#7-aggregation-on-the-owner)
8. [Publishing semantics (inc within a cycle, set on a new cycle)](#8-publishing-semantics-inc-within-a-cycle-set-on-a-new-cycle)
9. [Published series](#9-published-series)
10. [Bounds and self-healing](#10-bounds-and-self-healing)
11. [RPC contract](#11-rpc-contract)
12. [Example: configure and verify](#12-example-configure-and-verify)

## 1. Overview

Scan-based replication publishes per-rule and per-bucket Prometheus gauges for the
last scan cycle (objects to copy, replicated, errored, bytes, etc.). This document
describes how those metrics stay correct in the scanner–executor model, where a
rule's cycle is **fanned out across many queue messages** handled by different
executor processes. The result must be identical whether a cycle was copied inline
in one process (no-queue mode) or split across executors (queue mode).

This is non-trivial because:

- The Prometheus core report is **process-local**, and the gauge setter
  (`noobaa_core_report.set_replication_status`) **overwrites** the series for a
  given `replication_id` / `bucket_name` — it does not accumulate.
- An executor sees only *its* chunks, so no single executor has the rule's full total.

The design therefore designates **one owner process** that collects every
executor's per-chunk report for a rule, sums them, and publishes the total.

## 2. Ownership model

- Exactly **one** process owns and publishes the replication core report: the
  `default`-mode background worker (the "replication scanner bg-worker").
- `executor`-mode processes never publish replication gauges; they send their
  per-chunk numbers to the owner over RPC.

## 3. Two paths

| Mode | Copy runs in | Metrics |
| --- | --- | --- |
| No-queue (`MESSAGE_QUEUE_TYPE = NONE`) | bg-workers pod, inline per rule | published directly to the local core report — one full-cycle status per rule |
| Queue (`POSTGRES`) | executors, per chunk | each chunk's numbers sent to the owner via RPC; the owner sums per rule and publishes |

Both paths converge in `replication_scanner._execute`, which computes the chunk's
`rule_status` / `bucket_status` via `get_rule_and_bucket_status` and calls
`replication_utils.report_rule_metrics(params, bg_workers_rpc_client)`:

- `default` mode → `update_replication_prom_report(...)` (publish locally).
- `executor` mode → `send_replication_metrics(bg_workers_rpc_client, entry)`.

## 4. No-executor mode (scan and copy in the bg-workers pod)

With no message queue (`MESSAGE_QUEUE_TYPE = NONE`) there are no executor pods: the
`default`-mode bg-workers pod scans each rule and copies the diff **inline**, in the
same call. No fan-out, no RPC, no aggregation.

This is the degenerate case of the model — the owner is also the sole producer:

- **One status per cycle.** `scan_rule` runs a rule's cycle (one page) in a single
  `_execute`, so `get_rule_and_bucket_status` already has the full numbers; the
  status is published as-is, nothing to sum.
- **Same publisher, same gauges.** The scanning pod owns the core report and is the
  pod Prometheus scrapes, so the series match those from aggregating executor
  reports.

The queue path below adds the collect-and-sum layer on top of this.

## 5. Data flow (queue / executor mode)

The main bg-workers process scans each rule and splits its diff into chunks, placing them on the
queue. Executors pick up chunks independently and, for each one, copy the objects
and compute that chunk's status numbers. Instead of publishing locally, an executor
sends those numbers to the owner over RPC, addressed to the main bg-workers process (`BG_ADDR`,
see section 6).

On the main bg-workers process, each incoming report is added to the rule's gauge (`inc`)
for its scan cycle; the first report of a newer cycle resets the gauge (`set`). The running
total lives in the gauge — the owner only remembers which cycle each rule is on. These are
the same gauges the no-executor path writes directly. Reports are not deduplicated, so a
redelivered chunk is counted again; metrics are best-effort and self-heal on the next cycle
(see section 8).

### Batch sizes and report frequency

Both modes list the source/destination the same way — one page of up to
`REPLICATION_MAX_KEYS` keys per `scan_rule` iteration (env, default **1000**). They
differ in how that page is reported:

| | Unit of a metrics report | Upper bound | Config |
| --- | --- | --- | --- |
| No-queue | the whole page, copied in one `_execute` | **1000 keys** | `REPLICATION_MAX_KEYS` (default 1000) |
| Queue | one message, copied by one executor | **100 keys** | `REPLICATION_QUEUE_OBJECTS_PER_MESSAGE` (100) |

So in queue mode a 1000-key page is split into ~10 messages → ~10 metric reports the
owner sums; in no-queue the same page is one report. These are upper bounds — a
page/message can hold fewer. The unit is **keys**, not raw objects: all versions of a
key stay in the same message (preserving replication order), bounded separately by
`REPLICATION_QUEUE_MAX_VERSIONS_PER_MESSAGE` (100) — whichever limit is hit first.

## 6. RPC routing — reaching the owner, not looping back

Reporting metrics introduces a new RPC API, `update_replication_metrics`, that an
executor calls on the owner.

An executor holds **two RPC clients**:

- **Local client** — for the copy path (`copy_objects` / `delete_objects`), routed
  **in-process** (`fcall://fcall`) so copying runs next to the executor's own S3
  endpoint.
- **External client** — for metrics, addressed to the bg-workers pod at `BG_ADDR`
  (`wss://noobaa-bg-workers.<namespace>.svc:<bg-https-port>`).

The main bg-workers process
needs no metrics client — it publishes locally.


## 7. Aggregation on the owner

The owner-side aggregation lives in the `ReplicationMetricsAggregator` class (a
process-global singleton). The running total lives in the **Prometheus gauge itself** — the
owner accumulates by `inc`-ing the gauge per report, not by summing in memory. The only
in-memory state is a tiny marker of which cycle each gauge is currently on, keyed by
`replication_id` — the **same granularity as the numeric gauges** (see section 9), which is
what keeps rules of a policy from mixing (section 8):

```
cycle_markers: Map<replication_id, last_cycle_start>
    // last_cycle_start = the scan cycle the policy's gauge is accumulating
```

`ReplicationMetricsAggregator.add_executor_report(entry)`:

1. Validate `replication_id` and `rule_id` are present (throws otherwise).
2. `_cycle_phase(replication_id, cycle)` classifies the report against the stored marker:
   - **same** `cycle` → `'same'`: the report is added to the gauge (`inc`);
   - **newer** `cycle`, or a first-seen policy → `'new'`: the gauge is reset to this
     report's numbers (`set`), and the marker advances;
   - **older** `cycle` → `'stale'`: the report is dropped so it can't regress the gauge.
3. `update_replication_prom_report(..., accumulate = phase === 'same')` publishes — the
   core report `inc`s when accumulating, otherwise `set`s (resets) the series.

Because each rule's scan gets its own, newer `last_cycle_start` (section 8), a report from
a later-scanned rule looks like a **new cycle** and resets the gauge to that rule's
numbers, while a straggler from the previous rule is dropped as **stale**. The gauge
therefore always reflects the single most-recently-started rule cycle for the policy — no
cross-rule mixing.

Concurrency: `add_executor_report` and everything it calls are **synchronous** (no
`await`). Node runs each RPC handler to completion before the next, so concurrent deliveries
apply one at a time — no update is lost.

## 8. Publishing semantics (inc within a cycle, set on a new cycle)

The gauges report one scan cycle's final state. Within a cycle the chunk reports
**accumulate into the gauge via `inc`**, so it grows toward the cycle's total; the
first report of a **new** cycle (`set`) resets the series, which is why these are
Prometheus **Gauges**, not monotonic Counters. A report from an older cycle is dropped.
Because the total lives in the gauge, a scrape mid-cycle sees a partial (growing) value;
the full-cycle value is what stands between cycles.

**Reports are not deduplicated.** The queue is at-least-once, so a chunk can be
redelivered (a failed copy throws and is retried; a crash after copy but before ack
also redelivers). Its numbers are then `inc`-ed again. So within a cycle the counts can
over-report — e.g. an object that fails then succeeds on retry shows as both an error
and a success, and `total_objects` counts it twice — and queue-mode numbers need not
match no-queue exactly. This is accepted: metrics are best-effort and reset fresh on the
next cycle. (Dedup would require remembering each chunk's contribution to replace rather
than add; that complexity was traded away.)

**Multi-rule policies.** The numeric gauges are labeled by `replication_id` only, and
rules of a policy rotate (one rule per policy per batch — §12). Each rule's scan gets its
own `last_cycle_start`, and the cycle marker is keyed by `replication_id` at that same
granularity (§7), so the gauge never mixes two rules: the later-scanned rule's reports
carry a newer cycle and `set` (reset) the series to that rule's numbers, while any
straggler from the earlier rule is dropped as stale. The published per-policy numbers are
therefore always a single rule's — the most-recently-started one; read `last_cycle_rule_id`
to know which rule it is.

`last_cycle_src_cont_token` is best-effort: set from whichever report arrived last, so
non-deterministic under retry/out-of-order. It is observability-only — resume reads the
cursor from `replication_store`, not this gauge — so it does not affect correctness.

## 9. Published series

`set_replication_status` writes these gauges (owner process only):

Per replication policy (`replication_id` label, plus `bucket_name` /
`last_cycle_rule_id` on `replication_status`):

- `replication_status`
- `replication_last_cycle_writes_num`, `replication_last_cycle_writes_size`
- `replication_last_cycle_error_writes_num`, `replication_last_cycle_error_writes_size`

Per bucket (`bucket_name` label):

- `bucket_last_cycle_total_objects_num`
- `bucket_last_cycle_replicated_objects_num`
- `bucket_last_cycle_error_objects_num`

## 10. Bounds and self-healing

- `cycle_markers` holds one small entry (a `replication_id` and a number) per replication
  policy, so it is naturally bounded by the number of configured policies — no cap or
  eviction. A marker for a deleted policy lingers until the process restarts; the cost is
  negligible.
- If the owner restarts mid-cycle, the markers are lost; the first report after restart is
  treated as a new cycle and resets the gauge, rebuilding a partial total until the next
  cycle starts fresh.
- A failed metrics report is caught and logged in `report_rule_metrics` and **never
  fails the copy work**; the numbers self-heal on the next scan cycle.

Both of the latter are deliberate: metrics are best-effort and converge on the next cycle.

## 11. RPC contract

`replication_api.update_replication_metrics` (`src/api/replication_api.js`):

```js
update_replication_metrics: {
    method: 'POST',
    params: {
        type: 'object',
        required: [
            'replication_id',
            'rule_id',
            'bucket_name',
            'last_cycle_start',
            'rule_status',
            'bucket_status',
        ],
        properties: {
            replication_id: { type: 'string' },
            rule_id: { type: 'string' },
            bucket_name: { $ref: 'common_api#/definitions/bucket_name' }, // SensitiveString
            last_cycle_start: { type: 'number' }, // the scan cycle this report belongs to
            rule_status: {
                type: 'object',
                properties: {
                    last_cycle_rule_id: { type: 'string' },
                    last_cycle_writes_num: { type: 'number' },
                    last_cycle_writes_size: { type: 'number' },
                    last_cycle_error_writes_num: { type: 'number' },
                    last_cycle_error_writes_size: { type: 'number' },
                    last_cycle_src_cont_token: { type: 'string' },
                },
            },
            bucket_status: {
                type: 'object',
                properties: {
                    bucket_last_cycle_total_objects_num: { type: 'number' },
                    bucket_last_cycle_replicated_objects_num: { type: 'number' },
                    bucket_last_cycle_error_objects_num: { type: 'number' },
                },
            },
        },
    },
    auth: {
        system: 'admin' // the executor builds an admin token for the system owner
    }
},
```

## 12. Example: configure and verify

A worked runbook for **queue / executor mode** (`MESSAGE_QUEUE_TYPE = postgres`, the
default). Replace `<ns>`, bucket names and tokens with your own.

### Step 1 — the deployment

The replication queue is enabled when `config.MESSAGE_QUEUE_TYPE = postgres`. The process
role comes from the `BG_WORKERS_MODE` env var; the operator (`noobaa-operator`) sets two
workloads:

| Pod | Workload | `BG_WORKERS_MODE` | Role |
| --- | --- | --- | --- |
| `noobaa-bg-workers` | StatefulSet, `replicas: 1` | `default` | scans, owns + publishes the core report |
| `noobaa-bg-executors` | Deployment, scalable | `executor` | copies chunks, reports metrics to the owner over `BG_ADDR` |

Relevant configurations: `REPLICATION_MAX_KEYS` (page size, default 1000, do not change);
`config.REPLICATION_QUEUE_OBJECTS_PER_MESSAGE` (chunk size, 100, do not change);
`config.BUCKET_REPLICATOR_DELAY` / `BUCKET_REPLICATOR_BUSY_DELAY` (how often `run_batch` runs).

### Step 2 — create a replication policy

Replication is configured when creating an OBC (ObjectBucketClaim) — the replication
policy is supplied as part of the claim. The policy
carries one or more rules:

```json
{
  "rules": [
    { "rule_id": "rule-1", "destination_bucket": "dst-bucket", "filter": { "prefix": "" } }
  ]
}
```

A policy has one `replication_id` and one or more rules, each with its own `rule_id` and
destination. How that affects the metrics:

- The owner tracks only **which cycle each `replication_id` is on** — the same granularity
  as the numeric gauges; the running total lives in the gauge, accumulated via `inc` within
  a cycle and reset via `set` on a new one (§8).
- `replication_status` carries the rule as its `last_cycle_rule_id` label, so you can see
  which rule produced the latest published update.
- The numeric `replication_last_cycle_*` gauges are labeled by **`replication_id` only**
  (not `rule_id`). Rules of a policy are scanned one per batch (§12, step 4), each with its
  own newer cycle, so these gauges reflect whichever rule was scanned **most recently** —
  not a sum across rules, and never a mix of two rules (§8): a later rule resets the series,
  an earlier rule's straggler is dropped. Read `last_cycle_rule_id` to know which rule the
  numbers belong to. This example uses a single rule, so the policy total and the rule total
  are the same.

### Step 3 — write objects to the source

```bash
for i in $(seq 1 250); do
  aws --endpoint $S3_ENDPOINT s3 cp ./file "s3://src-bucket/obj-$i"
done
```

With 250 objects, one rule's 1000-key page is split into ceil(250/100) = 3 queue messages,
so 3 executor reports are summed on the owner for `rule-1` (§5).

### Step 4 — wait one scan cycle

The scanner runs on the `BUCKET_REPLICATOR_DELAY` cadence. Confirm a cycle ran in the
**bg-workers (owner)** pod log:

```bash
kubectl -n <ns> logs sts/noobaa-bg-workers | grep -i "replication_scanner"
```

### Step 5 — read the metrics

The owner publishes on the bg metrics server (`BG_METRICS_SERVER_SSL_PORT`, 9445). Only
the `noobaa-bg-workers` pod serves these — executor pods never publish:

```bash
kubectl -n <ns> exec sts/noobaa-bg-workers -- \
  curl -ks https://localhost:9445/ | grep -E 'replication_last_cycle|bucket_last_cycle|replication_status'
```

If `NOOBAA_METRICS_AUTH_ENABLED` is on, pass the metrics bearer token:
`curl -ks -H "Authorization: Bearer <token>" https://localhost:9445/`.

### Step 6 — expected results

For 250 objects fully copied by `rule-1`:

```
# per replication policy (replication_id label); last_cycle_rule_id names the rule
replication_status{replication_id="<id>",bucket_name="src-bucket",last_cycle_rule_id="rule-1",...} <ts>
replication_last_cycle_writes_num{replication_id="<id>"} 250
replication_last_cycle_error_writes_num{replication_id="<id>"} 0
replication_last_cycle_writes_size{replication_id="<id>"} <bytes>

# per bucket (bucket_name label)
bucket_last_cycle_total_objects_num{bucket_name="src-bucket"} 250
bucket_last_cycle_replicated_objects_num{bucket_name="src-bucket"} 250
bucket_last_cycle_error_objects_num{bucket_name="src-bucket"} 0
```

What to expect in specific situations:

- **Partial failure** (e.g. the destination rejects 10 objects): `error_writes_num` / 
  `bucket_last_cycle_error_objects_num` show `10`, `replicated` shows `240`. The next cycle
  only re-diffs the still-missing objects, so once those 10 succeed the gauges show **that
  cycle's** numbers — `total` and `replicated` `10`, errors `0` — not `250`. The gauges are a
  per-cycle snapshot (§8), reflecting only what the latest cycle copied, not a cumulative
  total across cycles.
- **Fewer objects next cycle**: a cycle that still copies something publishes that cycle's
  (smaller) numbers, overwriting the series. But a cycle with **nothing to copy** (empty diff)
  publishes nothing at all — `_execute` skips the report when there's no work, and the queue
  path enqueues no message — so the gauges **keep the previous cycle's values**; they are not
  reset to zero. Likewise, the "self-heals on the next cycle" guarantees elsewhere assume the
  next cycle actually has work to report.
- **A chunk is redelivered** (retry or re-dequeue): its numbers are counted again, so
  totals can briefly read high (e.g. `>250`) within that cycle; they self-heal on the next
  cycle (§8 — reports are not deduplicated).
- **Multi-rule policy**: `replication_last_cycle_*{replication_id}` shows the most-recently
  scanned rule's numbers (a later rule resets the series), not the sum of all rules and
  never a mix — distinguish them via `last_cycle_rule_id`.
- **Query an executor pod's metrics**: the replication gauges are absent — executors do
  not own or publish the core report.
