/* Copyright (C) 2016 NooBaa */
/*eslint max-lines: ["error", 2500]*/
/*eslint no-use-before-define: ["error", { "classes": false }]*/
'use strict';

const _ = require('lodash');
require('../util/fips');

const assert = require('assert');
const { default: Ajv } = require('ajv');
const crypto = require('crypto');
const util = require('util');
const EventEmitter = require('events').EventEmitter;
const { Pool, Client, escapeLiteral } = require('pg');
const parse_pg_connection_string = require('pg-connection-string').parseIntoClientConfig;

const P = require('./promise');
const dbg = require('./debug_module')(__filename);
const common_api = require('../api/common_api');
const schema_utils = require('./schema_utils');
const schema_keywords = require('./schema_keywords');
const mongodb = require('mongodb');
const mongo_to_pg = require('mongo-query-to-postgres-jsonb');
const fs = require('fs');
// TODO: Shouldn't be like that, we shouldn't use MongoDB functions to compare
const aggregate_functions = require('./aggregate_functions');
const { RpcError } = require('../rpc');
const SensitiveString = require('./sensitive_string');
const time_utils = require('./time_utils');
const config = require('../../config');
const ssl_utils = require('./ssl_utils');
const fs_utils = require('./fs_utils');

const DB_CONNECT_ERROR_MESSAGE = 'Could not acquire client from DB connection pool';

// pg-connection-string keeps RFC 3986 brackets on IPv6 literals (e.g. [::1]),
// which causes getaddrinfo ENOTFOUND when pg passes the host to net.connect.
// Workaround until fixed upstream: https://github.com/brianc/node-postgres/pull/3698
function normalize_pg_host(host) {
    if (!host) return host;
    return host.replace(/^\[(.+)\]$/, '$1');
}
mongodb.Binary.prototype[util.inspect.custom] = function custom_inspect_binary() {
    return `<mongodb.Binary ${this.buffer.toString('base64')} >`;
};


const COMPARISON_OPS = [
    '$eq',
    '$ne',
    '$gt',
    '$gte',
    '$lt',
    '$lte',
];


// temporary solution for encode\decode
// perfrom encode\decode json for every query to\from the DB
// TODO: eventually we want to perform this using the ajv process
// in schema_utils - handle
function decode_json(schema, val) {
    if (!schema) {
        return val;
    }
    if (schema.objectid === true) {
        return new mongodb.ObjectId(val);
    }
    if (schema.date === true) {
        return new Date(val);
    }

    if (schema.binary) {
        return Buffer.from(val, 'base64');
    }

    if (schema.type === 'object') {
        const obj = {};
        for (const key of Object.keys(val)) {
            obj[key] = decode_json(schema.properties && schema.properties[key], val[key]);
        }
        return obj;
    }

    if (schema.type === 'array') {
        const item_schema = schema.items;
        const arr = [];
        for (const item of val) {
            arr.push(decode_json(item_schema, item));
        }
        return arr;
    }

    if (schema.wrapper && schema.wrapper === SensitiveString) {
        return new SensitiveString(val).unwrap();
    }

    return val;
}

// convert certain types to a known representation
function encode_json(schema, val) {
    if (!val || !schema) {
        return val;
    }
    // eslint-disable-next-line no-use-before-define
    const ops = handle_ops_encoding(schema, val);
    if (ops) return ops;

    if (schema.objectid === true && val instanceof mongodb.ObjectID) {
        return val.toString();
    }

    if (schema.binary === true) {
        // assuming val is of type Buffer. convert to base64 string
        return val.toString('base64');
    }

    if (schema.type === 'object') {
        const obj = {};
        for (const key of Object.keys(val)) {
            obj[key] = encode_json(schema.properties && schema.properties[key], val[key]);
        }
        return obj;
    }

    if (schema.type === 'array') {
        const item_schema = schema.items;
        // specific case for handling find in array with no $find op
        if (!Array.isArray(val)) {
            return encode_json(item_schema, val);
        }

        const arr = [];
        for (const item of val) {
            arr.push(encode_json(item_schema, item));
        }
        return arr;
    }

    return val;
}

function handle_ops_encoding(schema, val) {

    if (!val) return;

    const obj = {};

    // handle $all
    if (val.$all) {
        obj.$all = [];
        for (const item of val.$all) {
            obj.$all.push(encode_json(schema, item));
        }
    }

    // handle $in
    if (val.$in) {
        obj.$in = [];
        for (const item of val.$in) {
            obj.$in.push(encode_json(schema, item));
        }
    }

    // handle $push
    if (val.$push) {
        obj.$push = {};
        for (const key of Object.keys(val.$push)) {
            obj.$push[key] = encode_json(schema.items, val.$push[key]);
        }
    }
    // handle $set
    if (val.$set) {
        obj.$set = {};
        for (const key of Object.keys(val.$set)) {
            obj.$set[key] = encode_json(schema.properties && schema.properties[key], val.$set[key]);
        }
    }

    // for simple comparison ops encode the operand
    for (const op of COMPARISON_OPS) {
        if (val[op]) {
            obj[op] = encode_json(schema, val[op]);
        }
    }

    // fill in with the rest of the keys
    if (Object.keys(obj).length > 0) {
        return { ...val, ...obj };
    }
}

let query_counter = 0;

async function log_query(pg_client, query, tag, millitook, should_explain) {
    const log_obj = {
        tag,
        took: millitook.toFixed(1) + 'ms',
        query,
        clients_pool: { total: pg_client.totalCount, waiting: pg_client.waitingCount, idle: pg_client.idleCount },
        stack: (new Error()).stack.split('\n').slice(1),
    };

    if (should_explain && process.env.PG_EXPLAIN_QUERIES === 'true') {
        let explain_res;
        const explain_q = { text: 'explain ' + query.text, values: query.values };
        try {
            explain_res = await pg_client.query(explain_q);
            log_obj.explain = explain_res.rows;
        } catch (err) {
            console.error('got error on explain', explain_q, err);
        }
    }

    if (millitook > config.LONG_DB_QUERY_THRESHOLD) {
        dbg.warn(
            `QUERY_LOG: LONG QUERY (OVER ${config.LONG_DB_QUERY_THRESHOLD} ms) -
            please check whether the DB and core pods have sufficient CPU and memory `,
            JSON.stringify(log_obj)
        );
    } else {
        dbg.log0('QUERY_LOG:', JSON.stringify(log_obj));
    }
}

function convert_sort(sort) {
    return mongo_to_pg.convertSort('data', sort)
        // fix all json columns refs to text references (->> instead of ->) refer
        .replace("data->'_id'", "data->>'_id'")
        .replace("data->'bucket'", "data->>'bucket'")
        .replace("data->'key'", "data->>'key'")
        .replace("data->'version_past'", "data->>'version_past'")
        // remove NULLS LAST or NULLS FIRST
        .replace(/ NULLS LAST| NULLS FIRST/g, "");
}

// temporary solution in oredr to make md-aggregator map-reduce queries to hit the index
// will use a sql function to convert between the two and we will changes values range to ::timestamp instead of ::jsonb
function convert_timestamps(where_clause) {
    if (where_clause.includes('data->\'deleted\'')) {
        where_clause = where_clause.replace(/data->'deleted'/g, 'to_ts(data->>\'deleted\')');
        where_clause += ' AND data ? \'deleted\'::text';
    }
    if (where_clause.includes('data->\'create_time\'')) {
        where_clause = where_clause.replace(/data->'create_time'/g, 'to_ts(data->>\'create_time\')');
        where_clause += ' AND data ? \'create_time\'::text';
    }
    const ts_regex = /\d{4}-[01]\d-[0-3]\dT[0-2]\d:[0-5]\d:[0-5]\d\.\d+([+-][0-2]\d:[0-5]\d|Z)/g;
    const timestamps = where_clause.match(ts_regex) || [];
    for (const ts of timestamps) {
        where_clause = where_clause.replace(ts + '"\'::jsonb', ts + '"\'::timestamp');
    }
    return where_clause;
}


function is_query_timeout_error(err) {
    return Boolean(err && err.message === 'Query read timeout');
}

// node-pg query_timeout rejects the client wait but often leaves the connection with an
// in-flight query (non-pipeline). Returning that client to the pool poisons the next borrower.
function mark_client_query_timed_out(pg_client, err) {
    if (pg_client && is_query_timeout_error(err)) {
        pg_client._nb_query_timed_out = err;
    }
}

function release_pg_client(pg_client, err) {
    if (!pg_client) return;
    const destroy_err = err || pg_client._nb_query_timed_out || undefined;
    try {
        // Passing an error removes the client from the pool instead of returning it as idle.
        pg_client.release(destroy_err);
    } catch (release_err) {
        dbg.warn('pg_client.release failed', release_err);
    }
}

async function _do_query(pg_client, q, transaction_counter, options = {}) {
    const {log_errors = true} = options;
    query_counter += 1;

    dbg.log3("pg_client.options?.host =", pg_client.options?.host, ", retry =", pg_client.retry_with_default_pool, ", q =", q);

    const tag = `T${_.padStart(transaction_counter, 8, '0')}|Q${_.padStart(query_counter.toString(), 8, '0')}`;
    try {
        // dbg.log0(`postgres_client: ${tag}: ${q.text}`, util.inspect(q.values, { depth: 6 }));
        const millistart = time_utils.millistamp();
        const res = await pg_client.query(q);
        const milliend = time_utils.millistamp();
        const millitook = milliend - millistart;
        if (process.env.PG_ENABLE_QUERY_LOG === 'true' || millitook > config.LONG_DB_QUERY_THRESHOLD) {
            // noticed that some failures in explain are invalidating the transaction.
            // myabe did something wrong but for now don't try to EXPLAIN the query when in transaction.
            await log_query(pg_client, q, tag, millitook, /*should_explain*/ transaction_counter === 0);
        }
        return res;
    } catch (err) {
        mark_client_query_timed_out(pg_client, err);
        if (err.routine === 'index_create' && err.code === '42P07') return;
        if (log_errors) {
            dbg.log0(`postgres_client: ${tag}: failed with error:`, err);
        }
        await log_query(pg_client, q, tag, 0, /*should_explain*/ false);
        if (pg_client.retry_with_default_pool) {
            dbg.warn("retrying with default pool. q = ", q);
            return _do_query(PostgresClient.instance().get_pool('default'), q, transaction_counter);
        }
        throw err;
    }
}

