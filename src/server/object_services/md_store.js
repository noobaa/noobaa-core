/* Copyright (C) 2016 NooBaa */
/*eslint max-lines: ["error", 3700]*/
'use strict';

/** @typedef {typeof import('../../sdk/nb')} nb */

const _ = require('lodash');
const assert = require('assert');
const moment = require('moment');
const mongodb = require('mongodb');
const mime = require('mime-types');

const dbg = require('../../util/debug_module')(__filename);
const db_client = require('../../util/db_client');
const { decode_json, escapeLiteral } = require('../../util/postgres_client.js');

const aggregate_functions = require('../../util/aggregate_functions');
const object_md_schema = require('./schemas/object_md_schema');
const object_md_indexes = require('./schemas/object_md_indexes');
const object_part_schema = require('./schemas/object_part_schema');
const object_part_indexes = require('./schemas/object_part_indexes');
const object_multipart_schema = require('./schemas/object_multipart_schema');
const object_multipart_indexes = require('./schemas/object_multipart_indexes');
const data_chunk_schema = require('./schemas/data_chunk_schema');
const data_chunk_indexes = require('./schemas/data_chunk_indexes');
const data_block_schema = require('./schemas/data_block_schema');
const data_block_indexes = require('./schemas/data_block_indexes');
const quota_usage_schema = require('./schemas/quota_usage_schema');
const config = require('../../../config');
const COMMON_CONSTANTS = require('../../common/constants');


// const sql_or_conditions = (...conditions) => conditions.filter(Boolean).join(' OR ');
const sql_and_conditions = (...conditions) => conditions.filter(Boolean).join(' AND ');

/**
 * Build parameterized SQL filter conditions for S3 lifecycle rule filters
 * (prefix, object size, tags). All conditions are ANDed per the S3 spec.
 *
 * @param {{prefix?: string, size_less?: number, size_greater?: number, tags?: Array<{key: string, value: string}>}} filters
 * @param {number} start_idx - next available parameterized query index ($N)
 * @returns {{conditions: string[], values: any[], next_idx: number}}
 */
function build_lifecycle_filter_conditions(filters, start_idx) {
    const conditions = [];
    const values = [];
    let idx = start_idx;

    if (filters.prefix) {
        conditions.push(`data->>'key' LIKE $${idx}`);
        const escaped = filters.prefix.replace(/%/g, '\\%').replace(/_/g, '\\_');
        values.push(escaped + '%');
        idx += 1;
    }
    if (filters.size_greater !== undefined && filters.size_greater !== null) {
        conditions.push(`(data->>'size')::BIGINT > $${idx}`);
        values.push(filters.size_greater);
        idx += 1;
    }
    if (filters.size_less !== undefined && filters.size_less !== null) {
        conditions.push(`(data->>'size')::BIGINT < $${idx}`);
        values.push(filters.size_less);
        idx += 1;
    }
    if (filters.tags && filters.tags.length) {
        conditions.push(`data->'tagging' @> $${idx}::jsonb`);
        values.push(JSON.stringify(filters.tags));
        idx += 1;
    }
    return { conditions, values, next_idx: idx };
}

class MDStore {

    constructor(test_suffix = '') {
        this._test_suffix = test_suffix;
        this._postgres_pool = 'md';

        this._objects = db_client.instance().define_collection({
            name: 'objectmds' + test_suffix,
            schema: object_md_schema,
            db_indexes: object_md_indexes,
            postgres_pool: this._postgres_pool,
            // Every startup: replace generated trigger bodies even when the triggers already exist.
            init_function: () => this._install_quota_functions(),
        });
        this._multiparts = db_client.instance().define_collection({
            name: 'objectmultiparts' + test_suffix,
            schema: object_multipart_schema,
            db_indexes: object_multipart_indexes,
            postgres_pool: this._postgres_pool,
        });
        this._parts = db_client.instance().define_collection({
            name: 'objectparts' + test_suffix,
            schema: object_part_schema,
            db_indexes: object_part_indexes,
            postgres_pool: this._postgres_pool,
        });
        this._chunks = db_client.instance().define_collection({
            name: 'datachunks' + test_suffix,
            schema: data_chunk_schema,
            db_indexes: data_chunk_indexes,
            postgres_pool: this._postgres_pool,
        });
        this._blocks = db_client.instance().define_collection({
            name: 'datablocks' + test_suffix,
            schema: data_block_schema,
            db_indexes: data_block_indexes,
            postgres_pool: this._postgres_pool,
        });
        this._quota_usage = db_client.instance().define_native_table({
            name: 'quotausages' + test_suffix,
            schema: quota_usage_schema,
            postgres_pool: this._postgres_pool,
        });
        this._sequences = db_client.instance().define_sequence({
            name: 'mdsequences' + test_suffix,
            postgres_pool: this._postgres_pool,
        });
    }

    /**
     * @returns {MDStore}
     */
    static instance() {
        if (!MDStore._instance) MDStore._instance = new MDStore();
        return MDStore._instance;
    }

    make_md_id(id_str) {
        return make_md_id(id_str);
    }

    make_md_id_from_time(time, zero_suffix) {
        const hex_time = Math.floor(time / 1000).toString(16);
        assert(hex_time.length <= 8);
        const padded_hex_time = '0'.repeat(8 - hex_time.length) + hex_time;
        let suffix;
        if (zero_suffix) {
            suffix = '0'.repeat(16);
        } else {
            suffix = String(new mongodb.ObjectId()).slice(8, 24);
        }
        const hex_id = padded_hex_time + suffix;
        assert(padded_hex_time.length === 8);
        assert(suffix.length === 16);
        assert(hex_id.length === 24);
        assert(parseInt(padded_hex_time, 16) === Math.floor(time / 1000));
        return new mongodb.ObjectId(hex_id);
    }

    is_valid_md_id(id_str) {
        return mongodb.ObjectId.isValid(id_str);
    }

    is_err_duplicate_key(err) {
        return db_client.instance().is_err_duplicate_key(err);
    }

    //////////////////
    // BUCKET QUOTA //
    //////////////////

    /**
     * Delete the all the scope related shard from quotausage schema 
     * @param {nb.ID|string} scope_id
     * @param {nb.ID|string} scope_type
     */
    async delete_quota_usage(scope_id, scope_type = 'bucket') {
        try {
            return await db_client.instance().executeSQL(
                `DELETE FROM ${this._quota_usage.name} WHERE scope_type = $1 AND scope_id = $2`,
                [String(scope_type), String(scope_id)],
                { preferred_pool: this._postgres_pool }
            );
        } catch (err) {
            dbg.error('delete_quota_usage failed', err);
            throw err;
        }
    }

    /**
     * Generated function bodies. CREATE OR REPLACE FUNCTION only, no lock on the tables.
     * Shard count comes from config. Readers sum every shard, so changing it is safe.
     * skip_init: this also runs from the objectmds init_function, which is that init.
     */
    async _install_quota_functions() {
        const suffix = this._objects.name.slice('objectmds'.length);
        await this._objects.single_query(
            'SELECT install_quota_functions($1, $2)',
            [suffix, config.QUOTA_USAGE_SHARDS],
            undefined,
            true,
        );
    }

    /**
     * Returns true only if every trigger in trigger_names exists on the given table.
     * @param {any} table PostgresTable
     * @param {string[]} trigger_names
     * @returns {Promise<boolean>}
     */
    async _quota_triggers_exist(table, trigger_names) {
        const res = await table.single_query(
            'SELECT tgname FROM pg_trigger WHERE tgrelid = $1::regclass AND tgname = ANY($2::text[])',
            [table.name, trigger_names],
            undefined,
            true,
        );
        return res.rowCount === trigger_names.length;
    }

    async create_quota_trigger() {
        try {
            const objects_triggers = ['objectmds_quota_ins', 'objectmds_quota_upd', 'objectmds_quota_del'];
            const multiparts_triggers = ['objectmultiparts_quota_ins', 'objectmultiparts_quota_upd'];
            const objs_ok = await this._quota_triggers_exist(this._objects, objects_triggers);
            const mps_ok = await this._quota_triggers_exist(this._multiparts, multiparts_triggers);
            // Return when both objectmds and objectmultiparts triggers already exist.
            if (objs_ok && mps_ok) return;
            // The functions must exist before CREATE TRIGGER references them.
            await this._install_quota_functions();
            if (!objs_ok) {
                await this._objects.single_query(
                    'SELECT install_objectmds_quota_trigger($1)',
                    [this._objects.name],
                    undefined,
                    true,
                );
            }
            if (!mps_ok) {
                await this._multiparts.single_query(
                    'SELECT install_objectmultiparts_quota_trigger($1)',
                    [this._multiparts.name],
                    undefined,
                    true,
                );
            }
        } catch (err) {
            dbg.error('create_quota_trigger failed', err);
            throw err;
        }
    }

    /**
     * used_bytes includes simple-object sizes from the objectmds trigger and
     * multipart part sizes from the objectmultiparts trigger. Completing a
     * multipart object adds only used_objects. Deleting it releases data.size
     * from the objectmds trigger.
     * Values are returned as decimal integer strings (Postgres bigint/numeric) so
     * they stay exact above Number.MAX_SAFE_INTEGER. Use BigInt() to do math on them.
     * @param {nb.ID|string} scope_id
     * @param {string| undefined} scope_type
     * @returns {Promise<{used_bytes: string, used_objects: string}>}
     */
    async get_quota_usage(scope_id, scope_type = 'bucket') {
        const row = await this.find_bucket_quota_row(scope_id, scope_type);
        if (!row) {
            dbg.log1('MDStore.get_usage: no usage row found', String(scope_id));
            return { used_bytes: '0', used_objects: '0' };
        }
        return {
            used_bytes: String(row.used_bytes ?? '0'),
            used_objects: String(row.used_objects ?? '0'),
        };
    }

    /**
     * Sums used_bytes / used_objects over all shard rows of scope_type + scope_id.
     * Returns null when no shard row exists.
     * quotausages uses native columns — bypass the JSONB ORM path.
     * @param {nb.ID|string} scope_id
     * @param {string} scope_type
     * @returns {Promise<{used_bytes: string, used_objects: string}|null>}
     */
    async find_bucket_quota_row(scope_id, scope_type) {
        const res = await db_client.instance().executeSQL(
            `SELECT COALESCE(SUM(used_bytes), 0) AS used_bytes,
                    COALESCE(SUM(used_objects), 0) AS used_objects
             FROM ${this._quota_usage.name}
             WHERE scope_type = $1 AND scope_id = $2`,
             [scope_type, String(scope_id)],
            { preferred_pool: this._postgres_pool }
        );
        return res.rowCount ? res.rows[0] : null;
    }

    /////////////
    // OBJECTS //
    /////////////


    async insert_object(info) {
        this._objects.validate(info);
        return this._objects.insertOne(info);
    }

    /**
     * All mapping inserts in a single batched transaction (BEGIN + INSERTs + COMMIT)
     * to reduce WAL flushes. Optionally includes the object row (deferred simple upload)
     * or the multipart row (deferred per-part multipart upload) in the same transaction.
     * @param {Object} params
     * @param {any} [params.object_md]
     * @param {any} [params.multipart_md]
     * @param {any[]} [params.chunks]
     * @param {any[]} [params.parts]
     * @param {any[]} [params.blocks]
     */
    async insert_mappings_in_transaction({ object_md, multipart_md, chunks, parts, blocks }) {
        const entries = [];
        if (object_md) entries.push({ table: this._objects, docs: [object_md] });
        if (multipart_md) entries.push({ table: this._multiparts, docs: [multipart_md] });
        if (chunks && chunks.length) entries.push({ table: this._chunks, docs: chunks });
        if (parts && parts.length) entries.push({ table: this._parts, docs: parts });
        if (blocks && blocks.length) entries.push({ table: this._blocks, docs: blocks });
        if (!entries.length) return;

        const bulk = db_client.instance().initializeMultiTableBulkOp({ pool_name: this._postgres_pool });
        bulk.insert_many(entries);
        const res = await bulk.execute();
        if (!res.ok) {
            throw res.err || new Error('insert_mappings_in_transaction: bulk insert failed');
        }
    }

    /**
     * Soft-delete an existing object then insert a new object + deferred mappings
     * in a single batched transaction (one round trip).
     * Accepts either delete_obj_id (by id) or bucket_id + key (by key) for the soft-delete.
     * When using bucket_id + key the separate find_object_null_version lookup is eliminated.
     */
    async delete_and_insert_deferred({ delete_obj_id, bucket_id, key, object_md, chunks, parts, blocks }) {
        const bulk = db_client.instance().initializeMultiTableBulkOp({ pool_name: this._postgres_pool });
        const deleted_json = JSON.stringify({ deleted: new Date().toISOString(), version_past: true });
        if (delete_obj_id) {
            bulk.add_query(
                `UPDATE ${this._objects.name} SET data = data || ${escapeLiteral(deleted_json)}::jsonb` +
                ` WHERE _id = ${escapeLiteral(String(delete_obj_id))}` +
                ` AND (data->'deleted' IS NULL OR data->'deleted' = 'null'::jsonb)`
            );
        } else if (bucket_id && key) {
            bulk.add_query(
                `UPDATE ${this._objects.name} SET data = data || ${escapeLiteral(deleted_json)}::jsonb` +
                ` WHERE data->>'bucket' = ${escapeLiteral(String(bucket_id))}` +
                ` AND data->>'key' = ${escapeLiteral(key)}` +
                ` AND (data->'deleted' IS NULL OR data->'deleted' = 'null'::jsonb)` +
                ` AND (data->'upload_started' IS NULL OR data->'upload_started' = 'null'::jsonb)` +
                ` AND (data->'version_enabled' IS NULL OR data->'version_enabled' = 'null'::jsonb)`
            );
        }
        bulk.insert_many([
            { table: this._objects, docs: [object_md] },
            ...(chunks && chunks.length ? [{ table: this._chunks, docs: chunks }] : []),
            ...(parts && parts.length ? [{ table: this._parts, docs: parts }] : []),
            ...(blocks && blocks.length ? [{ table: this._blocks, docs: blocks }] : []),
        ]);
        const res = await bulk.execute();
        if (!res.ok) {
            throw res.err || new Error('delete_and_insert_deferred: bulk operation failed');
        }
    }

    /**
     * complete-object finalization of its multiparts, folded into a single BEGIN/COMMIT
     * (previously a set of parallel standalone statements):
     * - resequence/commit the used parts (parts_updates)
     * - clear "uncommitted" on the used multiparts
     * - soft-delete the unused parts and unused multiparts
     * Chunk dereferencing stays in the caller - it must read which chunks became
     * unreferenced only after these part deletions commit.
     */
    async complete_multiparts_in_transaction({ parts_updates, used_multipart_ids, unused_parts, unused_multiparts }) {
        const bulk = db_client.instance().initializeMultiTableBulkOp({ pool_name: this._postgres_pool });
        const delete_date = new Date();
        for (const update of parts_updates || []) {
            bulk.update_many(this._parts, { _id: update._id }, compact_updates(update.set_updates, update.unset_updates));
        }
        if (used_multipart_ids?.length) {
            bulk.update_many(this._multiparts, { _id: { $in: used_multipart_ids } }, compact_updates(undefined, { uncommitted: 1 }));
        }
        if (unused_parts?.length) {
            bulk.update_many(this._parts, { _id: { $in: db_client.instance().uniq_ids(unused_parts, '_id') } }, { $set: { deleted: delete_date } });
        }
        if (unused_multiparts?.length) {
            bulk.update_many(this._multiparts, { _id: { $in: db_client.instance().uniq_ids(unused_multiparts, '_id') } }, { $set: { deleted: delete_date } });
        }
        if (!bulk.length) return;
        const res = await bulk.execute();
        if (!res.ok) throw res.err || new Error('complete_multiparts_in_transaction: bulk operation failed');
    }

    async update_object_by_id(obj_id, set_updates, unset_updates, inc_updates) {
        dbg.log1('update_object_by_id:', obj_id, compact_updates(set_updates, unset_updates, inc_updates));
        const res = await this._objects.updateOne({ _id: obj_id },
            compact_updates(set_updates, unset_updates, inc_updates)
        );
        db_client.instance().check_update_one(res, 'object');
    }

