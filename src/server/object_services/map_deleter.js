/* Copyright (C) 2016 NooBaa */
'use strict';

/** @typedef {typeof import('../../sdk/nb')} nb */

const _ = require('lodash');

const dbg = require('../../util/debug_module')(__filename);
const config = require('../../../config');
const MDStore = require('./md_store').MDStore;
const server_rpc = require('../server_rpc');
const db_client = require('../../util/db_client');
const { ChunkDB } = require('./map_db_types');
const { get_all_chunks_blocks } = require('../../sdk/map_api_types');
const { get_all_chunk_parts } = require('../../sdk/map_api_types');
const block_store_client = require('../../agent/block_store_services/block_store_client');
/**
 *
 * delete_object_mappings
 * @param {nb.ObjectMD} obj
 */
async function delete_object_mappings(obj) {
    if (!obj || obj.delete_marker) return;
    // Soft-delete first. Chunk ids are read back from the deleted part rows,
    // which survive a crash or a failed chunk delete. The ref check runs after
    // this update commits, so a shared chunk stays until its last live part is gone.
    await Promise.all([
        MDStore.instance().delete_parts_of_object(obj),
        MDStore.instance().delete_multiparts_of_object(obj),
    ]);
    const chunk_ids = await MDStore.instance().find_deleted_parts_chunk_ids(obj);
    await delete_chunks_if_unreferenced(chunk_ids);
}

/**
 * Soft-delete parts and unreferenced chunks only (no multiparts)
 * Used when clearing a temporary STANDARD restore copy so archive MPU multipart MD is preserved
 * It is similar to delete_object_mappings but without deleting multiparts
 * @param {nb.ObjectMD} obj
 */
async function delete_object_parts(obj) {
    if (!obj || obj.delete_marker) return;
    await MDStore.instance().delete_parts_of_object(obj);
    const chunk_ids = await MDStore.instance().find_deleted_parts_chunk_ids(obj);
    await delete_chunks_if_unreferenced(chunk_ids);
}

/**
 * Soft-delete multipart MD only (no parts/chunks). Used for remote-archive
 * objects that never had a local restore copy (e.g. aborted archive MPU).
 * @param {nb.ObjectMD} obj
 */
async function delete_object_multiparts(obj) {
    if (!obj || obj.delete_marker) return;
    await MDStore.instance().delete_multiparts_of_object(obj);
}

/**
 * Delete local data mappings for LifecycleReclaimer paths:
 * expired restore copies, and unreclaimed transition source copies.
 * Removes parts/chunks and multiparts referenced by those parts.
 * Leaves MD-only archive multiparts untouched so deep-archive data remains addressable.
 * @param {nb.ObjectMD} obj
 */
async function delete_object_mappings_for_expired_restore_or_transition(obj) {
    if (!obj || obj.delete_marker) return;
    const parts = await MDStore.instance().find_all_parts_of_object(obj);
    // Only multiparts of parts that are still live. Parts already soft-deleted
    // by delete_object_parts keep their archive multipart MD, and MD-only
    // archive multiparts are not referenced by local parts.
    const multiparts = parts.filter(part => part.multipart).map(part => ({ _id: part.multipart }));
    await Promise.all([
        MDStore.instance().delete_parts_of_object(obj),
        multiparts.length && MDStore.instance().delete_multiparts(multiparts),
    ]);
    const chunk_ids = await MDStore.instance().find_deleted_parts_chunk_ids(obj);
    await delete_chunks_if_unreferenced(chunk_ids);
}

/**
 * @param {nb.ID[]} chunk_ids
 */
async function delete_chunks_if_unreferenced(chunk_ids) {
    if (!chunk_ids || !chunk_ids.length) return;
    dbg.log2('delete_chunks_if_unreferenced: chunk_ids', chunk_ids);
    const unreferenced_chunk_ids = await MDStore.instance().find_parts_unreferenced_chunk_ids(chunk_ids);
    if (unreferenced_chunk_ids.length) {
        const chunks_db = await MDStore.instance().find_chunks_by_ids(unreferenced_chunk_ids);
        await MDStore.instance().load_blocks_for_chunks(chunks_db);
        const chunks = chunks_db.map(chunk_db => new ChunkDB(chunk_db));
        await delete_chunks(chunks);
    }
}