function get_id(data) {
    if (!data || !data._id) {
        throw new Error('data does not contain _id field');
    }
    return data._id;
}

function not_implemented() {
    throw new Error('NOT IMPLEMENTED');
}


let trans_counter = 1;

// builds postgres query for special case of $set with .$.
// other cases are not yet supported
function buildPostgresArrayQuery(table_name, update, find) {
    let arr_to_update;
    let latest_set;
    _.map(Object.keys(update), to_set => {

        const arr_and_property = to_set.split('.$.');
        if (arr_and_property.length > 1) {
            arr_to_update = arr_and_property[0];
            latest_set = `jsonb_set(${latest_set || 'data'}, array['${arr_to_update}', elem_index::text,` +
                ` '${arr_and_property[1]}'], '${JSON.stringify(update[to_set])}'::jsonb, true)`;
        } else {
            latest_set = `jsonb_set(${latest_set || 'data'}, '{${to_set}}', '${JSON.stringify(update[to_set])}'::jsonb)`;
        }
    });

    let [array_where, column_where] = ['', ''];
    _.map(Object.keys(find), key => {
        const find_in_array = arr_to_update && key.includes(arr_to_update);
        const prefix = find_in_array ? 'elem->>\'' + key.split('.')[1] + '\'' : key;
        const suffix = prefix + '=\'' + find[key].toString() + '\' and ';
        array_where += suffix;
        column_where += find_in_array ? '' : suffix;

    });
    array_where = array_where.substr(0, array_where.length - 4);
    column_where = column_where.substr(0, column_where.length - 4);

    // find index of item to set in array
    const from = (arr_to_update && `FROM (SELECT pos- 1 as elem_index FROM ${table_name}, jsonb_array_elements(data->'${arr_to_update}')` +
        ` with ordinality arr(elem, pos) WHERE ${array_where} ) SUB`) || '';

    const query = `UPDATE ${table_name} SET data = ${latest_set} ${from} WHERE ${column_where}`;
    return query;
}

function convert_array_query(table_name, encoded_update, encoded_find) {
    let query;
    // translation of '.$.' is currently supported for findAndUpdateOne and more specifcally to $set operations.
    const update_keys = encoded_update.$set && Object.keys(encoded_update.$set).filter(key => key.includes('.$.'));
    if (update_keys && update_keys.length) {
        query = buildPostgresArrayQuery(table_name, encoded_update.$set, encoded_find);
    }
    return query;
}

/**
 * CREATE INDEX SQL for a db_indexes entry (bootstrap and upgrade scripts).
 * @param {string} table_name
 * @param {{fields: Object, options?: Object}} index
 * @returns {string}
 */
function build_create_index_sql(table_name, index) {
    const { fields, options = {} } = index;
    const index_name = options.name || Object.keys(fields).join('_');
    const col_arr = [];
    _.forIn(fields, (value, key) => {
        if (index_name.startsWith('aggregate') && (key === 'deleted' || key === 'create_time')) {
            col_arr.push(`to_ts(data->>'${key}') ${value > 0 ? 'ASC' : 'DESC'}`);
        } else {
            col_arr.push(`(data->>'${key}') ${value > 0 ? 'ASC' : 'DESC'}`);
        }
    });
    const col_idx = `(${col_arr.join(',')})`;
    const uniq = options.unique ? 'UNIQUE' : '';
    const partial = options.partialFilterExpression ?
        `WHERE ${mongo_to_pg('data', options.partialFilterExpression, {disableContainmentQuery: true})}` : '';
    return `CREATE ${uniq} INDEX idx_btree_${table_name}_${index_name} ON ${table_name} USING BTREE ${col_idx} ${partial}`;
}

class PgTransaction {

    constructor(pg_pool) {
        this.transaction_id = trans_counter;
        trans_counter += 1;
        this.pg_pool = pg_pool;
    }

    async begin() {
        try {
            this.pg_client = await this.pg_pool.connect();
        } catch (err) {
            dbg.error(DB_CONNECT_ERROR_MESSAGE, err);
            throw new Error(DB_CONNECT_ERROR_MESSAGE);
        }
        this.pg_client.once('error', err => {
            dbg.error('got error on pg_transaction', err, this.transaction_id);
        });
        await _do_query(this.pg_client, { text: 'BEGIN TRANSACTION' }, this.transaction_id);
    }

    async query(text, values) {
        if (!this.pg_client) {
            throw new Error('pg_client does not exist');
        }
        return _do_query(this.pg_client, { text, values }, this.transaction_id);
    }

    async commit() {
        await this.query('COMMIT TRANSACTION');
    }

    /**
     * Acquire a connection, wrap the given queries in BEGIN/COMMIT, and send
     * everything as a single round-trip. On error the transaction is rolled
     * back before the connection is returned to the pool.
     * @param {string} batch_text - semicolon-separated SQL (without BEGIN/COMMIT)
     * @returns {Promise<any[]>} result set for each query (BEGIN/COMMIT entries excluded)
     */
    async execute_batch(batch_text) {
        try {
            this.pg_client = await this.pg_pool.connect();
        } catch (err) {
            dbg.error(DB_CONNECT_ERROR_MESSAGE, err);
            throw new Error(DB_CONNECT_ERROR_MESSAGE);
        }
        this.pg_client.once('error', err => {
            dbg.error('got error on pg_transaction', err, this.transaction_id);
        });
        try {
            const full_query = `BEGIN; ${batch_text}; COMMIT`;
            const raw = await _do_query(this.pg_client, { text: full_query }, this.transaction_id);
            const results = Array.isArray(raw) ? raw : [raw];
            return results.filter(r => r.command !== 'BEGIN' && r.command !== 'COMMIT');
        } catch (err) {
            // Timed-out clients are discarded on release(); don't wait another query_timeout on ROLLBACK.
            if (!is_query_timeout_error(err)) {
                try {
                    await _do_query(this.pg_client, { text: 'ROLLBACK' }, this.transaction_id);
                } catch (rollback_err) {
                    dbg.warn('rollback after batch error failed', rollback_err);
                }
            }
            throw err;
        }
    }

    async rollback() {
        await this.query('ROLLBACK TRANSACTION');
    }

    release() {
        if (this.pg_client) {
            this.pg_client.removeAllListeners('error');
            // Destroy timed-out clients instead of returning them as healthy — query_timeout
            // can leave an in-flight query on the socket (see mark_client_query_timed_out).
            release_pg_client(this.pg_client);
            this.pg_client = null;
        }
    }
}


/**
 * Shared SQL builders for BulkOp / MultiTableBulkOp.
 * Take explicit name+schema so single-table and multi-table paths share one implementation.
 */
function build_insert_sql(name, schema, doc) {
    const _id = get_id(doc);
    return `INSERT INTO ${name}(_id, data) VALUES(${escapeLiteral(String(_id))}, ${escapeLiteral(JSON.stringify(encode_json(schema, doc)))})`;
}

function build_update_one_sql(name, schema, find, update) {
    const encoded_update = encode_json(schema, update);
    const pg_update = mongo_to_pg.convertUpdate('data', encoded_update);
    const encoded_find = encode_json(schema, find);
    const pg_selector = mongo_to_pg('data', encoded_find, { disableContainmentQuery: true });
    return convert_array_query(name, encoded_update, encoded_find) ||
        `UPDATE ${name} SET data = ${pg_update} WHERE ${pg_selector}`;
}

function build_remove_one_sql(name, schema, find) {
    const pg_selector = mongo_to_pg('data', encode_json(schema, find), { disableContainmentQuery: true });
    return `DELETE FROM ${name} WHERE ${pg_selector}`;
}

class BulkOp {
    constructor({ pg_pool, name, schema }) {
        this.name = name;
        this.schema = schema;
        this.transaction = new PgTransaction(pg_pool);
        this.queries = [];
        this.length = 0;
        // this.nInserted = 0;
        // this.nMatched = 0;
        // this.nModified = 0;
    }

    insert(data) {
        this.add_query(build_insert_sql(this.name, this.schema, data));
        return this;
    }

    add_query(text) {
        this.length += 1;
        this.queries.push(text);
    }

    _get_batch_text() {
        return this.queries.join('; ');
    }

    async execute() {
        let ok = false;
        let pg_error;
        let nInserted = 0;
        let nMatched = 0;
        let nModified = 0;
        let nRemoved = 0;
        try {
            const results = await this.transaction.execute_batch(this._get_batch_text());
            for (const res of results) {
                if (res.command === 'UPDATE') {
                    nModified += res.rowCount;
                    nMatched += res.rowCount;
                } else if (res.command === 'INSERT') {
                    nInserted += res.rowCount;
                } else if (res.command === 'DELETE') {
                    nRemoved += res.rowCount;
                }
            }
            ok = true;
        } catch (err) {
            pg_error = err;
            dbg.error('BulkOp execute error', err);
        } finally {
            this.transaction.release();
        }

        return {
            err: pg_error,
            ok,
            nInserted,
            nMatched,
            nModified,
            nRemoved,
            // nUpserted is not used in our code. returning 0
            nUpserted: 0,
            getInsertedIds: not_implemented,
            getLastOp: not_implemented,
            getRawResponse: not_implemented,
            getUpsertedIdAt: not_implemented,
            getUpsertedIds: not_implemented,
            getWriteConcernError: _.noop,
            getWriteErrorAt: i => (ok ? undefined : {
                code: pg_error.code,
                index: i,
                errmsg: pg_error.message
            }),
            getWriteErrorCount: () => (ok ? 0 : this.queries.length),
            getWriteErrors: () => (ok ? [] : _.times(this.queries.length, i => ({
                code: pg_error.code,
                index: i,
                errmsg: pg_error.message
            }))),
            hasWriteErrors: () => !ok

        };

    }