    /**
     * Write lock settings in one DB update.
     * Returns false if DB retention blocks the change (e.g. shorter date without bypass).
     */
    async update_object_lock_settings_atomic(obj_id, lock_settings, {
        bypass_governance = false,
        clear_retention = false,
    } = {}) {
        // Paths into the JSON stored on the object row.
        const ret = `data->'lock_settings'->'retention'`;
        const db_date = `(${ret}->>'retain_until_date')::timestamptz`;
        const db_mode = `${ret}->>'mode'`;

        // True when there is no useful retention on the row right now.
        const no_retention =
            `(${ret} IS NULL OR ${ret} = 'null'::jsonb OR ${db_date} <= CURRENT_TIMESTAMP)`;

        // True when caller may shorten GOVERNANCE retention.
        const can_bypass =
            `(${bypass_governance ? 'TRUE' : 'FALSE'} AND ${db_mode} = 'GOVERNANCE')`;

        let set_sql;
        let allowed;

        if (clear_retention) {
            // Removing retention: only if unlocked, expired, or GOVERNANCE + bypass.
            allowed = `(${no_retention} OR ${can_bypass})`;
            set_sql = lock_settings
                ? `data = jsonb_set(data, '{lock_settings}', ${escapeLiteral(JSON.stringify(lock_settings))}::jsonb, true)`
                : `data = data - 'lock_settings'`;
        } else {
            const mode = lock_settings.retention.mode;
            const date = new Date(lock_settings.retention.retain_until_date).toISOString();
            const mode_lit = escapeLiteral(mode);
            const date_lit = escapeLiteral(date);

            // Longer or same retain-until date is always OK for the date check.
            const date_ok = `${date_lit}::timestamptz >= ${db_date}`;

            // Active COMPLIANCE must stay COMPLIANCE (cannot switch to GOVERNANCE).
            const compliance_mode_ok =
                `NOT (${db_mode} = 'COMPLIANCE' AND ${db_date} > CURRENT_TIMESTAMP AND ${mode_lit} <> 'COMPLIANCE')`;

            // Allow if: no retention, or (date OK and mode OK), or GOVERNANCE bypass.
            allowed = `(${no_retention} OR (${date_ok} AND ${compliance_mode_ok}) OR ${can_bypass})`;

            const new_lock = {
                ...lock_settings,
                retention: { mode, retain_until_date: date },
            };
            set_sql =
                `data = jsonb_set(data, '{lock_settings}', ${escapeLiteral(JSON.stringify(new_lock))}::jsonb, true)`;
        }

        const res = await this._objects.single_query(
            `UPDATE ${this._objects.name} SET ${set_sql}` +
            ` WHERE _id = ${escapeLiteral(String(obj_id))}` +
            ` AND (data->'deleted' IS NULL OR data->'deleted' = 'null'::jsonb)` +
            ` AND ${allowed}` +
            ` RETURNING _id`
        );
        return Boolean(res && res.rowCount === 1);
    }

    /**
     * Finds a single object matching the given filter and applies the specified updates.
     *
     * @param {Object} filter - A query object selecting the object document to update.
     * @param {Object} [set_updates] - Fields to set on the matched object.
     * @param {Object} [unset_updates] - Fields to remove from the matched object.
     * @param {Object} [inc_updates] - Numeric fields to increment on the matched object.
     * @returns {Promise<void>} A promise that resolves when the update has been applied or rejects if no object was updated.
     */
    async find_and_update_object(filter, set_updates, unset_updates, inc_updates) {
        dbg.log1('find_and_update_object:', compact_updates(set_updates, unset_updates, inc_updates));
        const res = await this._objects.updateOne(filter,
            compact_updates(set_updates, unset_updates, inc_updates)
        );
        db_client.instance().check_update_one(res, 'object');
    }

    /**
     * @param {nb.ID[]} object_ids
     * @param {Object} [set_updates]
     * @param {Object} [unset_updates]
     */
    async update_objects_by_ids(object_ids, set_updates, unset_updates) {
        if (!object_ids || !object_ids.length) return;
        dbg.log0('update_object_by_id:', object_ids.join(','), compact_updates(set_updates, unset_updates));
        await this._objects.updateMany({
            _id: {
                $in: object_ids
            }
        }, compact_updates(set_updates, unset_updates));
    }

    /**
     * @param {nb.ID} obj_id
     * @returns {Promise<nb.ObjectMD>}
     */
    async find_object_by_id(obj_id) {
        return this._objects.findOne({ _id: obj_id });
    }

    /**
     * @param {nb.ID[]} obj_ids
     * @returns {Promise<nb.ObjectMD[]>}
     */
    async find_objects_by_id(obj_ids) {
        return this._objects.find({ _id: { $in: obj_ids } });
    }

    /**
     * populate a certain doc path which contains object ids to another collection
     * @template {{}} T
     * @param {T[]} docs
     * @param {string} doc_path
     * @param {Object} [fields]
     * @returns {Promise<T[]>}
     */
    async populate_objects(docs, doc_path, fields) {
        return db_client.instance().populate(docs, doc_path, this._objects, fields);
    }

    async find_object_latest(bucket_id, key) {
        return this._objects.findOne({
            // index fields:
            bucket: bucket_id,
            key,
            version_past: null,
            // partialFilterExpression:
            deleted: null,
            upload_started: null,
        }, {
            sort: { bucket: 1, key: 1, version_past: 1 },
        });
    }

    async find_object_null_version(bucket_id, key) {
        return this._objects.findOne({
            // index fields:
            bucket: bucket_id,
            key,
            version_enabled: null,
            // partialFilterExpression:
            deleted: null,
            upload_started: null,
        }, {
            sort: { bucket: 1, key: 1 },
        });
    }

    async find_object_or_upload_null_version(bucket_id, key) {
        return this._objects.findOne({
            // index fields:
            bucket: bucket_id,
            key,
            version_enabled: null,
            // partialFilterExpression:
            deleted: null,
        }, {
            sort: { bucket: 1, key: 1 },
        });
    }

    async find_object_by_version(bucket_id, key, version_seq) {
        return this._objects.findOne({
            // index fields:
            bucket: bucket_id,
            key,
            version_seq,
            // partialFilterExpression:
            deleted: null,
            upload_started: null,
        }, {
            sort: { bucket: 1, key: 1, version_seq: -1 },
        });
    }

    async find_object_prev_version(bucket_id, key) {
        return this._objects.findOne({
            // index fields:
            bucket: bucket_id,
            key: key,
            // partialFilterExpression:
            deleted: null,
            upload_started: null,
            // scan:
            // `version_past: null` is limited to 1 because latest_version_index is unique,
            // so worst case we scan 2 docs before we find one with `version_past: true`
            version_past: true,
        }, {
            sort: { bucket: 1, key: 1, version_seq: -1 },
        });
    }

    // 2, 3
    async remove_object_and_unset_latest(obj) {
        const res = await this._objects.updateOne({
            _id: obj._id,
            deleted: null
        }, {
            $set: {
                deleted: new Date(),
                version_past: true,
            },
        });
        db_client.instance().check_update_one(res, 'object');
    }

    async remove_objects_and_unset_latest(objs) {
        if (!objs || !objs.length) return;

        await this._objects.updateMany({
            _id: {
                $in: objs.map(obj => obj._id),
            }
        }, {
            $set: {
                deleted: new Date(),
                version_past: true,
            },
        });
    }

    /**
     *
     * @param {{
     *  bucket_id: string,
     *  prefix?: string,
     *  days_after_initiation: number,
     *  size_less?: number,
     *  size_greater?: number,
     *  tags?: Array<string>,
     *  limit: number
     * }} config
     */
    async remove_pending_multiparts({
        bucket_id,
        prefix,
        days_after_initiation,
        size_less,
        size_greater,
        tags,
        limit,
    }) {
        const table_name = this._objects.name;

        function convert_mongoid_to_timestamp_sql(field) {
            return `(('x' || substring(${field} FROM 1 FOR 8))::bit(32)::bigint)`;
        }

        const sql_condition0 = prefix ? `data->>'key' LIKE '${prefix}%'` : "";
        const sql_condition1 = size_less === undefined ? "" : `data->>'size' < ${size_less}`;
        const sql_condition2 = size_greater === undefined ? "" : `data->>'size' > ${size_greater}`;
        const sql_condition3 = tags && tags.length ? `ranked.tags @> '${JSON.stringify(tags)}'::jsonb` : "";

        const query = `
            UPDATE ${table_name}
            SET data = jsonb_set(data, '{deleted}', to_jsonb($1::text), true)
            WHERE
                ${sql_and_conditions(
                    `data->>'bucket' = '${bucket_id}'`,
                    `(data->'deleted' IS NULL OR data->'deleted' = 'null'::jsonb)`,
                    `data ? 'upload_started'`,
                    `(EXTRACT(EPOCH FROM NOW()) - ${convert_mongoid_to_timestamp_sql("data->>'upload_started'")}) / 86400 > ${days_after_initiation}`,
                    sql_condition0, sql_condition1, sql_condition2, sql_condition3,
                )};`;

        dbg.log1('[remove_pending_multiparts] generated query:', query);
        const result = await db_client.instance().executeSQL(query, [new Date()], { preferred_pool: this._postgres_pool });
        return result.rowCount;
    }

    /**
     *
     * @param {{
     *  bucket_id: string,
     *  noncurrent_days: number,
     *  prefix?: string,
     *  newer_noncurrent_versions?: number,
     *  size_less?: number,
     *  size_greater?: number,
     *  tags?: Array<string>,
     *  limit: number
     * }} config
     */
    async remove_noncurrent_versions({
        bucket_id,
        noncurrent_days,
        prefix,
        newer_noncurrent_versions,
        size_less,
        size_greater,
        tags,
        limit,
    }) {
        const table_name = this._objects.name;

        if (noncurrent_days === undefined) throw new Error('noncurrent_days is required');

        const sql_condition0 = prefix ? `data->>'key' LIKE '${prefix}%'` : "";
        const sql_condition1 = `(successor_time IS NOT NULL AND (CURRENT_TIMESTAMP - successor_time) >= interval '${noncurrent_days} days')`;
        const sql_condition2 = newer_noncurrent_versions ? `(rn > (${newer_noncurrent_versions} + 1))` : "";

        const sql_condition3 = size_less === undefined ? "" : `data->>'size' < ${size_less}`;
        const sql_condition4 = size_greater === undefined ? "" : `data->>'size' > ${size_greater}`;
        const sql_condition5 = tags && tags.length ? `ranked.tags @> '${JSON.stringify(tags)}'::jsonb` : "";
        // Object Lock filter for this bulk lifecycle UPDATE (same SQL path that already
        // filters by age/prefix/size/tags). Soft-delete only unlocked versions: skip
        // legal hold ON and any retention whose retain_until_date is still in the future.
        // Mode is not checked — any active retention date blocks delete. No governance bypass.
        const sql_condition_unlocked = `(
            (ranked.lock_settings IS NULL OR ranked.lock_settings = 'null'::jsonb)
            OR (
                (ranked.lock_settings->'legal_hold'->>'status' IS DISTINCT FROM 'ON')
                AND (
                    ranked.lock_settings->'retention' IS NULL
                    OR ranked.lock_settings->'retention' = 'null'::jsonb
                    OR (ranked.lock_settings->'retention'->>'retain_until_date')::timestamptz <= CURRENT_TIMESTAMP
                )
            )
        )`;

        const sql_limit = limit === undefined ? "" : `LIMIT ${limit}`;

        const query = `
            WITH ranked AS (
                SELECT
                    _id,
                    (data->>'size')::BIGINT AS size,
                    data->'tagging' AS tags,
                    data->'lock_settings' AS lock_settings,
                    ROW_NUMBER() OVER (
                        PARTITION BY data->>'key'
                        ORDER BY (data->>'version_seq')::BIGINT DESC
                    ) AS rn,
                    LEAD((data->>'create_time')::timestamptz) OVER (
                        PARTITION BY data->>'key'
                        ORDER BY (data->>'version_seq')::BIGINT
                    ) AS successor_time
                FROM ${table_name}
                WHERE
                    ${sql_and_conditions(
                        `data->>'bucket' = '${bucket_id}'`,
                        sql_condition0,
                        `(data->'deleted' IS NULL OR data->'deleted' = 'null'::jsonb)`
                    )}
            )
            UPDATE ${table_name}
            SET data = jsonb_set(data, '{deleted}', to_jsonb($1::text), true)
            WHERE _id IN (
                SELECT ranked._id FROM ranked
                WHERE
                    ${sql_and_conditions(
                        sql_condition1, sql_condition2,
                        sql_condition3, sql_condition4, sql_condition5,
                        sql_condition_unlocked,
                    )}
                ${sql_limit}
            );`;

        dbg.log1('[remove_noncurrent_versions] generated query:', query);
        const result = await db_client.instance().executeSQL(query, [new Date()], { preferred_pool: this._postgres_pool });
        return result.rowCount;
    }

    /**
     *
     * @param {{
     *  bucket_id: string,
     *  prefix?: string,
     *  size_less?: number,
     *  size_greater?: number,
     *  tags?: Array<string>,
     *  limit: number
     * }} config
     *
     * @returns {Promise<number>}
     */
    async delete_orphaned_delete_marker({
        bucket_id,
        prefix,
        size_less,
        size_greater,
        tags,
        limit,
    }) {
        const table_name = this._objects.name;

        const sql_condition0 = prefix ? `data->>'key' LIKE '${prefix}%'` : "";
        const sql_condition1 = size_less === undefined ? "" : `data->>'size' < ${size_less}`;
        const sql_condition2 = size_greater === undefined ? "" : `data->>'size' > ${size_greater}`;
        const sql_condition3 = tags && tags.length ? `data->'tagging' @> '${JSON.stringify(tags)}'::jsonb` : "";

        const sql_limit = limit === undefined ? "" : `LIMIT ${limit}`;

        const query = `
        DELETE FROM ${table_name}
        WHERE ctid in (
            SELECT ctid
            FROM ${table_name} t1
            WHERE ${sql_and_conditions(
                `t1.data->>'bucket' = '${bucket_id}'`,
                `(t1.data->'deleted' IS NULL OR t1.data->'deleted' = 'null'::jsonb)`,
                `t1.data->>'delete_marker' IS NOT NULL`,
                `(t1.data->'version_past' IS NULL OR t1.data->'version_past' = 'null'::jsonb)`,
                `NOT EXISTS (
                    SELECT 1
                    FROM ${table_name} t2
                    WHERE t2.data->>'bucket' = t1.data->>'bucket'
                        AND t2.data->>'key' = t1.data->>'key'
                        AND t2._id <> t1._id
                        AND (
                            (t2.data->'deleted' IS NULL OR t2.data->'deleted' = 'null'::jsonb) -- is not deleted
                            OR t2.data->>'delete_marker' IS NOT NULL -- is a delete marker
                        )
                )`,
                sql_condition0, sql_condition1, sql_condition2, sql_condition3
            )}
            ${sql_limit}
        );`;

        dbg.log1('[delete_orphaned_delete_marker] generated query:', query);
        const result = await db_client.instance().executeSQL(query, [], { preferred_pool: this._postgres_pool });
        return result.rowCount;
    }

    // 2, 3, 4
    async remove_object_move_latest(old_latest_obj, new_latest_obj) {
        const bulk = this._objects.initializeOrderedBulkOp();
        bulk.find({ _id: old_latest_obj._id, deleted: null })
            .updateOne({ $set: { deleted: new Date(), version_past: true } });
        bulk.find({ _id: new_latest_obj._id, deleted: null })
            .updateOne({ $unset: { version_past: true } });
        const res = await bulk.execute();
        if (!res.ok || res.nMatched !== 2 || res.nModified !== 2) {
            dbg.error('remove_object_move_latest: partial bulk update',
                _.clone(res), old_latest_obj, new_latest_obj);
            throw res.err || new Error('remove_object_move_latest: partial bulk update');
        }
    }

    async _delete_marker_from_obj(obj, version_enabled, triggers) {
        const version_seq = await this.alloc_object_version_seq();
        const delete_marker = {
            _id: MDStore.instance().make_md_id(),
            system: obj.system,
            bucket: obj.bucket,
            key: obj.key,
            content_type: obj.content_type || mime.lookup(obj.key) || 'application/octet-stream',
            delete_marker: true,
            create_time: new Date(),
            version_seq,
        };
        if (version_enabled) delete_marker.version_enabled = true;
        // Caller passes the bucket's current quota triggers. Do not copy obj.triggers:
        // the source row may predate strict quota, or the bucket may no longer be strict.
        if (triggers) delete_marker.triggers = triggers;
        return delete_marker;
    }

