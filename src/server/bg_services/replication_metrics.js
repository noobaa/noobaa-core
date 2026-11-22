/* Copyright (C) 2016 NooBaa */
'use strict';

/** @typedef {typeof import('../../sdk/nb')} nb */

const _ = require('lodash');
const config = require('../../../config');
const dbg = require('../../util/debug_module')(__filename);
const SensitiveString = require('../../util/sensitive_string');
const system_store = require('../system_services/system_store').get_instance();
const prom_reporting = require('../analytic_services/prometheus_reporting');
const auth_server = require('../common_services/auth_server');
const { BG_WORKERS_MODES, get_bg_workers_mode } = require('./bg_workers_utils');

// How a report's cycle relates to the policy's current gauge cycle (see ReplicationMetricsAggregator#_cycle_phase):
// SAME -> inc into the gauge, NEW -> reset it (newer cycle or first-seen policy), STALE -> drop the report.
const CYCLE_PHASE = Object.freeze({ SAME: 'same', NEW: 'new', STALE: 'stale' });

// Filled in before publishing so every series carries the full label/field set even on a partial report.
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

/**
 * last_cycle_start is absent on the owner/no-queue path; coerced to 0 when read.
 * @typedef {{
 *  replication_id: string,
 *  rule_id: string,
 *  bucket_name: nb.SensitiveString,
 *  last_cycle_start?: number,
 *  rule_status: object,
 *  bucket_status: object,
 * }} ExecutorReplicationMetrics
 */

/**
 * Owner-side aggregator for the queue path: collects every executor's per-chunk report for a policy and keeps the
 * running total on the Prometheus gauge, holding only cycle_markers (replication_id -> the last_cycle_start its
 * gauge is accumulating) so a report can be classified same/new/stale (see _cycle_phase). Keyed by replication_id
 * to match the gauge labels, so the map holds one small entry per replication policy. Markers are lost on restart,
 * self-healing on the next cycle. A single process-global instance is used (instance()); the stateless helpers
 * both queue modes share are module-level functions below.
 */
class ReplicationMetricsAggregator {

    constructor() {
        /** @type {Map<string, number>} */
        this.cycle_markers = new Map();
    }

    /**
     * @returns {ReplicationMetricsAggregator} the process-global instance.
     */
    static instance() {
        if (!ReplicationMetricsAggregator._instance) ReplicationMetricsAggregator._instance = new ReplicationMetricsAggregator();
        return ReplicationMetricsAggregator._instance;
    }

    /**
     * Owner side of the queue path: add one executor report to the policy's gauges - same-cycle reports inc, a new
     * cycle sets (resets), older-cycle reports are dropped. Runs synchronously so concurrent RPC deliveries never
     * lose an update; reports are not deduplicated (self-heals next cycle). Only the owner serves the RPC that
     * calls this.
     * @param {ExecutorReplicationMetrics} entry
     * @returns {void}
     * @throws {Error} when the report is missing replication_id or rule_id
     */
    add_executor_report(entry) {
        const replication_id = String(entry.replication_id || '');
        const rule_id = String(entry.rule_id || '');
        if (!replication_id || !rule_id) {
            throw new Error('replication metrics report is missing its id');
        }
        const phase = this._cycle_phase(replication_id, Number(entry.last_cycle_start) || 0);
        if (phase === CYCLE_PHASE.STALE) return;
        update_replication_prom_report(entry.bucket_name.unwrap(), replication_id,
            entry.rule_status, entry.bucket_status, phase === CYCLE_PHASE.SAME);
    }

    /**
     * Owner side: record a cycle that failed before a diff could be computed (target unreachable) - zero the
     * writes and bump the error counters. Runs through the same cycle marker as success reports so an older
     * executor straggler can't later overwrite or inc onto this failure status (it is dropped as stale), and a
     * newer successful cycle still resets it. Scan-based only.
     * @param {{ replication_id: string, rule_id: string, bucket_name: nb.SensitiveString | string,
     *  last_cycle_start: number, total: number }} entry
     * @returns {void}
     */
    report_failed_cycle(entry) {
        const replication_id = String(entry.replication_id || '');
        if (this._cycle_phase(replication_id, Number(entry.last_cycle_start) || 0) === CYCLE_PHASE.STALE) return;
        const core_report = prom_reporting.get_core_report();
        const name = entry.bucket_name instanceof SensitiveString ? entry.bucket_name.unwrap() : entry.bucket_name;
        core_report.set_replication_failed_status(name, replication_id, entry.rule_id, Number(entry.total) || 0);
        dbg.log0('ReplicationMetricsAggregator.report_failed_cycle: updated error metrics bucket:', name,
            'replication_id:', replication_id, 'rule_id:', entry.rule_id, 'total:', entry.total);
    }

    /**
     * Classify a report's cycle against the policy's current gauge cycle and advance the marker on a new cycle.
     * @param {string} replication_id
     * @param {number} cycle
     * @returns {typeof CYCLE_PHASE[keyof typeof CYCLE_PHASE]}
     */
    _cycle_phase(replication_id, cycle) {
        const current = this.cycle_markers.get(replication_id);
        if (current !== undefined && cycle < current) return CYCLE_PHASE.STALE;
        if (current !== undefined && cycle === current) return CYCLE_PHASE.SAME;
        this.cycle_markers.set(replication_id, cycle);
        return CYCLE_PHASE.NEW;
    }
}

