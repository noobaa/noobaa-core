/* Copyright (C) 2016 NooBaa */
'use strict';

const _ = require('lodash');
const P = require('../../util/promise');
const dbg = require('../../util/debug_module')(__filename);
const config = require('../../../config');
const { BG_TASK_QUEUES } = require('../bg_services/bg_queues_utils');
const { MessageQueueType } = require('../../util/message_queue_client');
const SensitiveString = require('../../util/sensitive_string');
const system_store = require('../system_services/system_store').get_instance();
const replication_store = require('../system_services/replication_store').instance();
const prom_reporting = require('../analytic_services/prometheus_reporting');
const auth_server = require('../common_services/auth_server');

/**
 * @typedef {typeof REPLICATION_TASK_TYPE.SCAN | typeof REPLICATION_TASK_TYPE.LOG} ReplicationTaskType
*/

const REPLICATION_TASK_TYPE = Object.freeze({
    SCAN: 'scan',
    // TODO: Log-based replication over the queue is not implemented yet
    LOG: 'log',
});

const PARTIAL_SINGLE_BUCKET_REPLICATION_DEFAULTS = {
    replication_id: '',
    last_cycle_rule_id: '',
    bucket_name: '',
    last_cycle_writes_num: 0,
    last_cycle_writes_size: 0,
    last_cycle_error_writes_num: 0,
    last_cycle_error_writes_size: 0,
    bucket_last_cycle_total_objects_num: 0,
    bucket_last_cycle_replicated_objects_num: 0,
    bucket_last_cycle_error_objects_num: 0,
};

//TODO: this function is not being used anymore, commenting out and keeping it as reference 
// function check_data_or_md_changed(src_info, dst_info) {
//     dbg.log1('replication_utils.check_data_or_md_changed:', src_info, dst_info);

//     // when object in dst bucket is more recent - we don't want to override it so we do not
//     // execute replication of object
//     const src_last_modified_recent = src_info.LastModified >= dst_info.LastModified;
//     if (!src_last_modified_recent) return false;

//     // data change - replicate the object
//     const data_change = src_info.ContentLength !== dst_info.ContentLength || src_info.ETag !== dst_info.ETag;
//     if (data_change) return true;

//     // md change - head objects and compare metadata, if metadata is different - copy object
//     if (!_.isEqual(src_info.Metadata, dst_info.Metadata)) return true;

//     // data and md is equal which means something else changed in src
//     // nothing to do 
//     return false;
// }

function get_rule_and_bucket_status(rule, src_cont_token, keys_diff_map, copy_res) {
    const { num_keys_to_copy, num_bytes_to_copy } = Object.entries(keys_diff_map).reduce(
        (acc, [key, value]) => {
            acc.num_keys_to_copy += value.length;
            acc.num_bytes_to_copy += value.reduce((key_bytes, obj) => key_bytes + obj.Size, 0);
            return acc;
        }, { num_keys_to_copy: 0, num_bytes_to_copy: 0 }
    );

    const num_keys_moved = (copy_res && copy_res.num_of_objects) || 0;
    const num_bytes_moved = (copy_res && copy_res.size_of_objects) || 0;

    const rule_status = {
        last_cycle_rule_id: rule,
        last_cycle_writes_num: num_keys_moved,
        last_cycle_writes_size: num_bytes_moved,
        last_cycle_error_writes_num: num_keys_to_copy - num_keys_moved,
        last_cycle_error_writes_size: num_bytes_to_copy - num_bytes_moved,
    };
    if (src_cont_token) rule_status.last_cycle_src_cont_token = src_cont_token;
    dbg.log1('get_rule_and_bucket_status:: rule_status: ', rule_status);

    const bucket_status = {
        bucket_last_cycle_total_objects_num: num_keys_to_copy,
        bucket_last_cycle_replicated_objects_num: num_keys_moved,
        bucket_last_cycle_error_objects_num: num_keys_to_copy - num_keys_moved,
    };
    dbg.log1('get_rule_and_bucket_status:: bucket_status: ', bucket_status);

    return {rule_status, bucket_status};
}

function update_replication_prom_report(bucket_name, replication_policy_id, rule_status, bucket_status) {
    const core_report = prom_reporting.get_core_report();
    const last_cycle_status = _.defaults({
        ...rule_status,
        ...bucket_status,
        bucket_name: bucket_name.unwrap(),
        replication_id: replication_policy_id
    }, PARTIAL_SINGLE_BUCKET_REPLICATION_DEFAULTS);

    core_report.set_replication_status(last_cycle_status);
}