    async insert_object_delete_marker(obj, triggers) {
        const delete_marker = await this._delete_marker_from_obj(obj, obj.version_enabled, triggers);
        await MDStore.instance().insert_object(delete_marker);
        return delete_marker;
    }

    async insert_object_delete_marker_move_latest(obj, version_enabled, triggers) {
        const delete_marker = await this._delete_marker_from_obj(obj, version_enabled, triggers);
        const bulk = this._objects.initializeOrderedBulkOp();
        bulk.find({ _id: obj._id, deleted: null })
            .updateOne({ $set: { version_past: true } });
        bulk.insert(delete_marker);
        const res = await bulk.execute();
        if (!res.ok || res.nMatched !== 1 || res.nModified !== 1 || res.nInserted !== 1) {
            dbg.error('insert_object_delete_marker_move_latest: partial bulk update',
                _.clone(res), obj, delete_marker);
            throw res.err || new Error('insert_object_delete_marker_move_latest: partial bulk update');
        }
        return delete_marker;
    }

    /**
     * @param {Object} params
     * @param {nb.ObjectMD} params.unmark_obj
     * @param {nb.ObjectMD} params.put_obj
     * @param {Object} [params.set_updates]
     * @param {Object} [params.unset_updates]
     * @returns {Promise<void>}
     */
    async complete_object_upload_latest_mark_remove_current({
        unmark_obj,
        put_obj,
        set_updates,
        unset_updates,
    }) {
        const bulk = this._objects.initializeOrderedBulkOp();
        bulk.find({ _id: unmark_obj._id, deleted: null })
            .updateOne({ $set: { version_past: true } });
        bulk.find({ _id: put_obj._id, deleted: null })
            .updateOne({ $set: set_updates, $unset: unset_updates });
        const res = await bulk.execute();
        if (!res.ok || res.nMatched !== 2 || res.nModified !== 2) {
            dbg.error('complete_object_upload_latest_mark_remove_current: partial bulk update',
                _.clone(res), unmark_obj, put_obj, set_updates, unset_updates);
            throw res.err || new Error('complete_object_upload_latest_mark_remove_current: partial bulk update');
        }
    }

    /**
     * Soft-delete the current null-version by bucket+key, then update put_obj with set/unset.
     * Eliminates the separate find_object_null_version round trip when md_conditions are absent.
     * The UPDATE-by-key is a no-op (0 rows) when no prior object exists.
     */
    async complete_object_upload_mark_remove_by_key({
        bucket_id,
        key,
        put_obj,
        set_updates,
        unset_updates,
    }) {
        const bulk = this._objects.initializeOrderedBulkOp();
        const deleted_json = JSON.stringify({ deleted: new Date().toISOString(), version_past: true });
        bulk.add_query(
            `UPDATE ${this._objects.name} SET data = data || ${escapeLiteral(deleted_json)}::jsonb` +
            ` WHERE data->>'bucket' = ${escapeLiteral(String(bucket_id))}` +
            ` AND data->>'key' = ${escapeLiteral(key)}` +
            ` AND (data->'deleted' IS NULL OR data->'deleted' = 'null'::jsonb)` +
            ` AND (data->'upload_started' IS NULL OR data->'upload_started' = 'null'::jsonb)` +
            ` AND (data->'version_enabled' IS NULL OR data->'version_enabled' = 'null'::jsonb)`
        );
        bulk.find({ _id: put_obj._id, deleted: null })
            .updateOne({ $set: set_updates, $unset: unset_updates });
        const res = await bulk.execute();
        if (!res.ok || res.nModified < 1) {
            dbg.error('complete_object_upload_mark_remove_by_key: partial bulk update',
                _.clone(res), bucket_id, key, put_obj, set_updates, unset_updates);
            throw res.err || new Error('complete_object_upload_mark_remove_by_key: partial bulk update');
        }
    }

    /**
     * @param {Object} params
     * @param {nb.ObjectMD} [params.delete_obj]
     * @param {nb.ObjectMD} params.unmark_obj
     * @param {nb.ObjectMD} params.put_obj
     * @param {Object} [params.set_updates]
     * @param {Object} [params.unset_updates]
     * @returns {Promise<void>}
     */
    async complete_object_upload_latest_mark_remove_current_and_delete({
        delete_obj,
        unmark_obj,
        put_obj,
        set_updates,
        unset_updates,
    }) {
        const bulk = this._objects.initializeOrderedBulkOp();
        if (delete_obj) {
            // lock the latest version first - same row lock order as
            // insert_object_delete_marker_move_latest_with_delete, to avoid deadlocks
            bulk.find({ _id: unmark_obj._id, deleted: null })
                .updateOne({ $set: { version_past: true } });
            bulk.find({ _id: delete_obj._id, deleted: null })
                .updateOne({ $set: { deleted: new Date() } });
        } else {
            bulk.find({ _id: unmark_obj._id, deleted: null })
                .updateOne({ $set: { deleted: new Date(), version_past: true } });
        }

        bulk.find({ _id: put_obj._id, deleted: null })
            .updateOne({ $set: set_updates, $unset: unset_updates });
        const res = await bulk.execute();
        const number_of_queries = delete_obj ? 3 : 2;
        if (!res.ok || res.nMatched !== number_of_queries || res.nModified !== number_of_queries) {
            dbg.error('complete_object_upload_latest_mark_remove_current_and_delete: partial bulk update',
                _.clone(res), unmark_obj, put_obj, set_updates, unset_updates);
            throw res.err || new Error('complete_object_upload_latest_mark_remove_current_and_delete: partial bulk update');
        }
    }

    /**
     * This is for the 2, 3 and 3` for latest removal (3 objects)
     * @param {nb.ObjectMD} obj
     * @param {nb.ObjectMD} [latest_obj]
     * @param {string[]} [triggers]
     * @returns {Promise<nb.ObjectMD>}
     */
    async insert_object_delete_marker_move_latest_with_delete(obj, latest_obj, triggers) {
        const delete_marker = await this._delete_marker_from_obj(obj, obj.version_enabled, triggers);
        const bulk = this._objects.initializeOrderedBulkOp();
        let num_updates = 0;
        if (latest_obj) {
            bulk.find({ _id: latest_obj._id, deleted: null })
                .updateOne({ $set: { version_past: true } });
            bulk.find({ _id: obj._id, deleted: null })
                .updateOne({ $set: { deleted: new Date() } });
            num_updates = 2;
        } else {
            bulk.find({ _id: obj._id, deleted: null })
                .updateOne({ $set: { deleted: new Date(), version_past: true } });
            num_updates = 1;
        }
        bulk.insert(delete_marker);
        const res = await bulk.execute();
        if (!res.ok || res.nMatched !== num_updates || res.nModified !== num_updates || res.nInserted !== 1) {
            dbg.error('insert_object_delete_marker_move_latest_with_delete: partial bulk update',
                _.clone(res), latest_obj, obj, delete_marker);
            throw new Error('insert_object_delete_marker_move_latest_with_delete: partial bulk update');
        }
        return delete_marker;
    }

    /**
     * @returns {Promise<number>}
     */
    async alloc_object_version_seq() {
        return this._sequences.nextsequence();
    }

    /**
     * @param {number} n
     * @returns {Promise<{start: number, end: number}>}
     */
    async alloc_next_n_object_version_seq(n) {
        return this._sequences.nextNsequences(n);
    }

    /**
     * TODO define indexes used by find_objects()
     *
     * @typedef {Object} FindObjectsParams
     * @property {nb.ID} bucket_id
     * @property {string|RegExp} key
     * @property {boolean} [upload_mode]
     * @property {boolean} [latest_versions]
     * @property {boolean} [filter_delete_markers]
     * @property {number} [max_create_time]
     * @property {number} [max_size]
     * @property {number} [min_size]
     * @property {Array<{ key: string; value: string; }>} [tagging]
     * @property {number} [skip]
     * @property {number} [limit]
     * @property {string} [sort]
     * @property {1|-1} [order]
     * @property {boolean} [pagination]
     *
     * @returns {Promise<nb.ObjectMD[]>}
     */
    async find_objects({
        bucket_id,
        key,
        upload_mode,
        latest_versions,
        filter_delete_markers,
        max_create_time,
        max_size,
        min_size,
        tagging,
        skip,
        limit,
        sort,
        order,
        pagination,
    }) {
        let version_past;
        if (latest_versions === true) version_past = null;
        else if (latest_versions === false) version_past = true;
        let delete_marker;
        if (filter_delete_markers === true) delete_marker = null;
        else if (filter_delete_markers === false) delete_marker = true;

        const query = compact({
            bucket: bucket_id,
            key: key,
            deleted: null,
            // allow filtering of uploading/non-uploading objects
            create_time: max_create_time ? {
                $lt: new Date(moment.unix(max_create_time).toISOString()),
                $exists: true
            } : undefined,
            tagging: (tagging?.length > 0) ? {
                $all: tagging,
            } : undefined,
            size: (max_size || min_size) ?
                compact({
                    $gt: min_size,
                    $lt: max_size,
                    $exists: true,
                }) : undefined,
            upload_started: typeof upload_mode === 'boolean' ? {
                $exists: upload_mode
            } : undefined,
            version_past,
            delete_marker,
        });

        const completed_query = _.omit(query, 'upload_started');
        completed_query.upload_started = { $exists: false };
        const uploading_query = _.omit(query, 'upload_started');
        uploading_query.upload_started = { $exists: true };

        return this._objects.find(query, {
            limit: Math.min(limit, 1000),
            skip: skip,
            sort: sort ? {
                [sort]: (order === -1 ? -1 : 1)
            } : undefined
        });
    }

    /**
     * TODO add support for versioning or add another function to support versioning.
     * @typedef {Object} DeleteObjectsParams
     * @property {nb.ID} bucket_id
     * @property {RegExp} key
     * @property {number} [max_create_time]
     * @property {number} [max_size]
     * @property {number} [min_size]
     * @property {Array<{ key: string; value: string; }>} [tagging]
     * @property {number} [limit]
     * @property {boolean} [return_results]
     *
     * @param {DeleteObjectsParams} params
     * @returns {Promise<nb.ObjectMD[]>}
     */
    async delete_objects_by_query({
        bucket_id,
        key,
        max_create_time,
        max_size,
        min_size,
        tagging,
        limit,
        return_results = false,
    }) {
        const params = [new Date().toISOString()];
        const sql_conditions = [];
        if (key) {
            params.push(key.source);
            sql_conditions.push(`data->>'key' ~ $${params.length}`);
        }
        if (max_size !== undefined) {
            params.push(max_size);
            sql_conditions.push(`(data->>'size')::BIGINT < $${params.length}`);
        }
        if (min_size !== undefined) {
            params.push(min_size);
            sql_conditions.push(`(data->>'size')::BIGINT > $${params.length}`);
        }
        if (tagging && tagging.length) {
            params.push(JSON.stringify(tagging));
            sql_conditions.push(`(data->>'tagging')::jsonb @> $${params.length}::jsonb`);
        }
        if (max_create_time) {
            params.push(new Date(moment.unix(max_create_time).toISOString()).toISOString());
            sql_conditions.push(`data->>'create_time' < $${params.length}`);
        }

        const sql_limit = limit === undefined ? "" : `LIMIT ${limit}`;

        let query = `
        WITH rows AS (
            SELECT _id
            FROM ${this._objects.name}
            WHERE
                ${sql_and_conditions(
                    `data->>'bucket' = '${bucket_id}'`,
                    ...sql_conditions,
                    `(data->'deleted' IS NULL OR data->'deleted' = 'null'::jsonb)`,
                    `(data->'upload_started' IS NULL OR data->'upload_started' = 'null'::jsonb)`,
                    `(data->'version_enabled' IS NULL OR data->'version_enabled' = 'null'::jsonb)`,
                )}
             ${sql_limit}
        )
        UPDATE ${this._objects.name}
            SET data = jsonb_set(data, '{deleted}', to_jsonb($1::text), true)
            WHERE _id IN (
                SELECT rows._id FROM rows
            )`;
        query += return_results ? ' RETURNING *;' : ';';
        const result = await db_client.instance().executeSQL(query, params, { preferred_pool: this._postgres_pool });
        return return_results ? result.rows : [];
    }

    /**
     * Step 1 of the batch reclaim flow (see OBJECT RECLAIMER - BATCH below):
     * deleted objects the reclaimer has not finished with yet.
     *
     * Only objects deleted longer than config.RECLAIM_GRACE ago are returned.
     * That delay is what makes find_objects_not_writable safe without a row
     * lock: an upload that reads its object as live knows the reclaimer will not
     * come for it until the grace has passed, which is far longer than the
     * upload needs to commit its parts. Without the delay the two would have to
     * be serialized by the database instead.
     *
     * @param {number} limit
     * @param {Date} [now]
     * @returns {Promise<nb.ObjectMD[]>}
     */
    async find_unreclaimed_objects(limit, now = new Date()) {
        const results = await this._objects.find({
            // Two details here are about hitting deleted_unreclaimed_index
            // rather than scanning:
            //
            // 1. $exists and $lt are separate terms rather than two keys of one
            //    object. The combined form makes the translator compare against
            //    the whole row instead of the field, and $exists is also what
            //    lets postgres match the index's partial predicate.
            // 2. the bound is an ISO string, not a Date. A Date is translated
            //    into a jsonb comparison, which the index - built over
            //    data->>'deleted' - cannot answer. ISO-8601 text sorts
            //    chronologically, so the text comparison means the same thing.
            $and: [
                { deleted: { $exists: true } },
                { deleted: { $lt: new Date(now.getTime() - config.RECLAIM_GRACE).toISOString() } },
            ],
            reclaimed: null
        }, {
            limit: Math.min(limit, 1000),
            preferred_pool: 'read_only',
        });
        return results;
    }

    /**
     * Which of these objects may no longer be given new parts or multiparts -
     * the ones that are deleted, or gone from the table entirely.
     *
     * Deliberately stricter than the negation of what find_unreclaimed_objects
     * picks up: that one waits out config.RECLAIM_GRACE and skips objects
     * already reclaimed, while this one refuses every deleted row whatever its
     * age or state - the extra rows are objects the reclaimer has not reached
     * yet, and no upload has business mapping onto one of those either.
     *
     * It is the only thing standing between an in-flight upload and a permanent
     * leak: once the reclaimer has marked an object reclaimed it never looks at
     * it again, so a mapping that lands afterwards is unreachable - the chunk
     * sweep sees a live part and keeps the chunk, the scrubber only stamps
     * chunks with no parts at all, and db_cleaner only removes mappings that are
     * already deleted. Finding such a mapping after the fact would mean scanning
     * every part row in the system; refusing to write it costs one index lookup.
     *
     * Reads the primary on purpose. The grace argument is about how long ago
     * something happened, so it only holds on a snapshot that is current: a
     * read-only replica may lag by more than config.RECLAIM_GRACE, and would
     * then report an object live that the primary has already reclaimed. This
     * and find_chunks_not_referenceable are the only reads in the reclaim flow
     * that depend on freshness - the reclaimer's own queries are all safe
     * against lag, because a replica can only be behind.
     *
     * @param {nb.ID[]} obj_ids
     * @returns {Promise<nb.ID[]>} the subset that must not be written to
     */
    async find_objects_not_writable(obj_ids) {
        if (!obj_ids || !obj_ids.length) return [];
        const live = await this._objects.find({
            _id: { $in: obj_ids },
            deleted: null,
        }, {
            projection: { _id: 1 },
        });
        const live_ids = new Set(live.map(obj => String(obj._id)));
        return obj_ids.filter(obj_id => !live_ids.has(String(obj_id)));
    }

    /**
     * True when the bucket still has soft-deleted objects with one of the given
     * storage classes that ObjectsReclaimer has not marked reclaimed yet
     * (e.g. remote archive keys still pending delete).
     * Read the primary. BucketsReclaimer calls this immediately after the
     * soft-delete, and a stale replica answer would drop the bucket while
     * archive keys are still pending.
     * @param {nb.ID} bucket_id
     * @param {string[]} storage_classes - storage classes to match (e.g. ['DEEP_ARCHIVE', 'GLACIER'])
     * @returns {Promise<boolean>}
     */
    async has_any_unreclaimed_objects_in_bucket_with_storage_class(bucket_id, storage_classes) {
        const obj = await this._objects.findOne({
            bucket: bucket_id,
            deleted: { $exists: true },
            reclaimed: null,
            storage_class: { $in: storage_classes },
        }, {
            preferred_pool: this._postgres_pool,
        });
        return Boolean(obj);
    }