    findAndUpdateOne(find, update) {
        this.add_query(build_update_one_sql(this.name, this.schema, find, update));
        return this;
    }
}

class UnorderedBulkOp extends BulkOp {

    find(selector) {
        return {
            // TODO length?
            length: this.queries.length,
            remove: not_implemented,
            removeOne: () => this.findAndRemoveOne(selector),
            replaceOne: not_implemented,
            update: not_implemented,
            updateOne: doc => this.findAndUpdateOne(selector, doc),
            upsert: not_implemented
        };
    }

    findAndRemoveOne(find) {
        this.add_query(build_remove_one_sql(this.name, this.schema, find));
        return this;
    }
}

class OrderedBulkOp extends BulkOp {

    find(selector) {
        return {
            delete: not_implemented,
            deleteOne: not_implemented,
            replaceOne: not_implemented,
            update: not_implemented,
            updateOne: doc => this.findAndUpdateOne(selector, doc),
            upsert: not_implemented
        };
    }

}

/**
 * BulkOp that can write to multiple tables in a single batched transaction.
 * Extends BulkOp to reuse add_query(), execute(), and transaction lifecycle.
 * Table name/schema are provided per call (unlike single-table BulkOp).
 * Optional transaction_lock serializes concurrent multi-table TXs via
 * pg_advisory_xact_lock to avoid cross-table row-lock deadlocks.
 */
class MultiTableBulkOp extends BulkOp {
    constructor({ pg_pool, transaction_lock }) {
        super({ pg_pool, name: undefined, schema: undefined });
        this.transaction_lock = transaction_lock;
    }

    /** @param {{ table: PostgresTable, docs: object[] }[]} entries */
    insert_many(entries) {
        for (const { table, docs } of entries) {
            if (!docs || !docs.length) continue;
            const values = docs.map(doc => {
                table.validate(doc);
                const _id = get_id(doc);
                return `(${escapeLiteral(String(_id))}, ${escapeLiteral(JSON.stringify(encode_json(table.schema, doc)))})`;
            });
            this.add_query(`INSERT INTO ${table.name}(_id, data) VALUES ${values.join(', ')}`);
        }
        return this;
    }

    // Callers (e.g. system_store) validate before stamping DB-only fields
    // like last_update that are not in the collection schema.
    insert(table, doc) {
        this.add_query(build_insert_sql(table.name, table.schema, doc));
        return this;
    }

    findAndUpdateOne(table, find, update) {
        this.add_query(build_update_one_sql(table.name, table.schema, find, update));
        return this;
    }

    findAndRemoveOne(table, find) {
        this.add_query(build_remove_one_sql(table.name, table.schema, find));
        return this;
    }

    /** UnorderedBulkOp-style proxy: insert / find().updateOne|removeOne */
    forTable(table) {
        return {
            insert: doc => this.insert(table, doc),
            find: selector => ({
                removeOne: () => this.findAndRemoveOne(table, selector),
                updateOne: doc => this.findAndUpdateOne(table, selector, doc),
            }),
        };
    }

    // Prepend the advisory lock in the batch text only — do not mutate
    // this.queries, so execute() error reporting stays tied to real ops.
    _get_batch_text() {
        if (!this.transaction_lock || !this.queries.length) return super._get_batch_text();
        return [
            `SET LOCAL lock_timeout = ${config.POSTGRES_LOCK_TIMEOUT_MS}`,
            `SELECT pg_advisory_xact_lock(hashtext(${escapeLiteral(this.transaction_lock)}))`,
            ...this.queries,
        ].join('; ');
    }

    /**
     * Add an UPDATE for a specific table to the batched transaction. Selector
     * may match multiple rows (e.g. { _id: { $in: [...] } }). Same SQL building
     * as the single-table BulkOp#findAndUpdateOne, but the table (name + schema)
     * is passed in rather than bound on the instance.
     * @param {PostgresTable} table
     * @param {object} selector
     * @param {object} update
     */
    update_many(table, selector, update) {
        this.add_query(build_update_one_sql(table.name, table.schema, selector, update));
        return this;
    }

    /** DELETE every row the selector matches (as findAndRemoveOne, despite its name) */
    delete_many(table, selector) {
        this.add_query(build_remove_one_sql(table.name, table.schema, selector));
        return this;
    }
}

class PostgresSequence {
    constructor(params) {
        const { name, client } = params;
        this.name = name;
        this.client = client;
        this.pool_key = params.postgres_pool || 'default';
    }

    seqname() {
        return this.name + "native";
    }

    async _create(pool) {
        try {
            await _do_query(pool, { text: `CREATE SEQUENCE IF NOT EXISTS ${this.seqname()} AS BIGINT;` }, 0);
        } catch (err) {
            dbg.error('PostgresSequence._create failed', err);
            throw err;
        }
    }

    get_pool() {
        const pool = this.client.get_pool(this.pool_key);
        if (!pool) {
            throw new Error(`The postgres clients pool ${this.pool_key} disconnected`);
        }
        return pool;
    }

    async nextsequence() {
        if (this.init_promise) await this.init_promise;
        const q = { text: `SELECT nextval('${this.seqname()}')` };
        const res = await _do_query(this.get_pool(), q, 0);
        return Number.parseInt(res.rows[0].nextval, 10);
    }

    async nextNsequences(n) {
        if (n <= 0) {
            return { start: 0, end: 0 };
        }

        if (this.init_promise) await this.init_promise;

        // A single statement, without BEGIN/COMMIT - get_pool() returns a pool, and each
        // pool query can run on a different connection, so BEGIN could leave a pooled
        // connection inside an open transaction. nextval() ignores transactions anyway.
        try {
            const query =
                `WITH vals AS (
                SELECT nextval('${this.seqname()}') AS val
                FROM generate_series(1, ${n})
            )
            SELECT min(val) AS start, max(val) AS end
            FROM vals;`;
            const res = await _do_query(this.get_pool(), { text: query }, 0);

            return {
                start: Number.parseInt(res.rows[0].start, 10),
                end: Number.parseInt(res.rows[0].end, 10)
            };
        } catch (e) {
            dbg.error("error allocating sequences", e);
            return { start: 0, end: 0 };
        }
    }
}

// TODO: Hint for the index is ignored
class PostgresTable {
    constructor(table_params) {
        const { schema, name, db_indexes, client, init_function } = table_params;
        this.name = name;
        this.init_function = init_function;
        const id_index = {
            fields: {
                _id: 1,
            },
            options: {
                name: '_id_index',
                unique: true,
            }
        };
        this.db_indexes = [id_index, ...(db_indexes || [])];
        this.schema = schema;
        this.client = client;
        this.capacity = table_params.capacity;

        // the pool to be used for the table
        this.pool_key = table_params.postgres_pool || 'default';

        // calculate an advisory_lock_key from this collection by taking the first 32 bit
        // of the sha256 of the table name
        const advisory_lock_key_string = crypto.createHash('sha256')
            .update(name)
            .digest('hex')
            .slice(0, 8);
        this.advisory_lock_key = parseInt(advisory_lock_key_string, 16);

        if (schema) {
            schema_utils.strictify(schema, {
                additionalProperties: false
            });
            this.client._ajv.addSchema(schema, name);
        }

        if (!process.env.CORETEST && !process.env.NC_NSFS_NO_DB_ENV) {
            // Run once a day
            // TODO: Configure from PostgreSQL
            setInterval(this.vacuumAndAnalyze, config.VACCUM_ANALYZER_INTERVAL, this).unref();
        }
    }


    get_pool(key = this.pool_key) {
        const pool = this.client.get_pool(key);
        if (!pool) {
            //if original get_pool was not for the default this.pool_key, try also this.pool_key
            if (key && key !== this.pool_key) {
                return this.get_pool();
            }
            throw new Error(`The postgres clients pool ${key} disconnected`);
        }
        return pool;
    }


    initializeUnorderedBulkOp() {
        return new UnorderedBulkOp({
            name: this.name,
            pg_pool: this.get_pool(),
            schema: this.schema
        });
    }

    initializeOrderedBulkOp() {
        return new OrderedBulkOp({ name: this.name, pg_pool: this.get_pool(), schema: this.schema });
    }

    async _create_table(pool) {
        const { init_function } = this;
        try {
            dbg.log0(`creating table ${this.name}`);
            await this.single_query(`CREATE TABLE IF NOT EXISTS ${this.name} (_id char(24) PRIMARY KEY, data jsonb)`, undefined, pool, true);
            if (init_function) await init_function(this);
        } catch (err) {
            dbg.error('got error on _init_table:', err);
            throw err;
        }

        if (this.db_indexes) {
            try {
                await Promise.all(this.db_indexes.map(index => this._create_db_index(index, pool)));
            } catch (err) {
                dbg.error('got error on creating db_indexes: FAILED', this.name, err);
                throw err;
            }
        }
    }

    /**
     * CREATE INDEX from a db_indexes entry. Ignores already-exists (42P07).
     * @param {{fields: Object, options?: Object}} index
     * @param {*} pool
     */
    async _create_db_index(index, pool) {
        try {
            const idx_str = build_create_index_sql(this.name, index);
            dbg.log0(`creating index in table ${this.name}:`, idx_str);
            await this.single_query(idx_str, undefined, pool, true);
            dbg.log0('db_indexes: created index', idx_str);
        } catch (err) {
            if (err.code === '42P07') return;
            dbg.error('got error on db_indexes: FAILED', this.name, err);
            throw err;
        }
    }

    // for simple queries pass client to use client.query
    async single_query(text, values, client, skip_init) {
        if (!skip_init) await this.init_promise;
        const q = { text, values };
        return _do_query(client || this.get_pool(), q, 0);
    }

