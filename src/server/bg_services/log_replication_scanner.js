/* Copyright (C) 2016 NooBaa */
'use strict';

const system_store = require('../system_services/system_store').get_instance();
const dbg = require('../../util/debug_module')(__filename);
const system_utils = require('../utils/system_utils');
const config = require('../../../config');
const P = require('../../util/promise');
const semaphore = require('../../util/semaphore');
const replication_store = require('../system_services/replication_store').instance();
const cloud_utils = require('../../util/cloud_utils');
const log_parser = require('./replication_log_parser');
const replication_utils = require('../utils/replication_utils');
const { BucketDiff } = require('../../server/utils/bucket_diff');
const { BG_TASK_QUEUES } = require('./bg_queues_utils');
const { MessageQueueType } = require('../../util/message_queue_client');
const message_queue_client = require('../../util/message_queue_client');

/**
 * @typedef {{
 *   replication_id: string;
 *   rule_id: string;
 *   dst_bucket_id: string;
 *   src_bucket_id: string;
 *   keys_diff_map: { copy_keys: nb.BucketDiffKeysDiff, delete_keys: string[] };
 *   last_cycle_start?: number;
 *   sync_versions?: boolean;
 *   sync_deletions?: boolean;
 * }} LogReplicateTask
 */

class LogReplicationScanner {

    /**
     * @param {{
     *   name: string;
     *   client: nb.APIClient;
     *   mq_client?: nb.MessageQueueClient;
     *   bg_workers_rpc_client?: nb.APIClient;
     * }} params bg_workers_rpc_client is executor-only: a client addressed to the master bg for the metrics report, so it reaches main bg-workers pod
     */
    constructor({ name, client, mq_client, bg_workers_rpc_client }) {
        this.name = name;
        this.client = client;
        this.mq_client = mq_client;
        this.bg_workers_rpc_client = bg_workers_rpc_client;
        this.queue_type = BG_TASK_QUEUES.replication.queue_type;
        this._scanner_sem = new semaphore.Semaphore(config.REPLICATION_SEMAPHORE_CAP, {
            timeout: config.REPLICATION_SEMAPHORE_TIMEOUT,
            timeout_error_code: 'LOG_REPLICATION_ITEM_TIMEOUT',
            verbose: true
        });
        this.noobaa_connection = undefined;
    }

    async run_batch() {
        if (!this._can_run()) return;
        dbg.log0('log_replication_scanner: starting scanning bucket replications');
        try {
            if (!this.noobaa_connection) {
                this.noobaa_connection = cloud_utils.set_noobaa_s3_connection(system_store.data.systems[0]);
            }
            if (this.queue_type === MessageQueueType.POSTGRES) {
                this.mq_client = this.mq_client || message_queue_client.instance();
                await this.mq_client.connect(BG_TASK_QUEUES.replication.queue);
            }
            const { had_work, had_errors } = await this.scan();
            // Retry soon when this batch copied objects or a rule failed. An idle batch waits the full delay.
            return (had_work || had_errors) ? config.BUCKET_LOG_REPLICATOR_BUSY_DELAY : config.BUCKET_LOG_REPLICATOR_DELAY;
        } catch (err) {
            dbg.error('log_replication_scanner:', err);
            // Keep scanner responsive after partial progress or transient failures.
            return config.BUCKET_LOG_REPLICATOR_BUSY_DELAY;
        }
    }

    _can_run() {
        if (!system_store.is_finished_initial_load) {
            dbg.log0('log_replication_scanner: system_store did not finish initial load');
            return false;
        }

        const system = system_store.data.systems[0];
        if (!system || system_utils.system_in_maintenance(system._id)) return false;

        return true;
    }

