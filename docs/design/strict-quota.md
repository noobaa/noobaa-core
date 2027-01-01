# Strict bucket quota

Status: current design. Core implements the counter, the triggers, and admission. The operator contract is in [§9](#9-operator-and-cli).

Async quota — configuration, alerts, and aggregator enforcement — stays as specified in [quota.md](quota.md). This document is the strict path.

Audience: NooBaa maintainers reviewing the accounting and the concurrency.

## 1. Introduction

### 1.1 What async quota does

A bucket may carry a size limit, an object-count limit, or both. The background `md_aggregator` folds object metadata into `bucket.storage_stats`. `check_quota` reads those stats, raises the existing low and 100% alerts, and rejects a new upload with `OBJECT_QUOTA_EXCEEDED` once either stat has reached its limit. The S3 endpoint maps that code to `409 ObjectQuotaExceeded`.

The stats are eventually consistent. A writer can pass the check for as long as the last aggregation cycle still shows the bucket under the limit, and a delete does not free capacity until a later cycle.

### 1.2 What strict mode adds

A quota with `mode: strict` and at least one limit keeps a live byte count and a live object count. PostgreSQL triggers on `objectmds` and `objectmultiparts` update that count in the same transaction as the metadata write. Before the write, the object server admits the request against a cached sum of the count. A write that would pass either limit is rejected with `QUOTA_EXCEEDED`, mapped to `403 QuotaExceeded`.

Strict mode is opt-in. A quota with no mode is async. The live count is not copied back onto the bucket. Alerts and the quota percentages keep reading `storage_stats`, so those fields can disagree with a strict rejection for as long as the aggregator lags.

Upload creation still runs `check_quota` before the live check. On a strict bucket whose aggregated stats are already at 100%, that call rejects with `409 ObjectQuotaExceeded` even when the live count would allow the write. Part completion and object completion do not call `check_quota`. They use the live check only.

### 1.3 Suspended strict

`mode: strict` with neither a size nor a quantity is suspended enforcement. The mode is stored. The suspension is not a stored field: it is strict mode with both limits absent.

Suspended strict still tags new objects and parts, and the triggers still move the live count. Admission does not reject. Putting the limits back later enforces them against the count accumulated while enforcement was suspended, including objects written in that window.

### 1.4 Glossary

| Term | Meaning |
|---|---|
| **async quota** | The default. Limits are compared to `storage_stats`. Stored by omitting `mode`. |
| **strict quota** | `mode: strict`. Rows are tagged, and triggers keep the live count. |
| **enabled** | Strict, and at least one of size or quantity is set. Admission rejects overflows. |
| **suspended** | Strict, and both limits are absent. The count moves. Admission allows the write. |
| **usage row** | One row in `quotausages`: scope type, scope id, shard, bytes used, objects used. |
| **shard** | An integer in `[0, N)`. A trigger update hashes the current transaction id into one shard. The bucket total is the sum of its shard rows. |
| **slot** | One object towards the quantity limit. A completed object and a delete marker each take one slot. An in-progress upload does not. |
| **quota tag** | `data.triggers` containing `quota` on an object or multipart row. The triggers account only tagged rows. |
| **admit** | The object-server cache check. Fails the request with `QUOTA_EXCEEDED` when the cached sum plus the delta would pass a limit. Runs only while strict is enabled. |
| **null version** | The object row with no version id. Versioning `DISABLED` has only this row. Versioning `SUSPENDED` overwrites it. Versioning `ENABLED` never overwrites it. |

## 2. Scope

**In scope**

1. `mode` on the existing bucket quota: `strict`, or omitted for async. The operator also sends `async` explicitly; core stores that the same way as an omitted mode.
2. The `quotausages` table, and triggers on `objectmds` and `objectmultiparts` that maintain it.
3. Admission on the object server for simple upload, copy, replication, and multipart.
4. Versioning `ENABLED`, `SUSPENDED`, and `DISABLED`: new versions, null-version overwrite, delete markers, and version-id delete.
5. Release on delete, abort, lifecycle expiration, and background reclaim of incomplete multipart uploads.
6. Suspended strict, and returning to enabled limits without resetting the count.
7. Removal of a bucket's usage rows when the bucket itself is deleted.
8. BucketClass, ObjectBucketClaim, and `nb` CLI surfaces for the mode.

**Out of scope**

- Namespace buckets, including NSFS. Strict mode is rejected when the quota is set. The triggers run on the metadata tables, which the namespace write path does not update.
- Turning strict on for a bucket that already has objects. There is no backfill from `storage_stats` or from a scan of object rows.
- Replacing async quota. Alerts and quota percentages keep reading `storage_stats`.
- A quota scope other than the bucket. The usage key has a scope type so an account scope can be added later. This design writes `bucket` only.
- A database check that rejects the triggering statement when the sum would pass the limit. Admission is the cache check described in [§3.4](#34-admission-is-a-cached-sum).

## 3. Design decisions

### 3.1 The counter is its own table

`bucket.storage_stats` is the wrong place for a per-request increment.

- `system_store` reloads and broadcasts on every config write. A counter update on that path would stall every endpoint on one bucket's quota.
- `md_aggregator` already owns `storage_stats`. Writing it from the data path would serialize uploads behind that cycle, which is the lag strict mode exists to remove.

`quotausages` is a native-column table on the metadata pool: one typed column per field, not a `jsonb` document. The primary key is `(scope_type, scope_id, shard)`. Each update is one upsert of a delta into the shard selected for that transaction. Object metadata and `storage_stats` are left alone.

Rows are not created when strict mode is turned on. The first trigger that posts a non-zero delta inserts the shard row. A bucket with no rows has a total of zero.

### 3.2 Shards follow the transaction, and readers sum them

`QUOTA_USAGE_SHARDS` defaults to 64. The trigger computes:

```text
shard = mod(hashint8(txid_current()), N)   -- folded into [0, N)
```

Every quota update inside one transaction hits the same shard, because `txid_current()` is constant for the transaction. A later delete is a new transaction, so it often updates a different shard than the insert that charged the object. A shard value may be negative. The bucket total is the sum across its shards, and that sum is what admission compares to the limit.

Changing `N` does not invalidate old rows. Readers sum every shard of the scope. The function bodies are replaced on metadata-store startup with `CREATE OR REPLACE FUNCTION`, so a new shard count applies to new transactions without rebuilding the triggers.

### 3.3 Triggers keep the count, and the row carries the tag

The application does not upsert `quotausages` itself. `AFTER` triggers on `objectmds` and `objectmultiparts` apply the delta in the same transaction as the metadata change. A crash cannot commit the object without the count, or the count without the object.

The triggers do not read `bucket.quota`. They fire only when `data.triggers` contains `quota`. The object server stamps that tag when the bucket is strict at the time of the write, including while enforcement is suspended.

The tag stays on the row if the bucket later leaves strict mode. An upload started under strict still posts part bytes, and abort still releases them, after a switch to async. A completed object written under strict still releases its size and its slot when it is deleted. Objects created after the switch are not tagged, so they never move the count.

Trigger installation is once per metadata database, not once per bucket. The first update that enters strict mode calls `object_api.create_quota_trigger` before the bucket configuration is saved. The call installs whichever of these triggers is missing, and concurrent updates share one in-flight call:

| Table | Triggers |
|---|---|
| `objectmds` | `objectmds_quota_ins`, `objectmds_quota_upd`, `objectmds_quota_del` |
| `objectmultiparts` | `objectmultiparts_quota_ins`, `objectmultiparts_quota_upd` |

`CREATE TRIGGER` uses a 2 second `lock_timeout`. `objectmultiparts` has no `DELETE` trigger. The release is the update that sets `data.deleted`. Reclaim of an incomplete upload tombstones those rows before it deletes them. See [§8.4](#84-abort-lifecycle-and-reclaim).

### 3.4 Admission is a cached sum

The object server keeps a process-local LRU of the summed byte count and object count per bucket. Entries live for `QUOTA_USAGE_CACHE_EXPIRY_MS` (default 1 second) and the cache holds at most `QUOTA_USAGE_CACHE_MAX_ITEMS` (100) buckets. Values stay decimal strings until the comparison, which uses an arbitrary-precision integer, so a total past about 9 PB does not lose precision in a 53-bit float.

The check runs only while strict enforcement is enabled. A bucket that is async or suspended returns immediately. A zero delta returns immediately.

The check loads the sum from the cache or, on a miss, from `SUM` over the bucket's shard rows. It rejects with `QUOTA_EXCEEDED` when the sum plus the delta would pass either limit. A limit that is unset is the maximum signed 64-bit integer, so one comparison covers a size-only quota, a count-only quota, and a quota with both.

The triggers do not update the cache, and they do not re-check the limit. Two requests that observe the same snapshot can both be admitted and both commit. The bucket can sit above its limit by that in-flight wave. After the cache entry expires, further uploads are refused until a delete brings the sum back under the limit. Because asynchronous quota validation is evaluated alongside strict quota checks, it may cause uploads to be blocked until the bucket size is updated in `storage_stats`. The window is per object-server process: each process has its own cache. This is the trade for not locking every shard of the bucket on every upload. 

Overwrite under versioning `DISABLED` or `SUSPENDED` retries the check with the net delta when the full new size does not fit. See [§8.2](#82-simple-put).

### 3.5 The count moves when the bytes are durable

An in-progress simple upload holds nothing. `create_object_upload` can reject before the body is written, but the object row contributes zero while `upload_started` is set. The object trigger posts the size and the slot when completion clears `upload_started`.

A completed multipart part is already durable, and the final object size is the sum of the parts the client keeps. The multipart trigger posts that part's size, and zero slots, when the part row gains `create_time`, while the parent upload is still in progress. Completion of the upload posts the slot only. Completed parts the client left out are soft-deleted in that completion and release their bytes. An upload abandoned before any part completes holds nothing.

This is stricter than the async rule in [quota.md](quota.md) (if init succeeded, the upload can be completed). A strict upload can pass init and still be rejected at part completion or object completion, because those checks see usage that landed after init. Async buckets still follow the init rule.

### 3.6 Versioning changes what overwrite means

| Bucket versioning | Put of an existing key | Delete of a key, no version id |
|---|---|---|
| `DISABLED` | Size delta on the null version. Slot count unchanged. | Remove the object. Release its size and its slot. |
| `SUSPENDED` | Same as `DISABLED` for the null version. Older version ids stay charged. | The null version is removed and a delete marker takes its slot. Net slots stay flat. The removed object's bytes are released. A versioned object that stays keeps its usage. |
| `ENABLED` | Always a new version: its size and one slot. A null version left from before versioning was enabled is not overwritten. | The previous version stays. The delete marker is a new slot of size 0. |

A delete by version id removes that row. It releases one slot and that row's size. It does not create a marker.

These are the same counting rules as [quota.md](quota.md). Strict mode applies them in the metadata transaction instead of on the next aggregation cycle.


### 3.7 Leaving strict mode keeps the rows and the tags

Switching a strict bucket to async, or clearing the quota, does not delete `quotausages` and does not clear tags already written. The counter keeps moving for those rows. New objects are not tagged, so the live count and the bucket contents diverge until the tagged rows are deleted or the bucket is removed.

Entering strict from async or from no quota requires an empty bucket: `has_any_objects_for_bucket` is true for any live object row, including an in-progress upload. A namespace bucket is rejected. A bucket that is already strict, whether enabled or suspended, may change its limits or drop them without that empty check, and the existing rows are kept.

### 3.8 Usage rows are removed when the bucket is removed

Soft-deleting an object runs the quota trigger, which inserts or updates a shard row for that bucket. Deleting the usage rows first, and then deleting the objects, leaves the rows the later soft-deletes create.

`delete_bucket` runs on an empty bucket. It removes the bucket, then best-effort deletes that bucket's usage rows.

`delete_bucket_and_objects` only marks the bucket deleting. `BucketsReclaimer` soft-deletes the objects, removes the bucket record, and then deletes the usage rows. Cleanup is best-effort: a failed `delete_quota_usage` is logged. The bucket is already gone, so a later reclaimer pass does not see it. Rows left behind are keyed by that bucket id and are not summed into any other bucket.

## 4. Architecture

```mermaid
flowchart LR
    subgraph endpoint["S3 endpoint"]
        S3["PutObject / UploadPart / CompleteMultipartUpload / DeleteObject"]
    end
    subgraph objectServer["object server"]
        OS["object RPCs"]
        Cache["usage cache"]
    end
    subgraph md["metadata pool"]
        OBJ["objectmds / objectmultiparts"]
        TRG["quota triggers"]
        BQ["quotausages"]
    end
    S3 --> OS
    OS --> Cache
    Cache -->|"SUM of shards"| BQ
    OS -->|"tagged metadata write"| OBJ
    OBJ --> TRG
    TRG -->|"delta on one shard"| BQ
```

The object server knows versioning and multipart well enough to decide the admission delta and to stamp the tag. The triggers know the contribution of one row. They do not interpret versioning.

```mermaid
sequenceDiagram
    participant S3
    participant OS as object server
    participant Cache as usage cache
    participant DB as metadata transaction

    S3->>OS: create_object_upload
    OS->>OS: check_quota on storage_stats
    OS->>Cache: admit size and one slot
    Cache-->>OS: allow, or QUOTA_EXCEEDED
    OS->>DB: insert upload row, tag quota, upload_started set
    Note over DB: object trigger posts nothing
    S3->>OS: complete_object_upload
    OS->>Cache: admit again, net delta on overwrite
    OS->>DB: clear upload_started, set size, soft-delete replaced null version
    Note over DB: object trigger posts the contribution delta
```

## 5. Stored records

### 5.1 `quotausages`

| Column | Role |
|---|---|
| `scope_type` | `bucket` in this design. |
| `scope_id` | Bucket id, 24 hex characters. |
| `shard` | `0 .. N-1`. |
| `used_bytes` | Sizes charged to this shard. Postgres `bigint`. |
| `used_objects` | Slots charged to this shard. Postgres `bigint`. |

The unique key is `(scope_type, scope_id, shard)`.

The object trigger upserts bytes and slots. The multipart trigger upserts bytes only. A byte-only conflict update leaves `used_objects` unchanged.

```sql
INSERT INTO quotausages AS c (scope_type, scope_id, shard, used_bytes, used_objects)
VALUES ('bucket', left(bucket_id, 24), <shard>, <d_bytes>, <d_objects>)
ON CONFLICT (scope_type, scope_id, shard) DO UPDATE
SET used_bytes   = c.used_bytes   + EXCLUDED.used_bytes,
    used_objects = c.used_objects + EXCLUDED.used_objects;
```

`get_quota_usage` returns the summed totals as decimal strings.

### 5.2 Bucket quota

`quota_config.mode` is `async` or `strict`. Core persists `mode` only when it is `strict`. An async quota is the size and quantity with no mode field. `read_bucket` therefore returns no mode for an async bucket.

`get_config()` omits a size or a quantity whose value is not positive. The resulting shapes are:

| Stored quota | Meaning |
|---|---|
| absent | No quota. |
| `{ size and/or quantity }` | Async. Enforced from `storage_stats`. |
| `{ size and/or quantity, mode: 'strict' }` | Strict, enabled. |
| `{ mode: 'strict' }` | Strict, suspended. |

There is no stored `strict_status`. Suspension is the fourth row.


## 6. Accounting rules

A contribution is a function of the row, not of which shard received an earlier charge.

`objectmd_quota_contribution` for a tagged object row:

| Row | Bytes | Slots |
|---|---|---|
| In progress (`upload_started` set) | 0 | 0 |
| Live simple object, size &gt; 0 | `+size` | 1 |
| Live simple object, size 0, including a delete marker | 0 | 1 |
| Live multipart object (not deleted) | 0 | 1 |
| Soft-deleted simple object | 0 | 0 |
| Soft-deleted multipart object with size &gt; 0 | `-size` | 0 |

The trigger posts `new - old` on update, the new contribution on insert, and the negation of the old contribution on a SQL `DELETE` of a row that was still live. A row that was already soft-deleted was released on the update that set `deleted`. The delete trigger skips it.

The soft-deleted multipart contribution is negative so that the update from a live multipart object (0 bytes, 1 slot) to the deleted row (`-size`, 0 slots) releases `size` and the one slot. Part deletes after that do not release those bytes again.

`objectmultipart_quota_contribution` posts the part size when the part has `create_time`, a positive size, and is not deleted. Slots stay 0. The update runs only when the parent object is still tagged and is either an in-progress upload or a live multipart object. After the parent is soft-deleted, part updates post nothing for completed multipart objects.

| Operation | Bytes | Slots |
|---|---|---|
| Simple PUT, new key, any versioning | `+size` at completion | `+1` at completion |
| Simple PUT, versioning `ENABLED`, key already exists | `+size` | `+1`. Previous versions stay charged. |
| Simple PUT, `DISABLED` or `SUSPENDED`, null version exists | `newSize - oldSize` | 0. The null version is soft-deleted in the same transaction as the completion. |
| Part complete | `+partSize` | 0 |
| Multipart object complete | `-unused` part bytes. Kept part bytes stay. | `+1` |
| Delete of a completed object or a specific version | `-size` | `-1` |
| Delete marker that does not remove an object | 0 | `+1` |
| Delete marker that replaces a removed null version | `-size` of the removed object | 0 net |
| Abort of a tagged in-progress upload | `-sum of completed parts` | 0 |
| Abort before any part completes | 0 | 0 |
| Lifecycle removal of an incomplete multipart | 0 in that statement | 0. Part bytes release when reclaim tombstones the part rows. |
| Lifecycle expiration of a completed object or an expired delete marker | same as deleting that row | same |

Zero-byte objects take a slot. A delete marker takes a slot and zero bytes.

## 7. How the quota configuration changes

`update_bucket` resolves the new quota from the request and the quota already stored.

| Request | Result |
|---|---|
| `quota: null`, or a quota whose size and quantity are both absent and whose mode is not strict | The quota is removed. |
| `{ mode: 'async' }` and no size or quantity | Stored size and quantity are kept. only for mode update. The bucket is async. |
| `{ mode: 'strict' }` and no size or quantity | Stored size and quantity are cleared. The bucket is suspended strict. |
| Size and/or quantity, mode omitted | The previous mode is kept. Omitted here means the field was not in the request. An explicit `async` is the row above when it arrives alone, and an explicit `async` together with limits stores those limits without a mode. |
| Size and/or quantity with `mode: 'strict'` | Enabled strict, with the requested limits. |

Entering strict from a non-strict quota, including the first transition to suspended, installs the triggers and requires an empty non-namespace bucket. `INVALID_BUCKET_STATE` means the bucket has objects. `INVALID_SCHEMA_PARAMS` means the bucket is a namespace bucket, or a limit is not positive.

A repeated enable, a change of the numbers, and a move between enabled and suspended do not reset the rows. The activity event says `(strict)` or `(strict suspended)`.

## 8. How the object path changes

### 8.1 Where admission runs

| RPC | What strict mode adds |
|---|---|
| `create_object_upload` | Async `check_quota`, then admit the declared size and one slot, with the null-version retry in [§8.2](#82-simple-put). Stamp `triggers: ['quota']` whenever the bucket is strict, including while suspended. The inserted in-progress row posts nothing. |
| `complete_object_upload`, simple | Admit the final size and one slot, with the same null-version retry. |
| `complete_object_upload`, multipart | Admit one slot and zero bytes. Part bytes are already in the count. |
| `create_multipart` | If the parent upload is tagged, admit the part `Content-Length` and zero slots, and tag the part. The tag follows the parent, so a part is still tagged after the bucket leaves strict mode. Admission itself runs only while enforcement is enabled. |
| `complete_multipart` | If the bucket is still strict, admit the part size again. The size learned at completion is used when create did not have one. The trigger posts the bytes when `create_time` is set on a tagged part. |
| `delete_object` and the other delete RPCs | No admission. A tagged row's trigger releases or, for a new marker, adds the slot. |

Copy and replication use the same upload RPCs, so they admit against the destination bucket's live count.

Suspended strict stamps the tag and skips admission. The triggers still run.

### 8.2 Simple PUT

`create_object_upload` admits before it inserts the upload row.

- Versioning `ENABLED`: admit the object size and one slot. A null version already stored for the key is irrelevant, because this put does not replace it.
- Otherwise the first check is the same full size and one slot. If that check returns `QUOTA_EXCEEDED`, look up the null version. When it exists, admit `newSize - oldSize` bytes and zero slots. A negative byte delta is allowed without a second check. When it does not exist, the second check is the same full delta and the rejection stands.

`complete_object_upload` admits again with the size stored on the completed object, then runs the existing completion, including its retries on a duplicate key. Under `DISABLED`, completion soft-deletes the null version by key and completes the new row in one transaction. The object trigger sees both row changes. Under `ENABLED`, the previous latest is unmarked and no old row is deleted, so the previous version stays charged.

### 8.3 Multipart

`CreateMultipartUpload` is `create_object_upload` with the upload left in progress. It runs the same admit as a simple PUT and the insert posts nothing.

`UploadPart` is `create_multipart` followed by `complete_multipart`. A part whose size is not known at create admits zero bytes. The reservation waits until `complete_multipart` sets the size and `create_time`.

Completion of the multipart object:

1. Admit one slot. The part bytes are already counted.
2. Soft-delete completed parts the client left out. The multipart trigger releases those bytes while the parent is still a live multipart object. Parts that were never completed were never counted.
3. Clear `upload_started`. The object trigger's update delta is one slot and zero bytes.

Deleting the completed object later releases `data.size` and the slot from the object row. The reclaimer must not release the part bytes a second time. It tombstones a quota-tagged part only while the parent still has `upload_started`.

It needs room for the old and the new copy. On a byte-full bucket, a same-size simple overwrite passes, but a multipart one gets 403. Re-uploaded part of an object is charged again until completion or abort, and can hit the limit.

### 8.4 Abort, lifecycle, and reclaim

Abort of a tagged upload soft-deletes the object and its live multipart rows in one transaction, while the parent still has `upload_started`. An abort before any part completes releases nothing. The tag is what selects this path, so an abort after the bucket has been switched to async still releases parts that were uploaded under strict.


Lifecycle expiration of a Unversioned and noncurrent-version expiration soft-deletes the row. The object trigger releases it in that transaction. The same is true of single delete, multi-object delete, and the unordered delete the bucket reclaimer uses to empty a bucket. Current-version expiration on a versioned bucket adds a delete marker, so it can use one more slot. An expired delete marker is removed with SQL DELETE.


## 9. Operator and CLI

The operator does not account usage. It writes `quota.mode` on the custom resources and sends `bucket_api.update_bucket`.

`BucketClass.spec.quota.mode` is `strict` or `async`. An ObjectBucketClaim stores the same values in `spec.additionalConfig.mode`, next to `maxSize` and `maxObjects`. On provision, an OBC mode that is set overrides the BucketClass mode. An empty OBC mode leaves the class mode in place, so a claim that does not set mode does not clear a class that is already strict. The size limit and the object limit are still the minimum of the claim and the class, as in [quota.md](quota.md).

| Command | What it writes |
|---|---|
| `nb bucketclass create … --max-size 1Gi --max-objects 1000 --strict-quota` | `spec.quota.mode: strict`. A limit is required. `--strict-quota=false` is rejected. |
| `nb bucketclass create … --max-size 1Gi` | `spec.quota.mode: async`. A limit with no strict flag is stored as async. No limit leaves mode unset. |
| `nb obc create … --max-objects 10 --strict-quota` | `additionalConfig.mode: "strict"`. A limit is required unless the BucketClass already has strict mode and a class limit. `--strict-quota=false` is rejected. |
| `nb obc create … --max-objects 10` | `additionalConfig.mode: "async"`, unless the BucketClass already has strict mode and a class limit. In that case the claim omits mode and provisioning keeps the class mode. |
| `nb bucket create <name> --max-size 1Gi --strict-quota` | `update_bucket` with `mode: "strict"` and the limit. A limit is required. `--strict-quota=false` is rejected. |
| `nb bucket create <name> --max-size 1Gi` | `update_bucket` with `mode: "async"` and the limit. Core stores the limit and omits mode. |
| `nb bucket update <name> --strict-quota` | `{ quota: { mode: "strict" } }` and nothing else. Core suspends strict quota and clears the stored limits. The count is kept. The bucket must already be strict, or empty. |
| `nb bucket update <name> --max-objects 4 --strict-quota` | Strict mode, the requested limit, and any existing limit the flag did not mention. |
| `nb bucket update <name> --strict-quota=false` | `mode: "async"` together with the bucket's current limits. Accepted only when the bucket is already strict. Core keeps those limits and drops the mode. Omitting the flag leaves the current mode unchanged. |

Clearing both limits removes the quota and does not put a preserved strict mode back.

Provisioning still rejects strict mode when the merged quota has no positive limit. 

Core answers `BAD_REQUEST` for a namespace bucket and `INVALID_BUCKET_STATE` for a non-empty bucket. The operator surfaces that failure from `update_bucket`.

## 10. Errors

| Code | HTTP | When |
|---|---|---|
| `QUOTA_EXCEEDED` | `403 QuotaExceeded` | The cached sum plus the delta would pass a strict limit. The message names the bucket. |
| `OBJECT_QUOTA_EXCEEDED` | `409 ObjectQuotaExceeded` | `check_quota` saw `storage_stats` at or past 100%. This still runs at upload creation for a strict bucket. |
| `INVALID_BUCKET_STATE` | bucket API | Strict mode requested on a bucket that already has objects, and the bucket was not already strict. |
| `BAD_REQUEST` | bucket API | Strict mode requested on a namespace bucket, or a limit is not positive. |

| `INVALID_SCHEMA_PARAMS` | bucket API | a limit is not positive. |

Deletes, aborts, and releases do not return `QUOTA_EXCEEDED`. A delete marker on a full bucket succeeds and consumes a slot.

## 11. What does not change

- Async buckets. No quota tag, no trigger updates, same `409` from `check_quota`, same aggregator lag.
- Alert thresholds and the quota percentages on bucket reads. They keep using `storage_stats`.
- The minimum of BucketClass and ObjectBucketClaim limits.
- Namespace and NSFS writes.
- Object metadata, apart from the optional `triggers` array, and the delete-marker inserts accepting the bucket's current tag.
