/* Copyright (C) 2026 NooBaa */
'use strict';

const crypto = require('node:crypto');
const config = require('../../../config');
const dbg = require('../../util/debug_module')(__filename);
const KeysSemaphore = require('../../util/keys_semaphore');
const errors = require('./s3_tables_errors');
const { S3TablesError } = errors;

/**
 * The declarative commit (design §7.1): read the pointer, admit, read the body and the
 * current `metadata.json`, transform in the worker, write a new uniquely named
 * `metadata.json`, swap the pointer on its version token.
 *
 * This module owns the order of those steps and the classification of every failure
 * (§7.2). It owns none of the I/O: the pointer store, the object reads and writes and
 * the worker are passed in, so the protocol is tested here against an in-memory store
 * that does a real compare-and-swap, and `s3_table_sdk.commit_table` (story 12b) wires
 * it to `BucketSpaceNB` and `object_sdk` running as the table bucket's owner (§7.1).
 *
 * ## The rule this file exists to keep
 *
 * **On a commit, only an unobserved swap is `CommitStateUnknown`.** Everything before
 * the swap is issued is a provable no-op and fails as something a client reads as
 * *definitely not committed* - `TransientFailure` for anything unexpected, `Throttled`
 * for admission. Everything after the swap is observed is the swap's own outcome.
 * {@link CommitPath#commit} has exactly one place that produces `CommitStateUnknown`.
 *
 * ## Decisions story 12 left to this call site (§8.3)
 *
 * - **Per-table serialization sits outside admission.** Same-fork commits to one table
 *   queue on a `KeysSemaphore(1)` *before* they read the pointer or charge the budget,
 *   so a queued commit holds no reservation, and when it runs it reads the state the
 *   previous one left - and fails its requirements before writing an orphan (§7.4).
 *   The wait is bounded by the admission timeout and refused as `Throttled`.
 * - **A pointer that moved while the commit waited for admission** - which, with the
 *   key lock outside, only another fork or pod can do - is re-read once admitted. The
 *   commit carries on against the new document when it fits the charge already taken,
 *   and fails as `CommitConflict` when it does not. No second admission, no loop: a
 *   table moving faster than a commit can be admitted is contended, and the client's
 *   retry is the right back-off.
 * - **The admission semaphore stays in `s3_tables_commit_worker_host.js`.** Its budget
 *   is what is left of one derivation that also sizes the worker heap and index, and
 *   this file only needs `admit(bytes, fn)`. Splitting the derivation across two
 *   modules would buy nothing at this call site.
 */

/**
 * The pointer record, as `table_api.get_table` returns it (story 6a).
 * @typedef {{
 *      _id: string,
 *      version_token: string,
 *      metadata_location?: string,
 *      metadata_etag?: string,
 *      table_uuid?: string,
 * }} TablePointer
 */

/**
 * The pointer store. `update_table_metadata_location` is the swap of story 6b: it
 * returns one of three outcomes or throws, and a throw means the outcome is unknown.
 * @typedef {{
 *      supports_table_pointer_swap?: boolean,
 *      update_table_metadata_location: (params: {
 *          table_id: string,
 *          expected_version_token: string,
 *          metadata_location: string,
 *          metadata_etag: string,
 *          table_uuid?: string,
 *      }) => Promise<{ outcome: 'swapped'|'not_swapped'|'no_such_table', version_token?: string }>,
 * }} PointerStore
 */

/**
 * Catalog object I/O on `metadata.json` files, run as the table bucket's owner. A
 * location is the full `s3://bucket/key`.
 *
 * - `stat` returns the object's size and ETag, or `null` when it does not exist.
 * - `read` returns the bytes only if the object's ETag is still `etag` - `If-Match`.
 *   On a mismatch or a missing object it throws `MetadataIntegrity`.
 * - `write` stores the bytes and returns the new object's ETag.
 *
 * Any other error from these is treated as a failure before the swap.
 * @typedef {{
 *      stat: (location: string) => Promise<{ size: number, etag: string } | null>,
 *      read: (location: string, etag: string) => Promise<Buffer>,
 *      write: (location: string, bytes: Buffer) => Promise<{ etag: string }>,
 * }} MetadataIO
 */

