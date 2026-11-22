/* Copyright (C) 2016 NooBaa */
'use strict';

const dbg = require('../../util/debug_module')(__filename);
const config = require('../../../config');
const system_store = require('../system_services/system_store').get_instance();
const P = require('../../util/promise');
const cloud_utils = require('../../util/cloud_utils');
const replication_utils = require('../utils/replication_utils');
const { ReplicationMetricsAggregator } = require('./replication_metrics');

// This process's own S3 endpoint address. bg_workers sets it at executor startup when the local copy
// path is enabled (REPLICATION_COPY_USE_LOCAL_ENDPOINT). The replication service runs in the bg process,
// so the server - not the caller - selects the S3 connection the copy runs through.
/** @type {string | undefined} */
let _local_s3_endpoint;

/**
 * set_local_s3_endpoint records this process's own S3 endpoint so copies can run through it.
 * @param {string} endpoint
 */
function set_local_s3_endpoint(endpoint) {
    _local_s3_endpoint = endpoint;
}

/**
 * get_replication_s3_connection builds the S3 connection the copy/delete runs through:
 * this process's own local endpoint when REPLICATION_COPY_USE_LOCAL_ENDPOINT is set and one is served,
 * otherwise the endpoint pods' connection. Either way the copy loop is identical - only the endpoint differs.
 * @returns {ReturnType<typeof cloud_utils.set_noobaa_s3_connection>}
 */
function get_replication_s3_connection() {
    const system = system_store.data.systems[0];
    if (config.REPLICATION_COPY_USE_LOCAL_ENDPOINT && _local_s3_endpoint) {
        return cloud_utils.set_noobaa_s3_connection(system, _local_s3_endpoint);
    }
    return cloud_utils.set_noobaa_s3_connection(system);
}

async function copy_objects(req) {
    const { copy_type } = req.rpc_params;
    switch (copy_type) {
        case 'MIX': {
            const res = await copy_objects_mixed_types(req);
            dbg.log0('move_objects_by_type: res', res);
            return res;
        }
        default:
            throw new Error('Invalid copy type');
    }
}

/**
 * delete_objects takes in an array of keys and deletes them from the bucket
 * @param {*} req request object
 * @returns 
 */
async function delete_objects(req) {
    const { bucket_name, keys } = req.rpc_params;
    dbg.log1('replication_server delete_objects: params:', bucket_name, keys);
    const delete_done_list = [];

    const noobaa_con = get_replication_s3_connection();
    if (!noobaa_con) throw new Error('noobaa endpoint connection is not started yet...');

    // batch size is 1000
    const batch_size = 1000;

    // split the keys into batches of 1000
    const key_batches = keys?.reduce((acc, key, index) => {
        const batch_index = Math.floor(index / batch_size);

        if (!acc[batch_index]) acc[batch_index] = [];
        acc[batch_index].push(key);

        return acc;
    }, []) || [];

    await P.map_with_concurrency(100, key_batches, async batch => {
        try {
            const res = await noobaa_con.deleteObjects({
                Bucket: bucket_name.unwrap(),
                Delete: {
                    Objects: batch.map(key => ({ Key: key }))
                }
            });

            res.Deleted?.forEach(obj => delete_done_list.push(obj.Key));
        } catch (err) {
            dbg.error('replication_server delete_objects: got error:', err);
        }
    });

    dbg.log1('replication_server delete_objects: finished successfully');
    return delete_done_list;
}

async function copy_objects_mixed_types(req) {
    const { src_bucket_name, dst_bucket_name, keys_diff_map } = req.rpc_params;
    dbg.log1('replication_server copy_objects_mixed_types: params:', src_bucket_name, dst_bucket_name, keys_diff_map);
    const noobaa_con = get_replication_s3_connection();
    if (!noobaa_con) throw new Error('noobaa endpoint connection is not started yet...');
    const copy_res = await replication_utils.copy_keys_diff(src_bucket_name, dst_bucket_name, keys_diff_map, { noobaa_con });
    dbg.log1('replication_server copy_objects_mixed_types: finished successfully');
    return copy_res;
}

////////////////////////////////////////////
///// SERVER SIDE MOVERS OPTIMIZATIONS /////
////////////////////////////////////////////
/*
async function _move_objects_noobaa(src_bucket, dst_bucket, objects_list) {
    throw new Error('TODO');
}

async function _move_objects_aws(src_bucket, dst_bucket, objects_list) {
    throw new Error('TODO');
}

async function _move_objects_azure(src_bucket, dst_bucket, objects_list) {
    throw new Error('TODO');
}*/


/**
 * RPC handler for one executor's metrics report. Only the replication scanner bg-worker serves this method -
 * that process owns the core report - so it delegates to the process-global ReplicationMetricsAggregator, which aggregates
 * the report onto the gauges. See ReplicationMetricsAggregator.add_executor_report.
 * @param {{ rpc_params: {
 *   replication_id: string,
 *   rule_id: string,
 *   bucket_name: nb.SensitiveString,
 *   last_cycle_start: number,
 *   rule_status: object,
 *   bucket_status: object,
 * }}} req
 * @returns {void}
 * @throws {Error} when the report is missing replication_id or rule_id
 */
function update_replication_metrics(req) {
    ReplicationMetricsAggregator.instance().add_executor_report(req.rpc_params);
}

exports.copy_objects = copy_objects;
exports.copy_objects_mixed_types = copy_objects_mixed_types;
exports.delete_objects = delete_objects;
exports.set_local_s3_endpoint = set_local_s3_endpoint;
exports.update_replication_metrics = update_replication_metrics;