    /**
     * scan scans all replication policies and rules and executes the replication for each rule.
     * @returns {Promise<{ had_work: boolean, had_errors: boolean }>} had_work is true if the last batch worked, had_errors is true if there were errors
     */
    async scan() {
        if (!this.noobaa_connection) throw new Error('noobaa endpoint connection is not started yet...');
        // Retrieve all replication policies with log-replication info from the DB
        const result = { had_work: false, had_errors: false };
        let replications;
        try {
            replications = await replication_store.find_log_based_replication_rules();
        } catch (err) {
            result.had_errors = true;
            dbg.error('log_replication_scanner: failed to load replication rules:', err);
            return result;
        }

        // Iterate over the policies in parallel with bounded concurrency
        await P.map_with_concurrency(config.LOG_REPLICATION_MAX_CONCURRENT_POLICIES, replications, async repl => {
            try {
                await P.map_with_concurrency(config.LOG_REPLICATION_MAX_CONCURRENT_RULES, repl.rules, async rule => {
                    try {
                        await this.scan_rule(repl, rule, result);
                    } catch (err) {
                        result.had_errors = true;
                        dbg.error('log_replication_scanner: rule failed:', repl._id, rule.rule_id, err);
                    }
                });
            } catch (err) {
                result.had_errors = true;
                dbg.error('log_replication_scanner: replication failed:', repl._id, err);
            }
        });
        return result;
    }

    /**
     * scan_rule validates one rule, reads its log candidates, and routes to inline or queue execution.
     * @param {{ _id: string, rules: Array<object> }} repl
     * @param {{ rule_id: string, destination_bucket: *, sync_versions?: boolean, sync_deletions?: boolean }} rule
     * @param {{ had_work: boolean, had_errors: boolean }} result
     */
    async scan_rule(repl, rule, result) {
        const replication_id = repl._id;
        const rule_id = rule.rule_id;
        const sync_versions = rule.sync_versions || false;
        const sync_deletions = rule.sync_deletions || false;
        const status = { last_cycle_start: Date.now() };

        const { src_bucket, dst_bucket } = replication_utils.find_src_and_dst_buckets(rule.destination_bucket, replication_id);
        if (!await this.validate_src(src_bucket, replication_id)) return result;

        if (!await replication_utils.can_start_fresh_queue(this.mq_client, this.queue_type, replication_id, rule_id)) {
            await replication_store.update_log_replication_status_by_id(replication_id, Date.now());
            return result;
        }

        const candidates = await log_parser.get_log_candidates(src_bucket._id, rule_id, repl, sync_deletions);
        if (!candidates.items || !candidates.done) return result;

        const total = Object.keys(candidates.items).length;
        if (total > 0) result.had_work = true;
        dbg.log1('log_replication_scanner: candidates: ', candidates.items);

        // Check the destination after the log page is loaded so failure metrics use the candidate count.
        if (!await this.validate_dst(src_bucket, dst_bucket, replication_id, rule, total)) return result;

        const params = { src_bucket, dst_bucket, sync_versions, sync_deletions, rule_id, replication_id };
        const diff = await this._copy_and_delete_keys_diff({ ...params, items: candidates.items });

        if (this.queue_type === MessageQueueType.POSTGRES) {
            const last_cycle_start = status.last_cycle_start;
            await replication_utils.enqueue_log_diff(this.mq_client, { ...params, diff, last_cycle_start });
            await candidates.done();
            await replication_store.update_log_replication_status_by_id(replication_id, Date.now());
        } else {
            const { had_copy_errors } = await this._execute({ ...params, done_callback: candidates.done, diff });
            if (had_copy_errors) result.had_errors = true;
        }
        return result;
    }