    get_id(data) {
        return get_id(data);
    }

    async countDocuments(query) {
        let query_string = `SELECT COUNT(*) FROM ${this.name}`;
        if (!_.isEmpty(query)) query_string += ` WHERE ${mongo_to_pg('data', encode_json(this.schema, query), {disableContainmentQuery: true})}`;
        try {
            const res = await this.single_query(query_string);
            return Number(res.rows[0].count);
        } catch (err) {
            dbg.error('countDocuments failed', query, query_string, err);
            throw err;
        }
    }

    async vacuumAndAnalyze(context) {
        try {
            await context.single_query(`VACUUM (VERBOSE, ANALYZE) ${context.name}`);
            dbg.log0('vacuumAndAnalyze finished', context.name);
        } catch (err) {
            dbg.error('vacuumAndAnalyze failed', err);
        }
    }

    async estimatedDocumentCount() {
        try {
            const count = await this.single_query(`SELECT reltuples FROM pg_class WHERE relname = '${this.name}'`);
            return count.rows[0].reltuples;
        } catch (err) {
            dbg.error('estimatedDocumentCount failed', err);
            throw err;
        }
    }

    async estimatedQueryCount(query) {
        // TODO: Do an estimate
        return this.countDocuments(query);
    }

    /**
     * Insert one row. A table with capacity inserts only when fewer than that many rows match condition.
     * @param {object} data Document to insert. Must include _id.
     * @param {object} [condition] Rows that count toward the capacity. The whole table counts when omitted.
     * @returns {Promise<object>}
     */
    async insertOne(data, condition) {
        if (this.capacity !== undefined) return this._insertOneWithCapacity(data, condition);
        const _id = this.get_id(data);
        await this.single_query(`INSERT INTO ${this.name} (_id, data) VALUES ($1, $2)`, [String(_id), encode_json(this.schema, data)]);
        // TODO: Implement type
        return {};
    }

    async _insertOneWithClient(client, data) {

        const _id = this.get_id(data);
        await this.single_query(`INSERT INTO ${this.name} (_id, data) VALUES ($1, $2)`, [String(_id), encode_json(this.schema, data)], client);
        // TODO: Implement type
        return {};
    }

    // This is done mainly to be quick
    // Notice that the behaviour between MongoDB and PostgreSQL differs
    // In PostgreSQL we either push everything at once or do not push anything at all
    // In MongoDB we might push partially (succeed pushing several documents and fail on others), and it is done in parallel
    async insertManyUnordered(data) {

        const args = _.flatten(data.map(doc => [String(this.get_id(doc)), encode_json(this.schema, doc)]));
        const values_str = _.times(data.length, i => `($${(i * 2) + 1}, $${(i * 2) + 2})`).join(', ');
        await this.single_query(`INSERT INTO ${this.name} (_id, data) VALUES ${values_str}`, args);
        // TODO: Implement type
        return {};
    }

    async updateOne(selector, update, options = {}) {
        // console.warn('JENIA updateOne', selector, update, options);
        const encoded_update = encode_json(this.schema, update);
        const pg_update = mongo_to_pg.convertUpdate('data', encoded_update);
        const encoded_find = encode_json(this.schema, selector);
        const pg_selector = mongo_to_pg('data', encoded_find, { disableContainmentQuery: true });

        const dollar_array_query = convert_array_query(this.name, encoded_update, encoded_find);
        const query = (dollar_array_query || `UPDATE ${this.name} SET data = ${pg_update} WHERE ${pg_selector}`) + ' RETURNING _id, data';

        try {
            const res = await this.single_query(query);
            // console.warn('JENIA updateOne res', res);
            assert(res.rowCount <= 1, `_id must be unique. found ${res.rowCount} rows with _id=${selector._id} in table ${this.name}`);
            return res;
        } catch (err) {
            dbg.error(`updateOne failed`, selector, update, query, err);
            throw err;
        }
    }

    async _updateOneWithClient(client, selector, update, options = {}) {
        // console.warn('JENIA updateOne', selector, update, options);
        const pg_update = mongo_to_pg.convertUpdate('data', encode_json(this.schema, update));
        const pg_selector = mongo_to_pg('data', encode_json(this.schema, selector), { disableContainmentQuery: true });
        const query = `UPDATE ${this.name} SET data = ${pg_update} WHERE ${pg_selector} RETURNING _id, data`;
        try {
            const res = await this.single_query(query, null, client);
            assert(res.rowCount <= 1, `_id must be unique. found ${res.rowCount} rows with _id=${selector._id} in table ${this.name}`);
            return res;
        } catch (err) {
            dbg.error(`updateOneWithClient failed`, selector, update, query, err);
            throw err;
        }
    }

    async updateMany(selector, update) {

        const pg_update = mongo_to_pg.convertUpdate('data', encode_json(this.schema, update));
        const pg_selector = mongo_to_pg('data', encode_json(this.schema, selector), { disableContainmentQuery: true });
        const query = `UPDATE ${this.name} SET data = ${pg_update} WHERE ${pg_selector}`;
        try {
            await this.single_query(query);
            // TODO: Implement type
            return {};
        } catch (err) {
            dbg.error(`updateMany failed`, selector, update, query, err);
            throw err;
        }
    }

    async deleteMany(selector) {

        const pg_selector = mongo_to_pg('data', encode_json(this.schema, selector), { disableContainmentQuery: true });
        const query = `DELETE FROM ${this.name} WHERE ${pg_selector}`;
        try {
            await this.single_query(query);
            // TODO: Implement the type
            return {
                result: {
                    ok: 1
                }
            };
        } catch (err) {
            dbg.error(`deleteMany failed`, selector, query, err);
            throw err;
        }
    }

    async find(query, options = {}) {

        function isObject(v) {
            return (typeof v === 'object' && !Array.isArray(v) && v !== null);
        }
        /*
         * for $all operator to work correctly arrayFields argument should be used:
         *      https://github.com/thomas4019/mongo-query-to-postgres-jsonb#arrayfields
         * incorporating array fields in the options object:
         *      https://github.com/thomas4019/mongo-query-to-postgres-jsonb/blob/e0bb65eafc39458da30e4fc3c5f47ffb5d509fcc/index.js#L280
         * test example:
         *      https://github.com/thomas4019/mongo-query-to-postgres-jsonb/blob/e0bb65eafc39458da30e4fc3c5f47ffb5d509fcc/test/filter.js#L229
         */
        function calculateOptionsAndArrayFields(q) {
            const ops = ['$all'];
            const l = [];
            for (const p of Object.keys(q)) {
                for (const o of ops) {
                    if (isObject(q[p]) && q[p][o]) {
                        l.push(p);
                    }
                }
            }
            return { disableContainmentQuery: true, arrays: l };
        }

        const sql_query = {};
        sql_query.select = options.projection ? mongo_to_pg.convertSelect('data', options.projection) : '*';
        const encoded_query = encode_json(this.schema, query);
        sql_query.where = !_.isEmpty(query) && mongo_to_pg('data', encoded_query, calculateOptionsAndArrayFields(query));

        sql_query.order_by = options.sort && convert_sort(options.sort);
        sql_query.limit = options.limit;
        sql_query.offset = options.skip;
        let query_string = `SELECT ${sql_query.select} FROM ${this.name}`;
        if (sql_query.where) {
            query_string += ` WHERE ${sql_query.where}`;
        }
        if (sql_query.order_by) {
            query_string += ` ORDER BY ${sql_query.order_by}`;
        }
        if (sql_query.limit) {
            query_string += ` LIMIT ${sql_query.limit}`;
        }
        if (sql_query.offset) {
            query_string += ` OFFSET ${sql_query.offset}`;
        }
        try {
            const res = await this.single_query(query_string, undefined, this.get_pool(options.preferred_pool));
            return res.rows.map(row => decode_json(this.schema, row.data));
        } catch (err) {
            dbg.error('find failed', query, options, query_string, err);
            throw err;
        }

    }

    async findOne(query, options = {}) {

        let query_string = `SELECT * FROM ${this.name} WHERE ${mongo_to_pg('data', encode_json(this.schema, query), {disableContainmentQuery: true})}`;
        if (options.sort) {
            query_string += ` ORDER BY ${convert_sort(options.sort)}`;
        }
        query_string += ' LIMIT 1';
        try {
            const res = await this.single_query(query_string, undefined, this.get_pool(options.preferred_pool));
            if (res.rowCount === 0) return null;
            return res.rows.map(row => decode_json(this.schema, row.data))[0];
        } catch (err) {
            dbg.error('findOne failed', query, query_string, err);
            throw err;
        }
    }

    async mapReduceListObjects(options) {

        const sql_query = {};
        let mr_q;
        sql_query.where = mongo_to_pg('data', encode_json(this.schema, options.query), { disableContainmentQuery: true });
        sql_query.order_by = options.sort && convert_sort(options.sort);
        sql_query.limit = options.limit || 1000;
        try {
            mr_q = `SELECT _id, value FROM map_common_prefixes('${options.scope.prefix || ''}', '${options.scope.delimiter || ''}', $$${sql_query.where}$$, $$${sql_query.order_by}$$, ${sql_query.limit})`;
            const res = await this.single_query(mr_q);
            return res.rows.map(row => {
                const r_row = { _id: row._id };
                if (row.value === null) {
                    return _.defaults(r_row, { value: 1 });
                } else {
                    // _id is unique per object
                    return _.defaults(r_row, { value: decode_json(this.schema, row.value) });
                }
            });
        } catch (err) {
            dbg.error('mapReduceListObjects failed', options, mr_q, err);
            throw err;
        }
    }

    async mapReduceAggregate(func, options) {

        let mr_q;
        let query_string;
        try {
            const where_clause = convert_timestamps(mongo_to_pg('data', encode_json(this.schema, options.query)));
            query_string = `SELECT * FROM ${this.name} WHERE ${where_clause}`;
            mr_q = `SELECT _id, SUM(value) AS value FROM ${func}($$${query_string}$$) GROUP BY _id`;
            const res = await this.single_query(mr_q);
            return res.rows;
        } catch (err) {
            dbg.error('mapReduceAggregate failed', func, options, query_string, mr_q, err);
            throw err;
        }
    }