/**
 * What the commit path needs from `CommitWorkerHost`.
 * @typedef {{
 *      admit: <T>(bytes: number, fn: () => Promise<T>) => Promise<T>,
 *      transform: (p: { metadata_bytes: Buffer, commit_bytes: Buffer, ctx: object })
 *          => Promise<{ next_bytes: Buffer, header: { version: number, location: any, table_uuid: any } }>,
 *      max_commit_bytes: number,
 *      admission_timeout_ms: number,
 * }} CommitHost
 */

/**
 * Where commit counters go - the endpoint's Prometheus report in production.
 * @typedef {{ inc: (name: string, labels?: object, value?: number) => void }} CommitMetrics
 */

/**
 * The result of a commit. `metadata_bytes` are the worker's output, unparsed: the
 * facade splices them into its response (§7.1 step 9).
 * @typedef {{
 *      metadata_location: string,
 *      metadata_etag: string,
 *      version_token: string,
 *      metadata_bytes: Buffer,
 * }} CommitResult
 */

const METRIC_COMMIT_CONFLICTS = 's3_tables_commit_conflicts';
const METRIC_ORPHANED_WRITES = 's3_tables_orphaned_metadata_writes';
const METRIC_INTEGRITY_FAILURES = 's3_tables_metadata_integrity_failures';

const TABLE_LOCK_TIMEOUT_CODE = 'S3_TABLES_TABLE_LOCK_TIMEOUT';

/**
 * Where the catalog writes a table's `metadata.json` of the given version (§3.3):
 * `<table-location>/metadata/<5-digit version>-<uuid>.metadata.json`. The version is
 * cosmetic; the random UUID keeps two racing commits from writing the same key, which
 * is what lets the write go unconditioned and the swap decide.
 * @param {string} table_location the assigned location, no trailing slash
 * @param {number} version
 * @returns {string}
 */
function metadata_file_location(table_location, version) {
    if (!Number.isSafeInteger(version) || version < 0) {
        throw new TypeError(`metadata_file_location() requires a version, got ${String(version)}`);
    }
    return `${table_location}/metadata/${String(version).padStart(5, '0')}-${crypto.randomUUID()}.metadata.json`;
}

/** @param {any} err */
const is_semantic = err => err instanceof S3TablesError;

class CommitPath {

    /**
     * @param {{
     *      host: CommitHost,
     *      store: PointerStore,
     *      io: MetadataIO,
     *      metrics?: CommitMetrics,
     *      body_read_timeout_ms?: number,
     * }} params
     */
    constructor({ host, store, io, metrics, body_read_timeout_ms }) {
        this.host = host;
        this.store = store;
        this.io = io;
        this.metrics = metrics;
        // never longer than the admission timeout (§8.3): a reservation held by a slow
        // body must not outlast what a waiting commit is promised
        const body_timeout = body_read_timeout_ms ?? config.S3_TABLES_BODY_READ_TIMEOUT_MS;
        this.body_read_timeout_ms = Math.min(body_timeout, host.admission_timeout_ms);
        this._table_locks = new KeysSemaphore(1, {
            timeout: host.admission_timeout_ms,
            timeout_error_code: TABLE_LOCK_TIMEOUT_CODE,
        });
    }

    /**
     * Commit to one table.
     *
     * @param {{
     *      table_key: string,
     *      read_pointer: () => Promise<TablePointer>,
     *      build_ctx: (pointer: TablePointer) => object,
     *      body: import('./s3_tables_commit_body').CommitBody,
     * }} params
     *      `table_key` names the table for same-fork serialization - the resolved
     *      `bucket/namespace/name` is enough, since the lock is an optimization and not
     *      the correctness boundary (§7.1). `read_pointer` reads the pointer fresh,
     *      never from a cache, and throws `TableNotFound` itself. `build_ctx` returns
     *      the engine's commit context for that pointer (story 11) - without
     *      `previous_metadata_location`, which this adds.
     * @returns {Promise<CommitResult>}
     */
    async commit({ table_key, read_pointer, build_ctx, body }) {
        if (!this.store.supports_table_pointer_swap) {
            throw errors.unsupported_operation('this catalog store cannot commit: it has no conditional pointer swap');
        }
        try {
            return await this._table_locks.surround_key(table_key, () =>
                this._commit_locked({ read_pointer, build_ctx, body }));
        } catch (err) {
            if (err?.code === TABLE_LOCK_TIMEOUT_CODE) {
                throw errors.throttled(`waited over ${this.host.admission_timeout_ms} ms behind other commits to this table`);
            }
            if (err?.code === S3TablesError.MetadataIntegrity.code) {
                this._inc(METRIC_INTEGRITY_FAILURES);
                dbg.error('S3 Tables commit: metadata integrity failure', table_key, err.message, err.details);
            }
            throw err;
        }
    }