    /**
     * _copy_and_delete_keys_diff computes the frozen keys_diff_map and delete_keys for a page of candidates.
     * Mirrors the inline per-candidate diff logic.
     * @param {Object} params shared parameters
     * @param {*} params.src_bucket
     * @param {*} params.dst_bucket
     * @param {nb.ReplicationLogCandidates} params.items
     * @param {boolean} params.sync_versions
     * @param {boolean} params.sync_deletions
     * @param {string} params.replication_id
     * @returns {Promise<{ copy_keys: nb.BucketDiffKeysDiff, delete_keys: string[] }>}
     */
    async _copy_and_delete_keys_diff({ src_bucket, dst_bucket, items, sync_versions, sync_deletions, replication_id }) {
        dbg.log1('log_replication_scanner: candidates: ', items);
        let copy_keys = Object.create(null);
        let delete_keys = [];
        try {
            if (sync_versions) {
                copy_keys = await this.process_candidates_sync_version(src_bucket, dst_bucket, items, false, replication_id);
                // If sync_deletions is enabled, then only the deletion keys for versioned objects are captured
                if (sync_deletions) {
                    const del_diff = await this.process_candidates_sync_version(src_bucket, dst_bucket, items, true, replication_id);
                    delete_keys = Object.keys(del_diff);
                }
            } else {
                // Here even if sync_deletions is disabled, we are processing delete_keys for not_sync_version
                const result = await this.process_candidates_not_sync_version(src_bucket, dst_bucket, items, replication_id);
                copy_keys = result.copy_keys;
                delete_keys = result.delete_keys;
            }
        } catch (err) {
            dbg.error('log_replication_scanner: failed to compute keys_diff_map:', src_bucket.name, dst_bucket.name, err);
            replication_utils.update_replication_target_status(replication_id, src_bucket.name, dst_bucket.name, false);
            throw err;
        }

        // If a key appears in both copy and delete, we still copy all versions first, then add a delete marker.
        // This preserves the full version history at the destination, matching the semantics of versioned storage.
        return { copy_keys, delete_keys };
    }

    /**
     * validate_src checks that the source bucket exists.
     * @param {*} src_bucket
     * @param {string} replication_id
     * @returns {Promise<boolean>}
     */
    async validate_src(src_bucket, replication_id) {
        if (src_bucket) return true;

        dbg.error('log_replication_scanner: src_bucket not found for replication_id:', replication_id);
        replication_utils.clear_replication_target_status_for_orphan_policy(replication_id);
        return false;
    }

    /**
     * validate_dst checks that the destination bucket exists.
     * A missing destination is reported with candidate_count, the number of keys in the loaded log page.
     * @param {*} src_bucket
     * @param {*} dst_bucket
     * @param {string} replication_id
     * @param {{ destination_bucket: * }} rule
     * @param {number} [candidate_count]
     * @returns {Promise<boolean>}
     */
    async validate_dst(src_bucket, dst_bucket, replication_id, rule, candidate_count = 0) {
        if (dst_bucket) return true;

        dbg.error('log_replication_scanner: destination_bucket not found:', rule.destination_bucket, 'for replication_id:', replication_id);
        const dst_bucket_name = await replication_utils.resolve_destination_bucket_name(rule.destination_bucket);
        replication_utils.update_replication_target_status(replication_id, src_bucket.name, dst_bucket_name, false);
        replication_utils.update_replication_prom_report(src_bucket.name, replication_id, {}, {
            bucket_last_cycle_total_objects_num: candidate_count,
            bucket_last_cycle_replicated_objects_num: 0,
            bucket_last_cycle_error_objects_num: candidate_count,
        });
        return false;
    }