    async mapReduce(map, reduce, params) {
        switch (map) {
            case aggregate_functions.map_aggregate_objects:
                return this.mapReduceAggregate('map_aggregate_objects', params);
            case aggregate_functions.map_aggregate_chunks:
                return this.mapReduceAggregate('map_aggregate_chunks', params);
            case aggregate_functions.map_aggregate_blocks:
                return this.mapReduceAggregate('map_aggregate_blocks', params);
            case aggregate_functions.map_common_prefixes:
                return this.mapReduceListObjects(params);
            default:
                throw new Error('TODO mapReduce');
        }
    }

    async distinct(property, query, options) {

        const sql_query = {};
        const select = {};
        select[property] = 1;
        sql_query.select = mongo_to_pg.convertSelect('data', select);
        sql_query.where = mongo_to_pg('data', encode_json(this.schema, query), { disableContainmentQuery: true });
        sql_query.order_by = options.sort && convert_sort(options.sort).replace("data->'bucket'", "data->>'bucket'");
        sql_query.limit = options.limit;
        sql_query.offset = options.skip;
        let query_string = `SELECT DISTINCT ON (data->>'${property}') ${sql_query.select} FROM ${this.name} WHERE ${sql_query.where}`;
        if (sql_query.order_by) {
            query_string += ` ORDER BY ${sql_query.order_by}`;
        }
        if (sql_query.limit) {
            query_string += ` LIMIT ${sql_query.limit}`;
        }
        if (sql_query.offset) {
            query_string += ` OFFSET ${sql_query.offset}`;
        }
        try {
            const res = await this.single_query(query_string);
            return res.rows.map(row => decode_json(this.schema, row.data)[property]);
        } catch (err) {
            dbg.error('distinct failed', query, options, query_string, err);
            throw err;
        }
    }

    _prepare_aggregate_group_query(obj) {
        const selects = [];
        let gby;
        _.forIn(obj, (value, key) => {
            if (_.isObjectLike(value)) {
                const op = Object.keys(value)[0];
                switch (op) {
                    case '$sum': {
                        let v = value[op];
                        if (_.isString(v) && v.indexOf('$') === 0) {
                            v = `data->>'${v.substring(1)}'`;
                        } else if (_.isNumber(v)) {
                            v = v.toString();
                        }
                        selects.push(`SUM((${v})::NUMERIC) AS ${key}`);
                        break;
                    }
                    case '$max': {
                        let v = value[op];
                        if (_.isString(v) && v.indexOf('$') === 0) {
                            v = `data->>'${v.substring(1)}'`;
                        } else if (_.isNumber(v)) {
                            v = v.toString();
                        }
                        selects.push(`MAX((${v})::NUMERIC) AS ${key}`);
                        break;
                    }
                    case '$push': {
                        let v = value[op];
                        if (_.isObjectLike(v)) {
                            const json = [];
                            _.forIn(v, (pv, pk) => {
                                json.push(`'${pk}'`);
                                if (_.isString(pv) && pv.indexOf('$') === 0) {
                                    json.push(`data->>'${pv.substring(1)}'`);
                                }
                            });
                            v = `json_agg(json_build_object(${json.join(',')}))`;
                        }
                        selects.push(`${v} AS ${key}`);
                        break;
                    }
                    default:
                        break;
                }
            } else if (_.isString(value) && value.indexOf('$') === 0) {
                const prop = value.substring(1);
                if (key === '_id') gby = prop;
                selects.push(`(data->'${prop}') AS ${key}`);
            }
        });

        return {
            SELECT: `${selects.join(',')}`,
            GROUP_BY: `data->'${gby}'`,
        };
    }

    _prepare_aggregate_count_query(str) {
        return `SELECT COUNT(*) AS ${str} FROM %TABLE%`;
    }

    _prepare_aggregate_sample_query(obj) {
        const { size } = obj;
        return `SELECT * FROM %TABLE% ORDER BY RANDOM() LIMIT ${size}`;
    }

    async groupBy(match, group) {
        const WHERE = mongo_to_pg('data', encode_json(this.schema, match), { disableContainmentQuery: true });
        const P_GROUP = this._prepare_aggregate_group_query(group);
        try {
            const res = await this.single_query(`SELECT ${P_GROUP.SELECT} FROM ${this.name} WHERE ${WHERE} GROUP BY ${P_GROUP.GROUP_BY}`);
            return res.rows.map(row => { // this is temp fix as all the keys suppose to be ints except _id
                const new_row = {};
                for (const key of Object.keys(row)) {
                    if (key === '_id') {
                        new_row._id = new mongodb.ObjectID(row[key]);
                    } else {
                        new_row[key] = parseInt(row[key], 10);
                    }
                }
                return new_row;
            });
        } catch (err) {
            dbg.error('groupBy failed', match, group, WHERE, P_GROUP, err);
            throw err;
        }
    }

    /**
     * findOneAndUpdate finds the first entry that matches the selector and applies the given update to it.
     *
     * If upsert is true, it will create the entry if it doesn't exist - this will only create the entry
     * with _id, if more fields are needed to be created "atomically" then `upsert_fields` should be used.
     *
     * `upsert_fields` is not available in mongo as mongo by default creates even the nested fields if missing.
     * @param {Record<string, any>} query aka Selector
     * @param {Record<string, any>} update updates to apply
     * @param {{
     *   upsert: boolean,
     *   returnOriginal: boolean,
     *   upsert_fields: Record<string, any>
     * }} options
     * @returns
     */
    async findOneAndUpdate(query, update, options) {
        if (options.returnOriginal !== false) {
            throw new Error('returnOriginal=true is not supported by the DB client API. must be set to false explicitly');
        }
        const { upsert } = options;
        if (upsert) {
            return this._upsert(query, update, options);
        } else {
            const update_res = await this.updateOne(query, update, options);
            if (update_res.rowCount > 0) {
                return { value: update_res.rows.map(row => decode_json(this.schema, row.data))[0] };
            } else {
                return null;
            }
        }
    }


    async try_lock_table(client) {
        // the advisory_xact_lock is a transaction level lock that is auto released when the transaction ends
        const res = await client.query('SELECT pg_try_advisory_lock($1)', [this.advisory_lock_key]);
        if (!res.rows || !res.rows.length || _.isUndefined(res.rows[0].pg_try_advisory_lock)) {
            throw new Error('unexpected response for pg_try_advisory_lock');
        }
        return res.rows[0].pg_try_advisory_lock;

    }

    async unlock_table(client) {
        // the advisory_xact_lock is a transaction level lock that is auto released when the transaction ends
        const res = await client.query('SELECT pg_advisory_unlock($1)', [this.advisory_lock_key]);
        if (!res.rows || !res.rows.length || _.isUndefined(res.rows[0].pg_advisory_unlock)) {
            throw new Error('unexpected response for pg_advisory_unlock');
        }
        return res.rows[0].pg_advisory_unlock;
    }

    async _upsert(query, update, options) {
        await this.init_promise;
        const MAX_RETRIES = 5;
        let retries = 0;
        // eslint-disable-next-line no-constant-condition
        while (true) {
            let pg_client;
            let locked;
            try {
                pg_client = await this.get_pool().connect();
                let update_res = await this._updateOneWithClient(pg_client, query, update, options);
                if (update_res.rowCount === 0) {
                    // try to lock the advisory_lock_key for this table, try update and insert the first doc if 0 docs updated
                    locked = await this.try_lock_table(pg_client);
                    if (locked) {
                        // try update again to avoid race conditions
                        update_res = await this._updateOneWithClient(pg_client, query, update, options);
                        if (update_res.rowCount === 0) {
                            const data = { _id: this.client.generate_id(), ...(options.upsert_fields || {}) };
                            await this.insertOne(data);
                            update_res = await this.updateOne(data, update, options);
                        }
                        await this.unlock_table(pg_client);
                        locked = false;
                    } else {
                        // lock was already taken which means that another call to findOneAndUpdate should have inserted.
                        // throw and retry
                        dbg.log0(`advisory lock is taken. throwing and retrying`);
                        const err = new Error(`retry update after advisory lock release ${this.name}`);
                        err.retry = true;
                        throw err;
                    }
                }
                return { value: update_res.rows.map(row => decode_json(this.schema, row.data))[0] };
            } catch (err) {
                // try_lock_table / unlock_table use client.query directly (not _do_query).
                mark_client_query_timed_out(pg_client, err);
                if (err.retry && retries < MAX_RETRIES) {
                    retries += 1;
                    // TODO: should we add a delay here?
                    dbg.log0(`${err.message} - will retry. retries=${retries}`);
                } else if (err.message === DB_CONNECT_ERROR_MESSAGE) {
                    dbg.error(DB_CONNECT_ERROR_MESSAGE, err);
                    throw err;
                } else {
                    dbg.error(`findOneAndUpdate failed`, query, update, options, err);
                    throw err;
                }
            } finally {
                // Always release. If unlock fails (e.g. query_timeout on a black-holed socket),
                // discard the client — returning it idle would leak a checked-out connection
                // and could reuse one that still holds an advisory lock or in-flight query.
                let release_err;
                if (locked && pg_client) {
                    try {
                        await this.unlock_table(pg_client);
                    } catch (unlock_err) {
                        dbg.warn(`unlock_table failed after upsert on ${this.name}, discarding client`, unlock_err);
                        mark_client_query_timed_out(pg_client, unlock_err);
                        release_err = unlock_err;
                    }
                    locked = false;
                }
                release_pg_client(pg_client, release_err);
            }
        }
    }

