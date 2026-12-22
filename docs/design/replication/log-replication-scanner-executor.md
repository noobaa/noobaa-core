# Log-Based Replication — Scanner/Executor Model — design

Status: low-level design.
Audience: NooBaa maintainers working on bucket replication.

This document specifies moving **log-based** bucket replication from the single
inline background worker to the **scanner → queue → executor** model already used by
scan-based replication (see [replication-scanner-executor.md](replication-scanner-executor.md)
and [replication-metrics.md](replication-metrics.md)). It is topic 3 of the index.

The generic machinery — the `default`/master vs `executor` process roles, the work
queue, and the metrics owner — is shared with scan-based replication and is only
referenced here, not re-specified.

---

## 1. Goal

Today the whole log-based cycle (read logs → head/diff → copy/delete → advance the
log marker) runs inline in the single `LogReplicationScanner` background worker in the
master bg-workers pod. The copy/delete I/O cannot be scaled out across processes.

The scan-based path already solved this: the scanner stays single-writer in the master
pod and only decides *what* to replicate, while the heavy copy I/O is enqueued and
drained by any number of stateless **executor** pods. We bring log-based replication
onto the same queue and executor pool, while preserving the correctness properties
log-based replication relies on (idempotency, versioned order, deletions, metrics).

Behaviour must be identical to inline when the queue is disabled
(`REPLICATION_QUEUE_TYPE = none`), the same way scan-based replication falls back.

---

## 2. Differences from scan; design consequences

| | scan-based | log-based |
|---|---|---|
| Source of the diff | listing both buckets | consuming the source's operation **logs** |
| Cursor | list continuation tokens; re-listing re-derives the same page | log marker; once advanced, the consumed log entries are **gone** |
| Self-correction | next full cycle re-lists and re-diffs by ETag | **none** — a lost page is never re-found |
| A key across pages | never re-visited within a cycle | the same key reappears whenever it is written again (later log object) |

Two consequences:

1. **The log marker must never advance past work that was not durably handed off.**
   Scan commits its cursor *before* enqueue (a failed publish is re-listed next cycle).
   Log must commit the marker *after* a successful enqueue (§5), because a page that
   failed to enqueue can only be recovered by re-reading from the un-advanced marker.