    /**
     * _execute applies one rule's log candidates and executes copy/delete operations.
     * Called from scan_rule (inline mode) and execute (queue mode).
     * For sync_versions enabled, deletions must happen after copying completes. Sequential await ensures copy finishes
     * before delete starts, preserving versioned storage semantics: all versions copied first, then delete marker added.
     * @param {Object} params shared parameters
     * @param {*} params.src_bucket source bucket
     * @param {*} params.dst_bucket destination bucket
     * @param {boolean} [params.sync_deletions] should we sync deletions
     * @param {string} params.rule_id
     * @param {string} params.replication_id
     * @param {((() => Promise<void>) | undefined)} [params.done_callback] log candidate done callback (undefined for queue mode)
     * @param {{ copy_keys: *, delete_keys: string[] }} params.diff computed diff map and delete keys
     * @returns {Promise<any>}
     */
    async _execute({ src_bucket, dst_bucket, sync_deletions, rule_id, replication_id, done_callback, diff }) {
        const copy_keys = (diff && diff.copy_keys) || Object.create(null);
        const delete_keys = (diff && diff.delete_keys) || [];
        const total = Object.values(copy_keys).reduce((sum, keys) => sum + Object.keys(keys).length, 0) + delete_keys.length;
        dbg.log1('log_replication_scanner: execute copy_keys: ', copy_keys);
        dbg.log1('log_replication_scanner: execute delete_keys: ', delete_keys);

        let had_copy_errors = false;
        try {
            had_copy_errors = await this.copy_objects(src_bucket.name, dst_bucket.name, copy_keys, rule_id, replication_id);
            if (delete_keys.length > 0 && sync_deletions) {
                await this.delete_objects(dst_bucket.name, delete_keys);
            }
        } catch (err) {
            dbg.error('log_replication_scanner: failed to process candidates, target may be unreachable:', src_bucket.name, dst_bucket.name, err);
            replication_utils.update_replication_target_status(replication_id, src_bucket.name, dst_bucket.name, false);
            replication_utils.update_replication_prom_report(src_bucket.name, replication_id, {}, {
                bucket_last_cycle_total_objects_num: total,
                bucket_last_cycle_replicated_objects_num: 0,
                bucket_last_cycle_error_objects_num: total,
            });
            throw err;
        }

        // Commit will save the continuation token for the next scan (inline mode only).
        // This needs to be done only after the candidates were processed.
        // This is to avoid the scenario where we fail to process a set of candidates,
        // in such case we will not save the continuation token so that we can scan the
        // same candidates again.
        // A copy error sets had_copy_errors and still reaches this commit, so the marker moves past this page.
        // A thrown failure returns from the catch above, so this page is scanned again.
        if (done_callback) {
            await done_callback();
            await replication_store.update_log_replication_status_by_id(replication_id, Date.now());
        }

        // Returning for testing purpose
        return { copy_keys, delete_keys, had_copy_errors };
    }

    async process_candidates_sync_version(src_bucket, dst_bucket, candidates, sync_deletions, replication_id) {
        const bucketDiff = new BucketDiff({
            first_bucket: src_bucket.name,
            second_bucket: dst_bucket.name,
            version: true,
            connection: this.noobaa_connection,
            for_replication: config.BUCKET_DIFF_FOR_REPLICATION,
            for_deletion: sync_deletions
        });
        dbg.log1('process_candidates_sync_version: sync_deletions: ', sync_deletions);
        // diff_keys can be either copy_keys or delete_keys based on the sync_deletions
        let diff_keys = Object.create(null);

        try {
            for (const candidate of Object.values(candidates)) {
                const action = candidate.action;
                if (action === 'skip') {
                    // Log skipped candidate key
                    dbg.log1('process_candidates: skipped_key: ', candidate.key);
                } else {
                    // The action should not matter to get_buckets_diff, we will evaluate the action inside.
                    // This is because the order of the versions matter.  hance we just need the hint from the logs
                    // regarding which key was touched
                    const { keys_diff_map } = await bucketDiff.get_buckets_diff({
                        prefix: candidate.key,
                        max_keys: Number(process.env.REPLICATION_MAX_KEYS) || 1000, //max_keys refers her to the max number of versions (+deletes)
                        current_first_bucket_cont_token: '',
                        current_second_bucket_cont_token: '',
                    });
                    diff_keys = Object.assign(Object.create(null), diff_keys, keys_diff_map);
                }
            }
        } catch (err) {
            dbg.error('log_replication_scanner: failed to get buckets diff, target may be unreachable:',
                src_bucket.name, dst_bucket.name, err);
            replication_utils.update_replication_target_status(replication_id, src_bucket.name, dst_bucket.name, false);
            throw err;
        }

        dbg.log1('process_candidates_sync_version: diff_keys: ', diff_keys);
        // returning keys difference after processing candidates
        return diff_keys;
    }