// used by scan-based replication (only) to update metrics when target is unreachable and diff cannot be computed
function report_failed_replication_cycle(bucket_name, replication_id, rule_id, total) {
    const core_report = prom_reporting.get_core_report();
    if (!core_report._metrics) return;
    const name = bucket_name instanceof SensitiveString ? bucket_name.unwrap() : bucket_name;
    // per replication_id metrics
    delete core_report._metrics.replication_status.hashMap[String(replication_id)];
    core_report._metrics.replication_status.set({ last_cycle_rule_id: rule_id, bucket_name: name, replication_id }, Date.now());
    core_report._metrics.replication_last_cycle_writes_size.set({ replication_id }, 0);
    core_report._metrics.replication_last_cycle_writes_num.set({ replication_id }, 0);
    core_report._metrics.replication_last_cycle_error_writes_size.set({ replication_id }, 0);
    core_report._metrics.replication_last_cycle_error_writes_num.inc({ replication_id }, 1);
    // per bucket metrics
    core_report._metrics.bucket_last_cycle_total_objects_num.set({ bucket_name: name }, total);
    core_report._metrics.bucket_last_cycle_replicated_objects_num.set({ bucket_name: name }, 0);
    core_report._metrics.bucket_last_cycle_error_objects_num.inc({ bucket_name: name }, 1);
    dbg.log0('report_failed_replication_cycle: updated error metrics bucket:', name,
        'replication_id:', replication_id, 'rule_id:', rule_id, 'total:', total);
}

function update_replication_target_status(replication_id, source_bucket, target_bucket, is_reachable) {
    if (!replication_id) return;
    const core_report = prom_reporting.get_core_report();
    const src_name = source_bucket instanceof SensitiveString ? source_bucket.unwrap() : source_bucket;
    const dst_name = target_bucket instanceof SensitiveString ? target_bucket.unwrap() : target_bucket;
    core_report.set_replication_target_status(String(replication_id), src_name, dst_name, is_reachable);
}

// clear target reachability metrics when the policy was deleted or has no source bucket (leftover series)
// orphan policy: replication_id not in replication DB, or no source bucket references it
function clear_replication_target_status_for_orphan_policy(replication_id) {
    if (!replication_id) return;
    const core_report = prom_reporting.get_core_report();
    core_report.clear_replication_target_status_by_replication_id(String(replication_id));
}

// reconcile_replication_target_status reconciles target reachability metrics at replication scan start
// drop stale replication_target_status series: one DB read, then clear gauge entries that no longer match active policies
async function reconcile_replication_target_status() {
    const hash_map = prom_reporting.get_core_report()._metrics?.replication_target_status?.hashMap;
    if (!hash_map) return;

    const keys = Object.keys(hash_map);
    if (!keys.some(k => hash_map[k]?.labels?.replication_id)) return;

    const replications = await replication_store.get_all_replication_configs();
    if (!replications?.length) return;

    const valid_label_keys = new Set();
    const clear_all_ids = new Set();

    // build allowed (replication_id|source|target) valid keys from DB and mark policies with no source for full clear
    for (const repl of replications) {
        const repl_id = String(repl._id);
        if (repl.deleted) {
            clear_all_ids.add(repl_id);
            continue;
        }
        const rules = repl.rules;
        if (!rules?.length) {
            clear_all_ids.add(repl_id);
            continue;
        }
        const { src_bucket } = find_src_and_dst_buckets(rules[0].destination_bucket, repl_id);
        if (!src_bucket) {
            clear_all_ids.add(repl_id);
            continue;
        }
        const src_name = bucket_name_for_metrics(src_bucket);
        // one valid series per rule destination for this policy
        for (const rule of rules) {
            const dst_name = await resolve_destination_bucket_name(rule.destination_bucket);
            valid_label_keys.add(`${repl_id}|${src_name}|${dst_name}`);
        }
    }

    // remove gauge samples that are orphaned, policy-less, or no longer match DB labels
    for (const key of keys) {
        const labels = hash_map[key]?.labels;
        if (!labels?.replication_id) continue;
        const repl_id = String(labels.replication_id);
        const label_key = `${repl_id}|${labels.source_bucket}|${labels.target_bucket}`;
        if (clear_all_ids.has(repl_id) || !valid_label_keys.has(label_key)) delete hash_map[key];
    }
}