    /**
     * Steps 2-8 of §7.1, under the table's lock.
     * @param {{
     *      read_pointer: () => Promise<TablePointer>,
     *      build_ctx: (pointer: TablePointer) => object,
     *      body: import('./s3_tables_commit_body').CommitBody,
     * }} params
     * @returns {Promise<CommitResult>}
     */
    async _commit_locked({ read_pointer, build_ctx, body }) {
        const max_body = this.host.max_commit_bytes;
        // refused before admission: the size is already known and too big (§7.1 step 1)
        if (body.content_length !== undefined && body.content_length > max_body) {
            throw errors.invalid_request(`the commit request body exceeds the limit of ${max_body} bytes`);
        }

        const sized = await this._no_op_stage('pointer read', () => this._current(read_pointer));
        // the charge: the document and the body, before either is read. admit() doubles
        // it for the output (§8.3). No Content-Length - a chunked body - is charged the
        // most the reader will accept.
        const body_charge = body.content_length ?? max_body;
        const charge = sized.stat.size + body_charge;

        return this.host.admit(charge, async () => {
            // §8.3: the pointer may have moved while this commit waited
            const current = await this._no_op_stage('pointer re-read', () => this._recheck(read_pointer, sized));
            const { pointer } = current;

            const commit_bytes = await this._no_op_stage('body read', () =>
                body.read({ max_bytes: max_body, timeout_ms: this.body_read_timeout_ms }));
            const metadata_bytes = await this._no_op_stage('metadata fetch', () =>
                this.io.read(pointer.metadata_location, pointer.metadata_etag));

            const ctx = { ...build_ctx(pointer), previous_metadata_location: pointer.metadata_location };
            const { next_bytes, header } = await this._no_op_stage('transform', () =>
                this.host.transform({ metadata_bytes, commit_bytes, ctx }));

            const location = metadata_file_location(/** @type {any} */ (ctx).table_location, header.version);
            const { etag } = await this._no_op_stage('metadata write', () => this.io.write(location, next_bytes));

            const version_token = await this._swap(pointer, location, etag, header.table_uuid);
            return { metadata_location: location, metadata_etag: etag, version_token, metadata_bytes: next_bytes };
        });
    }

    /**
     * Read the pointer and stat the document it names. A pointer without a document is a
     * table created by S3Tables `CreateTable` with no metadata: a declarative commit
     * cannot reach it (§6.1.3), so it is not found.
     * @param {() => Promise<TablePointer>} read_pointer
     * @returns {Promise<{ pointer: TablePointer, stat: { size: number, etag: string } }>}
     */
    async _current(read_pointer) {
        const pointer = await read_pointer();
        if (!pointer.metadata_location) throw errors.table_not_found('the table has no metadata yet');
        const stat = await this.io.stat(pointer.metadata_location);
        // checked before admission and again by the If-Match on the read: a document that
        // is gone or replaced will fail anyway, so it should not wait for the budget first
        if (!stat) {
            throw errors.metadata_integrity('the current metadata.json is missing',
                { metadata_location: pointer.metadata_location });
        }
        // the charge is computed from it - a string here would concatenate, not add
        if (!Number.isSafeInteger(stat.size) || stat.size < 0) {
            throw new TypeError(`io.stat() returned a size that is not a byte count: ${String(stat.size)}`);
        }
        if (stat.etag !== pointer.metadata_etag) {
            throw errors.metadata_integrity('the current metadata.json was modified outside the catalog',
                { metadata_location: pointer.metadata_location });
        }
        return { pointer, stat };
    }

