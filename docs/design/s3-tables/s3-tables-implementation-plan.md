# S3 Tables - implementation plan

Breaks [s3-tables-design.md](s3-tables-design.md) into stories that can each land
as one PR. Section references (§) and test numbers link into the design doc.

## Ground rules

- **Everything lands behind `config.S3_TABLES_ENABLED` (default off)** ([§3.7]). A
  story may merge before its consumers exist; nothing is reachable until the flag is on.
  Users turn it on with the NooBaa CR annotation
  `noobaa.io/enable_s3_tables_dev_preview: "true"` (story 3). **The one exception is
  the backing-bucket guards (story 5)**, which are always on: disabling the feature
  must never leave table data open to deletion ([§10]).
- **Each story ships its own tests.** The [§12] test numbers listed per story are part
  of its definition of done, not a later hardening pass. A story's acceptance criteria
  name only what its own dependencies make executable; a check that needs pieces from
  two tracks - such as cross-protocol visibility - belongs to the story where they join.
- **Facades stay thin.** Storage or authorization calls inside a facade are a review
  defect ([§3.1], [§14]).

## Spikes (no PR)

Short, time-boxed investigations whose findings unblock a story. Details in
[Spike details](#spike-details).

- **[Spike A: SigV4 encoding capture](#spike-a-sigv4-encoding-capture)** - record the
  canonical request PyIceberg, Spark and the `aws s3tables` CLI actually sign for an
  ARN in the path ([§3.6], [§15]). Blocks story 2.
- **[Spike B: AWS catalog client library ARN check](#spike-b-aws-catalog-client-library-arn-check)** -
  point it at a stub endpoint, issue one `CreateNamespace`, confirm which ARN shapes
  the SDK lets through ([§3.5], [§14]). Blocks stories 15 and 17, and settles story 16's
  version-token requirement.

## Overview

| # | Story | Depends on |
|---|---|---|
| 1 | [Service skeleton behind the feature flag](#1-service-skeleton-behind-the-feature-flag) | - |
| 2 | [SigV4 canonical path for `s3tables`](#2-sigv4-canonical-path-for-s3tables) | 1, Spike A |
| 3 | [Operator wiring (noobaa-operator)](#3-operator-wiring-noobaa-operator) | 1 |
| 4 | [Backing-bucket provisioning and the cross-store lifecycle](#4-backing-bucket-provisioning-and-the-cross-store-lifecycle) | 5, 6b |
| 5 | [Backing-bucket guards](#5-backing-bucket-guards) | - |
| 6a | [`table_store`, `table_api` and `table_server`](#6a-table_store-table_api-and-table_server) | - |
| 6b | [Catalog transactions, state transitions and the swap](#6b-catalog-transactions-state-transitions-and-the-swap) | 6a |
| 7 | [Metadata engine core (v2)](#7-metadata-engine-core-v2) | - |
| 8 | [Format v3 row lineage](#8-format-v3-row-lineage) | 7 |
| 9 | [Metadata engine worker](#9-metadata-engine-worker) | 7 |
| 10 | [`s3_table_sdk`: skeleton, authorization, table buckets, namespaces](#10-s3_table_sdk-skeleton-authorization-table-buckets-namespaces) | 4, 5, 6b |
| 11 | [`s3_table_sdk`: table CRUD](#11-s3_table_sdk-table-crud) | 7, 10 |
| 12a | [Commit path: the commit protocol](#12a-the-commit-protocol) | 8, 9 |
| 12b | [Commit path: `commit_table`](#12b-commit_table-in-s3_table_sdk) | 6b, 11, 12a |
| 13 | [IRC facade: config, namespaces, tables](#13-irc-facade-config-namespaces-tables) | 2, 11 |
| 14 | [IRC facade: `updateTable`](#14-irc-facade-updatetable) | 12b, 13 |
| 15 | [S3Tables facade: router, errors, table buckets](#15-s3tables-facade-router-errors-table-buckets) | 2, 10, Spike B |
| 16 | [S3Tables facade: namespaces and tables](#16-s3tables-facade-namespaces-and-tables) | 11, 15 |
| 17 | [`UpdateTableMetadataLocation`](#17-updatetablemetadatalocation) | 12b, 14, 16, Spike B |
| 18 | [Differential conformance CI](#18-differential-conformance-ci) | 14 |
| 19 | [Client matrix CI](#19-client-matrix-ci) | 14, 17 |
| 20 | [User documentation](#20-user-documentation) | 19 |

The design sections each story implements are listed in its [detailed
breakdown](#story-details), which is the authoritative list.

Story names link to the [detailed breakdown](#story-details) at the end.

### Parallel tracks

Stories 1, 5, 6a and 7 depend on nothing, so all three tracks start at once - track B
in two places:

| Track | Stories | Starting point | Produces |
|---|---|---|---|
| **A. Endpoint** | 1, 2, 3 | 1; then 2 and 3 in parallel (2 also needs Spike A) | A reachable, authenticated TABLES listener |
| **B. Persistence and SDK** | 4, 5, 6a, 6b, 10, 11 | 5 and 6a in parallel; 6b after 6a; 4 after 5 and 6b; 10 after 4; 11 after 10 | Catalog records and the shared logic layer |
| **C. Metadata engine** | 7, 8, 9 | 7; then 8 and 9 in parallel | The pure transform and its worker |

**Tracks A and C share nothing** - no story in one is a dependency of a story in the
other - so they can run start to finish in parallel. The tracks join in two places:

- **Story 11** needs track C's engine (7) to build a new table's initial metadata.
- **Story 12**, the commit path, needs tracks B (6b, 11) and C (8, 9) - v3 row lineage
  included, because the default format-version cap is 3. It is split so the join is
  small: **12a**, the commit protocol against injected collaborators, needs track C
  only; **12b** wires it to track B's store and SDK.

Everything after that - the facades (13-17) and hardening (18-20) - builds on the
joined result. Track A only becomes a hard dependency at the facades (13, 15). The
guards (5) come before backing-bucket provisioning (4), so no merged build can
provision a backing bucket that the guards do not protect.

```mermaid
flowchart LR
    SA(["Spike A"]) --> S2
    SB(["Spike B"]) --> S15

    subgraph A["Track A - endpoint"]
        S1["1 Service skeleton"] --> S2["2 SigV4"]
        S1 --> S3["3 Operator"]
    end

    subgraph B["Track B - persistence and SDK"]
        S6a["6a table_store, table_api"] --> S6b["6b Transactions and the swap"]
        S5["5 Guards"] --> S4["4 Backing buckets"]
        S6b --> S4
        S4 --> S10["10 SDK: buckets, namespaces"]
        S5 --> S10
        S6b --> S10
        S10 --> S11["11 SDK: tables"]
    end

    subgraph C["Track C - metadata engine"]
        S7["7 Engine core"] --> S8["8 Format v3"]
        S7 --> S9["9 Worker"]
    end

    S7 --> S11
    S8 --> S12a["12a Commit protocol"]
    S9 --> S12a
    S6b --> S12b["12b commit_table"]
    S11 --> S12b
    S12a --> S12b

    S2 --> S13["13 IRC: CRUD"]
    S11 --> S13
    S12b --> S14["14 IRC: updateTable"]
    S13 --> S14
    S2 --> S15["15 S3Tables: buckets"]
    S10 --> S15
    S11 --> S16["16 S3Tables: tables"]
    S15 --> S16
    SB --> S17
    S12b --> S17["17 UpdateTableMetadataLocation"]
    S14 --> S17
    S16 --> S17

    S14 --> S18["18 Conformance CI"]
    S14 --> S19["19 Client matrix CI"]
    S17 --> S19
    S19 --> S20["20 Docs"]

    S3 -.-> R{{"Release gate"}}
    S18 -.-> R
    S20 -.-> R
```

### Release gate

The graph orders work; it does not say when the preview may ship. Stories 3
(operator) and 18 (conformance CI) have no downstream story, and nothing in the graph
forces them before the facades work. **The preview is releasable only when all twenty
stories are merged** - in particular 3, 5, 8 and 18 - and [test 7] and [test 1] pass
in CI. Default-off does not protect an installation once someone enables it.

**The gate spans two repositories.** Story 3 lands in noobaa-operator, and an operator
that sets `CONFIG_JS_S3_TABLES_ENABLED` must not ship against a core build that lacks
the flag and the stories behind it. The operator change releases with, or after, the
core release that contains every story above - never before.

## Stories

### Foundation

**1. Service skeleton behind the feature flag**
- Scope: `TABLES` service type; config keys `ENDPOINT_SSL_TABLES_PORT`,
  `TABLES_SERVICE_CERT_PATH` and `S3_TABLES_ENABLED` ([§3.7]) - the format-version cap
  belongs to story 7, so track C never waits on track A; `certs.TABLES`; TLS-configurable list; listener started only when
  enabled; path router splitting IRC (`/iceberg/v1`, `/v1`) from S3Tables, both
  answering with a protocol-shaped not-implemented error.
- Done when: flag off opens no port; flag on reaches both facades. The listener
  authenticates nothing until story 2, so the flag is not enabled on a real cluster
  before then.

**2. SigV4 canonical path for `s3tables`**
- Scope: service-specific canonical-path branch in `signature_utils` (no `%2F`
  collapse, non-S3 segment encoding) pinned to the spike's findings ([§3.6]);
  authenticate requests on the TABLES listener.
- Done when: [test 6] passes with a real client; S3 and vectors signing unchanged.

**3. Operator wiring** *(noobaa-operator)*
- Scope: NooBaa CR annotation `noobaa.io/enable_s3_tables_dev_preview: "true"` as the
  single toggle ([§3.7]); from it, `tables` Service and Route,
  `noobaa-tables-serving-cert`, endpoint deployment port/volume/mount, and
  `CONFIG_JS_S3_TABLES_ENABLED=true` on both core and endpoints ([§11]). No CRD change.
- Done when: default install has no table endpoint; adding the annotation exposes one;
  removing it disables the feature without deleting data.

### Persistence

**4. Backing-bucket provisioning and the cross-store lifecycle**
- Scope: the backing-bucket marker on the bucket record, the `bucket_api`
  provisioning operations in `bucket_server`, and the `bucketspace_nb` methods that
  combine them with story 6a's `table_api` calls ([§6.3]). Name validation - both reserved suffixes, 50-char cap, derived-name
  collision ([§3.2]). Record-first lifecycle over the record and transitions story 6b
  provides: `provisioning → ready` on success, `provisioning → aborting` before any
  cleanup, `ready → deleting → removed`, each a conditional update only one actor can
  win ([§6.1.3], [§6.4] rule 2). A creation never adopts an existing record - a stuck
  `provisioning` record is cleared by `DeleteTableBucket`, which acts in any state
  ([§6.1.5]), with a recovery hint in the already-exists message. A creation that loses
  `provisioning → ready` deletes the bucket it created; the next create for a name clears
  a marked bucket whose record is gone ([§6.1.3]). A read-only view of non-`ready`
  records for the system owner. Both create and delete remove the bucket before the
  record. No deletion token and no lease.
- Done when: [test 12] passes in full - failure injection at every step, both orderings
  of a delete racing a live creation, the late-provisioning pause, and the guard
  assertions story 5 makes executable - asserting on both stores and on the losing
  creation's response.

**5. Backing-bucket guards**
- Scope: one "is backing bucket" check keyed on the **marker carried by the bucket's
  own `system_store` record** ([§6.4] rule 2), wired into
  every refused operation in the [§3.2] table ([§10]); refuse `CreateBucket` with a
  `--table-s3-nb` suffix; internal bypass for table-bucket deletion. **Not gated on
  the feature flag, and never a catalog lookup** - the guards answer with the catalog
  collections absent ([§3.7]).
- Done when: [test 8] passes on the S3 path and the management RPC path, including
  with the feature disabled.

**6a. `table_store`, `table_api` and `table_server`**
- Scope: all three catalog collections - `table_buckets`, `table_namespaces` and
  `table_pointers` - with their unique partial indexes ([§5]), the pointer keyed
  `{table_bucket, namespace_name, name}` and carrying the current metadata's ETag
  ([§3.3]); the `table_api` schema for all three record types, so story 4 adds no API of
  its own; `table_server` registered through the helper shared by
  `md_server.register_rpc()` and `web_server`, only when the feature flag is on
  ([§3.4], [§3.7]); `table_api: 'md'` route; `bucketspace_nb` methods ([§6.3]); plain
  CRUD over the three collections.
- Done when: the store half of [test 16] and [test 17] pass.

**6b. Catalog transactions, state transitions and the swap**
- Scope: `update_table_metadata_location` with the swapped / not-swapped / not-found
  contract - `rowCount` read directly, zero rows resolved by a fresh read by id - and a
  distinct unknown-outcome error ([§6.3]); uninitialized pointers ([§6.1.3]); rename and
  delete conditional on the resolved namespace name and table name ([§6.1.2]); the
  table-bucket state transitions and the `ready`-only read rule ([§6.1.3], [§6.1.5]);
  transactions with a row lock on the parent for every operation that attaches a child,
  at both levels ([§6.1.2]).
- Done when: swap and locking unit tests pass; duplicate-key on create/rename maps to
  already-exists; pointer-read and swap plans checked on a populated table
  (`CREATE STATISTICS` if needed, [§14]).

### Metadata engine

**7. Metadata engine core (v2)**
- Scope: `s3_tables_table_metadata.js` and `s3_tables_commit_engine.js` ([§8.1]) - document model,
  initial metadata, requirements, updates, allow-lists; the semantic error set of the
  [§7.3] table, which story 10 consumes rather than defines - the engine already has to
  throw `InvalidRequest`, `UnsupportedOperation`, `RequirementFailed` and
  `MetadataIntegrity`, so the set is introduced complete here;
  `S3_TABLES_MAX_FORMAT_VERSION`,
  introduced here at **2** and raised to 3 by story 8 ([§8.2]); lossless JSON for every
  out-of-range integer, with computed fields required to be safe integers; metadata-log
  trimming (`write.metadata.previous-versions-max`); format-version cap on version
  rises ([§8.2]); `write.data.path` / `write.metadata.path` checks on `set-properties`
  and `set-location` refused unless unchanged ([§6.4] rule 3); the 50 MB size limits -
  never write what cannot be read, and no growth over the cap ([§8.1]).
- Done when: pure unit tests cover the [§8.1] v2 constants and [test 10].

**8. Format v3 row lineage**
- Scope: `next-row-id` maintenance, `first-row-id` validation, monotonicity
  assertion, safe-integer checks on the row-id fields, upgrade initialization, and
  raising the `S3_TABLES_MAX_FORMAT_VERSION` default from 2 to its released value of 3
  ([§8.2]).
- Done when: [test 15] and the v3 part of [test 10] pass.

**9. Metadata engine worker**
- Scope: `s3_tables_commit_worker.js` and `s3_tables_commit_worker_host.js` ([§8.3]) - lazy per-fork worker with a
  fixed heap limit, transferred buffers, one request dispatched at a time, worker death
  rejects the dispatched request as retryable, per-fork byte budget with a bounded wait,
  all sized from the fork's share of the pod's memory (`S3_TABLES_MEM_FRACTION`).
- Done when: death and backlog-rejection tests and the worker half of [test 19] pass;
  the main thread
  never parses.

### SDK

**10. `s3_table_sdk`: skeleton, authorization, table buckets, namespaces**
- Scope: per-request SDK, consuming story 7's semantic error module ([§6], [§6.4]
  rule 4); [§9]
  action map through `authorize_request_iam_policy_impl(..., 's3tables')` plus the
  table-bucket ownership check; `get_catalog_config`; table-bucket CRUD (delete marked
  `deleting` inside the transaction that counts namespaces, and refused while any
  remain);
  encryption operations (`AES256`, reject `aws:kms` and SSE-C, [§10]); namespace CRUD
  with name validation ([§1.3]) - each parent-touching operation in one transaction
  under a lock on its parent row ([§6.1.2]).
- Done when: unit tests plus [test 14] (authorization matrix) and the `DeleteTableBucket`
  versus `CreateNamespace` part of [test 21] pass.

**11. `s3_table_sdk`: table CRUD**
- Scope: `create_table` (location from backing bucket + table id per [§3.3], initial
  metadata, first `metadata.json` and its ETag, pointer insert, reject `stage-create`
  and a foreign `location`; without a schema, an uninitialized pointer, [§6.1.3]),
  `load_table` (metadata read with `If-Match` on the stored ETag, [§3.3]),
  `get_table_info` (same location string as the metadata, [§6.2]), `list_tables`,
  `delete_table` (pointer only), `rename_table` ([§6.1.5]); create and cross-namespace
  rename in one transaction under a lock on the target namespace ([§6.1.2]).
- Done when: [test 13], the SDK part of [test 20], and the `DeleteNamespace` versus
  `CreateTable` / `RenameTable` part of [test 21] pass; rename moves no bytes; a load
  of an overwritten `metadata.json` fails.

**12a. Commit path: the commit protocol**
- Scope: the declarative commit against injected collaborators - pointer read → stat
  and admit → re-read the pointer → read the body → fetch bytes with `If-Match` →
  worker transform → write `metadata.json` → swap storing the new location and ETag
  ([§7.1]); per-table `KeysSemaphore`; [§7.2] error classification; the bounded body
  reader; the three commit counters, reported through the endpoint's Prometheus
  report ([§7.2], [§7.4]).
- Done when: [test 4], [test 5] (SDK level), [test 18] and [test 2] (forks simulated
  in one process) pass against an in-memory store with a real compare-and-swap.

**12b. Commit path: `commit_table` in `s3_table_sdk`**
- Scope: `commit_table` building the commit context (story 11), authorizing (story
  10), adapting `BucketSpaceNB` and `object_sdk` - as the table bucket's owner - to
  12a's interfaces ([§7.1]).
- Done when: [test 2] (cross-fork), [test 18] against a real overwrite, the integrated
  half of [test 19] and the commit half of [test 16] pass.

### Facades

**13. IRC facade: config, namespaces, tables**
- Scope: `{prefix}` parsing - permissive in, canonical out ([§3.5]); `getConfig`, all
  namespace and table operations except `updateTable`; request validation against the
  pinned Iceberg REST spec, for every IRC body including `updateTable`'s ([§3.8]);
  `IcebergErrorResponse` rendering ([§7.3]); AWS dialect behaviours - multi-level
  namespace 400, views 501, drop without purge 400 ([§9]).
- Done when: PyIceberg creates, loads, lists, renames and drops over the wire.

**14. IRC facade: `updateTable`**
- Scope: `updateTable` → `commit_table`; response built from worker bytes without
  re-parsing ([§7.1] step 9); [§7.3] error rendering.
- Done when: full PyIceberg lifecycle passes (append, schema change, tag, drop);
  [test 5] rows for the IRC facade.

**15. S3Tables facade: router, errors, table buckets**
- Scope: AWS-shaped routing, JSON, pagination and exceptions ([§7.3]);
  `Create/Get/List/DeleteTableBucket`; `Get/Put/DeleteTableBucketEncryption`;
  AWS-shaped `NotImplemented` for every deferred operation family ([§2], [§10]).
- Done when: `aws s3tables` CLI drives the table-bucket lifecycle.

**16. S3Tables facade: namespaces and tables**
- Scope: namespace operations; `Create/Get/List/Delete/RenameTable` - including
  `CreateTable` without metadata - `GetTableMetadataLocation`, `GetTableEncryption`
  ([§6.1.5]).
- Done when: `aws s3tables` CLI drives namespace and table lifecycle; [test 5] rows
  for the S3Tables non-commit operations.

**17. `UpdateTableMetadataLocation`**
- Scope: `set_table_metadata_location` with the full [§6.1.4] location and document
  validation - including `location`, descent from the current metadata and the ETag
  captured by the validation fetch - and the first commit of an uninitialized table,
  joining the same swap; facade operation.
- Done when: [test 20] passes first, then [test 3], [test 11] and the S3Tables commit
  rows of [test 5]; AWS's Spark catalog library creates a table, appends to it and
  reads it back.

### Hardening

**18. Differential conformance CI**
- Scope: [test 1] against the Apache Iceberg REST reference catalog, with the
  known-difference allow-list asserted in CI.

**19. Client matrix CI**
- Scope: [test 7] as a workflow - PyIceberg, Spark and DuckDB over IRC, and the
  `aws s3tables` CLI plus AWS's Spark catalog library over S3Tables; [test 9]
  (backing-bucket data path through the AWS SDK); cross-protocol checks - a table
  created and committed over one protocol is visible and usable over the other, with
  one location reported by both.

**20. User documentation**
- Scope: enabling and disabling the preview through the CR annotation ([§2.1],
  [§3.7]); client configurations with a well-formed ARN placeholder ([§3.5]);
  scheduled `expire_snapshots` as an operational requirement ([§8.1], [§10]); never a
  second writer catalog, and never modifying `metadata.json` over S3 ([§3.3]); no
  compressed metadata ([§6.1.4]); scoped release-note wording ([§10]); NSFS not
  supported ([§2]).

## Spike details

Spikes produce findings, not merged code. Record the results in the design doc
([§3.6], [§3.5] or [§15] as appropriate) and attach captured requests to the story
they unblock, where they become test fixtures.

### Spike A: SigV4 encoding capture

*Blocks: story 2 · Design: [§3.6], [§15] · Time-box: 1-2 days ·
**Done 2026-09-25 - results in [Spike A findings](spike-a-sigv4-findings.md)***

**Result:** all four clients measured sign the same canonical URI - remove dot and empty
path segments, then URI-encode the already-encoded wire path a second time, so `%2F` survives
as `%252F`. No disagreement, so no tolerance mechanism. The spike also found two defects
beyond the path: the canonical query string must be the wire bytes verbatim, and Iceberg
Java's `x-amz-content-sha256` is base64 while the signature covers the hex digest. 31
fixtures are committed unwired under `signature_test_suite/s3tables/`,
`src/tools/sigv4_capture_server.js` is the stub, reusable for Spike B, and the validated
prototype of story 2's change is
[`spike-a-story2-prototype.diff`](spike-a-story2-prototype.diff).

Goal: pin the exact canonical URI real clients sign when a percent-encoded table-bucket
ARN appears in the path, so story 2 targets the right encoding instead of guessing.

Work:
- Stand up a capture endpoint that logs full signed requests, using the design's path
  layout (`/iceberg/v1/<ARN>/...` and the S3Tables ARN paths).
- Send signed requests (SigV4 enabled, signing name `s3tables`) from:
  - PyIceberg's REST catalog;
  - Spark with the Iceberg REST catalog;
  - the `aws s3tables` CLI, for operations that carry an ARN in the path.
- For each client, recompute the canonical request both ways - single-encoded and
  double-encoded path - and record which one its signature matches.
- Note any client-specific quirks: `/iceberg` prefix handling, deprecated versus
  current SigV4 configuration properties, signing region.

Done when:
- Each client above has a recorded encoding and at least one captured signed request
  usable as a fixture for [test 6].
- If clients disagree, the disagreement is written down with a proposed tolerance
  approach for story 2.

### Spike B: AWS catalog client library ARN check

*Blocks: stories 15 and 17 · Design: [§3.5], [§6.1.4], [§14], [§15] · Time-box: half a day ·
**Done 2026-09-28 - results in [Spike B findings](spike-b-aws-catalog-findings.md)***

**Result, and it changed the design.** AWS's catalog client library **never round-trips a
trailing slash** on the table location: run against a stub assigning `warehouseLocation`
both with and without one, the `location` in its `metadata.json` came back stripped both
times. [§3.3] assigned the slashed form, and [§6.1.4] compares literally, so every
`UpdateTableMetadataLocation` would have failed `400`. [§3.3], [§6.1.4] and [§6.2] now
assign and compare the stripped form. The `metadata-log` entry matched the stored
`metadata_location` byte for byte and the first commit's log was empty, so that comparison
needed no change.

Everything else came back clean. Neither the library nor the `aws s3tables` CLI validates
the ARN client-side - a well-formed ARN, an empty region and account, and a bare table
bucket name were all sent unchanged - so [§3.5]'s permissive parser is reachable and the
well-formed placeholder stays the documented shape for a different reason than [§3.5] gave.
`s3tables.endpoint` is honoured unconditionally, and the signing region comes from the
client, never from the ARN. Every capture matched Spike A's canonical rule and not NooBaa's
current one, so story 2's fix covers this client with nothing added: 8 of 9 new fixtures
fail on `master` and the suite runs 262 passing, 0 failing with Spike A's prototype
applied.

Two things the spike found that the design did not ask for: a rejected first commit makes
the library issue `DeleteTable` carrying the version token - confirming story 16's
requirement from the client side, and leaving an orphaned `metadata.json` ([§7.4]) - and
`GetTableMetadataLocation` must echo the stored metadata location byte for byte, because
the library compares it against its own base location client-side and fails the commit on
any difference.

`src/tools/s3tables_stub_server.js` is the stateful stub, and 9 fixtures are committed
unwired under `signature_test_suite/s3tables/awscatalog/`.

Goal: confirm that AWS's S3 Tables catalog client library, and the AWS SDK beneath it,
will actually send requests for the ARN shapes the design accepts, before the S3Tables
facade is built around them.

Work:
- Point the library, running in Spark, at a stub HTTPS endpoint that logs requests.
- Configure the warehouse with each candidate ARN shape:
  - well-formed placeholder (`arn:aws:s3tables:us-east-1:000000000000:bucket/<name>`);
  - empty region and account;
  - bare bucket name.
- Issue one `CreateNamespace` per shape; record whether the SDK validates the ARN
  client-side, whether the endpoint override is honoured, and the host, path and
  signing region it produces.
- Repeat the same shapes with the `aws s3tables` CLI.
- Drive one `CreateTable` without metadata and one first commit through the library;
  record the exact `location` it writes into its `metadata.json` - with or without the
  trailing `/` the server assigned in `warehouseLocation` - and the exact string of the
  `metadata-log` entry on the commit after that ([§15]).

Done when:
- Every ARN shape is classified as sent or rejected client-side, for both the library
  and the CLI.
- The shape to document and echo back in responses is confirmed, or [§3.5] is updated
  with what the SDK requires.
- The `location` and `metadata-log` spellings are recorded, and the literal comparisons
  in [§6.1.4] are confirmed to accept them, or the design is updated before story 17.

## Story details

Required work and acceptance criteria per story. Dependencies and design sections are
repeated so each story can be lifted into a ticket on its own.

### 1. Service skeleton behind the feature flag

*Depends on: - · Design: [§3.7], [§4]*

Work:
- Add a `TABLES` endpoint service type, following the vector service's pattern.
- Add configuration: the feature flag (default off, overridable through the existing
  `CONFIG_JS_*` environment mechanism the operator will use), TLS port 15443 and the
  certificate directory; add `TABLES` to the TLS-configurable services. The
  format-version cap is story 7's, since story 7 is the first code that reads it.
- Start the HTTPS listener only when the flag is on, with the same certificate
  handling and reload as the existing listeners.
- Route by path: `/iceberg/v1/...` and `/v1/...` to the IRC facade, everything else to
  the S3Tables facade.
- Both facades answer every request with a not-implemented error in their own shape
  (Iceberg error body / AWS exception).

Acceptance criteria:
- Flag off: no port is opened and no table-related startup work runs.
- Until story 2 lands, the flag is enabled only in development and CI: the listener
  does not authenticate yet.
- Flag on: TLS connections on 15443 succeed and each path prefix reaches the right
  facade.
- Existing S3 and vector listeners are unaffected.
- Unit tests cover the path routing.

### 2. SigV4 canonical path for `s3tables`

*Depends on: 1, [Spike A](#spike-a-sigv4-encoding-capture) · Design: [§3.6], [§15]*

Work, all three pinned by [Spike A](spike-a-sigv4-findings.md) - keyed on
`service === 's3tables'` and nothing else, since the `aws4_testsuite` fixtures sign a service
literally named `service` and expect the single-encoded form. The spike's validated prototype
of the first two is [`spike-a-story2-prototype.diff`](spike-a-story2-prototype.diff) - a
starting point, not a finished patch: the `SPIKE A PROTOTYPE` markers come out, and the
payload-hash rule belongs wherever the TABLES listener sets `req.content_sha256_sig`, not
only in the test harness.
- Canonical path: do not collapse `%2F` and do not `decodeURI`; return
  `path.posix.normalize(<raw wire path>)` from `pathname()` and let the SDK signer's single
  `uriEscapePath()` produce the double-encoded result.
- Canonical query string: sort the wire pairs and emit them verbatim, decoding nothing.
- Payload hash: use the hex SHA-256 of the body whenever `x-amz-content-sha256` is not a
  lowercase 64-char hex digest and not one of the payload markers `UNSIGNED-PAYLOAD` or
  `STREAMING-AWS4-HMAC-SHA256-PAYLOAD` (Iceberg Java sends base64 while signing hex), and do not
  reject a non-hex header as `InvalidDigest`. Without this every commit from Spark fails.
- Wire the spike's fixtures in with one line:
  `add_tests_from(path.join(SIG_TEST_SUITE, 's3tables'), '.sreq');`
- Authenticate every request on the TABLES listener with SigV4 (signing name
  `s3tables`), resolving the caller the same way the S3 endpoint does. No OAuth, no
  anonymous access.

Acceptance criteria:
- [test 6]: all 31 committed `signature_test_suite/s3tables/` fixtures pass - real captures
  from the `aws s3tables` CLI, PyIceberg, Iceberg Java and the AWS SDK JS v3, plus synthetic
  dot-segment, empty-segment and query-string probes.
- A wrong key or a tampered path is rejected with a signature error.
- Existing S3 and vector signature tests pass unchanged (222 pre-existing fixtures).

### 3. Operator wiring (noobaa-operator)

*Depends on: 1 · Design: [§3.7], [§11]*

Work:
- Define the NooBaa CR annotation `noobaa.io/enable_s3_tables_dev_preview: "true"` as
  the only user-facing toggle, alongside the existing annotation constants. No CRD
  field.
- While the annotation is set:
  - reconcile the `tables` Service (443 → 15443, type following the existing
    load-balancer setting) with the serving-certificate annotation;
  - reconcile the `tables` Route with re-encrypt termination;
  - extend the endpoint deployment with the container port and the optional
    certificate volume and mount;
  - set `CONFIG_JS_S3_TABLES_ENABLED=true` on **both** the core statefulset and the
    endpoint deployment, so the two never disagree.
- When the annotation is removed, remove the Service and Route and clear the variable.
  Nothing else is deleted.
- No status field or load-balancer subnet entry for the service, unlike vectors.

Acceptance criteria:
- A default install has no tables Service or Route, and the flag is off in both pods.
- Adding the annotation rolls core and endpoints, and a client reaches the catalog
  through the Route with the cluster-issued certificate.
- Removing it rolls the pods, removes the Service and Route, and leaves table-bucket
  records, collections and backing buckets intact; re-adding it brings them back.
- A user-set annotation survives an ocs-operator reconcile of the NooBaa CR.

### 4. Backing-bucket provisioning and the cross-store lifecycle

*Depends on: 5, 6b · Design: [§3.2], [§3.4], [§5], [§6.1.3], [§6.1.5], [§6.3], [§6.4]*

Work:
- Build the cross-store lifecycle on the `table_buckets` collection and the state
  transitions story 6b provides. The record carries name, owner, derived backing-bucket
  name, backing-bucket id (once it exists), encryption setting, lifecycle state and
  creation time.
- Orchestrate table-bucket create, read, list (per account, paginated) and delete over
  the `table_api` methods story 6a provides, together with backing-bucket provisioning.
  Story 5 is a dependency, so the guards exist before any backing bucket can be
  provisioned.
- Validate names: AWS table-bucket rules, reject the `--table-s3` suffix, cap at 50
  characters, reject when the derived backing-bucket name already exists.
- Provision the backing bucket `<name>--table-s3-nb` through the ordinary bucket
  creation flow, so it inherits standard tiering and encryption.
- Have core stamp the backing-bucket marker - the owning table bucket's id - in the
  same system-store change that creates the bucket ([§6.4] rule 2).
- Order the lifecycle record-first: create the record as *provisioning*, create the
  bucket, mark *ready*. Delete in reverse: mark *deleting*, delete the bucket, remove
  the record. Compensation for a failed creation runs in the same order - bucket, then
  record.
- Set the *deleting* mark inside the transaction that counts namespaces ([§6.1.2]).
  No deletion token and no lease.
- Gate every completing and destructive step on a state transition that only one actor
  can win: `provisioning → ready` completes a creation, `provisioning → aborting` claims
  the right to clean one up, `ready → deleting` claims a deletion. Each is a conditional
  update requiring one matched row. A cleanup that loses does nothing; a creation that
  loses deletes the bucket it created and reports failure ([§6.1.3]). Compensation flips
  the state before it touches the bucket, never after.
- Never let a creation adopt an existing record: a name held by a record in any state
  fails already-exists, and when that record is not *ready* the message says to delete
  the table bucket and retry ([§6.1.5]).
- After inserting its record, let a creation whose derived backing-bucket name is taken
  by a marked bucket whose record id has no live row delete that bucket through the
  internal path and proceed; an unmarked bucket still fails ([§6.1.5]).
- Make `DeleteTableBucket` the recovery path for a record stuck in *provisioning*: it
  takes the `provisioning → aborting` transition, deletes the marked bucket and removes
  the record, with no namespace count - a record that never reached *ready* has no
  children ([§6.1.5]). If the creation wins `provisioning → ready` first, proceed as an
  ordinary deletion of a *ready* table bucket.
- Add a read-only view of non-*ready* records - name, state, owner, age - for the system
  owner, outside the S3Tables API ([§6.1.5]).
- Make compensation idempotent and retryable, and confirm the backing-bucket identity
  by id before any destructive step.
- Take and return table buckets by id ([§6.4] rule 1).

Acceptance criteria:
- Creating a table bucket yields a ready record and a backing bucket usable over S3.
- With the flag off, `table_store` and `table_api` are not registered and no
  table-bucket operation is reachable; records already written survive and are served
  again when the feature is re-enabled ([§3.7]).
- A crash at any step leaves a *provisioning*, *aborting* or *deleting* record, or a
  marked bucket whose record is provably gone, which the next create for that name
  clears. Recovery from a crashed create is
  `DeleteTableBucket` on the name followed by a fresh create, or the original request's
  own compensation - a second create alone always fails already-exists ([§6.1.5]).
- A second create for a name held by a *provisioning* record fails already-exists and
  leaves that record untouched, and its message carries the recovery hint;
  `DeleteTableBucket` on that name clears it. A delete racing a live creation is tested
  in both orders: the creation fails when the abort transition wins, and succeeds -
  followed by an ordinary deletion - when `provisioning → ready` wins first.
- The system owner's view lists a *provisioning* record while a creation is paused.
- Two overlapping deletions of one table bucket end in the same state.
- Invalid names are rejected with a clear error before anything is provisioned.
- [test 12], in full: a failure injected at each create and delete step leaves a
  recognisable state that the [§6.1.5] recovery clears; an S3 `DeleteBucket` against the
  half-created backing bucket is refused at every step; and the late-provisioning pause -
  a creation paused before calling core while a delete completes - ends with the creation
  deleting its bucket and failing, or, with a crash injected before that, with the next
  create clearing the ownerless bucket.
- Deleting a table bucket removes both the backing bucket and the record.

### 5. Backing-bucket guards

*Depends on: - · Design: [§3.2], [§3.7], [§6.4], [§9.1], [§10]*

Work:
- Add one shared check, "is this bucket backing a table bucket?", answered from the
  marker on the bucket's own system-store record - the id of the table bucket it belongs
  to - stamped when core creates the bucket. The check never reads `table_store`.
- Refuse on backing buckets: bucket deletion (both forms), lifecycle, versioning,
  object lock, replication, encryption, bucket policy and website changes, **and
  rename**. Wire the check by RPC, not by S3 operation name: versioning and rename both
  arrive as `update_bucket`, and `update_buckets` applies them in bulk; lifecycle is
  `set_bucket_lifecycle_configuration_rules`. There is no `set_bucket_versioning`
  handler in `bucket_server`. Rename is a legacy parameter with no in-tree caller on this
  path, still reachable with an admin token, and the guard sits in `update_bucket`
  regardless ([§10]).
- Treat a backing bucket's name as immutable: every absolute path in the tables'
  metadata embeds it.
- Refuse creating any ordinary bucket whose name ends in `--table-s3-nb`.
- Exempt only the internal table-bucket deletion path.
- Leave object operations, multipart, listing, CORS, notification, tagging and public
  access block untouched.
- Add the marker field to the bucket schema; story 4 stamps it during provisioning.
- Keep the guards and the suffix refusal active regardless of the feature flag: the
  marker is part of the bucket record, so the guards answer even on a system where
  `table_store` has never been created.
- Do not implement this as a bucket policy on the backing bucket ([§10]).

Acceptance criteria:
- [test 8]: each refused operation, sent over the S3 endpoint and over the management
  RPC path against a backing bucket - including a rename and a versioning change through
  both `update_bucket` and the bulk `update_buckets` - fails and leaves data and
  configuration unchanged, with the feature enabled and again with it disabled.
- A bucket carrying the marker is protected from the moment it exists. Provisioning
  arrives in story 4, so these tests stamp the marker on a bucket record directly; story
  4's [test 12] then asserts the same through real provisioning.
- The same operations still work on ordinary buckets, including a pre-existing user
  bucket whose name happens to end in the suffix.
- Object I/O on a backing bucket behaves exactly as on any bucket.
- Table-bucket deletion still removes its backing bucket.

### 6a. `table_store`, `table_api` and `table_server`

*Depends on: - · Design: [§3.3], [§3.4], [§3.7], [§5], [§6.3]*

Work:
- Add three dedicated database collections, outside the in-memory system store: table
  buckets (name, owner, derived backing-bucket name, backing-bucket id, state,
  encryption setting, creation time), namespaces (table bucket, name, properties) and
  table pointers (table bucket, namespace name, name, metadata location, metadata ETag,
  version token, table uuid, kind).
- **Consider a `metadata_size` field on the pointer**, written by the same swap that
  writes the location and the ETag - it knows the size of the document it just wrote.
  Story 12's admission needs the current document's size *before* fetching it
  ([§8.3]), and without this it costs a `read_object_md` on every commit. Cheap to add
  while the schema is unwritten; a migration later.
- Add unique partial indexes: table-bucket name per system, namespace name per table
  bucket, table name per namespace name. Key the pointer on
  `{table_bucket, namespace_name, name}`, so a table is found in one indexed lookup
  ([§5]).
- Add an internal API for **table-bucket, namespace and table CRUD**, the pointer swap
  and the table-bucket state transitions, served in-process in the endpoint when it runs
  its own metadata server, and by core otherwise - registered from the single place both
  paths use, and only when the feature flag is on, so the collections are not created on
  a system that has never enabled the feature.
- Expose all of it through the persistence interface. Story 4 builds the cross-store
  lifecycle on these methods and adds no API of its own; story 6b implements the
  transactional and conditional operations behind them.
- Implement plain CRUD over the three collections.

Acceptance criteria:
- [test 16], store half: the table-bucket, namespace and table CRUD suite passes with
  and without a local metadata server. The commit half is story 12.
- [test 17]: many forks starting at once against an empty database converge on one set
  of collections and indexes; a fresh installation with the flag off creates none of
  the three collections; disabling an installation that holds tables deletes nothing -
  the collections and their records survive and are served again when it is re-enabled.

### 6b. Catalog transactions, state transitions and the swap

*Depends on: 6a · Design: [§5], [§6.1.2], [§6.1.3], [§6.1.5], [§6.3], [§14]*

Work:
- Implement the swap as a conditional update on table id and expected version token,
  writing the new metadata location and its ETag and issuing a fresh token on success.
  Return swapped, not swapped, or not found, and keep an unobserved outcome distinct
  from all three.
- Read the update's `rowCount` directly - not through `check_update_one`, which throws
  not-found on any zero-row result. On zero rows, read the record by id: absent or
  deleted means not found, otherwise not swapped. No transaction is needed.
- Support uninitialized pointers - no metadata location, ETag or table uuid - and let
  the swap on such a pointer also store the table uuid ([§6.1.3]).
- Make every operation addressed by namespace and name - rename and delete - conditional
  on the pointer still carrying the resolved `namespace_name` and `name`, requiring one
  matched row, so a pointer moved by a concurrent rename is reported missing rather than
  written to ([§6.1.2]).
- Implement the table-bucket state transitions as conditional updates, each requiring
  one matched row: `provisioning → ready`, `provisioning → aborting`, `ready → deleting`
  ([§6.1.3]).
- Serve table-bucket reads at `ready` only - get, list and IRC prefix resolution -
  while delete operates on a record in any state ([§6.1.5]).
- Resolve `list_tables` on an empty page with an unlocked namespace existence read, so a
  missing namespace is distinguishable from an empty one ([§6.1.2]).
- Run every operation that attaches a child to a parent as a single PostgreSQL
  transaction through `PgTransaction`, with a row lock on that parent: creating or
  moving a pointer locks its target namespace `FOR SHARE` and checks it is live;
  creating a namespace locks its table bucket `FOR SHARE` and checks it is *ready*;
  deleting a namespace locks it `FOR UPDATE`, counts live pointers and deletes only if
  there are none; deleting a table bucket locks it `FOR UPDATE`, counts live namespaces
  and marks it *deleting* only if there are none ([§6.1.2]).
- Have the persistence implementation declare that it supports the swap.
- Check query plans for the pointer read and the swap on a populated collection; add
  extended statistics if the planner falls back to sequential scans.

Acceptance criteria:
- Swap unit tests: matching token swaps and returns a new token; stale token reports
  not swapped, never not found; missing or deleted table reports not found; a database
  error after the update is issued is reported as unknown, never as not swapped; a swap
  on an uninitialized pointer stores the table uuid.
- Store-level locking tests: a pointer insert or move and a namespace delete racing
  across forks never leave a pointer under a deleted namespace, and a process killed
  inside either transaction leaves no partial change.
- Concurrent creates or renames onto the same name produce one winner; the loser gets
  already-exists.
- The pointer read and the swap use index scans with 10,000 tables present.

### 7. Metadata engine core (v2)

*Depends on: - · Design: [§6.4], [§8.1], [§8.2]*

> **Changed after this story was delivered.** The text below is the story as it was
> implemented and merged: the engine parses the whole document and mutates the parsed
> object. Story 9 replaces that with a partial parse - see
> [Partial parse of the metadata document](#partial-parse-of-the-metadata-document).
> What an update or a requirement *means* is unchanged; how the document is read and
> written is not what this text describes any more. [§8.1] has the current design.

Work:
- Introduce the complete semantic error set of the [§7.3] table, protocol-neutral - no
  HTTP status, since each facade renders the same error twice. The engine is the first
  code that must throw these, so it owns the module; story 10 consumes it.
- Operate on the parsed metadata document directly, with no typed model, so fields the
  engine does not know survive a commit.
- Build initial metadata for a new table from schema, partition spec, sort order and
  properties, using the reference implementation's v2 constants.
- Check all eight Iceberg requirement types.
- Apply the update actions clients send - schema, partition spec, sort order,
  snapshot, ref, property, location and format-upgrade changes - including snapshot
  removal, so engine-driven expiry works from day one.
- Reject unknown requirement or update types as bad requests.
- Keep every integer outside JavaScript's safe range as its exact source text, in any
  field, and write it back unchanged; compare stored-only values such as snapshot ids
  as those exact strings.
- Require the fields the engine computes on (sequence numbers) to be safe integers;
  reject anything else as a bad request.
- Append to the metadata log and trim it to `write.metadata.previous-versions-max`
  (default 100).
- Reject `write.data.path` / `write.metadata.path` outside the table's location, on
  creation and on property updates, using the rule of [§6.1.1]:
  `s3://`, the backing bucket, a `<table-id>/` key prefix, and no empty, `.` or `..`
  segment and no `%`, `\`, `?` or `#` - refused, never normalized.
- Accept `set-location` only when it names the current location; reject any other
  value as a bad request ([§6.4] rule 3).
- Add `S3_TABLES_MAX_FORMAT_VERSION` with the interim value **2**, and enforce it on
  every version rise (creation and upgrade) - never on commits to a table already above
  it - together with the two independent metadata size limits:
  `S3_TABLES_MAX_METADATA_PARSE_BYTES` (50 MB), the most the catalog reads or writes,
  and `S3_TABLES_MAX_METADATA_BYTES` (50 MB), a growth cap - a larger document is
  written only if it did not grow. A table over a lowered cap cannot grow, and expiry
  brings it back ([§8.1]). Size-check a new table's first document the same way
  (`serialize_initial_metadata`). The keys are added here, so this story needs nothing from story 1,
  but the engine does not read them: it requires no `config.js`, and the caller passes
  them in the commit context (story 11). Story 8 raises the default to 3, since
  that story is what makes 3 valid: until it lands, a client asking for v3 gets a clean
  bad request instead of a v3 table with no `next-row-id` ([§8.2]).
- Keep the engine free of I/O, requiring nothing beyond node builtins and its own
  modules - not even `config.js`, whose loading has side effects of its own.

Acceptance criteria:
- Unit tests cover every requirement and update type, including the §8.1 v2
  constants: sort order id 1, `last-partition-id` 999, null `assert-ref-snapshot-id`
  meaning "ref must not exist", and `add-snapshot` not moving `main`.
- [test 10], byte-identity half: a snapshot id above 2^53 round-trips byte-identical
  through parse, apply and serialize, asserted on the serialized text rather than on a
  parsed Number; and an `assert-ref-snapshot-id` that only *rounds* to the stored id
  fails. The other half - that the stored id matches the manifest-list filename - needs
  a real client artifact, so it belongs to the client matrix (story 19).
- An out-of-range sequence number is rejected as a bad request.
- A `set-location` to a different location is rejected; to the same location it is a
  no-op.
- An unknown document field is preserved across a commit.
- The metadata log never exceeds the configured maximum.
- With the cap at its interim value of 2, creating a v3 table is rejected as a bad
  request.

### 8. Format v3 row lineage

*Depends on: 7 · Design: [§8.2]*

Work:
- Create v3 tables when requested and allowed by the cap; accept upgrading v2 to v3,
  initialising `next-row-id`.
- Raise the `S3_TABLES_MAX_FORMAT_VERSION` default from story 7's interim 2 to 3. This
  story is what makes 3 valid, so nothing before it can create a v3 table ([§8.2]).
- On each v3 snapshot, require `first-row-id` to equal the table's current
  `next-row-id` (otherwise a commit conflict), then advance `next-row-id` by
  `added-rows`.
- Assert `next-row-id` never decreases.
- Require `first-row-id`, `added-rows` and `next-row-id` to be safe integers before
  any arithmetic, and the computed `first-row-id + added-rows` to be a safe integer
  before it is stored; reject anything else as a bad request.
- Pass new v3 types through unchanged; confirm field-id handling covers them.
- Keep table encryption keys unsupported (bad request).

Acceptance criteria:
- [test 15]: a stale `first-row-id` yields a conflict, and a sequence of v3 commits
  shows monotonic `next-row-id`.
- [test 10] (v3 part): `added-rows` or `first-row-id` above 2^53 - and exactly 2^53 -
  is rejected as a bad request, so is a table whose stored `next-row-id` is itself
  outside the safe range, and so are safe values whose sum exceeds 2^53 - 1, leaving
  `next-row-id`
  unchanged.
- An upgraded table has correct initial row-lineage state, and a table created at v3
  carries `next-row-id` from its first metadata file.
- The shipped default cap is 3, and v3 creation works with no configuration change.
- With the cap set to 2, v3 creation and upgrade are rejected while existing v3 tables
  keep committing.

### 9. Metadata engine worker

*Depends on: 7 · Design: [§7.2], [§8.3], [§14]*

Work:
- Run the transform in one worker thread per endpoint fork, created lazily on the
  first commit.
- Add `S3_TABLES_MEM_FRACTION` here, with the rest of the engine's configuration, and
  size everything from the fork's share of the pod: the container memory limit divided
  by the fork count, of which that fraction goes to the worker heap and in-flight commit
  buffers and the rest stays with ordinary S3 work ([§8.3]).
- Start the worker with a fixed heap limit, derived from the parse caps of [§8.1] and
  not from any document; reserve the index beside it, and give what is left of the
  budget to commit buffers. On a small budget shrink the heap and the caps together
  ([§8.3]).
- Pass bytes in and out, transferring buffers rather than copying; the main thread
  never parses metadata.
- Return the serialized document plus the few header fields the caller needs.
- Correlate concurrent requests to their responses.
- Dispatch one request at a time. On worker error or exit, fail the dispatched request
  as a definitely-not-committed failure - transient, or throttled when it ran out of
  heap on 1 MB or more of document and request - and run the queue on a fresh worker.
- Add admission control: a per-fork byte budget for commit buffers, charged once -
  both inputs and the bound on the output - before either input is read. A
  commit that does not fit waits up to `S3_TABLES_ADMISSION_TIMEOUT_MS` and is then
  rejected as throttled (`429`); one that arrives while a whole budget already waits
  is rejected at once.
- Give every dispatched transform a deadline (`S3_TABLES_TRANSFORM_TIMEOUT_MS`): past
  it, terminate the worker and fail the commit as transient on the worker's exit.

#### Partial parse of the metadata document

*Reworks story 7's document handling · Design: [§8.1], [§8.3]*

Story 7's engine parses the whole document. Building the worker showed that this
cannot be made safe: the heap a parse needs follows the number of JSON values and not
the bytes, and a worker's heap limit does not contain an overrun. So this story
changes how the engine reads and writes the document, and leaves every handler's
meaning as story 7 defined it.

Work:
- Index the document's bytes in one strict pass (`s3_tables_json_index.js`), as strict
  as `JSON.parse`, and check the input as UTF-8: the indexer is the only reader of the
  bytes the writer copies.
- Keep `snapshots`, `snapshot-log`, `metadata-log`, `statistics`,
  `partition-statistics` and `schemas` as lists of byte ranges, each element with the
  scalars the engine reads from it. A raw list answers `find`, `filter`, `map`, `push`
  and iteration as an array does, so the handlers keep their code.
- Parse any other top-level field only when a handler reads it.
- Write the output by copying every unchanged range and serializing only what was
  parsed or added (`s3_tables_raw_document.js`).
- Add and enforce the three parse caps - `S3_TABLES_MAX_PARSED_BYTES` (1 MiB),
  `S3_TABLES_MAX_COMMIT_BYTES` (1 MiB) and `S3_TABLES_MAX_RAW_ELEMENTS` (1,000,000) -
  passed in the commit context like the other limits.
- Check on write every limit a document is read under: the top-level fields other than
  the large arrays - copied or parsed - together against half the parsed cap, an element the commit wrote against the other half, the large arrays
  against the element cap, the top-level field count, and the nesting depth of every
  value the commit serialized. Apply the same checks to a new table's first document.
- Limit what the index keeps per top-level field: at most 1,024 fields, and keys of at
  most 1,024 bytes, refused before a key is decoded.
- Keep the v3 upgrade's key reordering ([§8.2]) working without parsing the fields it
  moves.

Acceptance criteria:
- Story 7's unit tests pass with their assertions unchanged.
- The transform's output is byte-identical to a whole-document parse and serialize on
  the fixture commits, for a compact input.
- The indexer and `JSON.parse` give the same verdict on generated and malformed
  documents.
- A field no update reads is not parsed, and reaches the output byte for byte.
- A document or a request over a cap is refused as a bad request, and no commit
  writes a document that a later commit would refuse to open.

**Four things the story learned by building it; [§8.3] records each with its
measurement.**

- **`resourceLimits` does not reliably contain a heap overrun.** When one native
  `JSON.parse` fills the heap, V8 aborts the whole process instead of the worker. No
  estimate from a document's size prevents that, because heap need follows the number
  of JSON values and not the bytes. So the transform never makes a large parse: the
  caps of [§8.1] bound every one, and the heap is sized from the caps.
- **Admission charges bytes, once, before the request body or the document is read** -
  not a count of transforms. The document's size comes from `read_object_md` and the
  body's from `Content-Length`, so the reservation precedes both allocations; charging
  afterwards reports on the peak instead of bounding it. This puts admission in
  `s3_table_sdk` rather than the facade. The wait is bounded by the semaphore's own timeout, as
  `object_io` uses it, and its depth by the charges waiting: a commit that would take
  them past one budget is refused at once (`429`) instead of queueing.
- **Only the dispatched request fails on a worker death.** One request is in the worker
  at a time, so the queue - never posted - runs on a fresh worker.
- **A five-minute idle timeout** returns a grown worker heap to the pod.

Acceptance criteria:
- Killing the worker mid-transform fails the dispatched request as retryable, leaves
  queued requests to a fresh worker, and the next commit succeeds. So does a transform
  that runs past its deadline, and its reservation ends only after its worker is gone.
- [test 19], worker half: the heap a commit needs stays within the derived heap,
  whatever the size of the document, an expiry over a long retained history included;
  each hostile shape of [§8.3] ends in a commit or a bad request, never a dead worker
  or a dead process; load beyond the byte budget waits for the admission timeout
  and is then rejected; and load beyond one budget of waiters is rejected without
  waiting. The integrated half - concurrent commits at the 50 MB cap, spread across
  every fork while ordinary S3 traffic runs - needs the commit path and belongs to
  story 12.
- A size that is not a number is refused as a programming error, never charged a
  default.
- Main-thread event-loop lag stays in the low tens of milliseconds while a 50 MB
  document is transformed.
- Worker output is identical to running the engine directly.
- Admission releases its reservation however the commit ends - returned, thrown or
  rejected. That the commit was admitted at all is the caller's contract, not something
  the host checks: a token proving it was tried and removed as more ceremony than value,
  since the only callers are the two commit paths and a token is forgeable anyway.

### 10. `s3_table_sdk`: skeleton, authorization, table buckets, namespaces

*Depends on: 4, 5, 6b · Design: [§3.5], [§6], [§6.4], [§9], [§10]*

Work:
- Add the shared logic layer used by both facades, constructed per request with the
  authenticated caller.
- Use the semantic error set story 7 introduced - exactly the [§7.3] table: invalid
  request, unsupported, access denied, not found, already exists, not empty, commit
  conflict, requirement failed, transient failure, metadata integrity, throttled,
  commit state unknown. This story adds no error class of its own; facades render them.
- Authorize every operation once, here: map each to its `s3tables:` action(s) per
  [§9] and evaluate through the existing IAM policy engine, with table resources named
  by table id (`<table-bucket>/table/<table-id>`, [§3.5]).
- Add the table-bucket ownership check the IAM helper does not make: system owner and
  the table bucket's owner allowed; IAM users and assumed-role sessions of the owner's
  account allowed only when their identity policies allow the action; everyone else
  denied ([§9] ownership table). `ListTableBuckets` is scoped by
  account: a root account's own table buckets, an IAM user's root account's when its
  policy allows the action, and all of them for the system owner ([§9]).
- Add the catalog-configuration operation.
- Add table-bucket operations: create (already-exists for any existing record), get and
  list (*ready* records only), delete - the delete marked *deleting* inside the
  transaction that locks the record `FOR UPDATE` and counts its namespaces, so the mark
  is set only when there are none and is never cleared afterwards ([§6.1.2]); on a record
  that never reached *ready*, the delete instead clears it ([§6.1.5]).
- Add encryption operations: report `AES256`, accept `AES256`, reject `aws:kms` and
  SSE-C explicitly; tables inherit their bucket's setting.
- Add namespace operations: create (single level, AWS naming rules; one transaction
  that locks its table bucket `FOR SHARE`, checks it is *ready* and inserts the
  namespace), get, list (paginated), delete (one transaction that locks the namespace
  `FOR UPDATE` and refuses while tables remain) ([§6.1.2]).
- Allow short caching of table-bucket and namespace record lookups. Every mutation
  carries the ids it resolved and the authoritative store rejects a deleted one
  ([§6.4] rule 1). Never cache authorization decisions - the check runs on every
  request - and never cache the pointer.

Acceptance criteria:
- [test 14]: every caller in the [§9] ownership table gets the stated outcome for
  every action - including an unrelated root account denied and an IAM user of the
  owner denied without an allowing policy - also with the caches warmed by a different
  caller, and after a table bucket is deleted and recreated under the same name by
  another account while another endpoint still caches the old record: every operation
  through the stale record fails as not found and none reaches the new table bucket.
  The system owner's `ListTableBuckets` returns every table bucket; a root account's
  returns its own; an IAM user's returns its root account's when its policy allows the
  action.
- [test 21] (`DeleteTableBucket` versus `CreateNamespace`, with crash points): never a
  namespace under a deleted table bucket; a `CreateNamespace` that loses the race fails
  not found; overlapping `DeleteTableBucket` calls end in the same state; a table bucket
  left *deleting* by a crash is completed by a retry.
- Under `LOCAL_MD_SERVER=true`, no catalog persistence call reaches core; the only core
  calls are the backing-bucket create and delete of story 4.
- Naming violations and non-empty deletes return the right semantic error.
- Requesting `aws:kms` fails instead of being silently recorded.

### 11. `s3_table_sdk`: table CRUD

*Depends on: 7, 10 · Design: [§3.3], [§6.1], [§6.2], [§6.4]*

Work:
- Build the engine's commit context for every create and commit: backing bucket, table
  id, assigned location, the previous metadata location, the three limits read
  from `config` (`S3_TABLES_MAX_FORMAT_VERSION`, `S3_TABLES_MAX_METADATA_BYTES`,
  `S3_TABLES_MAX_METADATA_PARSE_BYTES`) on the main thread, and the three parse caps
  (`max_parsed_bytes`, `max_commit_bytes`, `max_raw_elements`) from the commit worker
  host's instance, as it scaled them to the worker heap - not from `config` ([§8.1]).
  The host overwrites the caps on every transform it dispatches, but create table
  serializes on the main thread: a first document written under the unscaled `config`
  caps could be one the worker cannot read on a small pod.
- Create table: validate the name, allocate the table id, derive the location from
  the backing bucket and table id - `s3://<backing-bucket>/<table-id>`, **no trailing
  slash** ([§3.3]), the one spelling every client round-trips
  ([Spike B](spike-b-aws-catalog-findings.md)) - build initial metadata through the engine and
  serialize it with `serialize_initial_metadata`, which applies the size limits,
  write the first `metadata.json`, insert the pointer with that object's ETag. Reject staged
  creation, a requested `location` other than the derived one, and write paths
  outside the location.
- Create table without a schema (an S3Tables `CreateTable` with no metadata): insert
  an uninitialized pointer - token only, nothing written ([§6.1.3]). Over IRC such a
  table does not exist yet: load and exists report not found, list omits it, and a
  create of the same name reports already-exists. Express that as an
  `include_uninitialized` argument on list, get-info and load, which each facade passes -
  never as filtering inside a facade ([§6.1.3]).
- Insert a pointer, and move one in a cross-namespace rename, inside a transaction
  that locks the target namespace `FOR SHARE` and checks it is live; if it is not,
  nothing changes and the operation fails not found ([§6.1.2]). A rename never needs an
  undo: it either commits or never leaves its source. A rename within one namespace, a
  delete and every read take no namespace lock at all.
- Load table: fresh pointer read, then fetch the current `metadata.json` conditional
  on the stored ETag. A mismatch means the file was changed outside the catalog: fail
  the request with a metadata integrity error - `503` on a load; a commit renders it
  as `409` (story 12) - and count it, rather than serving unvalidated bytes.
- Get table info: pointer fields only - warehouse location, metadata location, version
  token, ARN, timestamps.
- List (paginated) - an empty page followed by a namespace existence read, so a missing
  namespace answers not found ([§6.1.2]); delete and rename (pointer only, data kept),
  both conditional on the pointer still carrying the resolved namespace name and table
  name, so a pointer moved by a concurrent rename is reported missing.
- Report the same location string on every path that reports one.

Acceptance criteria:
- [test 13]: a foreign `write.data.path` is rejected on creation and on property
  update, and so is a create naming another `location`.
- [test 20] (SDK part): a table created without a schema reports its warehouse
  location and a token, no metadata location, and is invisible to IRC-style load, exists
  and list.
- [test 21] (`DeleteNamespace` versus `CreateTable` and cross-namespace `RenameTable`,
  two renames racing on one table, and `DeleteTable` racing a cross-namespace rename,
  with the child killed right after its insert or move): never a table under a deleted
  namespace; a failed rename leaves the table in its source namespace under its original
  name; a rename or delete whose pointer moved meanwhile fails not found.
- Listing a namespace that does not exist answers not found; listing an existing empty
  one answers an empty list.
- A new table's `metadata.json` sits at the reported location and is valid Iceberg
  metadata.
- Rename moves no objects and the table ARN stays the same.
- Delete leaves data in place and frees the name.
- Concurrent creates of one name produce a single table.
- Loading a table whose current `metadata.json` was overwritten over S3 fails with the
  metadata integrity error, rendered as `503` ([test 18]).

### 12. Commit path (`commit_table`)

*Design: [§3.3], [§3.4], [§7.1], [§7.2], [§7.4], [§8.3]*

Story 12 joins tracks B and C, and track B was not done when track C was. So it is
split in two: **12a** is the whole commit protocol, written against interfaces and
tested against an in-memory store; **12b** connects it to the real store and SDK. 12a
owns every step order and every error classification, so 12b is wiring.

#### 12a. The commit protocol

*Depends on: 8, 9*

Work:
- **`s3_tables_commit_path.js`: `CommitPath.commit()`**, with the pointer store, the
  `metadata.json` I/O and the worker host passed in. The store contract is 6b's swap:
  `update_table_metadata_location` returns `swapped`, `not_swapped` or `no_such_table`,
  and a throw means the outcome is unknown.
- **Admission before either input is read** ([§8.3]): read the pointer, stat the
  current document (`read_object_md` in 12b) - its size, and its ETag checked against
  the pointer's - add the body's `Content-Length`, or the body limit when there is
  none, and run the rest inside the host's `admit(bytes, fn)`.
- **Read the pointer again once admitted.** If the version token is unchanged, carry
  on. If it moved, stat the new document: carry on against it when it is no larger
  than the one charged, otherwise fail as `CommitConflict`. No second admission and no
  loop - a table that moves faster than a commit can be admitted is contended, and the
  client's retry is the back-off.
- **The bounded body reader** (`s3_tables_commit_body.js`): the size limit while it
  reads, a deadline of its own (`S3_TABLES_BODY_READ_TIMEOUT_MS`, 20 s, capped at the
  admission timeout), and the payload digest when the signature covers it. A stalled
  client fails `InvalidRequest`; a disconnect fails `TransientFailure`; either way
  `admit()` releases. The facade passes `stream_body(req, ...)` in place of the bytes.
- **A unique file name** `<location>/metadata/<5-digit version>-<uuid>.metadata.json`
  ([§3.3]), written unconditioned; the swap decides.
- **Per-table serialization outside admission**: a `KeysSemaphore(1)` per table, taken
  before the pointer read, so a queued commit holds no reservation and, when it runs,
  reads what the previous one left. Its wait is bounded by the admission timeout and
  refused as `Throttled`.
- **[§7.2] classification in one place**: semantic errors pass through; anything else
  before the swap is `TransientFailure`; a throw or an unknown reply from the swap is
  `CommitStateUnknown` - the only source of it.
- **Refuse commits** when the store does not declare `supports_table_pointer_swap`.
- **Three counters** on the endpoint report: `s3_tables_commit_conflicts`,
  `s3_tables_orphaned_metadata_writes`, `s3_tables_metadata_integrity_failures`.

Decisions this story was asked to make ([§8.3]):
- **The admission semaphore stays in `s3_tables_commit_worker_host.js`.** Its budget is
  what is left of one derivation that also sizes the worker heap and index, and the
  commit path needs only `admit(bytes, fn)`. Moving it would split that derivation
  across two modules for no gain at the call site.
- **The `updateTable` shape check moves into the worker.** At the 1 MiB body limit a
  main-thread `JSON.parse` can need about 80 MB of heap in one native call - the stall
  the worker exists to avoid - and the worker parses the body anyway. Story 14 adds the
  validator there; the reader returns bytes only.
- **A pointer that moved while waiting** is handled as above: proceed when the charge
  still covers it, `CommitConflict` otherwise.

Acceptance criteria:
- [test 5] (SDK level): every [§7.2] row produces the expected semantic error, with
  nothing written before a failure that precedes the write, and the pointer unchanged
  on every failure.
- [test 4]: a crash between the metadata write and the swap leaves the table loading at
  the previous version, and the next commit builds on it.
- [test 18]: a current `metadata.json` overwritten over S3 fails the commit with the
  metadata integrity error, counted, before admission; an overwrite between the stat
  and the read is caught by `If-Match`.
- [test 2], in one process: N `CommitPath` instances - forks without a shared lock -
  racing over M rounds give exactly one success per round, and every retry lands.
- Same-fork commits to one table run one at a time, without conflicts.
- A client that stalls mid-body, and one that disconnects, release the reservation.
- All three counters increase when their events occur and appear in the endpoint's
  Prometheus report.

#### 12b. `commit_table` in `s3_table_sdk`

*Depends on: 6b, 11, 12a*

Work:
- Add `commit_table` to `s3_table_sdk`: resolve the pointer by namespace and name
  (story 11), authorize `s3tables:PutTableData` (story 10), build the commit context
  (story 11) and call `CommitPath.commit()` on **one `CommitPath` per process**,
  built on the process's host - the per-table lock lives in the instance, so one per
  request would serialize nothing.
- Adapt `BucketSpaceNB`'s `get_table` and `update_table_metadata_location` (6b) to the
  pointer store, and `object_sdk` - `read_object_md`, `read_object_stream` with
  `If-Match`, `upload_object` - to the `metadata.json` I/O, all as the table bucket's
  owner account ([§7.1]). Map an `If-Match` failure or a missing object to
  `MetadataIntegrity`.
- **If 6a adds a `metadata_size` column**, the stat before admission becomes the
  pointer read; the stat's ETag check then moves to the `If-Match` read alone.

Acceptance criteria:
- [test 2]: N clients racing over M rounds across forks give exactly one success per
  round; every retry lands; sequence numbers and snapshot log are correct at the end.
- [test 18]: after the current `metadata.json` is overwritten over S3, both load and
  commit fail with the metadata integrity error and nothing is committed.
- [test 19], integrated half: concurrent commits at the 50 MB cap, spread across every
  fork while ordinary S3 traffic runs, are rejected by admission control before the
  forks together reach the pod's memory limit (the worker half is story 9).
- [test 16], commit half: the commit suite passes with and without a local metadata
  server.

### 13. IRC facade: config, namespaces, tables

*Depends on: 2, 11 · Design: [§3.5], [§3.8], [§6.1], [§7.3], [§9]*

Work:
- Serve the IRC protocol under both `/iceberg/v1` and `/v1`.
- Validate request shape against the Apache Iceberg REST OpenAPI spec, pinned to one
  Iceberg release ([§3.8]):
  - Add a generator script that reads the spec at a release tag and writes the schemas
    reachable from the routed operations as JSON with sorted keys, under a header
    recording the tag, its commit, the source file's SHA-256 and the generator version.
    Commit its output; nothing reads YAML at runtime.
  - One validator for every IRC operation, driven by the spec's `paths` section: the
    four request bodies (`CreateNamespaceRequest`, `CreateTableRequest`,
    `RenameTableRequest`, `CommitTableRequest`) and the query parameters. Story 14
    calls it for `updateTable`; nothing more is needed there.
  - Pick the update and requirement schema by `action` / `type` rather than through
    the spec's `anyOf` and `discriminator`. An unknown action or type is
    `UnsupportedOperation`, any other failure `InvalidRequest` - both 400.
  - Check every schema against the Java `MetadataUpdateParser` and request parsers of
    the pinned release; where the spec is stricter than the parser, follow the parser.
  - Pin the same release as the reference image of the differential conformance test
    (story 18).
- Parse `{prefix}` permissively (a percent-decoded table-bucket ARN with optional
  region and account, or a bare name) and echo a well-formed ARN.
- Implement config, namespace (list, create, load, exists, drop) and table (list,
  create, load, exists, drop, rename) operations - all of AWS's IRC profile except
  `updateTable`.
- Use Iceberg request and response shapes, including pagination tokens.
- Enforce a request size limit on `createTable` before buffering the body, as story 14
  does for `updateTable`: its schema and properties become the table's first metadata
  document ([§8.1]).
- Render semantic errors as Iceberg error responses per [§7.3].
- Apply AWS dialect behaviours: staged creation, drop without purge and multi-level
  namespaces return 400; views return 501; metadata over 50 MB returns 400.

Acceptance criteria:
- PyIceberg, configured as AWS documents with only the endpoint changed, creates,
  lists, loads, renames and drops namespaces and tables.
- `/iceberg/v1` and `/v1` behave identically.
- Error bodies match the Iceberg REST spec's shape.
- A malformed body for each of the four operations returns 400 naming the failing
  field; a well-formed request every PyIceberg operation sends passes.
- A test fails when the spec's update actions and requirement types differ from the
  engine's dispatch tables, so a spec bump cannot add an action silently.
- Regenerating from the pinned tag reproduces the committed JSON byte for byte.
- An oversized `createTable` body is refused before it is buffered.

### 14. IRC facade: `updateTable`

*Depends on: 12b, 13 · Design: [§7], [§7.2], [§7.3]*

Work:
- Route `updateTable` to the commit path.
- Build the response around the worker's bytes without re-parsing.
- Render commit outcomes: conflict, transient failure and metadata integrity failure
  409, throttled 429, unknown state 500, unknown action 400 - never 503.
- Enforce the request size limit before buffering the body.
- Do not read `updateTable`'s body in the facade. Verify SigV4 from the headers
  ([§3.6]), then pass the SDK `stream_body(req, ...)` from story 12a, which reads the
  body as bytes, stops at the size limit and checks the digest against the signed
  payload hash. The SDK calls it once the commit is admitted ([§8.3]).
- Validate `updateTable`'s shape ([§3.8]) **in the worker**, beside the transform, not
  on the main thread - story 12a's decision: at the 1 MiB body limit one main-thread
  parse can need about 80 MB of heap.

Acceptance criteria:
- A full PyIceberg lifecycle passes: create, append, scan, append, add column, set
  properties, tag, drop.
- Two PyIceberg writers racing on one table both land after retry.
- [test 5] (IRC): each [§7.2] row returns the expected status and error body, and
  Iceberg Java and PyIceberg raise the expected exception - only an unobserved swap
  surfaces as `CommitStateUnknownException`.

### 15. S3Tables facade: router, errors, table buckets

*Depends on: 2, 10, [Spike B](#spike-b-aws-catalog-client-library-arn-check) · Design: [§3.5], [§7.3], [§10]*

Work:
- Route S3Tables REST operations, including percent-encoded ARNs in paths. The ARN is one
  non-greedy path segment, so its colons and its single slash arrive percent-encoded;
  [Spike B](spike-b-aws-catalog-findings.md) confirmed both AWS clients send a well-formed
  ARN, one with an empty region and account, and a **bare table bucket name** without
  validating any of them, so [§3.5]'s permissive parser is on the hot path from day one.
- Use AWS JSON shapes and continuation-token pagination.
- Map semantic errors to AWS exception types per [§7.3], in the form AWS SDKs parse.
- Implement `CreateTableBucket`, `GetTableBucket`, `ListTableBuckets`,
  `DeleteTableBucket` and `Get/Put/DeleteTableBucketEncryption`.
- Return AWS-shaped not-implemented errors for policies, tagging, replication,
  metrics configuration, storage class, record expiration and maintenance.

Acceptance criteria:
- The `aws s3tables` CLI creates, gets, lists and deletes table buckets.
- Encryption reads back `AES256`; setting `aws:kms` fails with a clear error.
- Deferred operations fail cleanly in the CLI.
- Listing pages correctly across more than one page.
- All three ARN shapes reach the same table bucket, and the response echoes the
  well-formed shape ([§3.5]).

### 16. S3Tables facade: namespaces and tables

*Depends on: 11, 15 · Design: [§6.1], [§6.2], [§7.3]*

Work:
- Implement `CreateNamespace`, `GetNamespace`, `ListNamespaces`, `DeleteNamespace`.
- Implement `CreateTable` - with and without metadata; without it the table is
  uninitialized ([§6.1.3]) - `GetTable`, `ListTables` (listing uninitialized tables),
  `DeleteTable`, `RenameTable`, `GetTableMetadataLocation` (no metadata location for an
  uninitialized table), `GetTableEncryption`.
- Honour the optional version token AWS defines on `DeleteTable` and `RenameTable`:
  when given, the operation is conditional on it, and a mismatch fails as
  `ConflictException` ([§6.1.5]). AWS's catalog client relies on this to delete a table
  whose first commit failed - [Spike B](spike-b-aws-catalog-findings.md) observed exactly
  that: a rejected first commit produced
  `DELETE /tables/{arn}/{ns}/{name}?versionToken=<the CreateTable token>`.
- Return the stored metadata location from `GetTableMetadataLocation` **byte for byte**.
  AWS's catalog library compares it against its own base location client-side and throws
  `CommitFailedException` on any difference, so normalizing the string on the way out -
  stripping a slash, re-encoding, canonicalising the scheme - breaks every commit after
  the first ([Spike B](spike-b-aws-catalog-findings.md)).

Acceptance criteria:
- The `aws s3tables` CLI drives namespace and table lifecycle.
- `CreateTable` without metadata, then `GetTableMetadataLocation`, returns the
  warehouse location and a version token with no metadata location.
- `DeleteTable` and `RenameTable` with the current version token succeed; with a stale
  one they fail with `ConflictException` and change nothing.
- [test 5] (S3Tables, non-commit operations): each not-found, already-exists,
  not-empty, invalid-request and access-denied case returns the expected AWS
  exception. The commit rows belong to story 17; cross-protocol checks to story 19.

### 17. `UpdateTableMetadataLocation`

*Depends on: 12b, 14, 16, [Spike B](#spike-b-aws-catalog-client-library-arn-check) · Design: [§3.3], [§6.1.4], [§6.3], [§7.2], [§15]*

Story 14 is a dependency because the acceptance criteria compare the imperative commit
with the IRC path: IRC visibility, identical rejection, and commits over both
protocols.

Work:
- Implement the imperative commit: the caller supplies a new metadata location and the
  version token.
- Validate the location: inside the table's location by the exact-match containment
  rule of [§6.1.1], a `.metadata.json` name, present, and not compressed - compressed
  metadata is rejected with a bad request, although AWS accepts it.
- Validate the document with the same checks as the IRC path: table uuid, `location`
  equal to the assigned location, write paths, v3 row-lineage invariants - under the
  same size limit and in the worker. The `location` comparison is literal against the
  assigned location **without a trailing slash** ([§3.3]); that is the spelling AWS's
  catalog library writes back whatever the server assigned
  ([Spike B](spike-b-aws-catalog-findings.md)).
- Accept the first commit of an uninitialized table ([§6.1.3]): the same checks except
  that the document's `table-uuid` is established rather than matched - the swap
  stores it - and its `metadata-log` must be empty instead of naming a predecessor.
- Apply the format-version cap only to a version rise: an unchanged version always
  passes, so lowering the cap never blocks tables already above it.
- Require the new document to descend from the current one - its last metadata-log
  entry must be the pointer's current location - so a caller cannot point the table
  back at an older file and discard history.
- Capture the ETag from the validation fetch and store it with the new location on a
  successful swap.
- Join the same swap and error classification as the declarative commit.

Acceptance criteria:
- [test 20], before any append test: AWS's Spark catalog library creates a table
  (`CreateTable` without metadata, then its own first commit); the table becomes
  visible over IRC only after that commit; a second "first" commit, or one with a
  non-empty `metadata-log` or another `location`, is rejected.
- [test 5] (S3Tables commit rows): each [§7.2] row returns the expected AWS exception.
- [test 11]: each invalid case - foreign write path, a changed `location`, version
  raised above the cap, stale `first-row-id`, compressed metadata, a replayed older
  `metadata.json`, and containment near-misses (`..`, an empty segment, a
  percent-encoded `/`, another scheme or bucket) - is rejected identically over both
  protocols; a commit to a v3 table after the cap is lowered to 2 succeeds; and, on the
  spellings [Spike B](spike-b-aws-catalog-findings.md) recorded, a commit whose `location`
  is the assigned one is accepted while the same location with a trailing `/` is rejected,
  and the recorded `metadata-log` entry satisfies the descent check.
- [test 3]: one client committing over each protocol to one table serialize
  correctly. A `DeleteTable` without a version token racing a commit resolves in one
  of two orders, both asserted: the swap lands first, so the commit returns success and the delete then
  removes the table; or the delete lands first, so the commit fails as not found.
  Never as a conflict. (A `DeleteTable` carrying the pre-commit token fails with
  `ConflictException` instead and keeps the table - story 16, [test 20].)
- AWS's Spark catalog library creates a table, appends and reads back.

### 18. Differential conformance CI

*Depends on: 14 · Design: [§12]*

Work:
- Run the Apache Iceberg REST reference catalog in CI next to NooBaa.
- Drive both through one identical client scenario.
- Normalize uuids, timestamps, absolute paths and client-random snapshot ids, then diff
  the resulting `metadata.json`.
- Assert the known-difference allow-list.

Acceptance criteria:
- [test 1] passes on the current code.
- A newly introduced divergence fails the job.

### 19. Client matrix CI

*Depends on: 14, 17 · Design: [§3.2], [§12], [§15]*

Work:
- Add a workflow running PyIceberg (Python 3.12), Spark and DuckDB over IRC, and the
  `aws s3tables` CLI and AWS's Spark catalog library over S3Tables.
- Give each client a short lifecycle: create, write, read, evolve, drop.
- Verify that every object request from AWS SDK-based file I/O reaches NooBaa's S3
  endpoint.
- Cross-protocol checks, which need both facades: create and commit over one protocol,
  read and commit over the other.

Acceptance criteria:
- [test 7]: every client in the matrix passes.
- [test 9]: the backing-bucket name is not special-cased by SDK endpoint resolution.
- A table created over one protocol is visible and usable over the other, and the
  S3Tables `warehouseLocation` equals the IRC-reported location.

### 20. User documentation

*Depends on: 19 · Design: [§2], [§2.1], [§3.3], [§3.7], [§6.1], [§8.1], [§10]*

Work:
- Explain enabling the Developer Preview with the NooBaa CR annotation, what it
  exposes, that toggling it restarts core and endpoints, and that disabling it keeps
  all table data and records.
- Give client configurations for each client in the matrix, with a well-formed ARN
  placeholder and the `s3tables` signing name.
- State operational requirements: schedule snapshot expiry, the metadata size limit,
  the endpoint memory per fork that a commit at that limit needs ([§8.3]), and that
  orphaned files and dropped tables' data are not reclaimed.
- State caveats: never a second writer catalog; never modify `metadata.json` files
  over S3 (the table becomes unavailable until an operator intervenes); compressed
  metadata is not supported; tables can be registered elsewhere but not migrated in
  place; names are unique per system; the backing bucket is visible but restricted,
  even while the feature is disabled; no per-table authorization on object I/O, and a
  presigned URL for a table object delegates the signer's access to the whole object.
- Document table-bucket recovery: when `CreateTableBucket` reports already-exists but
  `GetTableBucket` reports not found, a creation or deletion is in progress or was
  interrupted - wait, then call `DeleteTableBucket` on the name and create again
  ([§6.1.5]). Note the system owner's view of such records for support.
- Provide release-note wording scoped to what is implemented; NSFS not supported.

Acceptance criteria:
- A new user goes from enabling the feature to a PyIceberg append and read using only
  the documentation.
- The recovery procedure above is documented and reproduced against a creation stopped
  midway.
- Every unsupported operation family and deferred feature is listed.

<!-- Design doc anchors -->
[§1.3]: s3-tables-design.md#13-glossary
[§2]: s3-tables-design.md#2-scope
[§2.1]: s3-tables-design.md#21-what-developer-preview-status-means-here
[§3.1]: s3-tables-design.md#31-layering-one-logic-layer-two-protocol-facades-bucketspace-for-persistence
[§3.2]: s3-tables-design.md#32-the-backing-bucket-model
[§3.3]: s3-tables-design.md#33-where-table-metadata-is-stored
[§3.4]: s3-tables-design.md#34-the-commit-mechanism
[§3.5]: s3-tables-design.md#35-addressing-table-bucket-arns-and-the-irc-prefix
[§3.6]: s3-tables-design.md#36-authentication-and-the-action-vocabulary
[§3.7]: s3-tables-design.md#37-service-name-and-port
[§3.8]: s3-tables-design.md#38-request-validation-against-the-pinned-iceberg-rest-spec
[§4]: s3-tables-design.md#4-architecture
[§5]: s3-tables-design.md#5-entities-and-stored-records
[§6]: s3-tables-design.md#6-s3_table_sdk-operations
[§6.1]: s3-tables-design.md#61-operation-catalogue
[§6.1.1]: s3-tables-design.md#611-validating-a-client-supplied-location
[§6.1.2]: s3-tables-design.md#612-parentchild-coordination
[§6.1.3]: s3-tables-design.md#613-lifecycle-states
[§6.1.4]: s3-tables-design.md#614-validating-a-client-supplied-metadata-document
[§6.1.5]: s3-tables-design.md#615-operation-semantics
[§6.2]: s3-tables-design.md#62-how-a-client-learns-where-to-write
[§6.3]: s3-tables-design.md#63-what-bucketspace-gains
[§6.4]: s3-tables-design.md#64-four-rules-for-the-sdk
[§7]: s3-tables-design.md#7-the-commit-path
[§7.1]: s3-tables-design.md#71-the-steps
[§7.2]: s3-tables-design.md#72-error-semantics
[§7.3]: s3-tables-design.md#73-how-each-facade-renders-those-errors
[§7.4]: s3-tables-design.md#74-concurrency-crashes-and-orphaned-files
[§8.1]: s3-tables-design.md#81-structure
[§8.2]: s3-tables-design.md#82-format-version-3
[§8.3]: s3-tables-design.md#83-the-worker-boundary
[§9]: s3-tables-design.md#9-authentication-and-authorization
[§9.1]: s3-tables-design.md#91-why-it-is-safe-to-ship-without-per-table-authorization-on-object-io
[§10]: s3-tables-design.md#10-security-posture
[§11]: s3-tables-design.md#11-operator-and-deployment
[§12]: s3-tables-design.md#12-test-strategy
[§14]: s3-tables-design.md#14-risks
[§15]: s3-tables-design.md#15-open-questions

<!-- Test anchors: §12 is a single table, so every test links to the section -->
[test 1]: s3-tables-design.md#test-1
[test 2]: s3-tables-design.md#test-2
[test 3]: s3-tables-design.md#test-3
[test 4]: s3-tables-design.md#test-4
[test 5]: s3-tables-design.md#test-5
[test 6]: s3-tables-design.md#test-6
[test 7]: s3-tables-design.md#test-7
[test 8]: s3-tables-design.md#test-8
[test 9]: s3-tables-design.md#test-9
[test 10]: s3-tables-design.md#test-10
[test 11]: s3-tables-design.md#test-11
[test 12]: s3-tables-design.md#test-12
[test 13]: s3-tables-design.md#test-13
[test 14]: s3-tables-design.md#test-14
[test 15]: s3-tables-design.md#test-15
[test 16]: s3-tables-design.md#test-16
[test 17]: s3-tables-design.md#test-17
[test 18]: s3-tables-design.md#test-18
[test 19]: s3-tables-design.md#test-19
[test 20]: s3-tables-design.md#test-20
[test 21]: s3-tables-design.md#test-21