//////////////////////
//       UTILS      //
//////////////////////

/**
 * Compute the per-rule and per-bucket status numbers for one copied chunk (queue) or whole page (none-queue). Pure.
 * @param {string} rule the rule_id, published as last_cycle_rule_id.
 * @param {string | undefined} src_cont_token added to rule_status when set.
 * @param {object} keys_diff_map keys to copy -> their versions.
 * @param {{ num_of_objects?: number, size_of_objects?: number } | undefined} copy_res what actually moved.
 * @returns {{ rule_status: Record<string, any>, bucket_status: Record<string, any> }}
 */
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

    /** @type {Record<string, any>} */
    const rule_status = {
        last_cycle_rule_id: rule,
        last_cycle_writes_num: num_keys_moved,
        last_cycle_writes_size: num_bytes_moved,
        last_cycle_error_writes_num: num_keys_to_copy - num_keys_moved,
        last_cycle_error_writes_size: num_bytes_to_copy - num_bytes_moved,
    };
    if (src_cont_token) rule_status.last_cycle_src_cont_token = src_cont_token;
    dbg.log1('replication_metrics.get_rule_and_bucket_status:: rule_status: ', rule_status);

    const bucket_status = {
        bucket_last_cycle_total_objects_num: num_keys_to_copy,
        bucket_last_cycle_replicated_objects_num: num_keys_moved,
        bucket_last_cycle_error_objects_num: num_keys_to_copy - num_keys_moved,
    };
    dbg.log1('replication_metrics.get_rule_and_bucket_status:: bucket_status: ', bucket_status);

    return { rule_status, bucket_status };
}

/**
 * Publish one report's numbers on the core report. accumulate=false overwrites the series (new cycle / none-queue
 * whole page); accumulate=true adds to it (a chunk of the current cycle on the owner).
 * @param {nb.SensitiveString | string} bucket_name
 * @param {string} replication_policy_id
 * @param {object} rule_status
 * @param {object} bucket_status
 * @param {boolean} [accumulate]
 * @returns {void}
 */
function update_replication_prom_report(bucket_name, replication_policy_id, rule_status, bucket_status, accumulate = false) {
    const core_report = prom_reporting.get_core_report();
    const name = bucket_name instanceof SensitiveString ? bucket_name.unwrap() : bucket_name;
    const last_cycle_status = _.defaults({
        ...rule_status,
        ...bucket_status,
        bucket_name: name,
        replication_id: replication_policy_id
    }, PARTIAL_SINGLE_BUCKET_REPLICATION_DEFAULTS);

    core_report.set_replication_status(last_cycle_status, accumulate);
}

/**
 * Report one finished chunk's metrics for a rule, by worker mode: an executor sends them to the owner over RPC
 * (bounded by a timeout and caught on failure, so best-effort metrics never block or fail the copy work); the
 * owner (none-queue) publishes directly.
 * @param {ExecutorReplicationMetrics} entry
 * @param {nb.APIClient} [metrics_rpc_client] dedicated owner-addressed client; executor-only.
 * @returns {Promise<void>}
 */
async function report_rule_metrics(entry, metrics_rpc_client) {
    if (get_bg_workers_mode() === BG_WORKERS_MODES.EXECUTOR) {
        try {
            await _send_report_to_owner(metrics_rpc_client, entry);
        } catch (err) {
            dbg.error('replication_metrics: failed to send replication metrics for rule', entry.rule_id, err);
        }
    } else {
        update_replication_prom_report(entry.bucket_name, entry.replication_id, entry.rule_status, entry.bucket_status);
    }
}

/**
 * Send one finished chunk to the owner over the dedicated metrics client (addressed to the master bg via
 * BG_ADDR), not the scanner's shared client which an executor routes to fcall for the local copy path.
 * @param {nb.APIClient | undefined} client validated below; throws when missing.
 * @param {ExecutorReplicationMetrics} entry
 * @returns {Promise<void>}
 */
async function _send_report_to_owner(client, entry) {
    if (!client || !client.replication) {
        throw new Error('replication metrics rpc client is not configured');
    }
    const params = {
        replication_id: String(entry.replication_id),
        rule_id: String(entry.rule_id),
        bucket_name: entry.bucket_name,
        last_cycle_start: Number(entry.last_cycle_start) || 0,
        rule_status: entry.rule_status,
        bucket_status: entry.bucket_status,
    };
    const auth_token = auth_server.make_auth_token({
        system_id: system_store.data.systems[0]._id,
        account_id: system_store.data.systems[0].owner._id,
        role: 'admin',
    });
    await client.replication.update_replication_metrics(params,
        { auth_token, timeout: config.REPLICATION_METRICS_RPC_TIMEOUT });
}

// EXPORTS
exports.ReplicationMetricsAggregator = ReplicationMetricsAggregator;
exports.get_rule_and_bucket_status = get_rule_and_bucket_status;
exports.update_replication_prom_report = update_replication_prom_report;
exports.report_rule_metrics = report_rule_metrics;