    /**
     * Once admitted, read the pointer again. Unchanged - carry on. Moved to a document
     * no larger than the one charged - carry on against it. Larger - the charge does not
     * cover it: `CommitConflict`, and the client retries.
     * @param {() => Promise<TablePointer>} read_pointer
     * @param {{ pointer: TablePointer, stat: { size: number, etag: string } }} sized
     */
    async _recheck(read_pointer, sized) {
        const pointer = await read_pointer();
        if (pointer.version_token === sized.pointer.version_token) return { pointer, stat: sized.stat };
        const now = await this._current(async () => pointer);
        if (now.stat.size > sized.stat.size) {
            this._inc(METRIC_COMMIT_CONFLICTS);
            throw errors.commit_conflict('the table changed while the commit waited for admission');
        }
        return now;
    }

    /**
     * The swap - the one step whose failure is not a provable no-op (§7.2). An outcome
     * that is not one of the three, and any throw, is `CommitStateUnknown`.
     * @param {TablePointer} pointer
     * @param {string} location
     * @param {string} etag
     * @param {string} [table_uuid]
     * @returns {Promise<string>} the new version token
     */
    async _swap(pointer, location, etag, table_uuid) {
        let reply;
        try {
            reply = await this.store.update_table_metadata_location({
                table_id: pointer._id,
                expected_version_token: pointer.version_token,
                metadata_location: location,
                metadata_etag: etag,
                table_uuid,
            });
        } catch (err) {
            dbg.error('S3 Tables commit: the swap outcome is unknown', pointer._id, location, err);
            throw errors.commit_state_unknown(undefined, { metadata_location: location, cause: String(err) });
        }
        switch (reply?.outcome) {
            case 'swapped':
                if (typeof reply.version_token !== 'string' || !reply.version_token) {
                    // committed, but the reply is unusable - the client must reload
                    throw errors.commit_state_unknown('the swap succeeded without a new version token',
                        { metadata_location: location });
                }
                return reply.version_token;
            case 'not_swapped':
                this._inc(METRIC_ORPHANED_WRITES);
                this._inc(METRIC_COMMIT_CONFLICTS);
                throw errors.commit_conflict(undefined, { orphaned_metadata_location: location });
            case 'no_such_table':
                this._inc(METRIC_ORPHANED_WRITES);
                throw errors.table_not_found('the table was deleted during the commit',
                    { orphaned_metadata_location: location });
            default:
                dbg.error('S3 Tables commit: unexpected swap reply', pointer._id, location, reply);
                throw errors.commit_state_unknown(undefined, { metadata_location: location });
        }
    }

    /**
     * Run a stage that comes before the swap. Its semantic errors pass through; anything
     * else is a provable no-op and becomes `TransientFailure` - `409` on a commit, which
     * the client reloads and retries (§7.2).
     * @template T
     * @param {string} stage
     * @param {() => Promise<T>} fn
     * @returns {Promise<T>}
     */
    async _no_op_stage(stage, fn) {
        try {
            return await fn();
        } catch (err) {
            if (is_semantic(err)) throw err;
            dbg.error(`S3 Tables commit: ${stage} failed`, err);
            throw errors.transient_failure(`the commit failed at ${stage}; nothing was committed`,
                { stage, cause: err?.message || String(err) });
        }
    }

    /** @param {string} name */
    _inc(name) {
        try {
            this.metrics?.inc(name);
        } catch (err) {
            dbg.warn('S3 Tables commit: failed to count', name, err);
        }
    }
}

/** @type {CommitMetrics|undefined} */
let endpoint_metrics;

/**
 * The endpoint's Prometheus report, loaded on first use so a unit test that never
 * counts does not load the reporting stack.
 * @returns {CommitMetrics}
 */
function default_metrics() {
    if (!endpoint_metrics) {
        const prom_reporting = require('../../server/analytic_services/prometheus_reporting');
        endpoint_metrics = prom_reporting.get_endpoint_report();
    }
    return endpoint_metrics;
}

// EXPORTS
exports.CommitPath = CommitPath;
exports.metadata_file_location = metadata_file_location;
exports.default_metrics = default_metrics;
exports.METRIC_COMMIT_CONFLICTS = METRIC_COMMIT_CONFLICTS;
exports.METRIC_ORPHANED_WRITES = METRIC_ORPHANED_WRITES;
exports.METRIC_INTEGRITY_FAILURES = METRIC_INTEGRITY_FAILURES;