// remove the `-deleting-<timestamp>` suffix noobaa appends while a bucket is being deleted
function strip_deleting_bucket_suffix(name) {
    const s = name instanceof SensitiveString ? name.unwrap() : name;
    if (!s) return '';
    const m = String(s).match(/^(.*)-deleting-\d+$/);
    return m ? m[1] : String(s);
}

// turn a bucket document into a plain string name suitable for metrics labels (unwrap + deleting rename)
function bucket_name_for_metrics(bucket) {
    if (!bucket?.name) return '';
    if (bucket.deleting) return strip_deleting_bucket_suffix(bucket.name);
    return bucket.name instanceof SensitiveString ? bucket.name.unwrap() : String(bucket.name);
}

// resolve a destination bucket id to a display name via system_store, then soft-deleted db rows
async function resolve_destination_bucket_name(dst_bucket_id) {
    const id = dst_bucket_id?.valueOf ? dst_bucket_id.valueOf() : dst_bucket_id;
    try {
        const bucket = system_store.data.get_by_id(id);
        if (bucket?.name) return bucket_name_for_metrics(bucket);

        const res = await system_store.data.get_by_id_include_deleted(id, 'buckets');
        if (res?.record?.name) return bucket_name_for_metrics(res.record);
        dbg.warn('resolve_destination_bucket_name: bucket not found for id:', id);
    } catch (err) {
        dbg.warn('resolve_destination_bucket_name failed:', id, err);
    }
    // worst-case: no row for this id (stale ref, e.g. bucket removed and recreated with a new _id); labels still need a non-empty string
    return String(id);
}

/**
 * @param {any} bucket_name
 * @param {string} key
 * @param {import('@aws-sdk/client-s3').S3} s3
 * @param {string} version_id
 */
async function get_object_md(bucket_name, key, s3, version_id) {
    if (bucket_name instanceof SensitiveString) bucket_name = bucket_name.unwrap();
    const params = {
        Bucket: bucket_name,
        Key: key,
        VersionId: version_id,
    };

    dbg.log1('get_object_md params:', params);
    try {
        const head = await s3.headObject(params);
        //for namespace s3 we are omitting the 'noobaa-namespace-s3-bucket' as it will be defer between buckets
        if (head?.Metadata) head.Metadata = _.omit(head.Metadata, 'noobaa-namespace-s3-bucket');
        dbg.log1('get_object_md: finished successfully', head);
        return head;
    } catch (err) {
        dbg.error('get_object_md: error.name: ', err?.name, ' error: ', err);
        if (err?.name === 'NotFound') return;
        throw err;
    }
}

function find_src_and_dst_buckets(dst_bucket_id, replication_id) {
    const ans = _.reduce(system_store.data.buckets, (acc, cur_bucket) => {
        dbg.log1('replication_utils.find_src_and_dst_buckets: ', cur_bucket._id, dst_bucket_id, cur_bucket.replication_policy_id, replication_id);
        if (cur_bucket._id.toString() === dst_bucket_id.toString()) acc.dst_bucket = cur_bucket;
        if (cur_bucket.replication_policy_id &&
            (cur_bucket.replication_policy_id.toString() === replication_id.toString())) {
            acc.src_bucket = cur_bucket;
        }
        return acc;
    }, { src_bucket: undefined, dst_bucket: undefined });

    return ans;
}

function get_copy_type() {
    // TODO: get copy type by src and dst buckets (for server side/other optimization)
    return 'MIX';
}

/**
 * copy_objects copies one diff by calling the replication server over RPC.
 * The replication service runs in the bg process, so the server picks the S3 connection the copy runs
 * through (the endpoint pods, or - when REPLICATION_COPY_USE_LOCAL_ENDPOINT is set - this process's own
 * local S3 endpoint). See replication_server.copy_objects.
 * @param {*} scanner_semaphore
 * @param {*} client
 * @param {string} copy_type
 * @param {nb.SensitiveString} src_bucket_name
 * @param {nb.SensitiveString} dst_bucket_name
 * @param {nb.BucketDiffKeysDiff | {}} keys_diff_map
 * @param {string} replication_id
 */