    async stats() {
        // TODO
        return {
            ns: 'TODO',
            count: Infinity,
            size: Infinity,
            avgObjSize: Infinity,
            storageSize: Infinity,
            numExtents: Infinity,
            nindexes: Infinity,
            lastExtentSize: Infinity,
            paddingFactor: Infinity,
            totalIndexSize: Infinity,
            indexSizes: {
                _id_: Infinity,
                dedup_key_1: Infinity,
            },
            capped: false,
            max: Infinity,
            maxSize: Infinity,
            ok: Infinity,
        };
    }

    async deleteOne(selector) {

        const pg_selector = mongo_to_pg('data', encode_json(this.schema, selector), { disableContainmentQuery: true });
        const query = `DELETE FROM ${this.name} WHERE ${pg_selector}`;
        try {
            await this.single_query(query);
            // TODO: To be compatible with type
            return {};
        } catch (err) {
            dbg.error(`deleteOne failed`, selector, query, err);
            throw err;
        }
    }

    validate(doc, warn) {
        const validator = this.client._ajv.getSchema(this.name);
        if (!validator(doc)) {
            const msg = `INVALID_SCHEMA_DB ${this.name}`;
            if (warn === 'warn') {
                if (config.INVALID_SCHEMA_DB_INSPECT_ENABLED) {
                    dbg.warn(msg,
                        'ERRORS', util.inspect(validator.errors, true, null, true),
                        'DOC', util.inspect(doc, true, null, true));
                } else {
                    dbg.warn(msg);
                }
            } else {
                if (config.INVALID_SCHEMA_DB_INSPECT_ENABLED) {
                    dbg.error(msg,
                        'ERRORS', util.inspect(validator.errors, true, null, true),
                        'DOC', util.inspect(doc, true, null, true));
                } else {
                    dbg.error(msg);
                }
                throw new Error(msg);
            }
        }
        return doc;
    }

    col() {
        return this;
    }

    /**
     * Insert one row only when fewer than capacity rows match condition.
     * The advisory lock and the insert are one BulkOp batch, so the lock is held
     * until that batch commits and two producers cannot both take the last free slot.
     * @param {object} data Document to insert. Must include _id.
     * @param {object} [condition] Rows that count toward the capacity. The whole table counts when omitted.
     * @returns {Promise<object>}
     */
    async _insertOneWithCapacity(data, condition) {
        const _id = this.get_id(data);
        const where = _.isEmpty(condition) ?
            '' :
            ` WHERE ${mongo_to_pg('data', encode_json(this.schema, condition), {disableContainmentQuery: true})}`;
        const bulk = this.initializeOrderedBulkOp();
        const doc = escapeLiteral(JSON.stringify(encode_json(this.schema, data)));
        bulk.add_query(`SELECT pg_advisory_xact_lock(${Number(this.advisory_lock_key)})`);
        bulk.add_query(
            `INSERT INTO ${this.name} (_id, data) SELECT ${escapeLiteral(String(_id))}, ${doc}::jsonb ` +
            `WHERE (SELECT count(*)::int FROM ${this.name}${where}) < ${Number(this.capacity)}`,
        );
        const res = await bulk.execute();
        if (res.err) throw res.err;
        if (res.nInserted) return {};
        const scope = data.queue_name ? `${this.name} ${data.queue_name}` : this.name;
        const message = `_insertOneWithCapacity: ${scope} is full, capacity=${this.capacity}`;
        dbg.error(message);
        throw new Error(message);
    }

}

/**
 * CREATE INDEX SQL for a native table. fields are real column names.
 * @param {string} table_name
 * @param {{fields: Object, options?: Object}} index
 * @returns {string}
 */
function build_create_native_index_sql(table_name, index) {
    const { fields, options = {} } = index;
    const index_name = options.name || Object.keys(fields).join('_');
    if (options.partialFilterExpression) {
        throw new Error(`native index ${table_name}.${index_name} does not support partialFilterExpression`);
    }
    const col_arr = [];
    _.forIn(fields, (value, key) => {
        col_arr.push(`${key} ${value > 0 ? 'ASC' : 'DESC'}`);
    });
    const uniq = options.unique ? 'UNIQUE' : '';
    return `CREATE ${uniq} INDEX idx_btree_${table_name}_${index_name} ON ${table_name} USING BTREE (${col_arr.join(',')})`;
}

/**
 * SQL table with one column per schema property.
 * The schema is a column list for CREATE TABLE.
 */
class PostgresNativeTable {
    constructor(table_params) {
        const { schema, name, db_indexes, client, init_function } = table_params;
        this.name = name;
        this.init_function = init_function;
        this.db_indexes = db_indexes || [];
        this.schema = schema;
        this.client = client;
        this.pool_key = table_params.postgres_pool || 'default';

        this.primary_key = this._check_primary_key(this.schema?.primary_key);
    }

    get_pool(key = this.pool_key) {
        const pool = this.client.get_pool(key);
        if (!pool) {
            if (key && key !== this.pool_key) {
                return this.get_pool();
            }
            throw new Error(`The postgres clients pool ${key} disconnected`);
        }
        return pool;
    }

    async single_query(text, values, client, skip_init) {
        if (!skip_init) await this.init_promise;
        const q = { text, values };
        return _do_query(client || this.get_pool(), q, 0);
    }

    /**
     * @param {Object} prop_schema
     * @returns {string}
     */
    _schema_type_to_pg(prop_schema) {
        if (!prop_schema) return 'TEXT';
        if (prop_schema.objectid === true) return 'CHAR(24)';
        if (prop_schema.date === true) return 'TIMESTAMPTZ';
        if (prop_schema.binary === true) return 'BYTEA';
        switch (prop_schema.type) {
            case 'integer': return 'BIGINT';
            case 'number': return 'DOUBLE PRECISION';
            case 'boolean': return 'BOOLEAN';
            case 'object': return 'JSONB';
            case 'array': return 'JSONB';
            default: return 'TEXT';
        }
    }

    /**
     * primary_key is the table PRIMARY KEY. Postgres builds the unique index for it.
     * @param {string[] | undefined} primary_key
     * @returns {string[]}
     */
    _check_primary_key(primary_key) {
        if (!primary_key) return [];
        if (!Array.isArray(primary_key) || !primary_key.length) {
            throw new Error(`native table ${this.name} primary_key must be a list of columns`);
        }
        const props = (this.schema && this.schema.properties) || {};
        const seen = new Set();
        for (const col of primary_key) {
            if (!props[col]) {
                throw new Error(`native table ${this.name} primary key column ${col} is not in the schema`);
            }
            if (seen.has(col)) {
                throw new Error(`native table ${this.name} primary key repeats column ${col}`);
            }
            seen.add(col);
        }
        return primary_key;
    }

    /**
     * Column list for CREATE TABLE. Columns are schema.properties, in schema order.
     * Required properties are NOT NULL. primary_key is appended as a table constraint.
     * @returns {string}
     */
    _build_columns_ddl() {
        const props = (this.schema && this.schema.properties) || {};
        const required = new Set((this.schema && this.schema.required) || []);
        const col_defs = [];
        for (const [col, prop_schema] of Object.entries(props)) {
            const pg_type = this._schema_type_to_pg(prop_schema);
            const not_null = required.has(col) ? ' NOT NULL' : '';
            col_defs.push(`${col} ${pg_type}${not_null}`);
        }
        if (!col_defs.length) {
            throw new Error(`native table ${this.name} schema has no properties`);
        }
        if (this.primary_key.length) {
            col_defs.push(`PRIMARY KEY (${this.primary_key.join(', ')})`);
        }
        return col_defs.join(', ');
    }

    async _create_table(pool) {
        const { init_function } = this;
        try {
            dbg.log0(`creating table ${this.name}`);
            const create_sql = `CREATE TABLE IF NOT EXISTS ${this.name} (${this._build_columns_ddl()})`;
            await this.single_query(create_sql, undefined, pool, true);
            if (init_function) await init_function(this);
        } catch (err) {
            dbg.error('got error on _init_table:', err);
            throw err;
        }

        if (this.db_indexes) {
            try {
                await Promise.all(this.db_indexes.map(index => this._create_db_index(index, pool)));
            } catch (err) {
                dbg.error('got error on creating db_indexes: FAILED', this.name, err);
                throw err;
            }
        }
    }

    /**
     * @param {{fields: Object, options?: Object}} index
     * @param {*} pool
     */
    async _create_db_index(index, pool) {
        try {
            const idx_str = build_create_native_index_sql(this.name, index);
            dbg.log0(`creating index in table ${this.name}:`, idx_str);
            await this.single_query(idx_str, undefined, pool, true);
            dbg.log0('db_indexes: created index', idx_str);
        } catch (err) {
            if (err.code === '42P07') return;
            dbg.error('got error on db_indexes: FAILED', this.name, err);
            throw err;
        }
    }
}


class PostgresClient extends EventEmitter {

    /**
     * @param {PostgresClient} client
     * @returns {nb.DBClient}
     */
    static implements_interface(client) { return client; }

    // JENIA TODO:
    async is_collection_indexes_ready() { return true; }

    async dropDatabase() {
        let pg_client;
        try {
            if (process.env.POSTGRES_SSL_REQUIRED) await this._load_ssl_certs();
            pg_client = new Client({ ...this.new_pool_params, database: undefined });
            await pg_client.connect();
            await pg_client.query(`DROP DATABASE ${this.new_pool_params.database}`);
        } catch (err) {
            if (err.code === '3D000') return;
            throw err;
        } finally {
            if (pg_client) await pg_client.end();
        }
    }

    async createDatabase() {
        let pg_client;
        try {
            if (process.env.POSTGRES_SSL_REQUIRED) await this._load_ssl_certs();
            pg_client = new Client({ ...this.new_pool_params, database: undefined });
            await pg_client.connect();
            await pg_client.query(`CREATE DATABASE ${this.new_pool_params.database} WITH LC_COLLATE = 'C' TEMPLATE template0`);
        } catch (err) {
            if (err.code === '3D000') return;
            throw err;
        } finally {
            if (pg_client) await pg_client.end();
        }
    }

