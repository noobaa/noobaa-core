/* Copyright (C) 2026 NooBaa */
"use strict";

const time_utils = require('../../../util/time_utils');
const data_chunk_indexes = require('../../../server/object_services/schemas/data_chunk_indexes');
const db_client_mod = require('../../../util/db_client');
const { build_create_index_sql } = require('../../../util/postgres_client');

async function run({ dbg, db_client = db_client_mod, table_name = 'datachunks' }) {
    const millistamp = time_utils.millistamp();
    const index = data_chunk_indexes.find(entry => entry.options?.name === 'pending_deleted_all');
    if (!index) {
        throw new Error('datachunks index pending_deleted_all is not defined in data_chunk_indexes');
    }
    const create_sql = build_create_index_sql(table_name, index);
    // One simple-protocol batch so SET LOCAL applies to the CREATE and does
    // not leak onto the pooled connection. DROP first: startup creates the
    // same name before this script runs, and CREATE INDEX then returns 42P07
    // without changing an older non-partial definition.
    const sql = [
        'BEGIN',
        "SET LOCAL maintenance_work_mem = '1GB'",
        'SET LOCAL max_parallel_maintenance_workers = 4',
        `DROP INDEX IF EXISTS idx_btree_${table_name}_deleted`,
        `DROP INDEX IF EXISTS idx_btree_${table_name}_pending_deleted_all`,
        create_sql,
        'COMMIT',
    ].join('; ');
    dbg.log0('create_datachunks_pending_deleted_all_index:', sql);
    await db_client.instance().executeSQL(sql, undefined, { preferred_pool: 'md' });
    dbg.log0('Executed upgrade script for rebuilding datachunks pending_deleted_all',
        'took', time_utils.millitook(millistamp));
}

module.exports = {
    run,
    description: 'Rebuild the partial datachunks pending_deleted_all index and drop the full deleted index',
};