async function copy_objects(scanner_semaphore, client, copy_type, src_bucket_name, dst_bucket_name,
    keys_diff_map, replication_id) {
    const keys_length = Object.keys(keys_diff_map || {});
    if (!keys_length.length) {
        return { num_of_objects: 0, size_of_objects: 0 };
    }

    let res;
    try {
        res = await scanner_semaphore.surround_count(keys_length, //We will do key by key even when a key have more then one version
            async () => {
                try {
                    //calling copy_objects in the replication server
                    const res1 = await client.replication.copy_objects({
                        copy_type,
                        src_bucket_name,
                        dst_bucket_name,
                        keys_diff_map
                    }, {
                        auth_token: auth_server.make_auth_token({
                            system_id: system_store.data.systems[0]._id,
                            account_id: system_store.data.systems[0].owner._id,
                            role: 'admin'
                        })
                    });
                    return res1;
                } catch (err) {
                    // no need to do retries, eventually the object will be uploaded
                    // TODO: serious error codes with metrics (auth_failed, storage not exist etc)
                    dbg.error('replication_utils copy_objects: error: ', err, src_bucket_name, dst_bucket_name, keys_diff_map);
                }
            });
    } catch (err) {
        dbg.error('replication_utils copy_objects: semaphore error:', err, err.stack);
        // no need to handle semaphore errors, eventually the object will be uploaded
        return;
    }

    const moved = Number(res?.num_of_objects) || 0;
    if (replication_id) {
        if (moved > 0) {
            update_replication_target_status(replication_id, src_bucket_name, dst_bucket_name, true);
        } else {
            update_replication_target_status(replication_id, src_bucket_name, dst_bucket_name, false);
        }
    }
    return res ?? { num_of_objects: 0, size_of_objects: 0 };
}

/**
 * copy_single_object copies a single object version from src_bucket to dst_bucket through the noobaa
 * S3 connection (copyObject). version_id is undefined to copy the current object.
 * @param {{ copyObject: Function }} noobaa_con
 * @param {string} src_bucket
 * @param {string} dst_bucket
 * @param {string} key
 * @param {string} [version_id]
 * @returns {Promise<any>}
 */
function copy_single_object(noobaa_con, src_bucket, dst_bucket, key, version_id) {
    return noobaa_con.copyObject({
        Bucket: dst_bucket,
        CopySource: encodeURI(version_id ? `/${src_bucket}/${key}?versionId=${version_id}` : `/${src_bucket}/${key}`),
        Key: key,
    });
}

/**
 * copy_keys_diff moves one diff's keys/versions from src to dst through the noobaa S3 connection.
 * The connection is the endpoint pods' one (replication server RPC handler) or the bg executor's own
 * local S3 endpoint, so both paths move data identically.
 * A multi-version key is replicated oldest-first and stops at the first failure. The diff detects missing
 * versions only above the destination's newest matching ETag, so the destination must keep a contiguous
 * oldest-prefix: copying a newer version past a failed older one would bury the gap where no later scan can
 * re-find it (issue #10235). Stopping leaves the failed version as the newest missing one, so the next scan
 * re-enqueues it and the versions after it in order.
 * @param {nb.SensitiveString} src_bucket_name
 * @param {nb.SensitiveString} dst_bucket_name
 * @param {nb.BucketDiffKeysDiff | {}} keys_diff_map
 * @param {{ noobaa_con: { copyObject: Function } }} copier
 * @returns {Promise<{ num_of_objects: number, size_of_objects: number }>}
 */
async function copy_keys_diff(src_bucket_name, dst_bucket_name, keys_diff_map, { noobaa_con }) {
    const copy_res = { num_of_objects: 0, size_of_objects: 0 };
    const src = src_bucket_name.unwrap();
    const dst = dst_bucket_name.unwrap();
    const keys = Object.keys(keys_diff_map);
    // The concurrency can only be on the keys as the order of the versions matters.
    await P.map_with_concurrency(config.REPLICATION_COPY_CONCURRENCY, keys, async key => {
        const versions = keys_diff_map[key];
        if (versions.length === 1) {
            // A single version - copy the current object (no versionId).
            try {
                await copy_single_object(noobaa_con, src, dst, key);
                copy_res.num_of_objects += 1;
                // Size is in ContentLength (HeadObject) or Size (ListObjectVersions).
                copy_res.size_of_objects += versions[0].ContentLength || versions[0].Size || 0;
            } catch (err) {
                dbg.error('replication_utils copy_keys_diff: got error:', dst, key, err);
            }
        } else {
            // Multiple versions - replicate the oldest version first, and stop at the first failure (see jsdoc).
            for (let i = versions.length - 1; i >= 0; i--) {
                try {
                    await copy_single_object(noobaa_con, src, dst, key, versions[i].VersionId);
                    copy_res.num_of_objects += 1;
                    copy_res.size_of_objects += versions[i].ContentLength || versions[i].Size || 0;
                } catch (err) {
                    dbg.error('replication_utils copy_keys_diff: got error:', dst, key, err);
                    break;
                }
            }
        }
    });
    return copy_res;
}