    async process_candidates_not_sync_version(src_bucket, dst_bucket, candidates, replication_id) {
        let src_dst_objects_list;
        try {
            src_dst_objects_list = await this.head_objects(src_bucket.name, dst_bucket.name, candidates);
        } catch (err) {
            dbg.error('log_replication_scanner: failed to head objects, target may be unreachable:',
                src_bucket.name, dst_bucket.name, err);
            replication_utils.update_replication_target_status(replication_id, src_bucket.name, dst_bucket.name, false);
            throw err;
        }

        dbg.log1('log_replication_scanner: process_candidates src_dst_objects_list: ', src_dst_objects_list);

        const copy_keys = Object.create(null);
        const delete_keys = [];

        for (const candidate of src_dst_objects_list) {
            const action = this.process_candidate(candidate);
            if (action === 'copy') {
                if (!Object.hasOwn(copy_keys, candidate.key)) {
                    copy_keys[candidate.key] = [];
                }
                copy_keys[candidate.key].push(candidate.src_object_info);
            } else if (action === 'delete') {
                delete_keys.push(candidate.key);
            } else {
                // Log skipped candidate key
                dbg.log1('process_candidates: skipped_key: ', candidates.key);
            }
        }

        // returning copy_keys and delete_keys after processing candidates
        return { copy_keys, delete_keys };
    }

    process_candidate(candidate) {
        // if there is no log for candidate then we should skip
        if (!candidate.data) {
            return 'skip';
        }

        // each candidate represents latest action per key
        const item = candidate.data;

        if (item.action === 'copy') {
            return this.process_copy_candidate(candidate);
        }

        if (item.action === 'delete') {
            return this.process_delete_candidate(candidate);
        }

        if (item.action === 'conflict') {
            return this.process_conflict_candidate(candidate);
        }
    }

    process_copy_candidate(candidate) {
        const src_object_info = candidate.src_object_info;
        const dst_object_info = candidate.dst_object_info;
        if (src_object_info && (!dst_object_info || (src_object_info.LastModified > dst_object_info.LastModified &&
                src_object_info.ETag !== dst_object_info.ETag))) {
            return 'copy';
        }
        return 'skip';
    }

    process_delete_candidate(candidate) {
        if (!candidate.src_object_info && candidate.dst_object_info) {
            return 'delete';
        }
        return 'skip';
    }

    process_conflict_candidate(candidate) {
        // If the item is present in the source bucket but not in the destination bucket
        // then it is 'copy' action
        if (candidate.src_object_info && !candidate.dst_object_info) {
            return 'copy';
        }

        // If the item is present in the destination bucket but not in the source bucket
        // then it is 'delete' action
        if (!candidate.src_object_info && candidate.dst_object_info) {
            return 'delete';
        }
        return 'skip';
    }

    /**
     * @param {any} src_bucket_name
     * @param {any} dst_bucket_name
     * @param {nb.BucketDiffKeysDiff | {}} keys_diff_map
     * @param {string} rule_id
     * @param {string} replication_id
     */
    async copy_objects(src_bucket_name, dst_bucket_name, keys_diff_map, rule_id, replication_id) {
        const copy_type = replication_utils.get_copy_type();
        const copy_res = await replication_utils.copy_objects(
            this._scanner_sem,
            this.client,
            copy_type,
            src_bucket_name.unwrap(),
            dst_bucket_name.unwrap(),
            keys_diff_map,
            replication_id,
        );
        dbg.log2('log_replication_scanner: scan copy_objects: ', keys_diff_map);
        // in case of log-based replication there is no need for the src_cont_token, hence the undefined.
        const {rule_status, bucket_status} = replication_utils.get_rule_and_bucket_status(rule_id, undefined, keys_diff_map, copy_res);

        replication_utils.update_replication_prom_report(src_bucket_name, replication_id, rule_status, bucket_status);
        return rule_status.last_cycle_error_writes_num > 0;
    }

