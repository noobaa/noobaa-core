/* Copyright (C) 2026 NooBaa */
"use strict";

const time_utils = require('../../../util/time_utils');
const data_chunk_indexes = require('../../../server/object_services/schemas/data_chunk_indexes');
const db_client_mod = require('../../../util/db_client');
const { build_create_index_sql } = require('../../../util/postgres_client');

const INDEX_NAME = 'pending_delete';

/**
 * The object reclaimer queues a chunk for deletion by stamping pending_delete,
 * and its chunk sweep then pages through the queue on every cycle. Without this
 * partial index that page would be a full scan of the chunks table.
 *
 * The index is declared in data_chunk_indexes, so a fresh system gets it at
 * startup. This script is for systems upgrading into the reclaimer change,
 * where the chunks table already exists.
 *
 * @param {{ dbg: any, db_client?: any, table_name?: string }} params
 */
async function run({ dbg, db_client = db_client_mod, table_name = 'datachunks' }) {
    try {
        const millistamp = time_utils.millistamp();
        const index = data_chunk_indexes.find(idx => idx.options?.name === INDEX_NAME);
        if (!index) throw new Error(`data_chunk_indexes has no index named ${INDEX_NAME}`);

        const idx_str = build_create_index_sql(table_name, index);
        dbg.log0('create_datachunks_pending_delete_index: Creating index:', idx_str);
        try {
            await db_client.instance().executeSQL(idx_str, [], { preferred_pool: 'md' });
        } catch (err) {
            // 42P07 is duplicate_table, which is what postgres reports when the
            // index already exists - the system was started once on the new code
            // before the upgrade script ran.
            if (err.code !== '42P07') throw err;
            dbg.log0('create_datachunks_pending_delete_index: index already exists, skipping');
        }
        dbg.log0('Executed upgrade script for creating the datachunks pending_delete index',
            'took', time_utils.millitook(millistamp));
    } catch (err) {
        dbg.error('Failed creating the datachunks pending_delete index:', err);
        throw err;
    }
}

module.exports = {
    run,
    description: 'Create the datachunks pending_delete index used by the object reclaimer chunk sweep',
};