2. **The same key can appear in consecutive pages.** Scan can pipeline pages within a
   cycle because no key is re-visited. Log cannot: pipelining pages could process the
   same key in two in-flight messages at once, which for a versioned destination
   re-creates duplicate versions (issue #10235). So log **gates every page** on the
   rule's queue being drained (§5), not only at a cycle boundary like scan.

**Design:** Mirror scan exactly: freeze the per-key diff and enqueue it, drop versioned
retries on the executor (the scan-proven approach). The drain gate guarantees no two
messages can race the same key, so the duplicate-versions issue is structurally avoided.

---

## 3. Split point: enqueue candidates, re-derive on the executor

The inline scanner, per rule, does:

1. `get_log_candidates()` — read the next page of log objects and collapse them to
   **one action per key** (`copy` / `delete` / `conflict`) — `create_candidates`.
2. For each candidate, decide the real action against **live** source/destination:
   - non-versioned: `head_objects` on src+dst, then `process_candidate` (copy if src
     newer & different ETag, delete if src gone & dst present, conflict by presence).
   - versioned (`sync_versions`): `BucketDiff.get_buckets_diff` per candidate key,
     which returns only the versions missing above the destination's newest matching
     ETag; a second `for_deletion` diff pass when `sync_deletions`.
3. Copy / delete, then `candidates.done()` advances the log marker and
   `update_log_replication_status_by_id` stamps `last_cycle_end`.

**Decision:** Mirror scan. The scanner:
1. Reads the page (step 1 above).
2. Produces the full per-key diff for the page (step 2 above: head + BucketDiff into `{ copy_keys, delete_keys }`).
3. Chunks the frozen `{ copy_keys, delete_keys }` diff via `chunk_keys_diff_map` (co-locating deletions with copies or chunking standalone deletes) and enqueues one `log` message per chunk (task type `log`, §4).

The executor:
4. Receives the frozen chunk `{ copy_keys, delete_keys }`.
5. Copies `copy_keys` and deletes `delete_keys` sequentially (copies execute first, then deletions, preserving versioned semantics).
6. Reports metrics per chunk.

The scanner never performs copy/delete I/O in queue mode; it only reads logs, diffs,
enqueues, and advances the marker. This is a straight copy of scan's proven pattern.

---

## 4. Task type and queue

- Reuse the single `replication_mq` queue and its executor pool. Messages are routed by
  `task_type`; the queue already carries `scan`, we now also enqueue `log`.
  `REPLICATION_TASK_TYPE.LOG` already exists (previously a stub) and is already accepted
  by `validate_pre_enqueue`.
- `bg_task_executor.create_task_handlers()` gains a second entry under `replication`:
  `[REPLICATION_TASK_TYPE.LOG]: message => log_worker.execute(message)`, where
  `log_worker` is a `LogReplicationScanner` built with the same clients as the scan
  worker (copy client + `bg_workers_rpc_client` for metrics).
- The scan and log workers share one queue and one executor loop; `choose_task_by_weight`
  is unchanged (one `replication` weight covers both task types).

### Message payload (`log` task)

```
{
  replication_id:   string,
  rule_id:          string,
  src_bucket_id:    string,
  dst_bucket_id:    string,
  keys_diff_map:    {
    copy_keys:      nb.BucketDiffKeysDiff,  // frozen per-key version list from the scanner
    delete_keys:    string[]                // frozen deletion keys for this chunk
  },
  sync_versions:    boolean,                // frozen rule setting
  sync_deletions:   boolean,                // frozen rule setting
  src_cont_token:   string,                 // unused by log, but kept for parity with scan
  last_cycle_start: number                  // page read time; the metrics cycle key (§7)
}
```

### Chunking and Deletions
- `chunk_keys_diff_map(keys_diff_map, delete_keys)` chunks `keys_diff_map` using `config.REPLICATION_QUEUE_OBJECTS_PER_MESSAGE` and `config.REPLICATION_QUEUE_MAX_VERSIONS_PER_MESSAGE`.
- Deletions for keys being copied are co-located in the same chunk.
- Remaining delete keys (standalone deletions) are batched into delete-only chunks (`copy_keys: {}`, `delete_keys: [...]`, bounded by `config.REPLICATION_QUEUE_OBJECTS_PER_MESSAGE`).

---

## 5. Scanner side (master pod)

`LogReplicationScanner.scan_rule`, per rule, branches on `this.queue_type`:

### 5.1 `none` (inline) — unchanged
Exactly today's behaviour: read the page, process diff, copy/delete inline via `_execute`, `candidates.done()`,
stamp `last_cycle_end`. This keeps the zero-queue deployment identical.

### 5.2 `postgres` (queue)

```
1. validate_src / validate_dst                      (unchanged; records failure metrics)
2. if queue NOT drained for (replication_id, rule_id):   ── drain gate
      skip this rule this cycle (do not read, do not advance the marker)
3. candidates = get_log_candidates(...)             (reads one page; holds done())
4. if no candidates: candidates.done() + last_cycle_end (empty page just advances)   ; return
5. diff = process_candidates(candidates)            (produces { copy_keys, delete_keys })
6. chunk diff and enqueue one `log` message per chunk (via enqueue_log_diff)
7. on ALL chunks enqueued successfully:
      candidates.done()                             (advance the log marker)
      update_log_replication_status_by_id(last_cycle_end)
```

**Drain gate (step 2) — required, not an optimisation.** Read a new page only when
`mq_client.count_live_messages_by_condition(queue, { replication_id, rule_id })` is `0`
(dead-lettered messages are excluded, matching scan's `_can_start_fresh_cycle`).

Why this is critical: the same object key with different versions can appear in
consecutive log pages (e.g., Page 1 has "file.txt" v1; Page 2 has "file.txt" v1 and v2).
Without the drain gate, both pages' messages would be in-flight concurrently, and two
executors could both copy v1 to a versioned destination, creating duplicate versions
(#10235). The drain gate serialises pages so at most one in-flight message ever
references a given key, eliminating this hazard structurally.

A rule whose queue is not yet drained is simply skipped this cycle (no DB write needed
— unlike scan there is no per-page cursor to bump; the least-recently-updated ordering
is driven by `last_cycle_end`, which we do not touch while deferring).

**Marker after enqueue (step 6) — required.** The marker is advanced only once every
chunk of the page is durably on the queue. If any chunk's enqueue fails, the marker is
left untouched; the next cycle (after the gate drains the partially-enqueued chunks)
re-reads the **same** page from the un-advanced marker and re-enqueues it. The duplicate
chunks that re-enqueue is safe because the executor re-derives (§6), and the drain gate
guarantees the first batch finished before the re-enqueue, so no key is processed
concurrently.

This is the mirror image of scan (which commits *before* enqueue) and is correct for the
same underlying reason stated differently: scan can afford to lose a page to a failed
publish because re-listing re-finds it; log cannot, so it treats "durably enqueued" as
the point of no return.

---

## 6. Executor side and idempotency

`LogReplicationScanner.execute(message)` (the queue entry point, symmetric with
`ReplicationScanner.execute`):

```
1. parse payload; look up src/dst buckets (throw → nack → retry if gone)
2. if retry_count > 0 and sync_versions:
     ack without retrying (versioned copy is not idempotent on retry; re-read next cycle)
3. copy_objects for diff.copy_keys (copy before delete to preserve version order)
4. if diff.delete_keys.length > 0 and sync_deletions:
     delete_objects for diff.delete_keys
5. report metrics for this chunk to the owner (§7)
6. had_copy_errors → throw  (nack → retry the same chunk)
```

Both inline and queue execution share `_execute()`. When `sync_versions` is enabled, deletions occur sequentially after copying completes to ensure all missing versions are copied before any deletion markers are placed.

### 6.1 Versioned retries
Scan drops versioned retries on the executor because a frozen `keys_diff_map` with two
in-flight chunks of the same key can duplicate versions. Log inherits this rule:

**If `sync_versions` is true and `retry_count > 0`, ack without throwing.** The frozen
diff may no longer match the destination if the first copy was buffered or partially
succeeded. The next scan cycle (or next log page, once the queue drains) re-diffs and
re-finds the missing versions. `sync_versions` and `sync_deletions` are frozen in the message payload so the executor evaluates this check accurately without needing to re-fetch the rule configuration.

---

## 7. Metrics (per #10305)

Log executors must not publish Prometheus gauges locally — with many executors the
process-local gauge only reflects that process's chunks. They send each finished chunk's
numbers to the **owner** (master bg pod), exactly like scan:

- The executor computes `rule_status` / `bucket_status` with
  `replication_metrics.get_rule_and_bucket_status(rule_id, undefined, keys_diff_map, copy_res)`
  (`src_cont_token` is `undefined` — log has no list cursor) and calls
  `replication_metrics.report_rule_metrics(entry, this.bg_workers_rpc_client)`.
- In `executor` mode `report_rule_metrics` RPCs the owner
  (`replication.update_replication_metrics`, bounded by `REPLICATION_METRICS_RPC_TIMEOUT`,
  best-effort); in `default`/no-queue mode it publishes directly. No log-specific code is
  needed — the same reporter already used by scan.
- **Cycle key.** Each enqueued message carries `last_cycle_start` = the page read time.
  All chunks of one page share it (owner `inc`s them together); the next page carries a
  newer `last_cycle_start`, which the owner's `ReplicationMetricsAggregator` treats as a
  new cycle and `set`s (resets) the gauge. Because the drain gate fully processes a page
  before the next is read, all of a page's reports land before the reset — the published
  totals match the inline whole-page numbers.
- Failure metrics (`validate_dst` miss, target unreachable) flow through the aggregator's
  cycle-ordered `report_failed_cycle` the same way scan's do, so an older straggler
  cannot overwrite a newer failure/success.

The current `log_replication_scanner.copy_objects` already routes through
`replication_metrics`; the change is to pass `last_cycle_start` and
`this.bg_workers_rpc_client` so executor reports reach the owner instead of the local
process.

---

## 8. Failure modes and recovery

| event | outcome |
|---|---|
| enqueue of a chunk fails | marker not advanced → whole page re-read next cycle (after gate drains) → re-enqueued; executor re-derivation makes the duplicate safe. |
| master pod crashes after enqueue, before `candidates.done()` | marker not advanced → page re-read and re-enqueued next cycle; already-queued messages still drain; duplicates safe. |
| master pod crashes after `candidates.done()` | marker advanced → page already durably queued; executors drain it; no loss. |
| executor copy error on a chunk | `had_copy_errors` → throw → nack → retry (idempotent). With `REPLICATION_QUEUE_RETRY_LIMIT = 0` the message dead-letters after the first failure, matching inline's "a failed copy is not re-found" semantics; the object is re-replicated when it is next written (new log entry). |
| executor process dies mid-chunk | message visibility expires → redelivered → re-derived → converges. |
| metrics RPC to owner times out / fails | caught and logged; copy already succeeded; gauges self-heal next cycle. |

Marker state is the single source of truth and lives in `rule_log_status.log_marker`
(unchanged schema); the queue holds only in-flight work.

---

## 9. Configuration

Reuse existing knobs; no new required config.

| config | role |
|---|---|
| `REPLICATION_QUEUE_TYPE` | `none` = inline (today); `postgres` = scanner/executor. |
| `BG_WORKERS_MODE` | `default` runs the log scanner + drains; `executor` only drains. |
| `REPLICATION_EXECUTOR_WEIGHT` | executor draw weight for the shared `replication` queue (covers scan + log). |
| `REPLICATION_QUEUE_OBJECTS_PER_MESSAGE` | candidates per `log` message (chunk size). |
| `REPLICATION_QUEUE_*` (visibility/retry/dead-retention) | shared queue behaviour. |
| `LOG_REPLICATION_MAX_CONCURRENT_POLICIES` / `_RULES` | scanner read concurrency (unchanged). |
| `NOOBAA_LOG_CANDIDATES_LIMIT`, `AWS_LOG_CANDIDATES_LIMIT`, `BUCKET_LOG_REPLICATOR_*` | log read sizing / cadence (unchanged). |
| `REPLICATION_METRICS_RPC_TIMEOUT` | bound on the executor→owner metrics RPC. |

A separate `LOG` chunk size is intentionally *not* introduced; the scan knob is reused
and can be split later if log pages need a different size.

---

## 10. Parity checklist with the scan scanner

Aspects already handled by `ReplicationScanner` that this design carries over to log:

- [x] `_can_run` / maintenance gate, busy vs idle `run_batch` delay.
- [x] `validate_src` / `validate_dst` with orphan-policy target-status cleanup.
- [x] Semaphore-bounded copy/delete concurrency.
- [x] Drain gate before a fresh page (`count_live_messages_by_condition`, excluding dead).
- [x] Metrics to the owner over RPC, per-cycle keyed by `last_cycle_start` (#10305).
- [x] Executor: retry-limit / dead-letter handling, `had_copy_errors` → nack.
- [x] Versioned-retry drop on the executor (`retry_count > 0 and sync_versions` → ack).
- [x] Frozen `keys_diff_map` in the message; executor replays it verbatim (identical to scan).
- [n/a] `reconcile_replication_target_status` at scan start — handled intentionally only by `ReplicationScanner`.
- [n/a] Per-page list cursor commit ordering — log uses the single log marker instead.

---

## 11. Testing plan

Unit (mirroring `test_replication_executor` / `test_replication_metrics`):

1. **Chunking.** `chunk_candidates` (or `chunk_keys_diff_map` applied to log's output)
   splits by `REPLICATION_QUEUE_OBJECTS_PER_MESSAGE`, keeps disjoint keys across
   messages, reassembles to the original map, handles empty / single.
2. **Scanner queue branch.** With a fake `mq_client`: drain gate skips a rule with live
   messages (no read, marker untouched); a drained rule reads, diffs, enqueues the
   expected `log` messages, and only then advances the marker; a failed enqueue leaves
   the marker.
3. **Executor `execute`.** A `log` message runs the same copy/delete the inline path
   produces for the same frozen `keys_diff_map` (non-versioned copy, delete, versioned
   copy, conflict); missing bucket throws (nack); `had_copy_errors` throws; versioned
   retry acks without retrying.
4. **Idempotency.** Running the same `log` message twice (frozen diff) uses the frozen
   copy set, identical to scan: idempotent for non-versioned (overwrite), deletes
   (no-op), and re-finding gaps for versioned (next cycle re-diffs).
5. **Metrics parity.** Sum of per-chunk executor reports for one page equals the inline
   whole-page gauges; a newer `last_cycle_start` resets, an older straggler is dropped.

Integration (postgres queue): enqueue real `log` messages end-to-end through the executor
and assert destination state and aggregated gauges match the inline baseline, for
non-versioned, `sync_versions`, and `sync_deletions`.

---

## 12. Out of scope / future

- A dedicated log chunk-size / weight split from scan.
- Server-side (non-copy) movers.
- AWS/Azure log sources are unchanged by this design — the split is on how candidates are
  handed off, not on how they are read; all three log parsers already return the same
  `{ items, done }` shape.