//TODO: probably need to handle it also, getting an objects and not keys array
//      as delete_objects is not being called in the replication scanner, we will handle it later.
async function delete_objects(scanner_semaphore, client, bucket_name, keys) {
    if (!keys.length) return;
    try {
        const res = await scanner_semaphore.surround_count(keys.length,
            async () => {
                try {
                    const res1 = await client.replication.delete_objects({
                        bucket_name,
                        keys
                    }, {
                        auth_token: auth_server.make_auth_token({
                            system_id: system_store.data.systems[0]._id,
                            account_id: system_store.data.systems[0].owner._id,
                            role: 'admin'
                        })
                    });
                    return res1;
                } catch (err) {
                    dbg.error('replication_utils delete_objects: error: ', err, bucket_name, keys);
                }
            });
        return res;
    } catch (err) {
        dbg.error('replication_utils delete_objects: semaphore error:', err, err.stack);
    }
}


/**
 * Convert the stored format back to the flat API format.
 *
 * Stored shape:
 *   { aws_log_replication_info:   { logs_location: {...} } }
 *   { azure_log_replication_info: { prefix?: string } }
 *   { noobaa_log_replication_info:{ logs_location: {...} } }
 *
 * API shape (replication_policy#/log_replication_info):
 *   AWS   – { logs_location: {...} }  (endpoint_type optional)
 *   AZURE – { endpoint_type: 'AZURE', prefix?: string }
 *   NOOBAA– { endpoint_type: 'NOOBAA', logs_location: {...} }
 */
function _denormalize_log_replication_info(stored) {
    if (!stored) return undefined;

    if (stored.aws_log_replication_info) {
        // AWS: inner object already matches the API flat shape (no endpoint_type required)
        return stored.aws_log_replication_info;
    }
    if (stored.azure_log_replication_info) {
        return { ...stored.azure_log_replication_info, endpoint_type: 'AZURE' };
    }
    if (stored.noobaa_log_replication_info) {
        return { ...stored.noobaa_log_replication_info, endpoint_type: 'NOOBAA' };
    }
    // Empty / unrecognised wrapper – treat as absent so the reply stays schema-valid
    return undefined;
}

/**
 * The queue worker dequeues this task and calls execute. Only a page with a diff produces work; an empty diff just advances the cursor.
 * Store the cursor once, after every chunk is queued, so the next scan reads the next page
 * while these copies are still queued.
 * @param {nb.MessageQueueClient} mq_client 
 * @param {{ 
 *  replication_id: string, 
 *  rule_id: string, 
 *  src_bucket: nb.Bucket,
 *  dst_bucket: nb.Bucket,
 *  keys_diff_map: nb.BucketDiffKeysDiff,
 *  src_cont_token: string,
 *  last_cycle_start?: number,
 *  sync_versions?: boolean }} params
 * @returns {Promise<void>}
 * @throws {Error} when the queue is not configured, or the task type or payload is missing
 */
async function enqueue_diff(mq_client,
    { replication_id, rule_id, src_bucket, dst_bucket, keys_diff_map, src_cont_token, last_cycle_start, sync_versions }) {
    if (!Object.keys(keys_diff_map).length) return;

    const chunks = chunk_keys_diff_map(keys_diff_map);
    dbg.log1('scan_rule:: enqueue', chunks.length, 'messages for', Object.keys(keys_diff_map).length, 'keys');
    for (const chunk of chunks) {
        const message_queue = {
            replication_id: String(replication_id),
            rule_id: String(rule_id),
            src_bucket_id: String(src_bucket._id),
            dst_bucket_id: String(dst_bucket._id),
            keys_diff_map: chunk,
            src_cont_token,
            last_cycle_start,
            sync_versions,
        };
        await enqueue_replication_task(mq_client, REPLICATION_TASK_TYPE.SCAN, message_queue);
    }
}