/**
 * For eviction in cache buckets we check if there are no parts left
 * and then we can delete the object. A new object md will be allocated
 * if the same object will be cached again later.
 *
 * @param  {nb.ObjectMD} object
 */
async function delete_object_if_no_parts(object) {
    if (!object) return;
    dbg.log1('delete_object_if_no_parts: object_ids', object);
    const has_parts = await MDStore.instance().has_any_parts_for_object(object);
    if (!has_parts) {
        await MDStore.instance().delete_object_by_id(object._id);
    }
}

/**
 * @param {nb.Chunk[]} chunks
 */
async function delete_chunks(chunks) {
    if (!chunks || !chunks.length) return;
    const blocks = get_all_chunks_blocks(chunks).filter(block => !block.to_db().deleted);
    const chunk_ids = chunks.map(chunk => chunk._id);
    dbg.log2('delete_chunks: chunks', chunk_ids);
    await Promise.all([
        MDStore.instance().delete_chunks_by_ids(chunk_ids),
        delete_blocks(blocks),
    ]);
}

/**
 * @param {nb.Block[]} blocks
 */
async function delete_blocks(blocks) {
    if (!blocks || !blocks.length) return;
    try {
        // Only mark blocks as deleted in the DB.
        // Actual deletion from agents/cloud is handled by agent_blocks_reclaimer in controlled batches.
        await MDStore.instance().delete_blocks_by_ids(db_client.instance().uniq_ids(blocks, '_id'));
    } catch (error) {
        dbg.error('delete_blocks has error:', error, 'for blocks:', blocks);
        throw error;
    }
}

/**
 * @param {nb.Chunk[]} chunks
 */
async function delete_parts_by_chunks(chunks) {
    if (!chunks || !chunks.length) return;
    const parts = get_all_chunk_parts(chunks).filter(part => !part.to_db().deleted);
    const part_ids = parts.map(part => part._id);
    dbg.log1('delete_parts: parts ', part_ids);
    await MDStore.instance().delete_parts_by_ids(part_ids);
}

/**
 * delete_blocks_from_nodes
 * send delete request for the deleted DataBlocks to the agents/cloud.
 * Blocks must already be prepared (node info populated) by the caller
 * (agent_blocks_reclaimer calls prepare_blocks_from_db before this).
 * @param {nb.Block[]} blocks
 */
async function delete_blocks_from_nodes(blocks) {
    if (!blocks || !blocks.length) return;
    try {
        const blocks_by_node = _.values(_.groupBy(blocks, block => String(block.node._id)));
        const succeeded_block_ids = await Promise.all(blocks_by_node.map(delete_blocks_from_node));
        const block_ids = _.flatten(succeeded_block_ids).map(block_id => db_client.instance().parse_object_id(block_id));
        await MDStore.instance().update_blocks_by_ids(block_ids, { reclaimed: new Date() });
    } catch (err) {
        dbg.warn('delete_blocks_from_nodes: Failed to mark blocks as reclaimed', err);
    }
}

/**
 * delete_blocks_from_node
 * Routes deletion through block_store_client which handles cloud pools
 * directly (S3/Azure/Google SDK) and FS pools via agent RPC.
 * @param {nb.Block[]} blocks
 */