    async delete_objects(bucket_name, keys) {
        await replication_utils.delete_objects(
            this._scanner_sem,
            this.client,
            bucket_name.unwrap(),
            keys,
        );
        dbg.log2('log_replication_scanner: scan delete_objects: ', keys);
    }

    /**
     * head_objects takes the source and destination buckets and the candidates
     * and queries the source and destination buckets for the objects info and returns
     * an array of objects.
     * @param {nb.SensitiveString} src_bucket_name 
     * @param {nb.SensitiveString} dst_bucket_name 
     * @param {nb.ReplicationLogCandidates} candidates 
     * @returns {Promise<Array<{
     *  key: string,
     *  data: { action: nb.ReplicationLogAction, time: Date },
     *  src_object_info: AWS.S3.HeadObjectOutput | null,
     *  dst_object_info: AWS.S3.HeadObjectOutput | null
     * }>>}
     */
    async head_objects(src_bucket_name, dst_bucket_name, candidates) {
        const src_dst_objects_info = await P.all(Object.entries(candidates).map(async ([key, value]) => {
            try {
                dbg.log1('log_replication_scanner head_object: params:', src_bucket_name, key, value);

                const src_dst_object_info = await P.all(
                    [
                        await replication_utils.get_object_md(src_bucket_name, key, this.noobaa_connection, undefined),
                        await replication_utils.get_object_md(dst_bucket_name, key, this.noobaa_connection, undefined),
                    ]
                );

                dbg.log1('log_replication_scanner.head_object: finished successfully', src_dst_object_info);

                return {
                    key: key,
                    data: value,
                    src_object_info: src_dst_object_info[0],
                    dst_object_info: src_dst_object_info[1],
                };
            } catch (err) {
                dbg.error('log_replication_scanner.head_objects: error:', err);
                throw err;
            }
        }));

        return src_dst_objects_info;
    }

    /**
     * execute runs one dequeued log message. Queue entry point for executors.
     * Receives a frozen keys_diff_map from the scanner and copies/deletes it.
     * @param {nb.QueueMessage} message
     * @returns {Promise<void>}
     * @throws {Error} when the payload is missing, the buckets are gone, or a copy failed
     */
    async execute(message) {
        const payload = /** @type {LogReplicateTask} */ (message && message.payload);
        if (!payload || typeof payload !== 'object') throw new Error(`log task payload is missing ${message && message._id}`);

        const src_bucket = system_store.data.get_by_id(payload.src_bucket_id);
        const dst_bucket = system_store.data.get_by_id(payload.dst_bucket_id);
        if (!src_bucket || !dst_bucket) {
            throw new Error(`log task source or destination bucket not found for rule ${payload.rule_id}`);
        }

        const { sync_versions, sync_deletions, rule_id, replication_id } = payload;
        if (message.retry_count > 0 && sync_versions) {
            dbg.warn('log_replication_scanner: execute: versioned copy retry for rule is not allowed', payload.rule_id, message._id);
            return;
        }

        const params = { src_bucket, dst_bucket, sync_versions, sync_deletions, rule_id, replication_id };
        const diff = payload.keys_diff_map;
        dbg.log1('log_replication_scanner: execute copy_keys: ', diff.copy_keys);
        dbg.log1('log_replication_scanner: execute delete_keys: ', diff.delete_keys);
        const { had_copy_errors } = await this._execute({ ...params, done_callback: undefined, diff });

        if (had_copy_errors) throw new Error(`log task copy failed for rule ${payload.rule_id}`);
    }
}

exports.LogReplicationScanner = LogReplicationScanner;