    /**
     * Live objects whose temporary restore has expired (STANDARD restore copy).
     * @param {number} limit
     * @param {Date} [now]
     * @returns {Promise<nb.ObjectMD[]>}
     */
    async find_expired_restore_objects(limit, now = new Date()) {
        const results = await this._objects.find({
            deleted: null,
            upload_started: null,
            restore_status: { $exists: true },
            'restore_status.ongoing': false,
            'restore_status.expiry_time': { $lte: now },
        }, {
            limit: limit ?? 1000,
            preferred_pool: 'read_only',
        });
        return results;
    }

    /**
     * Live objects with transition DONE and unreclaimed source data
     * (eligible for local-copy purge).
     * @param {number} limit
     * @returns {Promise<nb.ObjectMD[]>}
     */
    async find_objects_with_transition_done_unreclaimed_source(limit) {
        const results = await this._objects.find({
            deleted: null,
            upload_started: null,
            restore_status: null,
            transition_info: { $exists: true },
            'transition_info.status': 'DONE',
            'transition_info.source_info': { $exists: true },
            'transition_info.source_info.reclaimed': null,
            'transition_info.transition_end_ts': { $exists: true },
        }, {
            limit: limit ?? 1000,
            preferred_pool: 'read_only',
        });
        return results;
    }

    /**
     * Unsets the transition-in-progress state for objects whose transition
     * has been marked as in progress beyond the specified cutoff date.
     *
     * Only objects that have not been deleted, have not started uploading,
     * and have an `IN_PROGRESS` transition status with a timestamp older
     * than the cutoff date are updated.
     *
     * @param {Date} cutoff_date - Timestamp before which in-progress transitions should be reset.
     * @returns {Promise<void>} on successful update.
     * @throws {Error} if update fails.
     */
    async unset_transition_in_progress(cutoff_date) {
        await this._objects.updateMany({
            deleted: null,
            upload_started: null,
            'transition_info.status': COMMON_CONSTANTS.ARCHIVE.TRANSITION_STATUS.IN_PROGRESS,
            'transition_info.transition_start_ts': { $lte: cutoff_date, $exists: true },
        }, compact_updates(undefined, { transition_info: 1 }));
    }

    async list_objects({
        bucket_id,
        delimiter,
        prefix,
        key_marker,
        limit
    }) {
        const sort = { bucket: 1, key: 1 };

        const { key_query } = this._build_list_key_query_from_markers(prefix, delimiter, key_marker);

        const query = compact({
            // index fields:
            bucket: bucket_id,
            key: key_query,
            version_past: null,
            // partialFilterExpression:
            deleted: null,
            upload_started: null,
            // scan (max 1):
            delete_marker: null
        });

        if (delimiter) {
            const mr_results = await this._objects.mapReduce(
                aggregate_functions.map_common_prefixes,
                aggregate_functions.reduce_common_prefixes, {
                    query,
                    limit,
                    sort,
                    scope: { prefix, delimiter },
                    out: { inline: 1 }
                }
            );
            const results = normalize_list_mr_results(mr_results, prefix);
            results.sort(sort_list_objects_with_delimiter);
            return results;
        } else {
            const results = await this._objects.find(query, {
                limit,
                sort,
            });
            return results;
        }
    }

    async list_object_versions({
        bucket_id,
        delimiter,
        prefix,
        key_marker,
        limit,
        version_seq_marker,
    }) {
        const sort = { bucket: 1, key: 1, version_seq: -1 };

        const { key_query, or_query } = this._build_list_key_query_from_markers(
            prefix, delimiter, key_marker, /*upload_started_marker*/ undefined, version_seq_marker
        );

        const query = compact({
            // index fields:
            bucket: bucket_id,
            key: key_query,
            $or: or_query,
            // partialFilterExpression:
            deleted: null,
            upload_started: null,
        });

        if (delimiter) {
            const mr_results = await this._objects.mapReduce(
                aggregate_functions.map_common_prefixes,
                aggregate_functions.reduce_common_prefixes, {
                    query,
                    limit,
                    sort,
                    scope: { prefix, delimiter },
                    out: { inline: 1 }
                }
            );
            const results = normalize_list_mr_results(mr_results, prefix);
            results.sort(sort_list_versions_with_delimiter);
            return results;
        } else {
            const results = await this._objects.find(query, {
                limit,
                sort,
            });
            return results;
        }
    }

    async list_uploads({
        bucket_id,
        delimiter,
        prefix,
        key_marker,
        limit,
        upload_started_marker,
    }) {
        const sort = { bucket: 1, key: 1, upload_started: 1 };

        const { key_query, or_query } = this._build_list_key_query_from_markers(
            prefix, delimiter, key_marker, upload_started_marker, /*version_seq_marker*/ undefined
        );

        const query = compact({
            // index fields:
            bucket: bucket_id,
            key: key_query,
            $or: or_query,
            // partialFilterExpression:
            deleted: null,
            // Note: $exists is less optimized than comparing to null
            upload_started: { $exists: true }
        });

        if (delimiter) {
            const mr_results = await this._objects.mapReduce(
                aggregate_functions.map_common_prefixes,
                aggregate_functions.reduce_common_prefixes, {
                    query,
                    limit,
                    sort,
                    scope: { prefix, delimiter },
                    out: { inline: 1 }
                }
            );
            const results = normalize_list_mr_results(mr_results, prefix);
            results.sort(sort_list_uploads_with_delimiter);
            return results;
        } else {
            const results = await this._objects.find(query, {
                limit,
                sort,
            });
            return results;
        }
    }

    _build_list_key_query_from_prefix(prefix) {
        // filter keys starting with prefix
        return prefix ? { key_query: new RegExp('^' + _.escapeRegExp(prefix)) } : {};
    }

    _build_list_key_query_from_markers(prefix, delimiter, key_marker, upload_started_marker, version_seq_marker) {
        if (!key_marker) {
            return this._build_list_key_query_from_prefix(prefix);
        }
        if (!key_marker.startsWith(prefix)) {
            throw new Error(`BAD KEY MARKER ${key_marker} FOR PREFIX ${prefix}`);
        }
        const key_query = { $gt: key_marker };

        // filter keys starting with prefix
        let regexp_text = '^' + _.escapeRegExp(prefix);

        // Optimization:
        // when using delimiter and key_marker ends with delimiter,
        // this means the last iteration ended on a directory, i.e. common prefix,
        // so we can safely skip any objects under that directory,
        // since all these keys have the same common prefix and surely not > key_marker.
        // this is also safe with secondary markers such as upload_started_marker or version_seq_marker,
        // since common prefixes are never assumed to have a secondary marker.
        const key_marker_suffix = key_marker.slice(prefix.length);
        if (delimiter && key_marker_suffix.endsWith(delimiter)) {
            regexp_text += '(?!' + _.escapeRegExp(key_marker_suffix) + ')';
        }
        if (regexp_text !== '^') {
            key_query.$regex = new RegExp(regexp_text);
        }

        if (upload_started_marker) {
            return {
                or_query: [{
                    // this match keys with the last key_marker and next (ascending) upload_started_marker
                    key: key_marker,
                    upload_started: { $gt: upload_started_marker }
                }, {
                    key: key_query
                }]
            };
        }

        if (version_seq_marker) {
            return {
                or_query: [{
                    // this match keys with the last key_marker and next (descending) version_seq_marker
                    key: key_marker,
                    version_seq: { $lt: version_seq_marker }
                }, {
                    key: key_query
                }]
            };
        }

        return { key_query };
    }

    _get_unique_latest_keys(keys) {
        return _.compact(_.map(keys, key => (key.obj ? (!key.obj.version_past && key) : key)));
    }

    async had_any_objects_in_system(system_id) {
        // this is not an optimized query but since we have a single system we dont care for now.
        const obj = await this._objects.findOne({ system: system_id });
        return Boolean(obj);
    }

    async has_any_completed_objects_in_bucket(bucket_id) {
        const obj = await this._objects.findOne({
            // index fields:
            bucket: bucket_id,
            // prefix for stored blob blocks information. TODO: move somwhere like config.js
            key: { $not: /^\.noobaa_blob_blocks/ },
            // partialFilterExpression:
            deleted: null,
            upload_started: null,
        }, {
            sort: { bucket: 1, key: 1, version_seq: -1 },
        });
        return Boolean(obj);
    }

    /**
     * Checks whether a bucket contains any completed (non-deleted, non-uploading) objects
     * whose storage_class matches one of the given values.
     * @param {nb.ID} bucket_id - the bucket's _id
     * @param {string[]} storage_classes - array of storage class values to match (e.g. ['DEEP_ARCHIVE', 'GLACIER'])
     * @returns {Promise<boolean>} true if at least one matching object exists
     */
    async has_any_completed_objects_in_bucket_with_storage_class(bucket_id, storage_classes) {
        const obj = await this._objects.findOne({
            bucket: bucket_id,
            storage_class: { $in: storage_classes },
            deleted: null,
            upload_started: null,
        });
        return Boolean(obj);
    }

    async count_objects_of_bucket(bucket_id) {
        return this._objects.countDocuments({
            bucket: bucket_id,
            deleted: null,
            delete_marker: null,
            version_past: null
        });
    }

    async has_any_latest_objects_for_bucket(bucket_id, upload_mode) {
        if (upload_mode === true) return false;
        return this._objects.findOne({
                bucket: bucket_id,
                deleted: null,
                delete_marker: null,
                version_past: null
            })
            .then(obj => Boolean(obj));
    }

    async count_objects_per_bucket(system_id) {
        // TODO check which index is needed to cover this aggregation
        const res = await this._objects.groupBy({
            system: system_id,
            deleted: null,
            delete_marker: null,
            version_past: null
        }, {
            _id: '$bucket',
            count: {
                $sum: 1
            }
        });
        const buckets = {};
        let total_count = 0;
        _.forEach(res, r => {
            buckets[r._id] = r.count;
            total_count += r.count;
        });
        buckets[''] = total_count;
        return buckets;
    }

    async aggregate_objects_by_create_dates(from_time, till_time) {
        return this._aggregate_objects_internal({
            create_time: {
                $gte: new Date(from_time),
                $lt: new Date(till_time),
                $exists: true
            }
        });
    }

    async aggregate_objects_by_delete_dates(from_time, till_time) {
        return this._aggregate_objects_internal({
            deleted: {
                $gte: new Date(from_time),
                $lt: new Date(till_time),
            },
            create_time: { $exists: true }
        });
    }


    /**
     * _aggregate_objects_internal - counts the number of objects and sum of sizes,
     * both for the entire query, and per bucket.
     * @return <Object> buckets - each bucket value is an object with properties: size, count.
     *      the '' key represents the entire query and others are bucket ids.
     */
    async _aggregate_objects_internal(query) {
        const res = await this._objects.mapReduce(
            aggregate_functions.map_aggregate_objects,
            aggregate_functions.reduce_sum, {
                query,
                out: { inline: 1 }
            }
        );
        const buckets = {};
        _.forEach(res, r => {
            r._id.reduce((o, s, i, arr) => {
                o[s] = i < arr.length - 1 ?
                    o[s] || {} :
                    o[s] = r.value;
                return o[s];
            }, buckets);
        });
        return buckets;
    }

    /**
     * Find deleted objects that were deleted before max_delete_time and are reclaimed.
     *
     * @param {number} max_delete_time - timestamp in milliseconds
     * @param {number} limit
     * @returns {Promise<nb.ID[]>}
     */
    async find_deleted_objects(max_delete_time, limit) {
        const query_limit = limit || 1000;
        const query = `SELECT _id
        FROM ${this._objects.name}
        WHERE (to_ts(data->>'deleted')<to_ts($1) and data ? 'deleted' and data ? 'reclaimed')
        LIMIT ${query_limit};`;
        const result = await db_client.instance().executeSQL(query, [new Date(max_delete_time).toISOString()], {
            preferred_pool: 'read_only',
        });
        return db_client.instance().uniq_ids(result.rows, '_id');
    }

    async db_delete_objects(object_ids) {
        if (!object_ids || !object_ids.length) return;
        dbg.warn('Removing the following objects from DB:', object_ids);
        return this._objects.deleteMany({
            _id: { $in: object_ids },
            deleted: { $exists: true }
        });
    }

    get_object_version_id({ version_seq, version_enabled }) {
        if (!version_enabled || !version_seq) return 'null';
        return `nbver-${version_seq}`;
    }

    ////////////////
    // MULTIPARTS //
    ////////////////

    insert_multipart(multipart) {
        this._multiparts.validate(multipart);
        return this._multiparts.insertOne(multipart);

    }

    update_multipart_by_id(multipart_id, set_updates) {
        return this._multiparts.updateOne({
                _id: multipart_id,
            }, compact_updates(set_updates))
            .then(res => db_client.instance().check_update_one(res, 'multipart'));
    }

    /**
     * @param {nb.ID} multipart_id
     * @returns {Promise<nb.ObjectMultipart>}
     */
    find_multipart_by_id(multipart_id) {
        return this._multiparts.findOne({
                _id: multipart_id,
            })
            .then(obj => db_client.instance().check_entity_not_deleted(obj, 'multipart'));
    }

    /**
     * @param {nb.ID} obj_id
     * @returns {Promise<nb.ObjectMultipart[]>}
     */
    async find_all_multiparts_of_object(obj_id) {
        return this._multiparts.find({
            obj: { $eq: obj_id, $exists: true },
            deleted: null
        });
    }

    /**
     * @param {nb.ID} obj_id
     * @param {number} [num_gt]
     * @param {number} [limit]
     * @returns {Promise<nb.ObjectMultipart[]>}
     */
    find_completed_multiparts_of_object(obj_id, num_gt, limit) {
        return this._multiparts.find({
            obj: { $eq: obj_id, $exists: true },
            num: { $gt: num_gt },
            size: { $exists: true },
            create_time: { $exists: true },
            deleted: null,
            // STANDARD parts commit with md5_b64; archive parts commit with opaque etag.
            $or: [
                { md5_b64: { $exists: true } },
                { etag: { $exists: true } },
            ],
        }, {
            sort: {
                num: 1,
                create_time: -1, // last-completed first
            },
            limit: limit,
        });
    }

    delete_multiparts_of_object(obj) {
        const delete_date = new Date();
        return this._multiparts.updateMany({
            obj: { $eq: obj._id, $exists: true },
            deleted: null
        }, {
            $set: {
                deleted: delete_date
            },
        });
    }

    delete_multiparts(multiparts) {
        const delete_date = new Date();
        return this._multiparts.updateMany({
            _id: { $in: db_client.instance().uniq_ids(multiparts, '_id') },
        }, {
            $set: {
                deleted: delete_date
            },
        });
    }

    async db_delete_multiparts_of_object(id) {
        const res = await this._multiparts.deleteMany({
            obj: { $eq: id, $exists: true },
            deleted: { $exists: true }
        });
        dbg.warn(`Removed ${res.result.n} multiparts of object ${id} from DB`);
    }

    has_any_objects_for_bucket_including_deleted(bucket_id) {
        return this._objects.findOne({
                bucket: bucket_id,
            })
            .then(obj => Boolean(obj));
    }

    has_any_objects_for_bucket(bucket_id, upload_mode) {
        let upload_started;
        if (upload_mode === true) {
            upload_started = { $exists: true };
        } else if (upload_mode === false) {
            upload_started = null;
        }

        return this._objects.findOne(_.omitBy({
                bucket: bucket_id,
                deleted: null,
                upload_started
            }, _.isUndefined))
            .then(obj => Boolean(obj));
    }

    /**
     * Returns true if the bucket has any locked object
     * (legal hold ON, or retention date still in the future).
     * Used before bucket/OBC delete so locked data is not removed.
     * @param {nb.ID|string} bucket_id
     * @returns {Promise<boolean>}
     */
    async has_any_locked_objects_in_bucket(bucket_id) {
        const table_name = this._objects.name;
        const query = `
            SELECT EXISTS (
                SELECT 1
                FROM ${table_name}
                WHERE data->>'bucket' = $1
                    AND (data->'deleted' IS NULL OR data->'deleted' = 'null'::jsonb)
                    AND (
                        data->'lock_settings'->'legal_hold'->>'status' = 'ON'
                        OR (data->'lock_settings'->'retention'->>'retain_until_date')::timestamptz
                            > CURRENT_TIMESTAMP
                    )
            ) AS has_locked;
        `;
        const result = await db_client.instance().executeSQL(
            query,
            [String(bucket_id)],
            { preferred_pool: this._postgres_pool }
        );
        return Boolean(result.rows[0] && result.rows[0].has_locked);
    }

