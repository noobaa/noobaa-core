/* Copyright (C) 2023 NooBaa */
'use strict';

const _ = require('lodash');

// Predefined op_names
const op_names = [
    `upload_object`,
    `delete_object`,
    `create_bucket`,
    `list_buckets`,
    `delete_bucket`,
    `list_objects`,
    `head_object`,
    `read_object`,
    `initiate_multipart`,
    `upload_part`,
    `complete_object_upload`,
];

// Predefined iam_op_names
const iam_op_names = [
    `create_user`,
    `get_user`,
    `update_user`,
    `delete_user`,
    `list_users`,
    `create_access_key`,
    `get_access_key_last_used`,
    `update_access_key`,
    `delete_access_key`,
    `list_access_keys`,
];

function update_nsfs_stats(op_name, stats, new_data) {
    //In the event of all of the same ops are failing (count = error_count) we will not masseur the op times
    // As this is intended as a timing masseur and not a counter.
    if (stats[op_name]) {
        const count = stats[op_name].count + new_data.count;
        const error_count = stats[op_name].error_count + new_data.error_count;
        const prev_success_count = stats[op_name].count - stats[op_name].error_count;
        const old_sum_time = stats[op_name].avg_time_milisec * prev_success_count;
        //Min time and Max time are not being counted in the endpoint stat collector if it was error
        const min_time_milisec = (new_data.count - new_data.error_count) > 0 ?
                                    Math.min(stats[op_name].min_time_milisec, new_data.min_time) :
                                    stats[op_name].min_time_milisec;
        const max_time_milisec = (new_data.count - new_data.error_count) > 0 ?
                                    Math.max(stats[op_name].max_time_milisec, new_data.max_time) :
                                    stats[op_name].max_time_milisec;
        // At this point, as we populate only when there is at least one successful op, there must be old_sum_time
        const avg_time_milisec = Math.floor((old_sum_time + (new_data.sum_time ?? 0)) / (count - error_count));
        stats[op_name] = {
            min_time_milisec,
            max_time_milisec,
            avg_time_milisec,
            count,
            error_count,
        };
        // When it is the first time we populate the stats with op_name we do it
        // only if there are more successful ops than errors.
    } else if (new_data.count > new_data.error_count) {
        stats[op_name] = {
            min_time_milisec: new_data.min_time,
            max_time_milisec: new_data.max_time,
            avg_time_milisec: Math.floor(new_data.sum_time / (new_data.count - new_data.error_count)),
            count: new_data.count,
            error_count: new_data.error_count,
        };
    }
}

/**
 * Add per-account IAM counter deltas onto target.
 * Counters are free-form (for example `iam_op_create_user_count`), each numeric property is summed.
 * Error-only batches are kept: a failure still counts when every request in the batch failed.
 * @param {{ [account_name: string]: { [stat_name: string]: number } }} target
 * @param {{ [account_name: string]: { [stat_name: string]: number } }} updates
 */
function add_iam_account_stats(target, updates) {
    if (!updates) return target;
    for (const [account_name, stat] of Object.entries(updates)) {
        if (!account_name || !stat) continue;
        const deltas = Object.entries(stat).filter(([, value]) => typeof value === 'number');
        if (!deltas.some(([, value]) => value)) continue;
        const current = target[account_name] || {};
        for (const [stat_name, value] of deltas) {
            current[stat_name] = (current[stat_name] || 0) + value;
        }
        target[account_name] = current;
    }
    return target;
}

/**
 * Public /metrics/nsfs_stats shape for per-account IAM counters.
 * Every counter name is prefixed with `noobaa_nsfs_`,
 * for example `iam_op_create_user_count` -> `noobaa_nsfs_iam_op_create_user_count`.
 * @param {{ [account_name: string]: { [stat_name: string]: number } }} account_stats
 * @returns {{ [account_name: string]: { [stat_name: string]: number } }}
 */
function format_iam_account_stats_counters(account_stats) {
    /** @type {{ [account_name: string]: { [stat_name: string]: number } }} */
    const iam_account_stats_counters = {};
    for (const [account_name, stat] of Object.entries(account_stats || {})) {
        if (!account_name || !stat) continue;
        /** @type {{ [stat_name: string]: number }} */
        const counters = {};
        for (const [stat_name, value] of Object.entries(stat)) {
            counters[`noobaa_nsfs_${stat_name}`] = value || 0;
        }
        iam_account_stats_counters[account_name] = counters;
    }
    return iam_account_stats_counters;
}

function merge_func(data, updates) {
    return _.mergeWith(data, updates, (value, update, key, object, source) => {
        if (typeof update === 'number') {
            if (key.startsWith('min')) {
                return Math.min(value ?? Infinity, update);
            } else if (key.startsWith('max')) {
                return Math.max(value ?? -Infinity, update);
            } else {
                return (value ?? 0) + update;
            }
        }
    });
}

exports.op_names = op_names;
exports.iam_op_names = iam_op_names;
exports.update_nsfs_stats = update_nsfs_stats;
exports.add_iam_account_stats = add_iam_account_stats;
exports.format_iam_account_stats_counters = format_iam_account_stats_counters;
exports.merge_stats = merge_func;
