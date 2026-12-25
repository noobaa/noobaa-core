# S3 Tables in NooBaa - design brief

Status: condensed design specification for the S3 Tables Developer Preview
([RHSTOR-7673](https://redhat.atlassian.net/browse/RHSTOR-7673)). No code accompanies
this document.

This is the short form: **what is being built**, without the reasoning. Every
decision here was argued in
[s3-tables-design.md](s3-tables-design.md), and section references throughout point
at the argument. Readers who need background on Apache Iceberg, catalogs, or what AWS
S3 Tables is should read [§1](s3-tables-design.md#1-introduction-and-background) of the long document first - it is not repeated here.

---

## 1. Summary

NooBaa gains a **built-in Iceberg catalog**, so a user reaches a lakehouse with one
endpoint URL and their existing object-storage credentials, with no separate catalog
service to deploy, secure or back up.

The feature ships **two protocols over one shared logic layer**:

| | **IRC protocol** (Iceberg REST) | **S3Tables protocol** |
|---|---|---|
| Spoken by | Spark, PyIceberg, Trino, Flink, DuckDB | `aws s3tables` CLI, AWS console, AWS's S3 Tables catalog client library |
| Shape | `/v1/{prefix}/namespaces/{ns}/tables/{t}`, Iceberg JSON | AWS SDK operations, ARN-addressed, AWS JSON |
| Commit | *Declarative* - client sends requirements + updates, **server** builds the new `metadata.json` | *Imperative* - **client** wrote the new `metadata.json`, server only swaps the pointer |
| Auth | SigV4, signing name `s3tables` | SigV4, signing name `s3tables` |

A third protocol is always in play: the **ordinary S3 data path**. Whichever catalog
protocol an engine speaks, it reads and writes Parquet and Avro with normal S3 object
operations. **The engine writes every data and manifest file; the catalog writes only
`metadata.json` and owns the atomic pointer swap.**

*Long doc: [§1.1](s3-tables-design.md#11-what-apache-iceberg-is-and-what-a-catalog-does)–[§1.4](s3-tables-design.md#14-the-two-protocols).*

---

## 2. Scope

**In scope**

1. A new TLS endpoint service hosting **two REST facades** - IRC and S3Tables.
2. **`s3_table_sdk`** - the shared layer holding all catalog logic, authorization and
   orchestration.
3. **Persistence through `BucketSpace`**, so containerized and NSFS are two
   implementations of one interface.
4. **The metadata engine** - applying Iceberg updates to a metadata document, format
   versions 2 and 3.
5. **Atomic commit** - a compare-and-swap on the table pointer, serving both protocols.
6. **Table bucket lifecycle**, including provisioning the backing bucket.
7. **Security**: backing-bucket guards, encryption reporting, AWS-shaped
   `NotImplemented` for everything else.
8. **Operator wiring** and the test strategy.

**Deferred**: per-table authorization on object I/O, resource policies and
cross-account sharing; managed maintenance (compaction, snapshot expiry,
unreferenced-file removal); the remaining S3Tables operations (policies, tagging,
replication, metrics, storage class, record expiration); views, CTAS/`stage-create`
and multi-table transactions; credential vending and remote signing; customer-managed
KMS keys.

**Target**: containerized ODF. NSFS is not built in this phase but is not designed
out - it is a second `BucketSpace` implementation.

**Developer Preview** implies three things: the service is **off by default**; storage
formats and schemas are **not stability-committed**; the **correctness bar is
unchanged** - the commit path is atomic or it corrupts tables.

*Long doc: [§2](s3-tables-design.md#2-scope), [§2.1](s3-tables-design.md#21-what-developer-preview-status-means-here).*

---

## 3. Architecture

A new listener in the existing endpoint process. No new pod or container.

```mermaid
flowchart TB
    subgraph client["Query engine / CLI"]
        E1["catalog client<br/>SigV4 s3tables"]
        E2["S3FileIO<br/>SigV4 s3"]
    end

    subgraph pod["noobaa-endpoint pod - one process per fork"]
        L1["S3 listener :6443"]
        L2["TABLES listener :15443"]
        F1["IRC facade"]
        F2["S3Tables facade"]
        SDK["s3_table_sdk<br/>authorization · orchestration · commit"]
        W(["metadata engine<br/>worker_threads"])
        OS["object_sdk"]
        BS["bucketspace_nb"]
        TSRV["table_server + table_store<br/>table_api via fcall<br/>table buckets · namespaces · tables · the swap"]
    end

    subgraph core["noobaa-core pod"]
        BSRV["bucket_server<br/>RPC bucket_api<br/>backing-bucket guards"]
        SS["system_store<br/>backing buckets + their marker"]
    end

    DB[("PostgreSQL")]
    OBJ[("backing bucket<br/>metadata.json · avro · parquet")]

    E1 -->|"IRC or S3Tables protocol"| L2
    E2 -->|"GET/PUT/DELETE objects"| L1
    L2 --> F1 --> SDK
    L2 --> F2 --> SDK
    SDK -->|"bytes in, bytes out"| W
    SDK -->|"PUT metadata.json only"| OS
    SDK --> BS
    BS -->|"table_api - in process"| TSRV --> DB
    BS -->|"bucket_api - RPC to core<br/>backing bucket only"| BSRV --> SS --> DB
    OS --> OBJ
    L1 --> OS
```

- One new TLS listener (15443) per endpoint fork, one serving-certificate secret mounted
  at `/etc/tables-secret`, one metadata-engine worker thread per fork (created lazily on
  first commit), and `table_api` registered alongside the object services. No new
  container or probe; one environment variable, `CONFIG_JS_S3_TABLES_ENABLED`, set by
  the operator.
- **Core is off the table-catalog request path** on a production endpoint -
  `LOCAL_MD_SERVER=true`, so `table_api` is an in-process `fcall`. It stays on two other
  paths: provisioning and deleting a backing bucket, and the guards, which run in
  `bucket_server` on bucket-management requests. Without `LOCAL_MD_SERVER`, `table_api`
  resolves to core and the commit crosses one RPC; the contract is unchanged and an
  unobserved swap is still `500` ([§4.4](#44-the-commit-mechanism)).
- With the feature flag off, none of it exists.

*Long doc: [§4](s3-tables-design.md#4-architecture).*

---

## 4. Decisions

### 4.1 Layering

```
IRC facade          S3Tables facade
      └────────┬────────┘
          s3_table_sdk          ← authorization, orchestration, commit protocol
        ┌───────┼────────┐
   metadata   object_sdk   BucketSpace
    engine    (warehouse   ├─ bucketspace_nb → RPC ┬→ table_server (endpoint-local)
   (worker)     I/O)       │                       │     → table_store collections:
                           │                       │       table buckets · namespaces · tables
                           │                       └→ bucket_server (core)
                           │                             → system_store: the backing bucket only
                           └─ bucketspace_fs → config_fs
```

- **`s3_table_sdk`** holds all catalog logic: authorization, orchestration and the
  commit protocol. It is constructed per request with the authenticated account and a
  `BucketSpace`.
- **Two thin facades**, IRC and S3Tables, share one listener. Each parses its own wire
  format, calls the SDK, and renders the SDK's errors in its own shape. A facade makes
  no storage or authorization calls.
- **The SDK throws semantic errors only**
  ([§7.3](s3-tables-design.md#73-how-each-facade-renders-those-errors)).
- **Persistence goes only through `BucketSpace`**, which gains table methods alongside
  the existing vector-bucket methods.
- **One interface, two destinations.** In `bucketspace_nb`, the whole catalog
  hierarchy - table buckets, namespaces, tables and the swap - goes to
  `table_api` → `table_server` in the endpoint. Core is reached through
  `bucket_api` → `bucket_server` for one thing only: provisioning and deleting the
  backing bucket. The RPC router picks the destination by API id.
- **The metadata engine sits beside the SDK**: its transform is a pure function over
  a JSON document, run in a worker thread, independent of protocol and deployment.

*NSFS:* a `bucketspace_fs` implementation of the table methods; nothing else changes.

*Long doc: [§3.1](s3-tables-design.md#31-layering-one-logic-layer-two-protocol-facades-bucketspace-for-persistence).*

### 4.2 The backing bucket model

- Each table bucket's data lives in **one ordinary, S3-addressable NooBaa bucket** - the
  backing bucket - provisioned through the ordinary bucket flow by `CreateTableBucket`.
- **One backing bucket per table bucket**, not per table. Each table's files sit under a
  single opaque first path segment: the table id.
- The backing bucket is named **`<table-bucket>--table-s3-nb`**. The authoritative link
  is a `backing_bucket` id on the table-bucket record; the name is a convenience.
- It remains visible in `ListBuckets` in this phase.

Naming rules:

- Reject `--table-s3-nb` as a suffix on user-supplied bucket names.
- Reject `--table-s3` as a suffix on user-supplied table bucket names.
- Reject `CreateTableBucket` when the derived backing name already exists.
- Cap table bucket names at **50 characters** (63 minus the 13-character suffix),
  rejected at `CreateTableBucket`.

S3 operations on a backing bucket - the object plane is fully open; bucket
configuration belongs to the table bucket:

| S3 operation | On a backing bucket |
|---|---|
| Object operations, multipart, listing | **Allowed - required** |
| `DeleteBucket`, `DeleteBucketAndObjects` | **Refused** |
| `PutBucketLifecycle` | **Refused** |
| `PutBucketVersioning` | **Refused** |
| `PutObjectLockConfiguration` | **Refused** |
| `PutBucketReplication` | **Refused** |
| `PutBucketEncryption` | **Refused** |
| `PutBucketPolicy` | **Refused** |
| `PutBucketWebsite` | **Refused** |
| `CreateBucket` with a `--table-s3-nb` name | **Refused** |
| CORS, notification, tagging, public access block | Allowed |

Object access over S3 is authorized per backing bucket, not per table
([§9](#9-authorization)).

Expected scale:

| Entity | Stored as | Expect |
|---|---|---|
| Table bucket | row in a dedicated collection | single digits to tens |
| Backing bucket | ordinary NooBaa bucket - a `system_store` document - one per table bucket | single digits to tens |
| Table | row in a dedicated collection | **design target: 10,000** across all table buckets |

*Long doc: [§3.2](s3-tables-design.md#32-the-backing-bucket-model).*

### 4.3 Where table metadata is stored

- **Always write a real Iceberg `metadata.json`** into the table's location. Table
  metadata is never kept only in the catalog's database.
- The table location is `s3://<table-bucket>--table-s3-nb/<table-id>`, with no trailing
  slash - the spelling every client round-trips
  ([§3.3](s3-tables-design.md#33-where-table-metadata-is-stored)). It contains
  **no namespace or table name**; rename is a pointer update and moves no bytes.
- The catalog writes only `*.metadata.json`, named `NNNNN-<uuid>.metadata.json`: a
  five-digit zero-padded version (the metadata-log length) plus a random UUID.
  Everything else is client-written.
- The pointer stores the **ETag** of the current `metadata.json` alongside its
  location. Catalog reads of the current metadata pass it as `If-Match`; a mismatch
  (the file was overwritten over S3) fails the request.
- Nothing may assume a key structure beneath the table id.

```
s3://<table-bucket>--table-s3-nb/       # one ordinary NooBaa bucket per table bucket
  <table-id>/                           # 24-hex id of the table record, opaque
    metadata/
      00000-<uuid>.metadata.json        # catalog-written - the ONLY thing we write
      00001-<uuid>.metadata.json
      snap-<n>-<m>-<uuid>.avro          # client-written manifest list
      <uuid>-m0.avro                    # client-written manifest
    data/
      00000-0-<uuid>.parquet            # client-written
```

User-facing rules:

- A table can be registered into another Iceberg catalog as a **read-only** consumer.
  **Never point a second catalog at these tables as a writer.**
- Foreign tables cannot be adopted in place; migrating in means copying the data (e.g.
  `CREATE TABLE AS SELECT`).

*Long doc: [§3.3](s3-tables-design.md#33-where-table-metadata-is-stored).*

### 4.4 The commit mechanism

- The pointer swap is **one conditional update on the table-pointer record**, filtered
  on the record id and the expected version token, succeeding only when
  **`rowCount === 1`**.
- The swap is keyed on an **opaque version token**, regenerated on every successful
  commit.
- It is issued **in the endpoint fork serving the request**, by `table_server` over
  `table_store` - in process on a production endpoint
  ([§3.4](s3-tables-design.md#34-the-commit-mechanism)).
- **Core handles only the backing bucket - its provisioning and its deletion**, in
  `bucket_server`.
- **Where the records live:** the whole catalog hierarchy - table buckets, namespaces
  and table pointers - in dedicated collections, outside the in-memory snapshot; the
  backing bucket stays an ordinary `system_store` bucket.

*NSFS:* the swap uses `safe_link` guarded by the pointer file's `(mtime, ino)`.

*Long doc: [§3.4](s3-tables-design.md#34-the-commit-mechanism).*

### 4.5 Addressing

- Every IRC URL carries a `{prefix}` segment; in AWS's dialect it is the
  percent-encoded table bucket ARN.
- **Permissive on input:** after percent-decoding, accept
  `arn:aws:s3tables:<region>:<account>:bucket/<name>` with region and account optional
  or empty, and accept a bare `<name>`. Region and account are ignored; **the table
  bucket name is the key**.
- **Canonical on output:** documentation, examples and responses use the well-formed
  shape `arn:aws:s3tables:us-east-1:000000000000:bucket/<name>`.
- Table bucket names are unique **per system**, as all NooBaa bucket names are.

| Purpose | Shape |
|---|---|
| IRC `{prefix}` and S3Tables ARN paths (client-facing) | `arn:aws:s3tables:<region>:<account>:bucket/<name>`, percent-encoded |
| Authorization resource (internal) | `arn:aws:s3tables:::<table-bucket>` and `arn:aws:s3tables:::<table-bucket>/table/<table-id>` |

The table resource names the **table id**, not its namespace and name.

*Long doc: [§3.5](s3-tables-design.md#35-addressing-table-bucket-arns-and-the-irc-prefix).*

### 4.6 Authentication and the action vocabulary

- **SigV4 only**, signing name `s3tables`, no OAuth. Both facades authenticate
  identically through `signature_utils.authenticate_request_by_service`.
- **The action vocabulary is AWS-identical.** Each IRC operation and its S3Tables
  counterpart authorize the same `s3tables:` action; the full mapping is in
  [§9](#9-authorization).
- **Three signature fixes in `signature_utils`**, all measured against real clients by
  [Spike A](spike-a-sigv4-findings.md): a service-specific canonical-path branch that does
  not collapse `%2F` and double-encodes the dot-and-empty-segment-normalized wire path; a
  verbatim canonical query string; and an `x-amz-content-sha256` in base64 - which Iceberg
  Java sends while signing hex - accepted and re-encoded as hex. The payload hash comes
  from the header, never from the body, and the body reader checks it against the body.
  Streaming payloads are refused on this listener: NooBaa does not verify chunk signatures.

*Long doc: [§3.6](s3-tables-design.md#36-authentication-and-the-action-vocabulary).*

### 4.7 Service name and port

| Thing | Value |
|---|---|
| Service enum entry | `TABLES: 'TABLES'` |
| TLS port | `config.ENDPOINT_SSL_TABLES_PORT = 15443` |
| Certificate path | `config.TABLES_SERVICE_CERT_PATH = '/etc/tables-secret'` |
| Certificate map entry | `certs.TABLES` |
| Feature flag | `config.S3_TABLES_ENABLED = false` - the listener starts only when set |
| Operator toggle | NooBaa CR annotation `noobaa.io/enable_s3_tables_dev_preview: "true"` |
| Format-version cap | `config.S3_TABLES_MAX_FORMAT_VERSION = 3` |
| Commit memory budget | `config.S3_TABLES_MEM_FRACTION = 0.25` of each fork's memory share |
| Metadata size limits | `config.S3_TABLES_MAX_METADATA_BYTES` and `config.S3_TABLES_MAX_METADATA_PARSE_BYTES`, 50 MB each |
| Parse caps | `config.S3_TABLES_MAX_PARSED_BYTES` and `config.S3_TABLES_MAX_COMMIT_BYTES`, 1 MiB each; `config.S3_TABLES_MAX_RAW_ELEMENTS`, 1,000,000 |
| TLS-configurable list | add `'TABLES'` |
| Operator Service / Route / cert secret | `tables` / `tables` / `noobaa-tables-serving-cert` |

Both facades share the listener, split by path:

| Path | Facade |
|---|---|
| `/iceberg/v1/...` and `/v1/...` | IRC protocol |
| everything else (`/buckets`, `/namespaces/...`, `/tables/...`) | S3Tables protocol |

- The feature flag gates the listener itself: with it off there is no port, no
  `table_store` or `table_api` registration, and no operator Service or Route. A system
  that has never enabled the feature has no `table_store` collections; one that has
  keeps them.
- **The toggle is the NooBaa CR annotation** `noobaa.io/enable_s3_tables_dev_preview: "true"`, not a CRD
  field. When it is set, the operator creates the Service, Route and certificate
  secret, adds the endpoint's port, volume and mount, and sets
  `CONFIG_JS_S3_TABLES_ENABLED=true` on **both** the core statefulset and the endpoint
  deployment.
- Toggling the annotation rolls core and the endpoints. Removing it disables the
  feature and deletes nothing: collections, records and backing buckets stay.
- **The backing-bucket guards and the `--table-s3-nb` suffix rejection are always on**,
  independent of the flag. They key on a marker carried by the backing bucket's own
  record, never on a catalog lookup.
- Operator changes are cloned from the vector service; no new container, probe or CRD
  field (no `status.services` or `loadBalancerSourceSubnets` entry).

*Long doc: [§3.7](s3-tables-design.md#37-service-name-and-port), [§11](s3-tables-design.md#11-operator-and-deployment).*

### 4.8 Request validation

- **The IRC facade validates request shape** - the body and query parameters - against
  the Apache Iceberg REST OpenAPI spec, before the SDK acts on it. Four operations have a
  body: `createNamespace`, `createTable`, `renameTable`, `updateTable`. A commit's body
  is read only once the commit is admitted, and validated in the metadata engine
  worker, not on the main thread ([§3.8](s3-tables-design.md#38-request-validation-against-the-pinned-iceberg-rest-spec)).
- **Pinned to one Iceberg release**, committed as generated JSON. The same release
  defines the reference for the differential test and the engine's rules.
- **Schema errors are `400`**: an unknown update or requirement type is
  `UnsupportedOperation`, anything else `InvalidRequest`.
- **Shape only.** AWS dialect refusals stay in the facade; rules that need table state
  stay in the SDK and engine, which keep their own checks.
- One spec covers every format version.

*Long doc: [§3.8](s3-tables-design.md#38-request-validation-against-the-pinned-iceberg-rest-spec).*

---

## 5. Entities and records

```mermaid
erDiagram
    ACCOUNT ||--o{ TABLE_BUCKET : owns
    TABLE_BUCKET ||--|| BACKING_BUCKET : provisions
    TABLE_BUCKET ||--o{ NAMESPACE : contains
    NAMESPACE ||--o{ TABLE : contains
    TABLE ||--|| METADATA_JSON : "metadata_location points to"
    METADATA_JSON ||--o{ MANIFEST_LIST : references
    MANIFEST_LIST ||--o{ MANIFEST : references
    MANIFEST ||--o{ DATA_FILE : references
```

| Data | Stored where |
|---|---|
| Table bucket: name, owner, backing bucket id, state (`provisioning` / `ready` / `aborting` / `deleting`), encryption, creation time | `table_buckets` - a **dedicated collection**, served by `table_server` in the endpoint |
| Namespace: table bucket, name, properties | `table_namespaces` - a **dedicated collection**, served by `table_server` in the endpoint |
| Table pointer: table bucket, **namespace name**, name, `metadata_location` and its ETag, `version_token`, `table_uuid`, `kind` (always `table`; `view` reserved) | `table_pointers` - a **dedicated collection**, served by `table_server` in the endpoint |
| Backing-bucket marker: the owning table bucket's id | the `buckets` collection in **`system_store`** - what the guards key on |
| Table metadata | `<location>/metadata/NNNNN-<uuid>.metadata.json` |
| Manifest lists, manifests | `<location>/metadata/*.avro` - **client-written** |
| Data files | `<location>/data/*.parquet` - **client-written** |

Names are unique among live records - table buckets per system, namespaces per table
bucket, tables per namespace - so concurrent creates and renames onto one name
resolve to a single winner.

A pointer names its namespace **by name, not by id**, keyed
`{table_bucket, namespace_name, name}`. A namespace is never renamed, and never deleted
while it holds tables. Rename and delete of a table are conditional on the pointer still
carrying the namespace name and table name the request resolved.

*Long doc: [§5](s3-tables-design.md#5-entities-and-stored-records).*

---

## 6. `s3_table_sdk`

Constructed per request, carrying the authenticated account and a `BucketSpace`.
Twenty-one operations cover **all thirteen** IRC operations and every S3Tables
operation in this phase.

| SDK operation | Serves |
|---|---|
| `get_catalog_config` | IRC `getConfig` |
| `create_table_bucket` / `get_table_bucket` / `list_table_buckets` / `delete_table_bucket` | S3Tables table-bucket CRUD; `get_table_bucket` also resolves the IRC `{prefix}`. **Only `ready` table buckets are visible** to get, list and prefix resolution; `delete_table_bucket` acts in any state |
| `get/put/delete_table_bucket_encryption`, `get_table_encryption` | S3Tables encryption operations; `ready` table buckets only, as for get and list |
| `create_namespace` / `get_namespace` / `list_namespaces` / `delete_namespace` | IRC + S3Tables namespace operations |
| `create_table` | IRC `createTable`; S3Tables `CreateTable` |
| `load_table` | IRC `loadTable` |
| `get_table_info` | IRC `tableExists`; S3Tables `GetTable`, `GetTableMetadataLocation` |
| `list_tables` / `delete_table` / `rename_table` | IRC + S3Tables. `list_tables` answers not found for a missing namespace; delete and rename honour an optional version token and are conditional on the namespace name and table name the request resolved |
| **`commit_table`** | IRC `updateTable` - the declarative path |
| **`set_table_metadata_location`** | S3Tables `UpdateTableMetadataLocation` - the imperative path |

Both commit paths end in the same pointer swap.

**`set_table_metadata_location` applies exactly the checks the IRC path applies**
([§6.1.4](s3-tables-design.md#614-validating-a-client-supplied-metadata-document)):

*On the location* ([§6.1.1](s3-tables-design.md#611-validating-a-client-supplied-location)):
the scheme is exactly `s3://`, the authority exactly the backing bucket, the first key
segment exactly the table id; no key segment is empty, `.` or `..`; the key contains no
`%`, `\`, `?` or `#`; a directory value may end in one `/`. It ends in `.metadata.json`,
is uncompressed, and exists. The fetch captures its ETag, stored with the pointer on a
successful swap.

*On the document:* the same checks as the IRC path - matching `table-uuid`, the assigned
`location`, write paths inside the table, the format-version cap, descent from the
current metadata, and v3 row lineage.

**Tables created without metadata.** An S3Tables `CreateTable` without metadata - how
AWS's catalog client creates tables - leaves the table **uninitialized**: a pointer and
version token, no metadata. S3Tables `ListTables` lists it; over IRC it is invisible
until its first commit, an imperative commit that establishes the table's uuid and has
no predecessor ([§6.1.3](s3-tables-design.md#613-lifecycle-states)). The facade selects
that visibility through an SDK argument; it does not filter results itself.

**No live child under a deleted parent**, even across a crash. Every operation that
attaches a child - `create_namespace`,
`create_table`, a cross-namespace `rename_table` - runs in one PostgreSQL transaction
under a `FOR SHARE` lock on its parent row, and each delete counts its children under
`FOR UPDATE`. Deleting a table bucket then deletes the backing bucket and removes the
record, both idempotent and fenced by id
([§6.1.2](s3-tables-design.md#612-parentchild-coordination)).

**Where a client learns to write.** Both protocols answer this, and the two answers
**must be the same string** - the table's location, derived once:

| Protocol | Client asks | Server answers with |
|---|---|---|
| IRC | `loadTable` / `createTable` | the `location` field inside the returned metadata document |
| S3Tables | `GetTable` / `GetTableMetadataLocation` | the `warehouseLocation` response field |

### `BucketSpace` additions

| Method | Containerized (`bucketspace_nb`) | NSFS (`bucketspace_fs`) |
|---|---|---|
| table-bucket CRUD | `table_api` → **endpoint-local** → dedicated collection; create and delete also call `bucket_api` → **RPC to core** for the backing bucket | `config_fs` records |
| namespace CRUD | `table_api` → **endpoint-local** → dedicated collection | `config_fs` records |
| table CRUD + rename | `table_api` → **endpoint-local** → dedicated collection | `config_fs` records |
| **`update_table_metadata_location`** | `table_api` → **endpoint-local** → conditional update | atomic link on the pointer file |

The swap returns exactly three outcomes, and every implementation must distinguish
them: **swapped** (new location and ETag stored, new token returned) → `200`; **not swapped** (row exists, token mismatched) → `409`;
**no such table** → `404`. A timeout *after the update was issued* is none of these -
it is `500`, never collapsed into "not swapped". How a zero-row result is resolved:
[§6.3](s3-tables-design.md#63-what-bucketspace-gains).

The swap is a **declared capability**. An implementation that cannot do a conditional
update must say so; the SDK refuses commits there.

Naming: `set_table_metadata_location` is the **SDK** operation;
`update_table_metadata_location` is the **`BucketSpace`** method both commit paths use.

### Four rules

1. **Never cache the table pointer** on the commit path. Table-bucket and namespace
   *record* lookups may be cached; every mutation acts on the ids it resolved;
   **authorization decisions are never cached**. On a production endpoint, no
   table-catalog request reads from core.
2. **Own the cross-store compensation, with no window where the guard is blind.**
   Record first, bucket second, on create; bucket first, record second, on delete. Each
   completing or destructive step is a state transition only one actor wins; a losing
   creation deletes what it provisioned and fails. A name held by any record fails
   `AlreadyExists`, with a hint to delete and retry; `DeleteTableBucket` clears a record
   in any state, and the next create for a name clears a marked bucket whose record is
   gone ([§6.4](s3-tables-design.md#64-four-rules-for-the-sdk)).
3. **Reject write paths that leave the table's location, and never move the
   location** - validate `write.data.path` and `write.metadata.path` on `create_table`
   and on any `set-properties`; reject any change to the metadata `location`.
4. **Throw semantic errors only**; each facade renders them in its own shape. The
   complete set: [§7.3](s3-tables-design.md#73-how-each-facade-renders-those-errors).

*Long doc: [§6.1](s3-tables-design.md#61-operation-catalogue)–[§6.4](s3-tables-design.md#64-four-rules-for-the-sdk).*

---

## 7. The commit path

```mermaid
sequenceDiagram
    autonumber
    participant E as Engine
    participant T as tables endpoint - facade plus SDK
    participant W as metadata engine worker
    participant C as table_server - same fork
    participant S3 as backing bucket

    E->>S3: PUT parquet and avro - engine writes ALL data files
    E->>T: commit request
    T->>T: SigV4 verify · action lookup · authorization
    T->>C: table_api get_table - read pointer
    Note over T,C: in-process fcall<br/>read fresh: never a cached or snapshot value
    C-->>T: metadata_location plus version_token
    T->>S3: GET metadata_location - bytes, not parsed
    S3-->>T: current metadata bytes
    T->>W: postMessage metadata bytes plus commit bytes
    Note over W: index · check requirements · apply updates<br/>· append metadata-log · write
    alt unknown update or requirement
        W-->>T: reject
        T-->>E: 400
    else requirement assertion false
        W-->>T: reject
        T-->>E: 409 commit conflict
    else ok
        W-->>T: new metadata bytes
        T->>S3: PUT metadata/NNNNN-UUID.metadata.json
        Note over T,S3: unique filename - concurrent writers never collide
        T->>C: table_api update_table_metadata_location<br/>expected version_token
        alt rowCount is 1 - won the race
            C-->>T: swapped, new token
            T-->>E: 200
        else rowCount is 0, row still present - lost the race
            C-->>T: not swapped
            T-->>E: 409 commit conflict
            Note over S3: the metadata.json just written is orphaned
            E->>T: reload · rebase · retry
        else rowCount is 0, row gone - table deleted meanwhile
            C-->>T: no such table
            T-->>E: 404
        end
    end
```

Steps: authenticate and authorize → **read the pointer uncached** → fetch the current
metadata, checked against its stored ETag → **transform in the worker** → write a new,
uniquely named `metadata.json` → **swap** on the version token → `200` on win, `409`
on loss, `404` if the table was deleted meanwhile.

The imperative path has nothing to transform and nothing to write. It still fetches the
caller's document, validates it in the worker, and joins at the swap.

Concurrency is optimistic: **the conditional update alone decides the winner**, across
forks, pods and protocols.

### Error semantics

| Stage | Failure | Status | Commit happened? |
|---|---|---|---|
| admission | the fork's commit byte budget stays full past the admission timeout, or the commit is larger than the whole budget | **`429`** | no - rejected before the request body or the document is read |
| body parse | malformed request | `400` | no |
| allow-list | unknown update action or requirement type | **`400`** | no - required by the REST spec |
| auth | bad signature, no permission | `403` | no |
| pointer read | no such table or namespace | `404` | no |
| metadata fetch | `If-Match` fails - `metadata.json` modified outside the catalog | **`409`** | **definitely not** |
| transform | the document or the request is over a size limit or a parse cap | `400` | no |
| requirement check | assertion false | **`409`** | no - reload, rebase, retry |
| transform | worker died | **`409`** | **definitely not** |
| transform | worker ran out of heap on a document of 1 MB or more | **`429`** | **definitely not** - the caps make this a defect, and a reload and retry cannot fix it; under 1 MB it is `409` |
| metadata write | object PUT failed | **`409`** | **definitely not** |
| swap | `rowCount === 0`, row still present | **`409`** | no; one file orphaned |
| swap | `rowCount === 0`, row absent or deleted | `404` | no; one file orphaned |
| swap | error or timeout, **result not observed** | **`500`** | **unknown** - the only such window |

**On a commit, only an unobserved swap returns `5xx` (`500`)**; every provable no-op
returns `409` or `429`, never `503`. **Off the commit path the same failures keep their
ordinary meaning**: a failed `If-Match` on a `loadTable`, or a transient failure on any
non-commit operation, is `503`. Details:
[§7.2](s3-tables-design.md#72-error-semantics). How each facade renders the SDK's
errors: [§7.3](s3-tables-design.md#73-how-each-facade-renders-those-errors).

### Concurrency and crashes

| Scenario | Outcome |
|---|---|
| Two commits, same table, same fork | Serialized; the second conflicts before writing anything |
| Two commits, same table, different forks or pods | Both write distinct keys; exactly one swap wins; the loser's file is orphaned |
| **One commit over each protocol, same table** | Identical - both funnel into the same conditional update |
| Crash between metadata write and swap | Pointer unchanged; table loads at the old version; new file orphaned |
| Crash between swap and response | The commit **succeeded**; the client's retry fails its precondition, reloads, finds its own snapshot |
| Two `CreateTable` on the same name | One wins; the other gets `409` already-exists |

**Orphaned files are not reclaimed in this phase** - each lost race or crash leaves
one `metadata.json`, and `DeleteTable` does not purge data files.

*Long doc: [§7.1](s3-tables-design.md#71-the-steps)–[§7.4](s3-tables-design.md#74-concurrency-crashes-and-orphaned-files).*

---

## 8. The metadata engine

An **effect-free** transform - no I/O, no database or socket access - that checks
requirements and applies updates to the metadata document. It operates on the JSON
document itself, so fields it does not know survive a commit, and it matches the
Apache Iceberg reference implementation's behaviour, constants included. Modules and
constants: [§8.1](s3-tables-design.md#81-structure).

### Partial parse

- **The document is indexed, not parsed.** The arrays that grow with a table's history
  stay as byte ranges, every other field is parsed only when a commit reads it, and
  the output copies whatever did not change.
- **Worker heap does not grow with the document.** One commit parses at most 1 MiB of
  the stored document and 1 MiB of request, and the large arrays hold at most
  1,000,000 elements. Over a cap is `400`.
- **Every limit a document is read under is checked again on what a commit writes**:
  the top-level fields together (all but the large arrays), the element count, and
  the size of an element it added. A
  document's top-level fields and key lengths are limited too.

Details: [§8.1](s3-tables-design.md#81-structure).

### Lossless integers

- **Every** integer literal outside JavaScript's safe range is kept as raw text,
  whatever the field, and written back unchanged; ids are compared as those exact
  strings.
- Fields the engine computes on, and values computed from them, must be safe
  integers; otherwise `400`.

Details: [§8.1](s3-tables-design.md#81-structure).

### Metadata growth

- **Honour `write.metadata.previous-versions-max` (default 100, never below 1)** on
  every IRC commit.
- **Nothing expires snapshots automatically.** Scheduled snapshot expiry is a documented
  operational requirement ([§8.1](s3-tables-design.md#81-structure)).
- **Metadata size: two independent 50 MB limits.** Nothing over the parse limit is
  read or written; nothing over the cap is written unless it shrank. A table over a
  lowered cap cannot grow, and expiry brings it back
  ([§8.1](s3-tables-design.md#81-structure)).

### Format version 3

Created at v2 by default, v3 accepted. Deletion vectors, variant/geometry/`unknown`
types are all invisible to the catalog. **Row lineage is the entire server-side cost:**
the server maintains `next-row-id`, rejects a stale `first-row-id` as a conflict, and
asserts `next-row-id` never decreases
([§8.2](s3-tables-design.md#82-format-version-3)). `add-encryption-key` is deferred
(allow-list returns `400`). `config.S3_TABLES_MAX_FORMAT_VERSION` gates `create_table`,
`upgrade-format-version`, and a version increase through `set_table_metadata_location`
only, so dialing it to 2 does not break existing v3 tables.

### The worker boundary

The **transform, and the imperative path's document validation**, run in the worker;
nothing else does. What crosses, both ways, is **bytes** - transferred buffers, never
parsed on the main thread.

- **Admission charges bytes, before the request body or the document is read**: the
  commit path authenticates from the headers, learns the current document's size,
  reserves both inputs and the output against the fork's buffer budget, and only then
  reads. Excess waits a bounded time and is then rejected as `Throttled` (`429`).
- **The worker heap is a fixed size**, derived from the parse caps and not from the
  document, so no commit is refused or admitted on an estimate of its heap.
- **A worker death fails the dispatched commit as `TransientFailure`** - a provable
  no-op, so `409` on a commit. A worker out of heap on a document of 1 MB or more is
  `Throttled` (`429`) instead, since a retry cannot fix it. Queued commits run on a
  fresh worker.
- **Memory is capped per fork** (`config.S3_TABLES_MEM_FRACTION`): the worker heap, its
  index, and the documents in flight. One worker per process, created lazily, retired when idle.

*Long doc: [§8.1](s3-tables-design.md#81-structure)–[§8.3](s3-tables-design.md#83-the-worker-boundary).*

---

## 9. Authorization

Authorization happens **once, in the SDK**, never in a facade: identity policies
through `authorize_request_iam_policy_impl(req, action, table_bucket_name, 's3tables')`,
plus a **table-bucket ownership check**. The system owner and the table bucket's owner
are allowed; the owner's IAM users and assumed-role sessions only where their
identity policies allow the action;
everyone else is denied
([§9](s3-tables-design.md#9-authentication-and-authorization)).

| SDK operation | `s3tables:` action(s) |
|---|---|
| `get_catalog_config` | `GetTableBucket` |
| table-bucket CRUD | `CreateTableBucket` / `GetTableBucket` / `ListTableBuckets` / `DeleteTableBucket` |
| namespace CRUD | `CreateNamespace` / `GetNamespace` / `ListNamespaces` / `DeleteNamespace` |
| `create_table` | `CreateTable`, `PutTableData` |
| `load_table` | `GetTableMetadataLocation`, `GetTableData` |
| `get_table_info` | `GetTable`, `GetTableMetadataLocation` |
| `list_tables` / `delete_table` / `rename_table` | `ListTables` / `DeleteTable` / `RenameTable` |
| `commit_table` | `UpdateTableMetadataLocation`, `PutTableData`, `GetTableData` |
| `set_table_metadata_location` | `UpdateTableMetadataLocation` |
| encryption operations | the matching operation name |

**Two authorization points in this phase.** The catalog authorizes per table, against
`s3tables:` actions. The S3 data path authorizes per backing bucket, with ordinary S3
rules; there is no per-table check on object I/O. Access to table bytes over S3 is
limited to the system owner, the table-bucket owner and IAM users under it: there are
no resource policies, no bucket policy on the backing bucket, and no anonymous access.

**Catalog reads and writes of `metadata.json` run as the table bucket's owner**, after
the SDK authorizes `s3tables:GetTableData` or `PutTableData` for the caller.
**`ListTableBuckets` is scoped by account**: an IAM user sees its root account's table
buckets, when its policy allows the action.

**Rule:** no new grant path - table or table-bucket policies, a bucket policy on the
backing bucket, catalog-issued credentials, public exposure - ships before per-table
enforcement on the S3 path exists. Presigned S3 URLs remain supported; they carry only
the signer's own access.

**Deferred per-table enforcement** compiles table policies into a bucket policy on the
backing bucket at policy-write time
([§9.2](s3-tables-design.md#92-how-per-table-authorization-should-be-built-deferred)).

AWS dialect behaviours to adopt: `stage-create` → `400`; drop without purge → `400`;
multi-level namespaces → `400`; view endpoints → `501`; `metadata.json` over 50 MB →
`400`.

*Long doc: [§9](s3-tables-design.md#9-authentication-and-authorization), [§9.1](s3-tables-design.md#91-why-it-is-safe-to-ship-without-per-table-authorization-on-object-io), [§9.2](s3-tables-design.md#92-how-per-table-authorization-should-be-built-deferred).*

---

## 10. Security posture

- **Backing-bucket guards.** Configuration changes, deletion and rename of a backing
  bucket are refused on every path, S3 and management RPC - **its name is immutable**.
  Always on, keyed on a marker on the bucket's own record, never a catalog lookup; only
  `delete_table_bucket`'s internal path bypasses them
  ([§10](s3-tables-design.md#10-security-posture)).
- **Encryption.** Report `AES256`: the internal data path encrypts chunks with
  AES-256-GCM under a per-bucket master key. `aws:kms` and SSE-C are **rejected
  explicitly**, not recorded and ignored.
- **`NotImplemented` responses**, AWS-shaped, for every unimplemented S3Tables family.
- **Document scheduled snapshot expiry** as an operational requirement.
- **Scope the claim** in release notes: "S3 Tables API: table bucket, namespace and
  table management; table data access via the Iceberg REST endpoint" - not an
  unqualified "S3 Tables support".

*Long doc: [§10](s3-tables-design.md#10-security-posture).*

---

## 11. Test strategy

Budget goes to concurrency, crash safety and metadata conformance, not breadth: the
conditional update across forks and protocols, crash safety, error semantics as real
clients see them, protocol parity of validation, differential conformance against the
Apache Iceberg REST reference, and a client matrix over both protocols. The full list:
[§12](s3-tables-design.md#12-test-strategy).

---

## 12. Work breakdown

Stories, dependencies and the release gate:
[s3-tables-implementation-plan.md](s3-tables-implementation-plan.md). Estimates:
[§13](s3-tables-design.md#13-work-breakdown).

---

## 13. Risks and open questions

Risks and their mitigations: [§14](s3-tables-design.md#14-risks). Open questions:
[§15](s3-tables-design.md#15-open-questions).