    has_any_uploads_for_bucket(bucket_id) {
        return this._objects.findOne({
                bucket: bucket_id,
                deleted: null,
                upload_started: { $exists: true }
            })
            .then(obj => Boolean(obj));
    }

    async find_objects_restore_status_ongoing(limit, marker) {
        const ongoing_objects = await this._objects.find(compact({
            deleted: null,
            upload_started: null,
            restore_status: { $exists: true },
            'restore_status.ongoing': true,
            _id: marker ? { $gt: marker } : undefined,
        }), {
            sort: { _id: 1 },
            limit: limit ?? 1000,
            preferred_pool: 'read_only',
        });
        return {
            ongoing_objects,
            marker: ongoing_objects.length ? ongoing_objects[ongoing_objects.length - 1]._id : null,
        };
    }

    ///////////
    // PARTS //
    ///////////


    insert_parts(parts) {
        if (!parts || !parts.length) return;
        for (const part of parts) {
            this._parts.validate(part);
        }
        return this._parts.insertManyUnordered(parts);
    }

    /**
     * @param {Object} params
     * @param {nb.ID} params.obj_id
     * @param {number} params.start_gte
     * @param {number} params.start_lt
     * @param {number} params.end_gt
     * @returns {Promise<nb.PartSchemaDB[]>}
     */
    async find_parts_by_start_range({ obj_id, start_gte, start_lt, end_gt }) {
        return this._parts.find({
            obj: { $eq: obj_id, $exists: true },
            start: {
                // since end is not indexed we query start with both
                // low and high constraint, which allows the index to reduce scan
                // we use a constant that limits the max part size because
                // this is the only way to limit the minimal start value
                $gte: start_gte,
                $lt: start_lt,
            },
            end: { $gt: end_gt },
            deleted: null,
            uncommitted: null,
        }, {
            sort: { start: 1 },
        });
    }

    /**
     * @param {Object} params
     * @param {nb.ID} params.obj_id
     * @param {number} [params.skip]
     * @param {number} [params.limit]
     */
    async find_parts_sorted_by_start({ obj_id, skip, limit }) {
        return this._parts.find({
            obj: { $eq: obj_id, $exists: true },
            deleted: null,
            uncommitted: null,
        }, {
            sort: { start: 1 },
            skip: skip || 0,
            limit: limit || 0,
        });
    }

    /**
     * @param {nb.ObjectMD} obj
     * @returns {Promise<nb.ID[]>}
     */
    async find_parts_chunk_ids(obj) {
        const find = {
            obj: { $eq: obj._id, $exists: true },
            deleted: null,
        };
        return this._parts.find(find, {
                projection: {
                    _id: 0,
                    chunk: 1,
                },
            })

            .then(parts => db_client.instance().uniq_ids(parts, 'chunk'));
    }

    /**
     * Chunk ids on parts already soft-deleted for this object.
     * Callers soft-delete parts first, then read this, so a retry still
     * sees the chunks after no live parts remain.
     * Served by the partial obj index WHERE deleted exists.
     * @param {nb.ObjectMD} obj
     * @returns {Promise<nb.ID[]>}
     */
    async find_deleted_parts_chunk_ids(obj) {
        const find = {
            obj: { $eq: obj._id, $exists: true },
            deleted: { $exists: true },
        };
        return this._parts.find(find, {
                projection: {
                    _id: 0,
                    chunk: 1,
                },
            })

            .then(parts => db_client.instance().uniq_ids(parts, 'chunk'));
    }

    /**
     * @param {nb.ID[]} chunk_ids
     * @returns {Promise<nb.PartSchemaDB[]>}
     */
    async find_parts_by_chunk_ids(chunk_ids) {
        return this._parts.find({
            chunk: { $in: chunk_ids, $exists: true },
            deleted: null,
        });
    }

    /**
     * @param {nb.ID} obj_id
     * @returns {Promise<number>}
     */
    async find_max_part_seq_for_object(obj_id) {
        const parts = await this._parts.find({
            obj: { $eq: obj_id, $exists: true },
            deleted: null,
            uncommitted: null,
        }, {
            sort: { seq: -1 }, // highest seq first
            limit: 1, // only need the top one
            projection: { seq: 1 }, // only fetch the seq field
        });
        const seq = parts[0]?.seq;
        return seq === undefined || seq === null ? 0 : seq + 1;
    }

    /**
     * @param {nb.ID[]} part_ids
     *
     */
    async delete_parts_by_ids(part_ids) {
        if (!part_ids || !part_ids.length) return;

        const delete_date = new Date();
        return this._parts.updateMany({
            _id: {
                $in: part_ids
            },
            deleted: null
        }, {
            $set: {
                deleted: delete_date
            },
        });
    }
    /**
     * @param {nb.ID[]} chunk_ids
     * @returns {Promise<nb.ID[]>}
     */
    async find_parts_unreferenced_chunk_ids(chunk_ids) {
        if (!chunk_ids || !chunk_ids.length) return [];
        const referenced_chunks_ids = await this.find_parts_referenced_chunk_ids(chunk_ids);
        const unreferenced_chunks_ids = db_client.instance().obj_ids_difference(chunk_ids, referenced_chunks_ids);
        dbg.log0('find_parts_unreferenced_chunk_ids:',
            'chunk_ids', chunk_ids.length,
            'referenced_chunks_ids', referenced_chunks_ids.length,
            'unreferenced_chunks_ids', unreferenced_chunks_ids.length);
        return unreferenced_chunks_ids;
    }

    /**
     * Which of these chunks still have at least one live part pointing at them.
     * The other half of find_parts_unreferenced_chunk_ids - the chunk sweep
     * wants the referenced set, the delete paths want its complement.
     *
     * @param {nb.ID[]} chunk_ids
     * @returns {Promise<nb.ID[]>}
     */
    async find_parts_referenced_chunk_ids(chunk_ids) {
        if (!chunk_ids || !chunk_ids.length) return [];
        const parts = await this._parts.find({
            chunk: { $in: chunk_ids, $exists: true },
            deleted: null,
        }, {
            projection: { _id: 0, chunk: 1 },
        });
        return db_client.instance().uniq_ids(parts, 'chunk');
    }

    find_parts_chunks_references(chunk_ids) {
        return this._parts.find({
                chunk: { $in: chunk_ids, $exists: true },
                deleted: null,
            })

            .then(parts => {
                const parts_by_chunk_id = _.groupBy(parts, 'chunk');
                return parts_by_chunk_id;
            });
    }

    /**
     * @param {nb.ChunkSchemaDB[]} chunks
     */
    async load_parts_objects_for_chunks(chunks) {
        if (!chunks || !chunks.length) return;
        const parts = await this._parts.find({
            chunk: { $in: db_client.instance().uniq_ids(chunks, '_id'), $exists: true },
            deleted: null
        });
        const objects = await this._objects.find({
            _id: { $in: db_client.instance().uniq_ids(parts, 'obj'), $exists: true }
        });
        const parts_by_chunk = _.groupBy(parts, 'chunk');
        const objects_by_id = _.keyBy(objects, '_id');
        for (const chunk of chunks) {
            chunk.parts = parts_by_chunk[chunk._id.toHexString()] || [];
            chunk.objects = _.uniq(_.compact(_.map(chunk.parts, part => objects_by_id[part.obj.toHexString()])));
        }
    }

    /**
     * @param {nb.ObjectMD} obj
     * @returns {Promise<nb.PartSchemaDB[]>}
     */
    async find_all_parts_of_object(obj) {
        return this._parts.find({ obj: { $eq: obj._id, $exists: true }, deleted: null });
    }

    delete_parts_of_object(obj) {
        const delete_date = new Date();
        return this._parts.updateMany({
            obj: { $eq: obj._id, $exists: true },
            deleted: null
        }, {
            $set: {
                deleted: delete_date
            },
        });
    }

    async db_delete_parts_of_object(id) {
        const res = await this._parts.deleteMany({
            obj: { $eq: id, $exists: true },
            deleted: { $exists: true }
        });
        dbg.warn(`Removed ${res.result.n} parts of object ${id} from DB`);
    }

    ///////////////////////////////
    // OBJECT RECLAIMER - BATCH  //
    ///////////////////////////////
    //
    // The reclaimer releases a whole batch of objects per statement rather than
    // one object at a time. Only the objects that own local mappings take this
    // path - see ObjectsReclaimer#reclaim_deleted_objects for the split. The
    // flow is:
    //
    //   1. find_unreclaimed_objects      objects deleted longer than the grace
    //   2. release_mappings_of_objects   queue the chunks that are losing
    //                                    their last part, and hard-delete the
    //                                    parts and multiparts - one
    //                                    transaction, so it commits or fails whole
    //   3. update_objects_by_ids         mark the objects reclaimed. The one
    //                                    step with no method of its own - it is
    //                                    a plain field update, shared with
    //                                    every other caller that sets a field
    //                                    on a list of objects
    //
    // and then, independently of any batch, the chunk sweep:
    //
    //   4. find_chunks_pending_delete    a page of queued chunks, oldest first
    //   5. unstamp_chunks                any of them that has a part again
    //   6. delete_stamped_chunks_and_blocks  the rest, once past the grace
    //
    // Step 2 is a single transaction on purpose. The part rows are the only
    // record of which chunks an object used, so deleting them and queuing their
    // chunks separately loses that link whenever anything fails in between, and
    // only the scrubber's full pass would find those chunks again.

    /**
     * Step 2: release the mappings of a batch of objects - queue the chunks they
     * are the last users of, and hard-delete their parts and multiparts.
     *
     * Everything runs in one transaction, so the stamp and the deletes commit
     * together. The part rows are the only record of which chunks an object
     * used; if the delete could commit without the stamp, a failure in between
     * would lose that link and leave the chunks to the scrubber.
     *
     * The stamp goes first, while the parts still name their chunks - the batch
     * transaction cannot carry a result from one statement to the next, so the
     * chunk ids are read inside the stamp statement itself. For the same reason
     * the reference check has to leave out the batch's own parts explicitly:
     * they are still there when it runs, and would make every chunk look used.
     *
     * The chunk ids come from live and soft-deleted parts alike. An object that
     * an earlier path (or an older version) tombstoned but never finished
     * reclaiming has only its tombstones left to name its chunks.
     *
     * Rows are then hard-deleted, both states. Their object is gone, so nothing
     * can read them, and tombstones would only leave db_cleaner to come back
     * for them. Every part read and delete is split by state so it matches one
     * of the two partial indexes on obj; a predicate spanning both states
     * implies neither and would scan the table.
     *
     * The exception is a multipart still holding strict-quota bytes, which is
     * tombstoned first so the quota trigger fires - see the comment on that
     * statement for why it is scoped as narrowly as it is.
     *
     * Same guards as stamp_chunks_pending_delete: a chunk already queued keeps
     * its stamp, so a re-run batch cannot push the clock forward, and dedup_key
     * is dropped so no new upload can pick the chunk as a dedup target.
     *
     * @param {nb.ID[]} obj_ids
     * @param {Date} [now]
     * @returns {Promise<number>} rows updated - the chunks this call queued,
     *      plus any multipart it tombstoned for quota (strict-quota buckets
     *      only). For logging; no caller branches on it.
     */
    async release_mappings_of_objects(obj_ids, now = new Date()) {
        if (!obj_ids || !obj_ids.length) return 0;
        const ids_sql = obj_ids.map(obj_id => escapeLiteral(String(obj_id))).join(', ');
        const stamp_json = escapeLiteral(JSON.stringify({ pending_delete: now.toISOString() }));
        const parts = this._parts.name;
        const live = `(data->'deleted' IS NULL OR data->'deleted' = 'null'::jsonb)`;
        const of_batch = `data ? 'obj' AND data->>'obj' IN (${ids_sql})`;

        const bulk = db_client.instance().initializeMultiTableBulkOp({ pool_name: this._postgres_pool });

        // Hand-written: the selector language cannot express "the chunks of
        // these parts that no part outside them still uses".
        //
        // `= ANY(ARRAY(...))`, not `IN (...)`: postgres ignores the expression
        // stats of partial indexes, so `data->>'obj' IN` is estimated ~500x too
        // high and IN gets a hash join over every live chunk (9s on 3.3M).
        // ARRAY() runs the subquery first as an InitPlan, then the chunks are
        // fetched by _id (60ms).
        bulk.add_query(
            `UPDATE ${this._chunks.name} c` +
            ` SET data = (c.data - 'dedup_key') || ${stamp_json}::jsonb` +
            ` WHERE c.data->>'_id' = ANY(ARRAY(` +
            `SELECT data->>'chunk' FROM ${parts} WHERE ${of_batch} AND ${live}` +
            ` UNION SELECT data->>'chunk' FROM ${parts} WHERE ${of_batch} AND data ? 'deleted'))` +
            ` AND (c.data->'deleted' IS NULL OR c.data->'deleted' = 'null'::jsonb)` +
            ` AND (c.data->'pending_delete' IS NULL OR c.data->'pending_delete' = 'null'::jsonb)` +
            ` AND NOT EXISTS (SELECT 1 FROM ${parts} p` +
            ` WHERE p.data ? 'chunk' AND p.data->>'chunk' = c.data->>'_id'` +
            ` AND (p.data->'deleted' IS NULL OR p.data->'deleted' = 'null'::jsonb)` +
            ` AND p.data->>'obj' NOT IN (${ids_sql}))`
        );

        // Tombstone the multiparts that are still holding strict-quota bytes,
        // before the hard delete below takes them away.
        //
        // objectmultiparts has INSERT and UPDATE quota triggers but no DELETE
        // one (see objectmultiparts_quota_usage.sql), so a part's reserved
        // bytes come back on the update that sets `deleted` and on nothing
        // else. Dropping the row outright strands them in quotausages for good,
        // and the bucket eventually refuses uploads it has the room for.
        //
        // Both halves of the predicate are there to keep this off the rows that
        // would gain nothing, because the write is not cheap - it is a second
        // version of every row this transaction is about to delete, plus a
        // trigger firing on each:
        //
        //  - `triggers ? 'quota'` - only strict-quota buckets stamp that, and
        //    without it every other deployment pays for accounting it does not
        //    do (~3x the statement cost of this whole method at 10 multiparts
        //    per object, for nothing).
        //  - the parent is still an upload - which is the only state in which
        //    the bytes are still held. A completed multipart object released
        //    them when its own row was soft-deleted, and the trigger's parent
        //    lookup declines to release them twice, so tombstoning those rows
        //    is a write whose trigger is guaranteed to post zero. This mirrors
        //    the first branch of that lookup; the second (a live
        //    multipart_upload parent) cannot apply here, since every object in
        //    this batch is already deleted.
        //
        // None of it applies to objectparts, which has no quota trigger at all,
        // nor to rows already tombstoned - those were released when they were.
        const multiparts = this._multiparts.name;
        bulk.add_query(
            `UPDATE ${multiparts} SET data = data || ` +
            `${escapeLiteral(JSON.stringify({ deleted: now.toISOString() }))}::jsonb` +
            ` WHERE ${of_batch} AND ${live}` +
            ` AND data->'triggers' ? 'quota'` +
            // left(...)::char(24) keeps the _id index - text against char(24)
            // gives a sequential scan. Same cast as the trigger body.
            ` AND EXISTS (SELECT 1 FROM ${this._objects.name} o` +
            ` WHERE o._id = left(${multiparts}.data->>'obj', 24)::char(24)` +
            ` AND o.data->'upload_started' IS NOT NULL` +
            ` AND o.data->'upload_started' <> 'null'::jsonb)`
        );

        for (const table of [this._parts, this._multiparts]) {
            bulk.delete_many(table, { obj: { $in: obj_ids, $exists: true }, deleted: null });
            bulk.delete_many(table, { obj: { $in: obj_ids, $exists: true }, deleted: { $exists: true } });
        }

        const res = await bulk.execute();
        if (!res.ok) throw res.err || new Error('release_mappings_of_objects: bulk operation failed');
        // nModified is the two UPDATEs above - the deletes are counted apart,
        // in nRemoved. So it is the chunks queued, plus any multipart this
        // batch had to tombstone for quota, which only strict-quota buckets
        // ever produce. Nothing acts on it; it is a progress number.
        dbg.log1('release_mappings_of_objects: objects', obj_ids.length, 'rows modified', res.nModified);
        return res.nModified;
    }


    ////////////
    // CHUNKS //
    ////////////