/**
 * Split one scan diff into queue messages.
 * Versions of a key always stay in the same message to maintain replication order.
 * Chunks by key count and total version count to prevent oversized message payloads.
 * A non-positive chunk_size keeps the page in one message.
 * @param {nb.BucketDiffKeysDiff | {}} keys_diff_map
 * @param {string[]} [delete_keys]
 * @returns {Array<{ copy_keys: nb.BucketDiffKeysDiff, delete_keys: string[] }>}
 */
function chunk_keys_diff_map(
    keys_diff_map,
    delete_keys = []
) {
    const chunk_size = config.REPLICATION_QUEUE_OBJECTS_PER_MESSAGE;
    const max_versions = config.REPLICATION_QUEUE_MAX_VERSIONS_PER_MESSAGE;
    const entries = Object.entries(keys_diff_map || {});
    if (!entries.length || !(chunk_size > 0)) {
        return [{ copy_keys: keys_diff_map || {}, delete_keys: delete_keys.length ? [...delete_keys] : [] }];
    }

    const delete_keys_set = new Set(delete_keys);
    /** @type {Array<{ copy_keys: nb.BucketDiffKeysDiff, delete_keys: string[] }>} */
    const chunks = [];
    const new_chunk = () => ({ map: Object.create(null), keys: 0, versions: 0 });
    let current = new_chunk();
    let current_chunk_deletes = [];

    for (const [key, versions] of entries) {
        const v_count = Array.isArray(versions) ? versions.length : 1;

        if (current.keys > 0 && (current.keys + 1 > chunk_size || current.versions + v_count > max_versions)) {
            chunks.push({ copy_keys: current.map, delete_keys: current_chunk_deletes });
            current = new_chunk();
            current_chunk_deletes = [];
        }

        current.map[key] = versions;
        current.keys += 1;
        current.versions += v_count;

        // Track delete for this key if it exists
        if (delete_keys_set.has(key)) {
            current_chunk_deletes.push(key);
            delete_keys_set.delete(key);
        }

        if (current.versions >= max_versions || current.keys >= chunk_size) {
            chunks.push({ copy_keys: current.map, delete_keys: current_chunk_deletes });
            current = new_chunk();
            current_chunk_deletes = [];
        }
    }

    if (current.keys > 0) {
        chunks.push({ copy_keys: current.map, delete_keys: current_chunk_deletes });
    }

    // Create chunks for remaining delete_keys (not paired with any copy)
    if (delete_keys_set.size > 0) {
        const remaining_deletes = [...delete_keys_set];
        const max_delete_keys_per_chunk = chunk_size > 0 ? chunk_size : 1000;
        for (let i = 0; i < remaining_deletes.length; i += max_delete_keys_per_chunk) {
            chunks.push({ copy_keys: Object.create(null), delete_keys: remaining_deletes.slice(i, i + max_delete_keys_per_chunk) });
        }
    }

    return chunks;
}

/**
 * Store one replicate task. The worker runs it instead of the scanner.
 * task_type is stored on the message. The payload stays the task body.
 * @param {nb.MessageQueueClient | null | undefined} mq_client Worker queue, or null for the process client.
 * @param {ReplicationTaskType} task_type
 * @param {{ replication_id: string, rule_id: string }} payload JSON object. Nested dates are stored as strings.
 * @returns {Promise<string>} Id of the queued message.
 * @throws {Error} when task_type or payload is missing, or the process has no queue
 */
async function enqueue_replication_task(mq_client, task_type, payload) {
    validate_pre_enqueue(mq_client, task_type, payload);
    const queue_name = BG_TASK_QUEUES.replication.queue;
    dbg.log1('replication: enqueue', task_type, payload.replication_id, payload.rule_id);
    return mq_client.enqueue(queue_name, payload, task_type);
}

/**
 * can_start_fresh_queue checks if a rule's queue is drained (no live messages).
 * Returns false while messages are live (rule should wait); true when drained or queue_type is not POSTGRES.
 * Called at different boundaries by scan (cycle boundary) and log (every page).
 * @param {nb.MessageQueueClient | undefined} mq_client
 * @param {MessageQueueType} queue_type
 * @param {string} replication_id
 * @param {string} rule_id
 * @returns {Promise<boolean>}
 */