    async disconnect() {
        dbg.log0('disconnect called');
        this._disconnected_state = true;
        this._connect_promise = null;
        this._destroy_all_pools();
        if (this.ssl_cert_info) {
            this.ssl_cert_info.removeListener(this._update_ssl_cert);
        }
    }

    async reconnect() {
        dbg.log0(`reconnect called`);
        this.disconnect();
        return this.connect();
    }

    set_db_name(name) {
        if (this.is_connected()) throw new Error('Cannot set DB name to connected DB');
        this.new_pool_params.database = name;
    }
    get_db_name() {
        return this.new_pool_params.database;
    }

    get_pool(name = 'default') {
        return this.pools[name].instance;
    }

    /**
     * @param {{ pool_name?: string, transaction_lock?: string }} [options]
     *        transaction_lock enables pg_advisory_xact_lock for the batch to
     *        serialize concurrent multi-table TXs.
     */
    initializeMultiTableBulkOp(options = {}) {
        const { pool_name = 'default', transaction_lock } = options;
        return new MultiTableBulkOp({
            pg_pool: this.get_pool(pool_name),
            transaction_lock,
        });
    }

    /**
     * Resolve pool for raw SQL. If `preferred_pool` is missing or unavailable,
     * falls back to the `default` pool (same name as {@link PostgresClient#get_pool}).
     *
     * @param {string} [preferred_pool='default']
     * @returns {import('pg').Pool}
     */
    _get_pool_for_sql(preferred_pool = 'default') {
        const pool = this.get_pool(preferred_pool);
        if (!pool) {
            if (preferred_pool && preferred_pool !== 'default') {
                return this._get_pool_for_sql('default');
            }
            throw new Error(`The postgres clients pool ${preferred_pool} disconnected`);
        }
        return pool;
    }

    /**
     * Raw SQL against the DB. Uses `preferred_pool` when set; defaults to `default`.
     * If that pool is unavailable, falls back to the `default` pool.
     *
     * @template T
     * @param {string} query
     * @param {Array<any>} params
     * @param {{
     *   query_name?: string,
     *   preferred_pool?: string,
     *   log_errors?: boolean,
     * }} [options={}]
     * @returns {Promise<import('pg').QueryResult<T>>}
     */
    async executeSQL(query, params, options = {}) {
        const { query_name, preferred_pool = 'default', log_errors = true } = options;
        const pool = this._get_pool_for_sql(preferred_pool);

        const q = {
            text: query,
            values: params,
        };

        if (query_name) {
            q.name = query_name;
        }

        const res = await _do_query(pool, q, 0, { log_errors });

        return res;
    }

    constructor(params) {
        super();
        this.tables = [];
        this.native_tables = [];
        this.sequences = [];

        this.pools = {
            default: {
                instance: null,
                size: config.POSTGRES_DEFAULT_MAX_CLIENTS
            },
            md: {
                instance: null,
                size: config.POSTGRES_MD_MAX_CLIENTS
            },
            read_only: {
                instance: null,
                size: config.POSTGRES_DEFAULT_MAX_CLIENTS,
                retry_with_default_pool: true
            }
        };


        if (process.env.POSTGRES_CONNECTION_STRING_PATH) {
            const connection_string = fs.readFileSync(process.env.POSTGRES_CONNECTION_STRING_PATH, "utf8").trim();
            const parsed_params = parse_pg_connection_string(connection_string);
            parsed_params.host = normalize_pg_host(parsed_params.host);
            /** @type {import('pg').PoolConfig} */
            this.new_pool_params = {
                ...parsed_params,
                ...params,
            };
        } else {
            // get the connection configuration. first from env, then from file, then default
            const host = process.env.POSTGRES_HOST || fs_utils.try_read_file_sync(process.env.POSTGRES_HOST_PATH) || '127.0.0.1';
            //optional read-only host. if not present defaults to general pg host
            let host_ro = process.env.POSTGRES_HOST_RO || fs_utils.try_read_file_sync(process.env.POSTGRES_HOST_RO_PATH) || host;
            //if POSTGRES_USE_READ_ONLY is off, switch to regular host
            if (!config.POSTGRES_USE_READ_ONLY) {
                host_ro = host;
            }
            const user = process.env.POSTGRES_USER || fs_utils.try_read_file_sync(process.env.POSTGRES_USER_PATH) || 'postgres';
            const password = process.env.POSTGRES_PASSWORD || fs_utils.try_read_file_sync(process.env.POSTGRES_PASSWORD_PATH) || 'noobaa';
            const database = process.env.POSTGRES_DBNAME || fs_utils.try_read_file_sync(process.env.POSTGRES_DBNAME_PATH) || 'nbcore';
            const port = parseInt(process.env.POSTGRES_PORT || fs_utils.try_read_file_sync(process.env.POSTGRES_PORT_PATH) || '5432', 10);
            // TODO: This need to move to another function
            this.new_pool_params = {
                host,
                user,
                password,
                database,
                port,
                ...params,
            };
            this.pools.read_only.host = host_ro;
        }
        // As we now also support external DB we don't want to print secret user data
        // so this code will mask out passwords from the printed pool params
        this.print_pool_params = _.omit(this.new_pool_params, 'password');

        PostgresClient.implements_interface(this);
        this._ajv = new Ajv({ verbose: true, allErrors: true });
        this._ajv.addKeyword(schema_keywords.KEYWORDS.methods);
        this._ajv.addKeyword(schema_keywords.KEYWORDS.doc);
        this._ajv.addKeyword(schema_keywords.KEYWORDS.date);
        this._ajv.addKeyword(schema_keywords.KEYWORDS.idate);
        this._ajv.addKeyword(schema_keywords.KEYWORDS.objectid);
        this._ajv.addKeyword(schema_keywords.KEYWORDS.binary);
        this._ajv.addKeyword(schema_keywords.KEYWORDS.wrapper);
        this._ajv.addSchema(common_api);

        // this.emit('reconnect');

        /* exported constants */
        this.operators = new Set([
            '$inc',
            '$mul',
            '$rename',
            '$setOnInsert',
            '$set',
            '$unset',
            '$min',
            '$max',
            '$currentDate',
            '$addToSet',
            '$pop',
            '$pullAll',
            '$pull',
            '$pushAll',
            '$push',
            '$each',
            '$slice',
            '$sort',
            '$position',
            '$bit',
            '$isolated'
        ]);
    }

    /**
     * @returns {PostgresClient}
     */
    static instance() {
        if (!PostgresClient._instance) PostgresClient._instance = new PostgresClient();
        return PostgresClient._instance;
    }

    // Loading the postgres functions into the DB from sql_functions/
    async _load_sql_functions(pool) {
        let pg_client;
        try {
            pg_client = await pool.connect();
            const sql_functions = fs.readdirSync(`${__dirname}/sql_functions/`).sort();
            for (const fname of sql_functions) {
                dbg.log0("apply_sql_functions sql function", fname);
                const func = fs.readFileSync(`${__dirname}/sql_functions/${fname}`, "utf8");
                await pg_client.query(func);
            }
        } catch (err) {
            dbg.error('apply_sql_functions execute error', err);
            throw err;
        } finally {
            if (pg_client) pg_client.release();
        }
    }

    define_sequence(params) {
        if (_.find(this.sequences, s => s.name === params.name)) {
            throw new Error('define_sequence: sequence already defined ' + params.name);
        }
        const seq = new PostgresSequence({ ...params, client: this });
        this.sequences.push(seq);

        if (this.default_pool) {
            seq.init_promise = seq._create(this.default_pool).catch(_.noop); // TODO what is best to do when init_collection fails here?
        }

        return seq;
    }

    define_collection(table_params) {
        if (this._has_table(table_params.name)) {
            throw new Error('define_table: table already defined ' + table_params.name);
        }

        const table = new PostgresTable({ ...table_params, client: this });
        this.tables.push(table);

        if (this.default_pool) {
            table.init_promise = table._create_table(this.default_pool).catch(_.noop); // TODO what is best to do when init_collection fails here?
        }

        return table;
    }

    /**
     * Register a SQL table whose columns come from schema.properties.
     * primary_key is the table PRIMARY KEY. Postgres indexes those columns, so a matching unique db_index is unnecessary.
     * @param {object} table_params
     * @returns {PostgresNativeTable}
     */
    define_native_table(table_params) {
        if (this._has_table(table_params.name)) {
            throw new Error('define_native_table: table already defined ' + table_params.name);
        }

        const table = new PostgresNativeTable({ ...table_params, client: this });
        this.native_tables.push(table);

        if (this.default_pool) {
            table.init_promise = table._create_table(this.default_pool).catch(_.noop); // TODO what is best to do when init_collection fails here?
        }

        return table;
    }

    _has_table(name) {
        return Boolean(
            _.find(this.tables, t => t.name === name) ||
            _.find(this.native_tables, t => t.name === name)
        );
    }

    async _init_collections(pool) {
        await this._load_sql_functions(pool);
        await Promise.all([
            ...this.tables.map(async table => table._create_table(pool)),
            ...this.native_tables.map(async table => table._create_table(pool)),
        ]);
        await Promise.all(this.sequences.map(async seq => seq._create(pool)));
    }

    validate(table_name, doc, warn) {
        const validator = this._ajv.getSchema(table_name);
        if (!validator(doc)) {
            const msg = `INVALID_SCHEMA_DB ${table_name}`;
            if (warn === 'warn') {
                if (config.INVALID_SCHEMA_DB_INSPECT_ENABLED) {
                    dbg.warn(msg,
                        'ERRORS', util.inspect(validator.errors, true, null, true),
                        'DOC', util.inspect(doc, true, null, true));
                } else {
                    dbg.warn(msg);
                }
            } else {
                if (config.INVALID_SCHEMA_DB_INSPECT_ENABLED) {
                    dbg.error(msg,
                        'ERRORS', util.inspect(validator.errors, true, null, true),
                        'DOC', util.inspect(doc, true, null, true));
                } else {
                    dbg.error(msg);
                }
                throw new Error(msg);
            }
        }
        return doc;
    }