    insert_chunks(chunks) {
        if (!chunks || !chunks.length) return;
        for (const chunk of chunks) {
            this._chunks.validate(chunk);
        }
        return this._chunks.insertManyUnordered(chunks);
    }

    update_chunk_by_id(chunk_id, set_updates, unset_updates) {
        return this._chunks.updateOne({
                _id: chunk_id
            }, compact_updates(set_updates, unset_updates))
            .then(res => db_client.instance().check_update_one(res, 'chunk'));
    }

    /**
     * @param {nb.ID[]} chunk_ids
     * @param {Object} [set_updates]
     * @param {Object} [unset_updates]
     */
    async update_chunks_by_ids(chunk_ids, set_updates, unset_updates) {
        if (!chunk_ids || !chunk_ids.length) return;
        return this._chunks.updateMany({
            _id: {
                $in: chunk_ids
            }
        }, compact_updates(set_updates, unset_updates));
    }

    /**
     * @param {nb.ID[]} chunk_ids
     * @returns {Promise<nb.ChunkSchemaDB[]>}
     */
    find_chunks_by_ids(chunk_ids) {
        if (!chunk_ids || !chunk_ids.length) return;
        return this._chunks.find({ _id: { $in: chunk_ids } });
    }

    populate_chunks(docs, doc_path, fields) {
        return db_client.instance().populate(docs, doc_path, this._chunks, fields);
    }

    /**
     * @param {nb.Bucket} bucket
     * @param {string[]} dedup_keys
     * @returns {Promise<nb.ChunkSchemaDB[]>}
     */
    async find_chunks_by_dedup_key(bucket, dedup_keys) {
        if (!dedup_keys?.length) return [];

        const query = `
            SELECT
                c.data AS chunk_data,
                b.data AS block_data
            FROM ${this._chunks.name} c
            JOIN ${this._blocks.name} b
              ON b.data ->> 'chunk' = c.data ->> '_id'
             AND b.data ? 'chunk'
             AND (b.data->'deleted' IS NULL OR b.data->'deleted' = 'null'::jsonb)
            WHERE c.data ->> 'system' = $1
              AND c.data ->> 'bucket' = $2
              AND c.data ->> 'dedup_key' = ANY($3)
              AND c.data ? 'dedup_key'
              AND (c.data->'deleted' IS NULL OR c.data->'deleted' = 'null'::jsonb)
            ORDER BY c._id DESC
        `;
        const values = [`${bucket.system._id}`, `${bucket._id}`, dedup_keys];

        try {
            const res = await db_client.instance().executeSQL(query, values, { preferred_pool: this._postgres_pool });

            const chunks_map = new Map();
            const all_blocks = [];

            for (const row of res.rows) {
                const chunk_id_str = row.chunk_data._id;
                if (!chunks_map.has(chunk_id_str)) {
                    chunks_map.set(chunk_id_str, decode_json(this._chunks.schema, row.chunk_data));
                }
                if (row.block_data) {
                    all_blocks.push(decode_json(this._blocks.schema, row.block_data));
                }
            }

            const chunks = Array.from(chunks_map.values());

            const blocks_by_chunk = _.groupBy(all_blocks, 'chunk');
            for (const chunk of chunks) {
                const blocks_by_frag = _.groupBy(blocks_by_chunk[chunk._id.toHexString()], 'frag');
                for (const frag of chunk.frags) {
                    frag.blocks = blocks_by_frag[frag._id.toHexString()] || [];
                }
            }

            return chunks;
        } catch (err) {
            dbg.error('Error while finding chunks by dedup_key. error is ', err);
            throw err;
        }
    }

    /**
     * Iterate over chunk _ids in the given buckets, optionally bounded by markers.
     * When both markers are set (retry range), the range is [lower, upper] inclusive. When the last
     * chunk in the page equals upper_marker, marker is returned as null so the caller can set done.
     * When only lower_marker is set (resume), returns chunks with _id > lower_marker.
     *
     * @param {nb.ID|null|undefined} lower_marker - Start of range, excluded when upper_marker is not set (resume-after semantics)
     * @param {nb.ID|null|undefined} upper_marker - End of range, when set with lower_marker range is inclusive
     * @param {nb.ID[]} buckets - Bucket ids to filter by
     * @param {number} limit - Max chunks to return
     * @returns {Promise<{ chunk_ids: nb.ID[], marker: nb.ID|null }>} Chunk ids and last _id for next page (or null if no more / end of range)
     */
    async iterate_all_chunks_in_buckets(lower_marker, upper_marker, buckets, limit) {
        // When both bounds are set (retry range), use $gte so the first failed chunk is included. when only lower is set (resume), use $gt
        let id_condition;
        if (lower_marker) {
            if (upper_marker !== undefined && upper_marker !== null) {
                id_condition = { $gte: lower_marker, $lte: upper_marker };
            } else {
                id_condition = { $gt: lower_marker };
            }
        } else {
            id_condition = undefined;
        }
        const chunks = await this._chunks.find(compact({
            _id: id_condition,
            deleted: null,
            bucket: {
                $in: buckets
            }
        }), {
            projection: {
                _id: 1
            },
            sort: {
                _id: 1
            },
            limit: limit,
        });
        const chunk_ids = db_client.instance().uniq_ids(chunks, '_id');
        let marker = chunks.length ? chunks[chunks.length - 1]._id : null;
        // When bounded (retry range), signal end of range so builder sets done and does not re-query the same page
        if (upper_marker !== undefined && upper_marker !== null && marker !== null &&
            String(marker) === String(upper_marker)) {
            marker = null;
        }
        return { chunk_ids, marker };
    }

    iterate_all_chunks(marker, limit) {
        return this._chunks.find(compact({
                _id: marker ? {
                    $lt: marker
                } : undefined,
                deleted: null,
            }), {
                projection: {
                    _id: 1
                },
                sort: {
                    _id: -1
                },
                limit: limit,
                preferred_pool: 'read_only',
            })

            .then(chunks => ({
                chunk_ids: db_client.instance().uniq_ids(chunks, '_id'),
                marker: chunks.length ? chunks[chunks.length - 1]._id : null,
            }));
    }

    /**
     *
     * @param {{
     *  tier: nb.ID,
     *  limit: number,
     *  sort_direction: 1 | -1,
     *  max_tier_lru?: Date,
     * }} params
     * @returns {Promise<nb.ID[]>}
     */
    find_oldest_tier_chunk_ids({ tier, limit, sort_direction = 1, max_tier_lru }) {
        const sort = {
            tier: sort_direction * -1,
            tier_lru: sort_direction,
        };

        const selectors = {
            tier: { $eq: tier, $exists: true },
            deleted: null,
        };

        if (max_tier_lru) {
            selectors.tier_lru = { $lte: max_tier_lru };
        }

        return this._chunks
            .find(selectors, {
                projection: { _id: 1 },
                sort,
                limit,
            })

            .then(chunks => db_client.instance().uniq_ids(chunks, "_id"));
    }


    aggregate_chunks_by_create_dates(from_time, till_time) {
        return this._aggregate_chunks_internal({
            _id: {
                $gte: this.make_md_id_from_time(from_time, 'zero_suffix'),
                $lt: this.make_md_id_from_time(till_time, 'zero_suffix'),
            }
        });
    }

    aggregate_chunks_by_delete_dates(from_time, till_time) {
        return this._aggregate_chunks_internal({
            deleted: {
                $gte: new Date(from_time),
                $lt: new Date(till_time),
            }
        });
    }

    _aggregate_chunks_internal(query) {
        return this._chunks.mapReduce(
                aggregate_functions.map_aggregate_chunks,
                aggregate_functions.reduce_sum, {
                    query: query,
                    out: {
                        inline: 1
                    }
                })
            .then(res => {
                const buckets = {};
                _.each(res, r => {
                    const b = buckets[r._id[0]] || {};
                    buckets[r._id[0]] = b;
                    b[r._id[1]] = r.value;
                });
                return buckets;
            });
    }

    /**
     * @param {nb.ID[]} chunk_ids
     */
    async delete_chunks_by_ids(chunk_ids) {
        const delete_date = new Date();
        if (!chunk_ids || !chunk_ids.length) return;
        return this._chunks.updateMany({
            _id: {
                $in: chunk_ids
            },
            deleted: null
        }, {
            $set: {
                deleted: delete_date
            },
            $unset: {
                dedup_key: true,
                // a chunk deleted through this path must not keep a stale stamp,
                // or the sweep will keep finding it in the pending index
                pending_delete: true
            }
        });
    }

    /////////////////////////////////
    // CHUNK RECLAIM - STAMP/SWEEP //
    /////////////////////////////////

    /**
     * Which of these chunks may no longer be given new parts - the ones that are
     * deleted, gone, or already queued for deletion.
     *
     * Asked by every path that points a new part at a chunk it does not write,
     * of which there are two: server-side copy, which reads a source object's
     * parts and reuses their chunks, and dedup.
     *
     * Dedup looks like it should not need this - stamping unsets dedup_key, and
     * find_chunks_by_dedup_key requires that field, so a queued chunk stops
     * being offered. But the offer is made in GetMapping and taken up in
     * PutMapping, and the chunk can be stamped, go ripe and be swept in
     * between. Unsetting dedup_key only closes the window for lookups that have
     * not happened yet; this check closes it for the one already in flight.
     *
     * Like find_objects_not_writable this is a plain read, made safe by the grace
     * period rather than by a lock: the sweep only deletes a chunk that has been
     * stamped for longer than config.RECLAIM_GRACE, so a chunk that reads
     * unstamped here cannot be deleted for at least that long. And for the same
     * reason as there, it reads the primary - a lagging replica would make the
     * grace argument meaningless.
     *
     * @param {nb.ID[]} chunk_ids
     * @returns {Promise<nb.ID[]>} the subset that must not be referenced
     */
    async find_chunks_not_referenceable(chunk_ids) {
        if (!chunk_ids || !chunk_ids.length) return [];
        const usable = await this._chunks.find({
            _id: { $in: chunk_ids },
            deleted: null,
            pending_delete: null,
        }, {
            projection: { _id: 1 },
        });
        const usable_ids = new Set(usable.map(chunk => String(chunk._id)));
        return chunk_ids.filter(chunk_id => !usable_ids.has(String(chunk_id)));
    }

    /**
     * Queue chunks that lost their last part - the per-object delete paths
     * (map_deleter, map_builder). The batch flow does the same inside step 2.
     *
     * The chunk is not deleted here and its blocks stay readable - only
     * dedup_key is unset, which takes it out of find_chunks_by_dedup_key so no
     * new upload can pick it as a dedup target. The delete happens in the sweep,
     * config.RECLAIM_GRACE later.
     *
     * pending_delete is only set when it is not already set, so re-running a
     * batch cannot push the stamp forward and starve the chunk out of the sweep.
     *
     * @param {nb.ID[]} chunk_ids
     * @param {Date} [now]
     */
    async stamp_chunks_pending_delete(chunk_ids, now = new Date()) {
        if (!chunk_ids || !chunk_ids.length) return;
        dbg.log2('stamp_chunks_pending_delete: chunk_ids', chunk_ids.length);
        return this._chunks.updateMany({
            _id: { $in: chunk_ids },
            deleted: null,
            pending_delete: null,
        }, {
            $set: { pending_delete: now },
            $unset: { dedup_key: true },
        });
    }

    /**
     * Step 4: a page of queued chunks, oldest stamp first.
     *
     * Reads the partial pending_delete index, which holds only the queued chunks,
     * so the sweep never looks at the live ones however big the table grows.
     *
     * Reads the primary. A lagging replica would hand the sweep stamps the
     * primary has already cleared or replaced; the delete statement re-decides
     * ripeness per row so that only costs a no-op, but it would cost one every
     * cycle.
     *
     * @param {number} limit
     * @returns {Promise<{_id: nb.ID, pending_delete: Date}[]>}
     */
    async find_chunks_pending_delete(/** @type {number} */ limit) {
        const chunks = await this._chunks.find({
            pending_delete: { $exists: true },
            deleted: null,
        }, {
            projection: { _id: 1, pending_delete: 1 },
            sort: { pending_delete: 1 },
            limit,
            preferred_pool: this._postgres_pool,
        });
        return chunks.map(chunk => ({ _id: chunk._id, pending_delete: chunk.pending_delete }));
    }

    /**
     * Step 5: a chunk that has a part again leaves the queue, or every later
     * sweep would keep rescanning it. dedup_key is restored from digest, which
     * is what set it in the first place (see map_api_types), so the chunk can be
     * deduped against again.
     *
     * This should be a rare path. A chunk is only stamped once it has no parts,
     * and the upload paths refuse to reference a stamped chunk, so the queue is
     * not supposed to gain references at all. It exists as the self-healing half
     * of the design: whatever stamped a chunk that turns out to be in use - a
     * racing writer, a scrubber pass that read a stale view - is corrected here
     * before the sweep can act on it.
     *
     * Each chunk needs its own dedup_key, so this is one statement per chunk,
     * batched into a single round trip.
     *
     * @param {nb.ID[]} chunk_ids
     */
    async unstamp_chunks(chunk_ids) {
        if (!chunk_ids || !chunk_ids.length) return;
        // no projection: a projection makes an absent binary field come back as
        // SQL NULL, and the driver's decoder cannot turn that into a Buffer.
        // This path is rare (see above), so reading the full rows is fine.
        const chunks = await this._chunks.find({
            _id: { $in: chunk_ids },
            deleted: null,
            pending_delete: { $exists: true },
        });
        if (!chunks.length) return;
        dbg.log0('unstamp_chunks: chunks that gained a part again', chunks.length);
        const bulk = db_client.instance().initializeMultiTableBulkOp({ pool_name: this._postgres_pool });
        for (const chunk of chunks) {
            bulk.update_many(this._chunks, { _id: { $in: [chunk._id] } }, {
                ...(chunk.digest ? { $set: { dedup_key: chunk.digest } } : undefined),
                $unset: { pending_delete: true },
            });
        }
        const res = await bulk.execute();
        if (!res.ok) throw res.err || new Error('unstamp_chunks: bulk operation failed');
    }

    /**
     * Step 6: delete the chunks whose grace has passed, and their blocks.
     *
     * Both statements go in one transaction so a crash can never leave live
     * blocks hanging under a deleted chunk. The blocks are only marked here -
     * agent_blocks_reclaimer removes them from storage later.
     *
     * Ripeness is decided here, in the statement, not by the caller. The page
     * the caller works from was read before this write, so the stamp it saw is
     * not necessarily the stamp on the row: the chunk could have been handed
     * back and re-stamped in between, and would then still have "a" stamp while
     * its own grace has barely started. Testing `pending_delete < cutoff` in the
     * predicate makes ripeness a property of the row at the moment of the write,
     * so a stale page can only cost a no-op.
     *
     * Same reason the blocks are not simply addressed by chunk_ids: any id the
     * chunk statement skips must keep its blocks, or a live chunk is left with
     * dead data under it - worse than a leak, because nothing goes looking for
     * it. The subquery names exactly the rows the statement above just wrote,
     * which inside this transaction are the chunks carrying this call's `now`.
     *
     * On deadlocks: nothing can be waiting on the rows this holds. The other
     * transactions over both tables - insert_mappings_in_transaction and
     * delete_and_insert_deferred - only INSERT, and a brand new row holds no
     * lock anyone can wait on. release_mappings_of_objects does update chunks,
     * concurrently with this (see run_batch), but its predicate
     * (pending_delete IS NULL) is disjoint from this one's
     * (pending_delete < cutoff). Every other chunk write is a lone
     * auto-committing statement, which cannot be a link in a wait cycle.
     *
     * @param {nb.ID[]} chunk_ids
     * @param {Date} [now]
     * @returns {Promise<number>} rows marked deleted, chunks and blocks together
     */
    async delete_stamped_chunks_and_blocks(chunk_ids, now = new Date()) {
        if (!chunk_ids || !chunk_ids.length) return 0;
        const deleted_iso = now.toISOString();
        const bulk = db_client.instance().initializeMultiTableBulkOp({ pool_name: this._postgres_pool });
        bulk.update_many(this._chunks, {
            _id: { $in: chunk_ids },
            deleted: null,
            // $exists and $lt have to be separate terms, and the bound an ISO
            // string rather than a Date - same translator quirk as
            // find_unreclaimed_objects, see the comment there.
            $and: [
                { pending_delete: { $exists: true } },
                { pending_delete: { $lt: new Date(now.getTime() - config.RECLAIM_GRACE).toISOString() } },
            ],
        }, {
            $set: { deleted: now },
            $unset: { dedup_key: true, pending_delete: true },
        });

        // Hand-written because the selector language has no way to say "whose
        // chunk this statement just deleted". `data ? 'chunk'` is spelled out so
        // the predicate still matches the partial index on datablocks.chunk.
        const ids_sql = chunk_ids.map(chunk_id => escapeLiteral(String(chunk_id))).join(', ');
        bulk.add_query(
            `UPDATE ${this._blocks.name}` +
            ` SET data = data || ${escapeLiteral(JSON.stringify({ deleted: deleted_iso }))}::jsonb` +
            ` WHERE data ? 'chunk' AND data->>'chunk' IN (${ids_sql})` +
            ` AND (data->'deleted' IS NULL OR data->'deleted' = 'null'::jsonb)` +
            ` AND data->>'chunk' IN (` +
            `SELECT _id FROM ${this._chunks.name}` +
            ` WHERE _id IN (${ids_sql}) AND data->>'deleted' = ${escapeLiteral(deleted_iso)})`
        );

        const res = await bulk.execute();
        if (!res.ok) throw res.err || new Error('delete_stamped_chunks_and_blocks: bulk operation failed');
        return res.nModified;
    }