async function delete_blocks_from_node(blocks) {
    if (!blocks || !blocks.length) return [];
    const node = blocks[0].node;
    const block_mds = blocks.map(block => block.to_block_md());
    if (!node.rpc_address) {
        dbg.warn('delete_blocks_from_node: no address for node', node._id, node.name,
            'block_mds', block_mds.length);
        return [];
    }
    dbg.log0('delete_blocks_from_node: node', node._id, node.rpc_address,
        'block_mds', block_mds.length);
    try {
        const res = await block_store_client.instance().delete_blocks(
            server_rpc.client,
            block_mds,
            { address: node.rpc_address, timeout: config.IO_DELETE_BLOCK_TIMEOUT }
        );
        if (res.failed_block_ids && res.failed_block_ids.length) {
            dbg.warn('delete_blocks_from_node: node', node._id, node.rpc_address,
                'failed_block_ids', res.failed_block_ids.length);
        }
        if (res.succeeded_block_ids && res.succeeded_block_ids.length) {
            dbg.log0('delete_blocks_from_node: node', node._id, node.rpc_address,
                'succeeded_block_ids', res.succeeded_block_ids.length);
        }
        return res.succeeded_block_ids || [];
    } catch (err) {
        dbg.warn('delete_blocks_from_node: ERROR node', node._id, node.rpc_address,
            'block_mds', block_mds.length, err);
        return [];
    }
}

const delete_combined_sql = `WITH object_id AS (
    UPDATE objectmds
    SET data['reclaimed'] = to_jsonb($1::text)
    WHERE _id = ANY($2::text[])
    RETURNING _id
),
multipart AS (
    DELETE FROM objectmultiparts
    USING object_id
    WHERE objectmultiparts.data->>'obj' = object_id._id
),
chunk_id AS (
    DELETE FROM objectparts
    USING object_id
    WHERE objectparts.data->>'obj' = object_id._id
    RETURNING objectparts.data->>'chunk' AS chunk_id
),
-- CTEs share one snapshot, so the part DELETE above is still visible here.
-- A chunk stays only when a live part outside this batch still references it.
unreferenced AS (
    SELECT DISTINCT c.chunk_id
    FROM chunk_id c
    WHERE c.chunk_id IS NOT NULL
      AND NOT EXISTS (
          SELECT 1
          FROM objectparts p
          WHERE p.data->>'chunk' = c.chunk_id
            AND p.data ? 'chunk'
            AND p.data ? 'obj'
            AND (p.data->'deleted' IS NULL OR p.data->'deleted' = 'null'::jsonb)
            AND p.data->>'obj' NOT IN (SELECT _id FROM object_id)
      )
),
deleted_chunks AS (
    UPDATE datachunks
    SET data = (jsonb_set(data, '{deleted}', to_jsonb($1::text)) - 'dedup_key')
    FROM unreferenced
    WHERE datachunks._id = unreferenced.chunk_id
    RETURNING datachunks._id
)
UPDATE datablocks
SET data['deleted'] = to_jsonb($1::text)
FROM unreferenced
WHERE datablocks.data->>'chunk' = unreferenced.chunk_id
  AND unreferenced.chunk_id IN (SELECT _id FROM deleted_chunks)
  AND datablocks.data ? 'chunk'
  AND (datablocks.data->'deleted' IS NULL OR datablocks.data->'deleted' = 'null'::jsonb)`;

/**
 * Reclaim standard-object mappings for a batch of object ids.
 * Marks the objects reclaimed, removes their parts and multiparts, and
 * soft-deletes chunks (and their blocks) that no live part outside the batch
 * still references. Clears dedup_key on those chunks.
 * @param {string[]} objs
 */
async function delete_mapping_batch(objs) {
    if (!objs || !objs.length) return;
    await db_client.instance().executeSQL(delete_combined_sql, [new Date().toISOString(), objs]);
}

// EXPORTS
exports.delete_object_mappings = delete_object_mappings;
exports.delete_object_parts = delete_object_parts;
exports.delete_object_multiparts = delete_object_multiparts;
exports.delete_object_mappings_for_expired_restore_or_transition = delete_object_mappings_for_expired_restore_or_transition;
exports.delete_object_if_no_parts = delete_object_if_no_parts;
exports.delete_chunks_if_unreferenced = delete_chunks_if_unreferenced;
exports.delete_chunks = delete_chunks;
exports.delete_blocks = delete_blocks;
exports.delete_parts_by_chunks = delete_parts_by_chunks;
exports.delete_blocks_from_nodes = delete_blocks_from_nodes;
exports.delete_mapping_batch = delete_mapping_batch;