    generate_id() {
        return new mongodb.ObjectId();
    }

    collection(name) {
        const table = _.find(this.tables, t => t.name === name);
        if (!table) {
            throw new Error('table: table not defined ' + name);
        }
        return table;
    }

    is_connected() {
        return Boolean(this.default_pool);
    }

    async connect(skip_init_db) {
        this._disconnected_state = false;
        if (this._connect_promise) return this._connect_promise;
        dbg.log0('connect called, current url', this.print_pool_params);
        this._connect_promise = this._connect(skip_init_db);
        return this._connect_promise;
    }

    async _connect(skip_init_db) {
        let is_connected = false;
        if (process.env.POSTGRES_SSL_REQUIRED) await this._load_ssl_certs();
        while (!is_connected) {
            try {
                if (this._disconnected_state) return;
                if (this.default_pool) return;
                dbg.log0('_connect: called with', this.print_pool_params);

                this._create_all_pools();

                if (skip_init_db !== 'skip_init_db') {
                    await this._init_collections(this.pools.default.instance);
                }
                dbg.log0('_connect: connected', this.print_pool_params);
                // this._reset_connect_timeout();
                this.default_pool = this.pools.default.instance;
                this.emit('reconnect');
                dbg.log0(`connected`);
                is_connected = true;
            } catch (err) {
                // autoReconnect only works once initial connection is created,
                // so we need to handle retry in initial connect.
                dbg.error('_connect: initial connect failed, will retry', err.message);
                this._destroy_all_pools();
                this.default_pool = null;
                await P.delay(3000);
            }
        }
    }

    _create_pool(name) {
        const pool = this.pools[name];
        if (!pool) {
            throw new Error(`create_pool: the pool ${name} is not defined in pools object`);
        }
        const new_pool_params = _.clone(this.new_pool_params);
        if (pool.host) {
            new_pool_params.host = pool.host;
        }
        if (!pool.instance) {
            pool.instance = new Pool({
                ...new_pool_params,
                max: pool.size,
                connectionTimeoutMillis: config.POSTGRES_CONNECTION_TIMEOUT_MS,
                // Bounds waiting for a query *result* (unlike connectionTimeoutMillis, which only
                // covers acquire/connect). Without this, a mid-query black-holed socket (e.g. CNPG
                // primary cutover) can hang until kernel RTO. See DFBUGS-12607 / agent_blocks_reclaimer.
                query_timeout: config.POSTGRES_QUERY_TIMEOUT_MS,
                // Keepalive still helps detect a vanished peer while waiting to read: there is no
                // unacknowledged data for the kernel to retransmit, so no TCP timer expires on its own.
                keepAlive: true,
                keepAliveInitialDelayMillis: config.POSTGRES_TCP_KEEPALIVE_DELAY_MS,
            });
            if (!pool._error_listener) {
                pool.error_listener = err => {
                    dbg.error(`got error on postgres pool ${name}`, err);
                };
            }
            pool.instance.on('error', pool.error_listener);
            //propagate retry_with_default_pool into instance so it will be available in _do_query()
            pool.instance.retry_with_default_pool = pool.retry_with_default_pool;
        }
    }

    _create_all_pools() {
        for (const pool_name of Object.keys(this.pools)) {
            this._create_pool(pool_name);
        }
    }

    _destroy_pool(name) {
        const pool = this.pools[name];
        if (pool && pool.instance) {
            pool.instance.removeListener('error', pool.error_listener);
            pool.instance.end();
            pool.instance = null;
            pool.error_listener = null;
        }
    }

    _destroy_all_pools() {
        for (const pool_name of Object.keys(this.pools)) {
            this._destroy_pool(pool_name);
        }
    }

    async _load_ssl_certs() {
        this.ssl_cert_info = await ssl_utils.get_ssl_cert_info('EXTERNAL_DB') || {};
        /** @type {import('tls').ConnectionOptions} */
        this.new_pool_params.ssl = { ...this.ssl_cert_info.cert, rejectUnauthorized: !process.env.POSTGRES_SSL_UNAUTHORIZED };
        this.ssl_cert_info.on('update', () => {
            dbg.log("EXTERNAL_DB ssl certs have changed. Reconnecting.");
            this.reconnect();
        });
        // this will mask out unwanted prints of user certificate
        this.print_pool_params.ssl = { rejectUnauthorized: !process.env.POSTGRES_SSL_UNAUTHORIZED };
    }

    define_gridfs(bucket) {
        bucket.gridfs = () => null;
        return bucket;
    }

    /*
     *@param base - the array to subtract from
     *@param values - array of values to subtract from base
     *@out - return an array of string containing values in base which did no appear in values
     */
    obj_ids_difference(base, values) {
        const map_base = {};
        for (let i = 0; i < base.length; ++i) {
            map_base[base[i]] = base[i];
        }
        for (let i = 0; i < values.length; ++i) {
            delete map_base[values[i]];
        }
        return _.values(map_base);
    }

    /**
     * make a list of ObjectId unique by indexing their string value
     * this is needed since ObjectId is an object so === comparison is not
     * logically correct for it even for two objects with the same id.
     */
    uniq_ids(docs, doc_path) {
        const map = {};
        _.each(docs, doc => {
            let id = _.get(doc, doc_path);
            if (id) {
                id = id._id || id;
                map[String(id)] = id;
            }
        });
        return _.values(map);
    }

    /**
     * populate a certain doc path which contains object ids to another collection
     * @template {{}} T
     * @param {T[]} docs
     * @param {string} doc_path
     * @param {nb.DBCollection} collection
     * @param {Object} [fields]
     * @returns {Promise<T[]>}
     */
    async populate(docs, doc_path, collection, fields) {
        const docs_list = _.isArray(docs) ? docs : [docs];
        const ids = this.uniq_ids(docs_list, doc_path);
        if (!ids.length) return docs;
        const items = await collection.find({ _id: { $in: ids } }, { projection: fields });
        const idmap = _.keyBy(items, '_id');
        _.each(docs_list, doc => {
            const id = _.get(doc, doc_path);
            if (id) {
                const item = idmap[String(id)];
                _.set(doc, doc_path, item);
            }
        });
        return docs;
    }


    resolve_object_ids_recursive(idmap, item) {
        _.each(item, (val, key) => {
            if (val instanceof mongodb.ObjectId) {
                if (key !== '_id') {
                    const obj = idmap[val.toHexString()];
                    if (obj) {
                        item[key] = obj;
                    }
                }
            } else if (_.isObject(val) && !_.isString(val)) {
                this.resolve_object_ids_recursive(idmap, val);
            }
        });
        return item;
    }

    resolve_object_ids_paths(idmap, item, paths, allow_missing) {
        _.each(paths, path => {
            const ref = _.get(item, path);
            if (this.is_object_id(ref)) {
                const obj = idmap[ref];
                if (obj) {
                    _.set(item, path, obj);
                } else if (!allow_missing) {
                    throw new Error('resolve_object_ids_paths missing ref to ' +
                        path + ' - ' + ref + ' from item ' + util.inspect(item));
                }
            } else if (!allow_missing) {
                if (!ref || !this.is_object_id(ref._id)) {
                    throw new Error('resolve_object_ids_paths missing ref id to ' +
                        path + ' - ' + ref + ' from item ' + util.inspect(item));
                }
            }
        });
        return item;
    }

    /**
     * @returns {nb.ID}
     */
    new_object_id() {
        return new mongodb.ObjectId();
    }

    /**
     * @param {string} id_str
     * @returns {nb.ID}
     */
    parse_object_id(id_str) {
        return new mongodb.ObjectId(String(id_str || undefined));
    }

    fix_id_type(doc) {
        if (_.isArray(doc)) {
            _.each(doc, d => this.fix_id_type(d));
        } else if (doc && doc._id) {
            doc._id = new mongodb.ObjectId(doc._id);
        }
        return doc;
    }

    is_object_id(id) {
        return (id instanceof mongodb.ObjectId);
    }

    // TODO: Figure out error codes
    is_err_duplicate_key(err) {
        return err && err.code === '23505';
    }
    is_err_namespace_exists(err) {
        return false;
    }

    check_duplicate_key_conflict(err, entity) {
        if (this.is_err_duplicate_key(err)) {
            throw new RpcError('CONFLICT', entity + ' already exists');
        } else {
            throw err;
        }
    }

    check_entity_not_found(doc, entity) {
        if (doc) {
            return doc;
        }
        throw new RpcError('NO_SUCH_' + entity.toUpperCase());
    }

    check_entity_not_deleted(doc, entity) {
        if (doc && !doc.deleted) {
            return doc;
        }
        throw new RpcError('NO_SUCH_' + entity.toUpperCase());
    }

    check_update_one(res, entity) {
        // We only verify here that the query actually matched a single document.
        if (!res || res.rowCount !== 1) {
            throw new RpcError('NO_SUCH_' + entity.toUpperCase());
        }
    }

    make_object_diff(current, prev) {
        const set_map = _.pickBy(current, (value, key) => !_.isEqual(value, prev[key]));
        const unset_map = _.pickBy(prev, (value, key) => !(key in current));
        const diff = {};
        if (!_.isEmpty(set_map)) diff.$set = set_map;
        if (!_.isEmpty(unset_map)) diff.$unset = _.mapValues(unset_map, () => 1);
        return diff;
    }

    // TODO: Replace that with an actual code
    async get_db_stats() {
        return { fsUsedSize: 0, fsTotalSize: Infinity };
    }

}


PostgresClient._instance = undefined;

// EXPORTS
exports.PostgresClient = PostgresClient;
exports.PgTransaction = PgTransaction;
exports.instance = PostgresClient.instance;
exports.encode_json = encode_json;
exports.decode_json = decode_json;
exports.escapeLiteral = escapeLiteral;
exports.build_create_index_sql = build_create_index_sql;