    // Only for clean up in testing - Don't use unless you are sure!!!!
    async delete_all_chunks_in_system() {
        assert(config.test_mode, 'This function should be called only in test mode!');
        const delete_date = new Date();
        return this._chunks.updateMany({}, {
            $set: {
                deleted: delete_date,
            },
        });
    }

    delete_object_by_id(object_id) {
        if (!object_id) return;
        return this._objects.updateOne({
            _id: object_id,
            deleted: null
        }, {
            $set: {
                deleted: new Date(),
            },
        });
    }

    /**
     * Soft-delete an upload and its live multipart rows in one transaction.
     * Abort uses this when the upload is tagged for strict quota, so part bytes
     * are released before the reclaimer runs.
     * @param {nb.ID} object_id
     * @returns {Promise<void>}
     */
    async delete_object_and_multiparts_by_id(object_id) {
        if (!object_id) return;
        const bulk = db_client.instance().initializeMultiTableBulkOp({ pool_name: this._postgres_pool });
        bulk.findAndUpdateOne(this._objects, {_id: object_id, deleted: null}, { $set: { deleted: new Date()}});
        const obj_lit = escapeLiteral(String(object_id));
        const deleted_lit = escapeLiteral(JSON.stringify({ deleted: new Date().toISOString() }));
        // Soft-delete every live multipart of this upload. The quota trigger runs per row.
        bulk.add_query(
            `UPDATE ${this._multiparts.name} SET data = data || ${deleted_lit}::jsonb` +
            ` WHERE data->>'obj' = ${obj_lit}` +
            ` AND data ? 'obj'` +
            ` AND (data->'deleted' IS NULL OR data->'deleted' = 'null'::jsonb)`
        );
        const res = await bulk.execute();
        if (!res.ok) {
            dbg.error('delete_object_and_multiparts_by_id: partial bulk update',
                _.clone(res), object_id);
            throw res.err || new Error('delete_object_and_multiparts_by_id: partial bulk update');
        }
    }

    get_dedup_index_size() {
        return this._chunks.stats()
            .then(res => res.indexSizes.dedup_key_1);
    }

    get_aprox_dedup_keys_number() {
        // This function estimates the number of items in the dedup index - it does it by sample 10K chunks - and check how much of them are deduped
        // and then calculates the aproximate number of the total indexed dedup chunks - this was the fastest soultion we found
        // both iterating over the chunks and running a query over all the chunks was too lengthy operations.
        return Promise.all([
                this._chunks.estimatedDocumentCount(),
                this._chunks.estimatedQueryCount({ dedup_key: { $exists: true } }),
            ])
            .then(([total_count, sample_count]) => (sample_count ? sample_count : total_count));
    }

    iterate_indexed_chunks(limit, marker) {
        return this._chunks.find({
                dedup_key: marker ? { $lt: marker, $exists: true } : { $exists: true }
            }, {
                projection: {
                    _id: 1,
                    dedup_key: 1
                },
                sort: {
                    dedup_key: -1
                },
                limit: limit,
            })

            .then(chunks => ({
                chunk_ids: db_client.instance().uniq_ids(chunks, '_id'),
                marker: chunks.length ? chunks[chunks.length - 1].dedup_key : null,
            }));
    }

    async find_deleted_chunks(max_delete_time, limit) {
        const query_limit = limit || 1000;
        const query = `SELECT _id
            FROM ${this._chunks.name}
            WHERE to_ts(data->>'deleted') < to_ts($1)
              AND data ? 'deleted'
            LIMIT ${query_limit}`;
        const result = await db_client.instance().executeSQL(query, [new Date(max_delete_time).toISOString()], {
            preferred_pool: 'read_only',
        });
        return db_client.instance().uniq_ids(result.rows, '_id');
    }

    has_any_blocks_for_chunk(chunk_id) {
        return this._blocks.findOne({
                chunk: { $eq: chunk_id, $exists: true },
            }, {
                preferred_pool: 'read_only'
            })
            .then(obj => Boolean(obj));
    }

    has_any_parts_for_chunk(chunk_id) {
        return this._parts.findOne({
                chunk: { $eq: chunk_id, $exists: true },
            }, {
                preferred_pool: 'read_only'
            })
            .then(obj => Boolean(obj));
    }

    async has_any_blocks_or_parts_for_chunk(chunk_id) {
        const query = `
        SELECT
            EXISTS (SELECT 1 FROM ${this._parts.name} WHERE data ? 'chunk' AND data->>'chunk' = $1)
            OR
            EXISTS (SELECT 1 FROM ${this._blocks.name} WHERE data ? 'chunk' AND data->>'chunk' = $2)
        AS has_reference;
        `;
        const result = await db_client.instance().executeSQL(query, [chunk_id, chunk_id], {
            preferred_pool: 'read_only',
        });
        return Boolean(result.rows[0]?.has_reference);
    }


    has_any_parts_for_object(obj) {
        return this._parts.findOne({
                obj: { $eq: obj._id, $exists: true },
                deleted: null
            })
            .then(part => Boolean(part));
    }

    db_delete_chunks(chunk_ids) {
        if (!chunk_ids || !chunk_ids.length) return;
        dbg.warn('Removing the following chunks from DB:', chunk_ids);
        return this._chunks.deleteMany({
            _id: {
                $in: chunk_ids
            },
            deleted: { $exists: true }
        });
    }

    ////////////
    // BLOCKS //
    ////////////

    iterate_all_blocks(marker, limit, deleted_only) {
        const query = compact({
            _id: marker ? {
                $lt: marker
            } : undefined,
            deleted: null
        });
        if (deleted_only) {
            query.deleted = {
                $exists: true
            };
            query.reclaimed = {
                $exists: false
            };
        }
        return this._blocks.find(query, {
            sort: { _id: -1 },
            limit: limit,
        });
    }

    insert_blocks(blocks) {
        if (!blocks || !blocks.length) return;
        for (const block of blocks) {
            this._blocks.validate(block);
        }
        return this._blocks.insertManyUnordered(blocks);
    }

    update_blocks_by_ids(block_ids, set_updates, unset_updates) {
        if (!block_ids || !block_ids.length) return;
        return this._blocks.updateMany({
            _id: {
                $in: block_ids
            }
        }, compact_updates(set_updates, unset_updates));
    }

    /**
     * @param {nb.ID[]} chunk_ids
     * @returns {Promise<nb.BlockSchemaDB[]>}
     */
    async find_blocks_of_chunks(chunk_ids) {
        if (!chunk_ids || !chunk_ids.length) return;
        const blocks = await this._blocks.find({
            chunk: { $in: chunk_ids, $exists: true },
        });
        return blocks;
    }

    /**
     * Combined query: fetch parts, chunks, and blocks in one round-trip.
     * Replaces find_parts_by_start_range + find_chunks_by_ids + load_blocks_for_chunks.
     *
     * @param {Object} params
     * @param {nb.ID} params.obj_id
     * @param {number} params.start_gte
     * @param {number} params.start_lt
     * @param {number} params.end_gt
     * @param {(a: any, b: any) => number} [params.sorter] block sort function
     * @returns {Promise<{ parts: nb.PartSchemaDB[], chunks_db: nb.ChunkSchemaDB[] }>}
     */
    async find_parts_chunks_blocks_by_range({ obj_id, start_gte, start_lt, end_gt, sorter }) {
        const query = `
            SELECT
                jsonb_agg(
                    jsonb_build_object(
                        'part', p.data,
                        'chunk', c.data,
                        'blocks', (
                            SELECT jsonb_agg(b.data)
                            FROM ${this._blocks.name} b
                            WHERE b.data->>'chunk' = c.data->>'_id'
                                AND b.data ? 'chunk'
                                AND (b.data->'deleted' IS NULL OR b.data->'deleted' = 'null'::jsonb)
                        )
                    )
                    ORDER BY (p.data->>'start')::bigint ASC
                ) AS mapping
            FROM ${this._parts.name} p
            JOIN ${this._chunks.name} c ON c.data->>'_id' = p.data->>'chunk'
                AND (c.data->'deleted' IS NULL OR c.data->'deleted' = 'null'::jsonb)
            WHERE p.data->>'obj' = $1
                AND p.data ? 'obj'
                AND (p.data->'deleted' IS NULL OR p.data->'deleted' = 'null'::jsonb)
                AND (p.data->'uncommitted' IS NULL OR p.data->'uncommitted' = 'null'::jsonb)
                AND (p.data->>'start')::bigint >= $2
                AND (p.data->>'start')::bigint < $3
                AND (p.data->>'end')::bigint > $4
        `;
        const values = [String(obj_id), start_gte, start_lt, end_gt];
        const res = await db_client.instance().executeSQL(query, values, {
            preferred_pool: this._postgres_pool,
            // fpcbb - find_parts_chunks_blocks_by_range
            query_name: config.DB_PREPARED_STATEMENTS_ENABLED ? `fpcbb${this._test_suffix}` : undefined,
        });
        return _parse_mapping(res.rows[0]?.mapping, sorter);
    }

    /**
     * Single-query path: fetch object metadata and the first max_parts parts with
     * their chunks and blocks in one round-trip. Replaces a read_object_md call
     * followed by find_parts_chunks_blocks_by_range for the common GET case.
     * Returns null if the object is not found.
     *
     * @param {string} bucket_id
     * @param {string} key
     * @param {number} max_parts
     * @param {(a: any, b: any) => number} [sorter]
     * @returns {Promise<{ obj: nb.ObjectMD, parts: nb.PartSchemaDB[], chunks_db: nb.ChunkSchemaDB[] }|null>}
     */
    async find_object_with_mapping_by_key(bucket_id, key, max_parts, sorter) {
        const query = `
            WITH obj AS (
                SELECT o._id, o.data
                FROM ${this._objects.name} o
                WHERE o.data->>'bucket' = $1
                    AND o.data->>'key' = $2
                    AND (o.data->'deleted' IS NULL OR o.data->'deleted' = 'null'::jsonb)
                    AND (o.data->'upload_started' IS NULL OR o.data->'upload_started' = 'null'::jsonb)
                    AND (o.data->'version_past' IS NULL OR o.data->'version_past' = 'null'::jsonb)
                LIMIT 1
            ),
            parts AS (
                SELECT p.data
                FROM obj
                JOIN ${this._parts.name} p ON p.data->>'obj' = obj._id
                    AND p.data ? 'obj'
                    AND (p.data->'deleted' IS NULL OR p.data->'deleted' = 'null'::jsonb)
                    AND (p.data->'uncommitted' IS NULL OR p.data->'uncommitted' = 'null'::jsonb)
                ORDER BY (p.data->>'start')::bigint ASC
                LIMIT $3
            )
            SELECT
                obj.data AS obj_data,
                jsonb_agg(
                    jsonb_build_object(
                        'part', parts.data,
                        'chunk', c.data,
                        'blocks', (
                            SELECT jsonb_agg(b.data)
                            FROM ${this._blocks.name} b
                            WHERE b.data->>'chunk' = c.data->>'_id'
                                AND b.data ? 'chunk'
                                AND (b.data->'deleted' IS NULL OR b.data->'deleted' = 'null'::jsonb)
                        )
                    )
                    ORDER BY (parts.data->>'start')::bigint ASC
                ) FILTER (WHERE parts.data IS NOT NULL) AS mapping
            FROM obj
            LEFT JOIN parts ON true
            LEFT JOIN ${this._chunks.name} c ON c.data->>'_id' = parts.data->>'chunk'
                AND (c.data->'deleted' IS NULL OR c.data->'deleted' = 'null'::jsonb)
            GROUP BY obj._id, obj.data
        `;
        const values = [`${bucket_id}`, key, max_parts];
        const res = await db_client.instance().executeSQL(query, values, {
            preferred_pool: this._postgres_pool,
            // fowmbk - find_object_with_mapping_by_key
            query_name: config.DB_PREPARED_STATEMENTS_ENABLED ? `fowmbk${this._test_suffix}` : undefined,
        });
        if (!res.rows.length) return null;
        const row = res.rows[0];
        const obj = decode_json(object_md_schema, row.obj_data);
        const { parts, chunks_db } = _parse_mapping(row.mapping, sorter);
        return { obj, parts, chunks_db };
    }

    /**
     * @param {nb.ChunkSchemaDB[]} chunks
     * @param {?(a: any, b: any) => number} [sorter]
     * @return {Promise<void>}
     */
    async load_blocks_for_chunks(chunks, sorter) {
        if (!chunks || !chunks.length) return;
        const chunk_ids = db_client.instance().uniq_ids(chunks, '_id').map(id => id.toString());

        const query = `
            SELECT d.*
            FROM unnest($1::text[]) AS chunk_id,
            LATERAL (
                SELECT *
                FROM ${this._blocks.name}
                WHERE data->>'chunk' = chunk_id
                  AND data ? 'chunk'
                  AND (data->'deleted' IS NULL OR data->'deleted' = 'null'::jsonb)
                OFFSET 0
            ) d
        `;
        const res = await db_client.instance().executeSQL(query, [chunk_ids], { preferred_pool: this._postgres_pool });
        const blocks = res.rows.map(row => decode_json(this._blocks.schema, row.data));

        const blocks_by_chunk = _.groupBy(blocks, 'chunk');
        for (const chunk of chunks) {
            const blocks_by_frag = _.groupBy(blocks_by_chunk[chunk._id.toHexString()], 'frag');
            for (const frag of chunk.frags) {
                const frag_blocks = blocks_by_frag[frag._id.toHexString()] || [];
                frag.blocks = sorter ? frag_blocks.sort(sorter) : frag_blocks;
            }
        }
    }

    iterate_node_chunks({ node_id, marker, limit }) {
        return this._blocks.find(compact({
                node: { $eq: node_id, $exists: true },
                _id: marker ? {
                    $lt: marker
                } : undefined,
                deleted: null,
            }), {
                projection: {
                    _id: 1,
                    chunk: 1,
                    size: 1
                },
                sort: {
                    _id: -1 // start with latest blocks and go back
                },
                limit: limit,
            })

            .then(blocks => ({
                chunk_ids: db_client.instance().uniq_ids(blocks, 'chunk'),
                marker: blocks.length ? blocks[blocks.length - 1]._id : null,
                blocks_size: _.sumBy(blocks, 'size'),
            }));
    }

    /**
     * @param {nb.ID[]} node_ids
     * @param {number} [skip]
     * @param {number} [limit]
     * @returns {Promise<nb.ID[]>}
     */
    async find_blocks_chunks_by_node_ids(node_ids, skip = 0, limit = 0) {
        const blocks = await this._blocks.find({
            node: { $in: node_ids, $exists: true },
            deleted: null,
        }, {
            projection: { _id: 0, chunk: 1 },
            sort: { _id: -1 }, // start with latest blocks and go back
            skip,
            limit,
        });
        return db_client.instance().uniq_ids(blocks, 'chunk');
    }

    /**
     * @param {nb.ID[]} node_ids
     * @returns {Promise<number>}
     */
    async count_blocks_of_nodes(node_ids) {
        return this._blocks.countDocuments({
            node: { $in: node_ids, $exists: true },
            deleted: null,
        });
    }

    /**
     * @param {nb.ID[]} block_ids
     */
    async delete_blocks_by_ids(block_ids) {
        const delete_date = new Date();
        if (!block_ids || !block_ids.length) return;
        return this._blocks.updateMany({
            _id: { $in: block_ids },
            deleted: null
        }, {
            $set: {
                deleted: delete_date
            },
        });
    }