async function can_start_fresh_queue(mq_client, queue_type, replication_id, rule_id) {
    if (queue_type !== MessageQueueType.POSTGRES || !mq_client) return true;

    const live = await mq_client.count_live_messages_by_condition(BG_TASK_QUEUES.replication.queue, {
        replication_id: String(replication_id),
        rule_id: String(rule_id),
    });
    if (live > 0) {
        dbg.log0('holding new batch for rule', replication_id, rule_id, '- queue still has', live, 'live messages');
        return false;
    }
    return true;
}

/**
 * enqueue_log_diff chunks a frozen keys_diff_map from the log scanner and enqueues one message per chunk.
 * @param {nb.MessageQueueClient} mq_client
 * @param {{
 *   replication_id: string,
 *   rule_id: string,
 *   src_bucket: nb.Bucket,
 *   dst_bucket: nb.Bucket,
 *   diff: { copy_keys: nb.BucketDiffKeysDiff, delete_keys: string[] },
 *   last_cycle_start: number,
 *   sync_versions: boolean,
 *   sync_deletions: boolean
 * }} params
 * @returns {Promise<void>}
 * @throws {Error} when the queue is not configured, or the task type or payload is missing
 */
async function enqueue_log_diff(mq_client, params) {
    const { replication_id, rule_id, src_bucket, dst_bucket, diff, last_cycle_start, sync_versions, sync_deletions } = params;
    const { copy_keys, delete_keys } = diff;
    const copy_keys_count = Object.keys(copy_keys).length;
    const delete_keys_count = delete_keys?.length || 0;
    if (!copy_keys_count && !delete_keys_count) {
        dbg.log1('enqueue_log_diff: no keys to replicate for replication', replication_id, 'rule', rule_id);
        return;
    }

    const chunks = chunk_keys_diff_map(copy_keys, delete_keys);

    dbg.log1('enqueue_log_diff: enqueue', chunks.length, 'messages for', copy_keys_count, 'copy keys and',
        delete_keys_count, 'delete keys');
    for (const chunk of chunks) {
        const message_payload = {
            replication_id: String(replication_id),
            rule_id: String(rule_id),
            src_bucket_id: String(src_bucket._id),
            dst_bucket_id: String(dst_bucket._id),
            keys_diff_map: chunk,
            last_cycle_start,
            sync_versions,
            sync_deletions,
        };
        await enqueue_replication_task(mq_client, REPLICATION_TASK_TYPE.LOG, message_payload);
    }
}

/**
 * validates task type, payload and mq_client existance
 * @param {nb.MessageQueueClient | null | undefined} mq_client Worker queue, or null for the process client.
 * @param {ReplicationTaskType} task_type
 * @param {{ replication_id: string, rule_id: string }} payload JSON object. Nested dates are stored as strings.
 * @throws {Error} when task_type or payload is missing, or the process has no queue
 */
function validate_pre_enqueue(mq_client, task_type, payload) {
    if (task_type !== REPLICATION_TASK_TYPE.SCAN && task_type !== REPLICATION_TASK_TYPE.LOG) throw new Error('replicate task type is missing');
    if (!payload) throw new Error('replicate task payload is missing');
    if (!mq_client) throw new Error('replicate task queue is not configured');
    if (!BG_TASK_QUEUES.replication.queue) throw new Error('replication queue name is missing');
}

// EXPORTS
exports.REPLICATION_TASK_TYPE = REPLICATION_TASK_TYPE;
exports.get_rule_and_bucket_status = get_rule_and_bucket_status;
exports.update_replication_prom_report = update_replication_prom_report;
exports.report_failed_replication_cycle = report_failed_replication_cycle;
exports.can_start_fresh_queue = can_start_fresh_queue;
exports.update_replication_target_status = update_replication_target_status;
exports.reconcile_replication_target_status = reconcile_replication_target_status;
exports.clear_replication_target_status_for_orphan_policy = clear_replication_target_status_for_orphan_policy;
exports.resolve_destination_bucket_name = resolve_destination_bucket_name;
exports.get_object_md = get_object_md;
exports.find_src_and_dst_buckets = find_src_and_dst_buckets;
exports.get_copy_type = get_copy_type;
exports.chunk_keys_diff_map = chunk_keys_diff_map;
exports.enqueue_diff = enqueue_diff;
exports.enqueue_log_diff = enqueue_log_diff;
exports.enqueue_replication_task = enqueue_replication_task;
exports.copy_objects = copy_objects;
exports.copy_keys_diff = copy_keys_diff;
exports.delete_objects = delete_objects;
exports._denormalize_log_replication_info = _denormalize_log_replication_info;