    aggregate_blocks_by_create_dates(from_time, till_time) {
        return this._aggregate_blocks_internal({
            _id: {
                $gte: this.make_md_id_from_time(from_time, 'zero_suffix'),
                $lt: this.make_md_id_from_time(till_time, 'zero_suffix'),
            }
        });
    }

    aggregate_blocks_by_delete_dates(from_time, till_time) {
        return this._aggregate_blocks_internal({
            deleted: {
                $gte: new Date(from_time),
                $lt: new Date(till_time),
            }
        });
    }

    _aggregate_blocks_internal(query) {
        return this._blocks.mapReduce(
                aggregate_functions.map_aggregate_blocks,
                aggregate_functions.reduce_sum, {
                    query: query,
                    out: {
                        inline: 1
                    }
                })
            .then(res => {
                const buckets = {};
                const pools = {};
                _.each(res, r => {
                    const type = r._id[0];
                    if (type === 'total') {
                        buckets[r._id[1]] = { size: r.value };
                    } else if (type === 'bucket') {
                        const b = buckets[r._id[1]] || {
                            size: 0,
                            pools: {}
                        };
                        buckets[r._id[1]] = b;
                        b.size = r.value;
                    } else if (type === 'pool') {
                        pools[r._id[1]] = { size: r.value };
                    } else if (type === 'bucket_and_pool') {
                        const b = buckets[r._id[1]] || {
                            size: 0,
                            pools: {}
                        };
                        buckets[r._id[1]] = b;
                        b.pools[r._id[2]] = { size: r.value };
                    }
                });
                return {
                    buckets,
                    pools
                };
            });
    }

    async find_deleted_blocks(max_delete_time, limit) {
        const query_limit = limit || 1000;
        const query = `SELECT *
            FROM ${this._blocks.name}
            WHERE to_ts(data->>'deleted') < to_ts($1)
              AND data ? 'deleted'
            LIMIT ${query_limit}`;
        const result = await db_client.instance().executeSQL(query, [new Date(max_delete_time).toISOString()], {
            preferred_pool: 'read_only',
        });
        return result.rows;
    }

    db_delete_blocks(block_ids) {
        if (!block_ids || !block_ids.length) return;
        dbg.warn('Removing the following blocks from DB:', block_ids);
        return this._blocks.deleteMany({
            _id: {
                $in: block_ids
            },
            deleted: { $exists: true }
        });
    }

    count_total_objects() {
        return this._objects.countDocuments({}); // maybe estimatedDocumentCount()
    }

    estimated_total_objects() {
        return this._objects.estimatedDocumentCount();
    }

    get_unordered_bulk_op_on_objects() {
        return this._objects.initializeUnorderedBulkOp();
    }

    async delete_objects_by_keys({ bucket_id, keys }) {
        if (!keys || !keys.length) return [];
        const now = new Date().toISOString();
        const query = `
        UPDATE ${this._objects.name}
        SET data = jsonb_set(data, '{deleted}', to_jsonb($1::text), true)
        WHERE
            data->>'bucket' = $2
            AND data->>'key' = ANY($3)
            AND (data->'version_past' IS NULL OR data->'version_past' = 'null'::jsonb)
            AND (data->'deleted' IS NULL OR data->'deleted' = 'null'::jsonb)
            AND (data->'upload_started' IS NULL OR data->'upload_started' = 'null'::jsonb)
        RETURNING *;`;
        const params = [now, bucket_id, keys];
        const result = await db_client.instance().executeSQL(query, params, { preferred_pool: this._postgres_pool });
        return result.rows;
    }

    /*************************/
    /**** S3 TRANSITION ******/
    /*************************/

    /**
    * Find current object versions eligible for lifecycle transition.
    *
    * Uses Amazon S3 lifecycle transition timing semantics:
    * * The object creation time is rounded up to the next midnight UTC
    * * The resulting time is compared with the transition timestamp
    *
    * An object is eligible when:
    * * Its rounded-up lifecycle transition time is before transition_ts
    * * It is not deleted or reclaimed
    * * It is not an incomplete multipart upload
    * * It is the current version, not a noncurrent version
    * * It is not a delete marker
    * * It is not already being transitioned
    *
    * Supports keyset pagination via key_marker.
    *
    * @param {{
    * bucket: {_id: nb.ID},
    * transition_ts: number,
    * batch_size?: number,
    * key_marker?: string,
    * is_date?: Boolean,
    * }} params
    * @returns {Promise<nb.ObjectMD[]>}
    */

    async find_objects_to_transition(params) {
        const query_limit = params.batch_size || 100;
        const bucket_id = String(params.bucket._id);
        const is_date = params.is_date;

        // return early if date not yet elapsed
        if (is_date && params.transition_ts > (new Date().getTime() / 1000)) {
            return [];
        }
        const values = [bucket_id];

        // TODO: skipping every object with transition_info is enough for a single archive class.
        // When more Transition targets are available this will not fit — select by current class
        // and promote already-transitioned objects (e.g. GLACIER → DEEP_ARCHIVE) instead.
        let query = `
        SELECT *
        FROM ${this._objects.name}
        WHERE 
            data->>'bucket' = $1
            AND (data->'deleted' IS NULL OR data->'deleted' = 'null'::jsonb)
            AND (data->'reclaimed' IS NULL OR data->'reclaimed' = 'null'::jsonb)
            AND (data->'upload_started' IS NULL OR data->'upload_started' = 'null'::jsonb)
            AND (data->'version_past' IS NULL OR data->'version_past' = 'null'::jsonb)
            AND (data->'delete_marker' IS NULL OR data->'delete_marker' = 'null'::jsonb)
            AND (data->'transition_info' IS NULL OR data->'transition_info' = 'null'::jsonb)`;

        if (!is_date) {
            /* 
                Amazon S3 calculates the time by adding the number of days specified in the rule to the 
                object creation time and rounding up the resulting time to the next day at midnight UTC 
            */
           const create_time_cutoff = moment.unix(params.transition_ts).toISOString();
           values.push(create_time_cutoff);

            query += `
                AND (
                    date_trunc('day', (data->>'create_time')::timestamptz AT TIME ZONE 'UTC') + interval '1 day'
                ) AT TIME ZONE 'UTC' <= $${values.length}::timestamptz`;
        }

        let key_marker_condition = '';
        if (params.key_marker) {
            values.push(params.key_marker);
            key_marker_condition = `AND data->>'key' > $${values.length}`;
        }

        // S3 lifecycle filter conditions (prefix, object size, tags) — all ANDed
        const { conditions: filter_conditions, values: filter_values } =
            build_lifecycle_filter_conditions(params, values.length + 1);
        values.push(...filter_values);
        const filter_sql = filter_conditions.length ?
            'AND ' + filter_conditions.join(' AND ') : '';

        values.push(query_limit);
        query += `
            ${key_marker_condition}
            ${filter_sql}
        ORDER BY data->>'key' ASC
        LIMIT $${values.length};`;

        const result = await db_client.instance().executeSQL(query, values, {
            preferred_pool: 'read_only',
        });
        return result.rows.map(row => decode_json(this._objects.schema, row.data));
    }

    /**
     * Find noncurrent object versions eligible for NoncurrentVersionTransition.
     *
     * Uses window functions to compute:
     *  - successor_time: when this version became noncurrent (create_time of the next version)
     *  - rn: rank among versions of the same key (1 = newest noncurrent, 2 = next, etc.)
     *
     * A version is eligible when BOTH conditions are met (AND logic per S3 spec):
     *  - It has been noncurrent for >= noncurrent_days
     *  - There are > newer_noncurrent_versions newer noncurrent versions of the same key
     *    (if newer_noncurrent_versions is specified)
     *
     * Excludes deleted, reclaimed, currently-transitioning, and delete-marker objects.
     * Supports keyset pagination via key_marker + version_seq_marker.
     *
     * @param {{
     *   bucket_id: nb.ID,
     *   noncurrent_days: number,
     *   newer_noncurrent_versions?: number,
     *   prefix?: string,
     *   size_less?: number,
     *   size_greater?: number,
     *   tags?: Array<{key: string, value: string}>,
     *   batch_size: number,
     *   key_marker?: string,
     *   version_seq_marker?: number,
     * }} params
     * @returns {Promise<nb.ObjectMD[]>}
     */
    async find_versioned_objects_to_transition({
        bucket_id,
        noncurrent_days,
        newer_noncurrent_versions,
        prefix,
        size_less,
        size_greater,
        tags,
        batch_size,
        key_marker,
        version_seq_marker,
    }) {
        const table_name = this._objects.name;
        const query_limit = batch_size || 100;

        if (noncurrent_days === undefined) throw new Error('noncurrent_days is required');

        const values = [String(bucket_id)];

        // --- CTE base filters (applied before window functions) ---
        const base_conditions = [
            `data->>'bucket' = $${values.length}`,
            `(data->'deleted' IS NULL OR data->'deleted' = 'null'::jsonb)`,
            `(data->'upload_started' IS NULL OR data->'upload_started' = 'null'::jsonb)`,
            `(data->'reclaimed' IS NULL OR data->'reclaimed' = 'null'::jsonb)`,
            `(data->'delete_marker' IS NULL OR data->'delete_marker' = 'null'::jsonb)`,
        ];

        // Prefix filter goes in base_conditions — all versions of a key share the
        // same key, so filtering early is efficient.
        if (prefix) {
            const escaped = prefix.replace(/%/g, '\\%').replace(/_/g, '\\_');
            values.push(escaped + '%');
            base_conditions.push(`data->>'key' LIKE $${values.length}`);
        }

        // --- Ranked result filters (applied after window functions) ---
        values.push(noncurrent_days);
        const noncurrent_days_idx = values.length;
        const ranked_conditions = [
            // A noncurrent version becomes eligible after the configured number
            // of UTC calendar days from the day it became noncurrent.
            `(
                successor_time IS NOT NULL
                AND CURRENT_TIMESTAMP >= (
                    date_trunc('day', successor_time AT TIME ZONE 'UTC')
                    + interval '1 day'
                    + interval '1 day' * $${noncurrent_days_idx}
                ) AT TIME ZONE 'UTC'
            )`,
            // TODO: skipping all transition_info will not fit when more Transition targets exist;
            // promote already-transitioned noncurrent versions (e.g. GLACIER → DEEP_ARCHIVE) then.
            `(transition_info IS NULL OR transition_info = 'null'::jsonb)`,
        ];

        // Size and tag filters go in ranked_conditions — different versions of the
        // same key can have different sizes/tags. Filtering in base_conditions would
        // corrupt ROW_NUMBER() and LEAD() calculations.
        if (size_greater !== undefined && size_greater !== null) {
            values.push(Number(size_greater));
            ranked_conditions.push(`size > $${values.length}`);
        }
        if (size_less !== undefined && size_less !== null) {
            values.push(Number(size_less));
            ranked_conditions.push(`size < $${values.length}`);
        }
        if (tags && tags.length) {
            values.push(JSON.stringify(tags));
            ranked_conditions.push(`tags @> $${values.length}::jsonb`);
        }

        // NewerNoncurrentVersions: rn=1 is the newest noncurrent version, rn=2 is next, etc.
        // Only transition versions ranked beyond the retention count.
        if (newer_noncurrent_versions) {
            values.push(newer_noncurrent_versions + 1);
            ranked_conditions.push(`(rn > $${values.length})`);
        }

        // Composite keyset pagination on (key, version_seq).
        // Results are ordered by key ASC, version_seq DESC, so for the same key
        // we resume from versions with a lower version_seq than the marker.
        if (key_marker && version_seq_marker) {
            values.push(key_marker);
            const key_idx = values.length;
            values.push(version_seq_marker);
            const seq_idx = values.length;
            ranked_conditions.push(
                `((key = $${key_idx} AND version_seq < $${seq_idx}) OR key > $${key_idx})`
            );
        } else if (key_marker) {
            values.push(key_marker);
            ranked_conditions.push(`key > $${values.length}`);
        }

        values.push(query_limit);
        const query = `
            WITH ranked AS (
                SELECT
                    _id,
                    data->>'key' AS key,
                    (data->>'version_seq')::BIGINT AS version_seq,
                    (data->>'size')::BIGINT AS size,
                    data->'tagging' AS tags,
                    data->'transition_info' AS transition_info,
                    ROW_NUMBER() OVER (
                        PARTITION BY data->>'key'
                        ORDER BY (data->>'version_seq')::BIGINT DESC
                    ) AS rn,
                    LEAD((data->>'create_time')::timestamptz) OVER (
                        PARTITION BY data->>'key'
                        ORDER BY (data->>'version_seq')::BIGINT
                    ) AS successor_time
                FROM ${table_name}
                WHERE
                    ${sql_and_conditions(...base_conditions)}
            )
            SELECT t.*
            FROM ${table_name} t
            INNER JOIN ranked ON ranked._id = t._id
            WHERE
                ${sql_and_conditions(...ranked_conditions)}
            ORDER BY ranked.key ASC, ranked.version_seq DESC
            LIMIT $${values.length};`;

        dbg.log1('[find_versioned_objects_to_transition] generated query:', query, 'values:', values);
        const result = await db_client.instance().executeSQL(query, values, {
            preferred_pool: 'read_only',
        });
        return result.rows.map(row => decode_json(this._objects.schema, row.data));
    }
}

MDStore._instance = undefined;

/**
 * Parse the mapping array returned by the jsonb_agg queries.
 * Each entry contains one part with its chunk and a pre-aggregated blocks array.
 * Attaches decoded blocks to their respective frags, applying the optional sorter.
 *
 * @param {Object[]|null} mapping
 * @param {(a: any, b: any) => number} [sorter]
 * @returns {{ parts: nb.PartSchemaDB[], chunks_db: nb.ChunkSchemaDB[] }}
 */
function _parse_mapping(mapping, sorter) {
    const parts = [];
    const chunks_db = [];
    for (const entry of mapping || []) {
        const part = decode_json(object_part_schema, entry.part);
        const chunk = decode_json(data_chunk_schema, entry.chunk);
        const blocks = (entry.blocks || []).map(b => decode_json(data_block_schema, b));
        const blocks_by_frag = _.groupBy(blocks, b => b.frag.toHexString());
        for (const frag of chunk.frags) {
            let frag_blocks = blocks_by_frag[frag._id.toHexString()] || [];
            if (sorter) frag_blocks = frag_blocks.sort(sorter);
            frag.blocks = frag_blocks;
        }
        parts.push(part);
        chunks_db.push(chunk);
    }
    return { parts, chunks_db };
}

function compact(obj) {
    return _.omitBy(obj, _.isUndefined);
}

function compact_updates(set_updates, unset_updates, inc_updates) {
    const updates = compact({
        $set: set_updates,
        $unset: unset_updates,
        $inc: inc_updates,
    });
    if (_.isEmpty(updates)) throw new Error(`INVALID EMPTY UPDATES`);
    return updates;
}

function normalize_list_mr_results(mr_results, prefix) {
    return mr_results.map(r => (
        r._id[1] === 'common_prefix' ?
        ({ common_prefix: r.value || 1, key: prefix + r._id[0] }) :
        r.value
    ));
}

function sort_list_objects_with_delimiter(a, b) {
    // key is sorted in ascending order
    if (a.key < b.key) return -1;
    if (a.key > b.key) return 1;
    return 0;
}

function sort_list_versions_with_delimiter(a, b) {
    // key is sorted in ascending order
    if (a.key < b.key) return -1;
    if (a.key > b.key) return 1;
    // version_seq is sorted in *** descending *** order
    const a_version = a.version_seq || 0;
    const b_version = b.version_seq || 0;
    if (a_version < b_version) return 1;
    if (a_version > b_version) return -1;
    return 0;
}

function sort_list_uploads_with_delimiter(a, b) {
    // key is sorted in ascending order
    if (a.key < b.key) return -1;
    if (a.key > b.key) return 1;
    // upload_started is sorted in ascending order
    const a_upload = a.upload_started ? a.upload_started : 0;
    const b_upload = b.upload_started ? b.upload_started : 0;
    if (a_upload < b_upload) return -1;
    if (a_upload > b_upload) return 1;
    return 0;
}

/**
 * @param {string} id_str
 * @returns {nb.ID}
 */
function make_md_id(id_str) {
    return new mongodb.ObjectId(id_str);
}


// EXPORTS
exports.MDStore = MDStore;
exports.make_md_id = make_md_id;
