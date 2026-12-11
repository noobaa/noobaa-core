/* Copyright (C) 2016 NooBaa */
'use strict';

const system_store = require('../system_services/system_store').get_instance();
const replication_store = require('../system_services/replication_store').instance();
const cloud_utils = require('../../util/cloud_utils');
const pool_server = require('../system_services/pool_server');
const dbg = require('../../util/debug_module')(__filename);
const config = require('../../../config');
const moment = require('moment');
const { LogsQueryClient, LogsQueryResultStatus } = require("@azure/monitor-query-logs");
const { ClientSecretCredential } = require("@azure/identity");
const noobaa_s3_client = require('../../sdk/noobaa_s3_client/noobaa_s3_client');
const { Readable } = require('node:stream');
const { createInterface } = require('readline');

/**
 * @typedef {import('../../sdk/noobaa_s3_client/noobaa_s3_client_sdkv2').S3ClientSDKV2} S3ClientSDKV2
 * @typedef {import('../../sdk/noobaa_s3_client/noobaa_s3_client_sdkv3').S3ClientAutoRegion} S3ClientAutoRegion
 * @typedef {S3ClientSDKV2 | S3ClientAutoRegion} NoobaaS3Client
 */

/**
 * get_log_candidates will return an object which contains the log candidates
 * @param {*} source_bucket_id ID of the source bucket
 * @param {string} rule_id ID of the replication rule
 * @param {Record<any, any>} replication_config Replication configuration
 * @param {boolean} sync_deletions - Whether deletions should be synced or not
 * @returns {Promise<{
 *  items: nb.ReplicationLogCandidates,
 *  done: () => Promise<void>
 * }>} Candidates
 */
async function get_log_candidates(source_bucket_id, rule_id, replication_config, sync_deletions) {
    const source_bucket = system_store.data.get_by_id(source_bucket_id);

    // Route to NooBaa log parser when noobaa_log_replication_info is present in the replication config.
    if (replication_config.log_replication_info.noobaa_log_replication_info) {
        dbg.log1('get_log_candidates: routing to NooBaa log parser for source bucket',
            source_bucket.name, 'rule_id', rule_id);
        return get_noobaa_log_candidates(
            source_bucket_id, rule_id, replication_config, config.NOOBAA_LOG_CANDIDATES_LIMIT, sync_deletions);
    }

    // Namespace bucket backed by AWS or Azure — use the cloud provider's native logs.
    // source_bucket.namespace is guaranteed to exist here; if not, the config is malformed.
    if (!source_bucket.namespace) {
        throw new Error(`REPLICATION_LOG_PARSER: source bucket ${source_bucket.name} has no namespace but log type is not NOOBAA`);
    }

    const { endpoint_type } = source_bucket.namespace.write_resource.resource.connection;
    if (endpoint_type === "AWS") {
        return get_aws_log_candidates(source_bucket_id, rule_id, replication_config, config.AWS_LOG_CANDIDATES_LIMIT, sync_deletions);
    } else if (endpoint_type === "AZURE") {
        return get_azure_log_candidates(source_bucket_id, rule_id, replication_config, config.AWS_LOG_CANDIDATES_LIMIT, sync_deletions);
    } else {
        throw new Error(`REPLICATION_LOG_PARSER: Unsupported endpoint type ${endpoint_type}`);
    }
}

/**
 * Retrieves replication candidates from NooBaa bucket logs for a replication rule.
 * The returned result includes a completion callback that persists progress for subsequent retrievals.
 *
 * @param {*} source_bucket_id - ID of the replication source bucket.
 * @param {string} rule_id - ID of the replication rule.
 * @param {Record<any, any>} replication_config - Replication configuration.
 * @param {number} candidates_limit - Maximum number of log objects to retrieve.
 * @param {boolean} sync_deletions - Whether deletion operations should be included.
 * @returns {Promise<{
 *  items: nb.ReplicationLogCandidates,
 *  done: () => Promise<void>
 * }>} Replication candidates and a callback for persisting retrieval progress.
 * @throws {Error} If the NooBaa endpoint connection is unavailable.
 */
async function get_noobaa_log_candidates(source_bucket_id, rule_id, replication_config, candidates_limit, sync_deletions) {
    const source_bucket = system_store.data.get_by_id(source_bucket_id);
    const source_bucket_name = source_bucket.name.unwrap();
    const log_repl_info = replication_config.log_replication_info.noobaa_log_replication_info;
    const obj_prefix_filter = _get_obj_prefix_filter_for_rule(rule_id, replication_config);
    const { logs_bucket, prefix } = log_repl_info.logs_location;
    let log_object_continuation_token = _get_log_object_continuation_token_for_rule(rule_id, replication_config);

    dbg.log1('get_noobaa_log_candidates: source_bucket', source_bucket_name, 'rule_id', rule_id,
        'logs_bucket', logs_bucket, 'prefix', prefix, 'continuation_token', log_object_continuation_token,
        'obj_prefix_filter', obj_prefix_filter, 'sync_deletions', sync_deletions, 'candidates_limit', candidates_limit);

    // use noobaa internal connection to do listObjectsV2 and getObject
    const noobaa_con = cloud_utils.set_noobaa_s3_connection(system_store.data.systems[0]);
    if (!noobaa_con) throw new Error('noobaa endpoint connection is not started yet...');

    let fetched_logs = 0;
    const logs = [];
    const next_log_entries = await _get_noobaa_log_entries(noobaa_con, logs_bucket, prefix,
        log_object_continuation_token, candidates_limit);
    if (!next_log_entries.Contents || !next_log_entries.Contents.length) {
        dbg.log1('get_noobaa_log_candidates: no log objects for source_bucket', source_bucket_name,
            'logs_bucket', logs_bucket, 'prefix', prefix);
        return { items: create_candidates(logs), done: async () => { /** noop */ } };
    }

    dbg.log1('get_noobaa_log_candidates: listed log objects for source_bucket', source_bucket_name,
        'count', next_log_entries.Contents.length);

    while (fetched_logs < next_log_entries.Contents.length) {
        // break loop on error, truncated reply
        const log_object_key = next_log_entries.Contents[fetched_logs].Key;
        dbg.log1('get_noobaa_log_candidates: parsing log object for source_bucket', source_bucket_name,
            'key', log_object_key);
        const log_stream = await _get_noobaa_log_stream(noobaa_con, logs_bucket, log_object_key);
        const parsed_logs = await _parse_noobaa_log_stream(
            log_stream, source_bucket_name, obj_prefix_filter, sync_deletions, log_object_key);
        logs.push(...parsed_logs);
        fetched_logs += 1;
    }

    // save the continuation token for the next iteration
    log_object_continuation_token = next_log_entries.NextContinuationToken;

    dbg.log1('get_noobaa_log_candidates: parsed logs for source_bucket', source_bucket_name,
        'entries', logs.length, 'next_continuation_token', log_object_continuation_token);

    return {
        items: create_candidates(logs),
        done: async () => {
            if (log_object_continuation_token) {
                await replication_store.update_log_replication_marker_by_id(
                    replication_config._id, rule_id, { continuation_token: log_object_continuation_token }
                );
            }
        },
    };
}

async function get_aws_log_candidates(source_bucket_id, rule_id, replication_config, candidates_limit, sync_deletions) {
    const aws_log_replication_info = replication_config.log_replication_info.aws_log_replication_info;
    const obj_prefix_filter = _get_obj_prefix_filter_for_rule(rule_id, replication_config);
    const { logs_bucket, prefix } = aws_log_replication_info.logs_location;
    const s3 = _get_source_bucket_aws_connection(source_bucket_id, aws_log_replication_info);
    let log_object_continuation_token = _get_log_object_continuation_token_for_rule(rule_id, replication_config);

    const logs = [];
    let logs_retrieved_count = config.AWS_LOG_CANDIDATES_LIMIT;

    do {
        const next_log_entry = await aws_get_next_log_entry(s3, logs_bucket, prefix, log_object_continuation_token);

        // save the continuation token for the next iteration
        log_object_continuation_token = next_log_entry.NextContinuationToken;

        // Check if there is any log entry - if there are no more log entries
        // then no need to process anything
        if (!next_log_entry.Contents || next_log_entry.Contents.length === 0) {
            dbg.log0('log_parser: no more log entries');
            break;
        }

        const next_log_data = await _aws_get_next_log(s3, logs_bucket, next_log_entry.Contents[0].Key);
        const log_string = await next_log_data.Body.transformToString();
        await aws_parse_log_object(logs, log_string, sync_deletions, obj_prefix_filter);

        dbg.log1("get_aws_log_candidates: parsed logs ", logs);

        logs_retrieved_count -= 1;
    }
    while ((logs.length < candidates_limit) && logs_retrieved_count !== 0 && log_object_continuation_token);

    return {
        items: create_candidates(logs),
        done: async () => {
            if (log_object_continuation_token) {
                await replication_store.update_log_replication_marker_by_id(
                    replication_config._id, rule_id, { continuation_token: log_object_continuation_token }
                );
            }
        },
    };
}

async function get_azure_log_candidates(source_bucket_id, rule_id, replication_config, candidates_limit, sync_deletions) {
    const source_bucket = system_store.data.get_by_id(source_bucket_id);
    const namespace_resource = source_bucket.namespace.write_resource.resource;
    const src_storage_account = namespace_resource.connection.access_key;
    const src_container_name = namespace_resource.connection.target_bucket;
    const obj_prefix_filter = _get_obj_prefix_filter_for_rule(rule_id, replication_config) || '';
    const { logs_query_client, monitor_workspace_id } = _get_source_bucket_azure_connection(source_bucket_id);
    let candidates;

    // Our "continuation token" is the timestamp of the the last log retrieval
    let continuation_token = _get_log_object_continuation_token_for_rule(rule_id, replication_config);
    let continuation_time;
    let start_duration;
    const one_hour = 1000 * 60 * 60;
    if (continuation_token) {
        /*
        We do not save or use the "TimeGenerated" field, since we observed that Azure sometimes
        adds log entries with a timestamp that is older than the last entry we processed,
        which would lead to missed replications if we depended on it for tokenization.
        We save the "_TimeReceived" field as the continuation token.
        The field represents the time in which the log was received by the Azure Monitor ingestion point.
        We cannot use this timestamp for defining the duration upon which the query is executed,
        since the duration filter applies to the time in which the action was performed, and not the time
        in which the log was received. Using it will cause the query to skip all the actions that
        *performed* (not logged) between the previous timestamp and the new one.
        In order to prevent that, we use a query duration of
        {startTime: <one hour before _TimeReceived of the last processed log>, endTime: <now>}
        While also filtering the results by the "_TimeReceived" field to make sure we don't receive any duplicates -
        (_TimeReceived > (_TimeReceived of the last processed log))
        */
        continuation_time = `unixtime_milliseconds_todatetime(${continuation_token})`;
        start_duration = new Date(parseInt(continuation_token, 10) - one_hour);
    } else {
        // If no token could be found, we look for logs from the last hour
        continuation_time = 'ago(1h)';
        const one_hour_ago = Date.now() - one_hour;
        start_duration = new Date(one_hour_ago);
    }

    const kusto_query =
        `set truncationmaxsize=${config.AZURE_QUERY_TRUNCATION_MAX_SIZE_IN_BITS};
    StorageBlobLogs
    | where _TimeReceived > ${continuation_time}
    | project Time=_TimeReceived, Action=substring(Category, 7), Key=ObjectKey
    | sort by Time asc
    | where Action == "Write" or Action == "Delete"
    | where Key startswith "/${src_storage_account.unwrap()}/${src_container_name}/${obj_prefix_filter}"
    | where Key !contains "test-delete-non-existing-"
    | parse Key with * "/" StorageAccount "/" Container "/" Key
    | project Time, Action, Key`;

    const query_result = await logs_query_client.queryWorkspace(
        monitor_workspace_id.unwrap(),
        kusto_query,
        { startTime: start_duration, endTime: new Date(Date.now()) },
        { serverTimeoutInSeconds: 300 }
    );

    if (query_result.status === LogsQueryResultStatus.Success) {
        const tables_from_result = query_result.tables;
        if (tables_from_result && tables_from_result.length > 0 && tables_from_result[0].rows.length > 0) {
            const result_rows = query_result.tables[0].rows;
            // @ts-ignore - Needed since the format of `rows` is changed in the Kusto query - project Time, Action, Key
            // So there's a mismatch between what the code expects and what it actually receives
            // The continuation token is the timestamp of the latest entry that was processed
            // We add 1 millisecond to the timestamp to make sure we don't process the same entry again
            continuation_token = (result_rows[result_rows.length - 1][0].getTime() + 1).toString();
            dbg.log1("get_azure_log_candidates: Found new Azure logs:");
            dbg.log1(tables_from_result[0]);
            dbg.log1("get_azure_log_candidates: Parsing Azure logs");
            const logs = [];
            azure_parse_log_object(logs, query_result, sync_deletions);
            dbg.log1("get_azure_log_candidates: logs", logs);
            candidates = create_candidates(logs);
            dbg.log1("get_azure_log_candidates: candsidates", candidates);
        } else {
            dbg.log1("get_azure_log_candidates: No new Azure logs found to process");
            if (!tables_from_result || tables_from_result.length === 0) {
                dbg.log1(`get_azure_log_candidates: No results for Azure replication query '${kusto_query}'`);
                return { items: {}, done: async () => { /* no-op */ } };
            }
            // Rows are empty but a table was returned — advance the token to now so
            // next cycle does not re-query the same time window.
            continuation_token = Date.now().toString();
            candidates = create_candidates([]);
        }
    } else {
        dbg.error(`get_azure_log_candidates: Error processing the Azure replication query '${kusto_query}' - ${query_result.partialError}`);
        if (query_result.partialTables.length > 0) {
            console.warn(`get_azure_log_candidates: The Azure replication query has also returned partial data in the following table(s) - ${query_result.partialTables}`);
        }
    }

    return {
        items: candidates,
        done: async () => {
            await replication_store.update_log_replication_marker_by_id(replication_config._id, rule_id, { continuation_token });
        },
    };
}

/**
 * create_candidates will iterate over all the logs and will return an array of candidates
 * such that there will be ONLY one action per key (object). It will do so by sorting the sorting
 * by time and in case of conflicts, it will replace the action with 'conflict'. 
 * 
 * The function that consumes the candidates should handle the conflict action.
 * @param {nb.ReplicationLogs} logs 
 * @returns {nb.ReplicationLogCandidates}
 */
function create_candidates(logs) {
    /**
     * @type {Record<string, Map<string, nb.ReplicationLog>>}
     */
    const logs_per_key = {};

    /**
     * @type {nb.ReplicationLogCandidates}
     */
    const candidates = {};

    for (const log of logs) {
        const { key, time } = log;
        if (!logs_per_key[key]) {
            logs_per_key[key] = new Map();
        }

        // convert log time to string for map comparison
        const log_time = time.toString();
        const logs_for_key_time_map = logs_per_key[key];
        // If there is already a candidate for the same key and having different action then current log, then we have a conflict
        if (logs_for_key_time_map.has(log_time) && (logs_for_key_time_map.get(log_time).action !== log.action)) {
            // TODO: Object versioning will raise false alarms here
            const conflict_log = logs_for_key_time_map.get(log_time);
            conflict_log.action = 'conflict';
        } else {
            logs_for_key_time_map.set(log_time, log);

            // Update the latest log per key
            if (!candidates[key] || time > candidates[key].time) {
                candidates[key] = log;
            }
        }
    }

    dbg.log1("create_candidates: candidates ", candidates);

    return candidates;
}

/**
 *  _aws_get_next_log will get the log object
 * @param {S3} s3
 * @param {string} logs_bucket
 * @param {string} logs_prefix
 * @param {*} continuation_token
 */
async function aws_get_next_log_entry(s3, logs_bucket, logs_prefix, continuation_token) {
    let start_after = logs_prefix;
    if (start_after && !start_after.endsWith('/')) {
        start_after += '/';
    }

    const params = {
        Bucket: logs_bucket,
        Prefix: logs_prefix,
        ContinuationToken: continuation_token,
        MaxKeys: 1,
        StartAfter: start_after,
    };

    try {
        dbg.log2('log_parser aws_get_next_log_entry: params:', params);
        const res = await s3.listObjectsV2(params);
        dbg.log1('log_parser aws_get_next_log_entry: finished successfully ', res);
        return res;

    } catch (err) {
        dbg.error('log_parser aws_get_next_log_entry: error:', err);
        throw err;
    }
}

/**
Lists NooBaa log objects available for replication processing.
The listing resumes from the provided continuation token and is limited to the requested number of objects.
@param {NoobaaS3Client} s3_conn - S3 client connection used to access the logs.
@param {string} logs_bucket - Name of the bucket containing the logs.
@param {string} logs_prefix - Prefix identifying the relevant log objects.
@param {*} continuation_token - Token for resuming a previous listing.
@param {number} limit - Maximum number of log objects to return.
@returns {Promise<object>} The result of the S3 object listing.
*/
async function _get_noobaa_log_entries(s3_conn, logs_bucket, logs_prefix, continuation_token, limit) {
    let start_after = logs_prefix;
    if (logs_prefix && !logs_prefix.endsWith('/')) {
        start_after += '/';
    }

    try {
        const params = {
            Bucket: logs_bucket,
            Prefix: logs_prefix,
            ContinuationToken: continuation_token,
            MaxKeys: limit,
            StartAfter: start_after,
        };
        dbg.log2('_get_noobaa_log_entries: params', params);
        const res = await s3_conn.listObjectsV2(params);
        dbg.log1('_get_noobaa_log_entries: finished successfully', res);
        return res;
    } catch (e) {
        dbg.error('_get_noobaa_log_entries: failed to list noobaa log objects', e);
        throw e;
    }
}


/**
 *  _aws_get_next_log will get the log object
 * @param {S3} s3
 * @param {string} bucket
 * @param {string} key
 */
async function _aws_get_next_log(s3, bucket, key) {
    try {
        dbg.log1('log_parser _aws_get_next_log: params:', bucket, key);
        const res = await s3.getObject({
            Bucket: bucket,
            Key: key,
            ResponseContentType: 'json'
        });

        dbg.log1('log_parser _aws_get_next_log: finished successfully ', res);
        return res;

    } catch (err) {
        dbg.error('log_parser _aws_get_next_log: error:', err);
        throw err;
    }
}

/**
 * Fetches an S3 log object and returns its readable stream.
 *
 * @param {NoobaaS3Client} s3_conn - The S3 client connection instance.
 * @param {string} bucket - Target bucket name containing the log.
 * @param {string} key - S3 object key for the log file.
 * @returns {Promise<import('stream').Readable>} Readable stream of the log object payload.
 */
async function _get_noobaa_log_stream(s3_conn, bucket, key) {
    try {
        dbg.log1('_get_noobaa_log_stream: params', bucket, key);
        const res = await s3_conn.getObject({
            Bucket: bucket,
            Key: key,
            ResponseContentType: 'json'
        });

        const stream = Buffer.isBuffer(res.Body) ? Readable.from(res.Body) : res.Body;

        dbg.log1('_get_noobaa_log_stream: finished successfully', bucket, key);
        return stream;

    } catch (err) {
        dbg.error('_get_noobaa_log_stream: error getting log object stream', err);
        throw err;
    }
}

/**
 * aws_parse_log_object will parse the log object and will return an array of candidates
 * @param {nb.ReplicationLogs} logs - Log array
 * @param {String} log_string  - AWS log object
 * @param {boolean} sync_deletions  - Whether deletions should be synced or not
 * @param {string} obj_prefix_filter - Object prefix filter
 */
async function aws_parse_log_object(logs, log_string, sync_deletions, obj_prefix_filter) {
    const log_array = log_string.split("\n");

    for (const line of log_array) {
        if (line !== '') {
            const log = _parse_aws_log_entry(line);
            if (log.operation) {
                if (obj_prefix_filter === undefined || log.key?.startsWith(obj_prefix_filter)) {
                    if (log.operation.includes('PUT.OBJECT') || log.operation.includes('POST.OBJECT')) {
                        logs.push({
                            key: log.key,
                            action: 'copy',
                            time: log.time,
                        });
                        dbg.log2('aws_parse_log_object:: key', log.key, 'contain copy (PUT or POST) entry');
                    }
                    if (log.operation.includes('DELETE.OBJECT') && sync_deletions && log.http_status === 204) {
                        logs.push({
                            key: log.key,
                            action: 'delete',
                            time: log.time,
                        });
                        dbg.log2('aws_parse_log_object:: key', log.key, 'contain delete (DELETE) entry');
                    }
                }
            }
        }
    }
}

/**
 * azure_parse_log_object will parse the log object and will return an array of candidates
 * @param {nb.ReplicationLogs} logs - Log array
 * @param {*} query_result  - A Kusto query result
 */
function azure_parse_log_object(logs, query_result, sync_deletions) {
    // The query's result format is a matrix.
    // The index values of each row are as following:
    // 0: Time of operation
    // 1: Operation (can only ever be Write or Delete)
    // 2: Object key
    for (const row_array of query_result.tables[0].rows) {
        const [time, operation, key] = row_array;
        if (operation === "Write") {
            logs.push({
                key: key,
                action: 'copy',
                time: time,
            });
            // Anything that isn't Write, has to be Delete
            // Any other action is filtered in the query level
            // Regardless, keeping the if for readability
        } else if (operation === "Delete" && sync_deletions) {
            logs.push({
                key: key,
                action: 'delete',
                time: time,
            });
        }
    }
}

function _get_source_bucket_azure_connection(source_bucket_id) {
    const source_bucket = system_store.data.get_by_id(source_bucket_id);
    const extended_ns_info = pool_server.get_namespace_resource_extended_info(source_bucket.namespace.write_resource.resource);
    const azure_log_access_keys = extended_ns_info.azure_log_access_keys;
    const { azure_tenant_id, azure_client_id, azure_client_secret, azure_logs_analytics_workspace_id } = azure_log_access_keys;
    const azure_token_credential = new ClientSecretCredential(
        azure_tenant_id.unwrap(),
        azure_client_id.unwrap(),
        azure_client_secret.unwrap()
    );
    return { logs_query_client: new LogsQueryClient(azure_token_credential), monitor_workspace_id: azure_logs_analytics_workspace_id };
}

function _get_source_bucket_aws_connection(source_bucket_id, aws_log_replication_info) {
    const source_bucket = system_store.data.get_by_id(source_bucket_id);

    const s3_resource_connection_info =
        pool_server.get_namespace_resource_extended_info(source_bucket.namespace.write_resource.resource);
    const s3 = noobaa_s3_client.get_s3_client_v3_params({
        endpoint: s3_resource_connection_info.endpoint,
        credentials: {
            accessKeyId: s3_resource_connection_info.access_key.unwrap(),
            secretAccessKey: s3_resource_connection_info.secret_key.unwrap(),
        },
        forcePathStyle: true,
        region: config.DEFAULT_REGION,
        signatureVersion: cloud_utils.get_s3_endpoint_signature_ver(s3_resource_connection_info.endpoint,
            s3_resource_connection_info.auth_method),
        requestHandler: noobaa_s3_client.get_requestHandler_with_suitable_agent(s3_resource_connection_info.endpoint),
    });

    return s3;
}

/**
 * 
 * @param {string} log_entry 
 * @returns {{
 *  bucket_owner: string | null,
 *  bucket: string | null,
 *  time: Date | null,
 *  remote_ip: string | null,
 *  requester: string | null,
 *  request_id: string | null,
 *  operation: string | null,
 *  key: string | null,
 *  request_uri: string | null,
 *  http_status: number | null,
 *  error_code: string | null,
 *  bytes_sent: number | null,
 *  object_size: number | null,
 *  total_time: number | null,
 *  turn_around_time: number | null,
 *  referrer: string | null,
 *  user_agent: string | null,
 *  version_id: string | null,
 *  host_id: string | null,
 *  signature_version: string | null,
 *  cipher_suite: string | null,
 *  authentication_type: string | null,
 *  host_header: string | null,
 *  tls_version: string | null,
 *  access_point_arn: string | null,
 *  acl_required: Boolean | null,
 * } | Record<string, any>}
 */
function _parse_aws_log_entry(log_entry) {
    dbg.log1('entry:', log_entry);

    if (typeof log_entry === "undefined") return;

    try {
        const log_object_structure = {
            'bucket_owner': null,
            'bucket': null,
            'time': _parse_aws_log_date,
            'remote_ip': null,
            'requester': null,
            'request_id': null,
            'operation': null,
            'key': null,
            'request_uri': null,
            'http_status': parseInt,
            'error_code': null,
            'bytes_sent': parseInt,
            'object_size': parseInt,
            'total_time': parseInt,
            'turn_around_time': parseInt,
            'referrer': null,
            'user_agent': null,
            'version_id': null,
            'host_id': null,
            'signature_version': null,
            'cipher_suite': null,
            'authentication_type': null,
            'host_header': null,
            'tls_version': null,
            'access_point_arn': null,
            'acl_required': Boolean
        };

        const parse_states = {
            START: 0,
            IN_VALUE: 1,
            IN_VALUE_BRACKETS: 2,
            IN_VALUE_QUOTED: 3,
        };

        let state = parse_states.START;
        let value = "";
        const values = [];
        for (const c of log_entry) {
            if (state === parse_states.START) {
                if (c === " ") {
                    value = "";
                } else if (c === "[") {
                    state = parse_states.IN_VALUE_BRACKETS;
                } else if (c === '"') {
                    state = parse_states.IN_VALUE_QUOTED;
                } else {
                    value += c;
                    state = parse_states.IN_VALUE;
                }
            } else if (state === parse_states.IN_VALUE) {
                if (c === " ") {
                    values.push(value);
                    value = "";
                    state = parse_states.START;
                } else {
                    value += c;
                }
            } else if (state === parse_states.IN_VALUE_BRACKETS) {
                if (c === "]") {
                    values.push(`[${value}]`);
                    value = "";
                    state = parse_states.START;
                } else {
                    value += c;
                }
            } else if (state === parse_states.IN_VALUE_QUOTED) {
                if (c === '"') {
                    values.push(value);
                    value = "";
                    state = parse_states.START;
                } else {
                    value += c;
                }
            }
        }

        const result = {};
        Object.keys(log_object_structure).forEach(field => {
            const val = values.shift();
            if (val === undefined) {
                result[field] = null;
            } else {
                result[field] = parse_potentially_empty_log_value(val, log_object_structure[field]);
            }
        });

        return result;
    } catch (err) {
        dbg.error('_parse_aws_log_entry: failed to parse log entry - unexpected structure', err);
        return {};
    }
}

function _parse_aws_log_date(log_date) {
    return moment(log_date, 'DD/MMM/YYYY:HH:mm:ss Z').toDate();
}

function parse_potentially_empty_log_value(log_value, custom_parser) {
    if (log_value === '-') {
        return null;
    }

    if (typeof custom_parser === 'function') {
        return custom_parser(log_value);
    }

    return log_value;
}

function _get_log_object_continuation_token_for_rule(rule_id, replication_config) {
    dbg.log1('_get_log_object_continuation_token_for_rule:: rule_id', rule_id, 'replication_config', replication_config);
    const replication_rule = replication_config.rules.find(rule => rule.rule_id === rule_id);
    return replication_rule?.rule_log_status?.log_marker?.continuation_token;
}

function _get_obj_prefix_filter_for_rule(rule_id, replication_config) {
    dbg.log1('_get_obj_prefix_filter_for_rule: ', rule_id, 'replication_config: ', replication_config);
    const replication_rule = replication_config.rules.find(rule => rule.rule_id === rule_id);
    return replication_rule?.filter?.prefix;
}

/**
 *
 * @param {Readable} log_stream - A readable stream
 * @param {string} replication_source_bucket - Replication source bucket name
 * @param {string} obj_prefix_filter - Object prefix filter
 * @param {boolean} sync_deletions  - Whether deletions should be synced or not
 * @param {string} [log_object_key] - S3 key of the log object being parsed
 */
async function _parse_noobaa_log_stream(log_stream, replication_source_bucket, obj_prefix_filter, sync_deletions, log_object_key) {
    const logs = [];
    let is_valid_log = false;

    dbg.log1('_parse_noobaa_log_stream: source_bucket', replication_source_bucket,
        'log_object_key', log_object_key, 'obj_prefix_filter', obj_prefix_filter, 'sync_deletions', sync_deletions);

    const line_stream = createInterface({
        input: log_stream,
        crlfDelay: Infinity,
    });

    try {
        for await (const line of line_stream) {
            if (line.trim() === '') continue;

            let record;
            try {
                record = JSON.parse(line);
            } catch (e) {
                dbg.warn("_parse_noobaa_log_stream: error parsing json line..skipping", e);
                continue;
            }

            if (!record || typeof record !== 'object') {
                continue;
            }

            // skip intention logs (pre-operation entries with no response)
            if (record.http_status === 102) {
                continue;
            }
            // if not a valid noobaa bucket log record, skip the entire object
            if (!is_valid_log) {
                if (!record.noobaa_bucket_logging) {
                    dbg.log1('_parse_noobaa_log_stream: skipping non-noobaa log object for source_bucket',
                        replication_source_bucket, 'log_object_key', log_object_key);
                    break;
                }
                is_valid_log = true;
            }
            const parsed_log = _parse_noobaa_log(record, obj_prefix_filter, sync_deletions);
            if (parsed_log) {
                logs.push(parsed_log);
                dbg.log2('_parse_noobaa_log_stream: key', parsed_log.key, 'action', parsed_log.action,
                    'log_source_bucket', record.source_bucket);
            }
        }

        dbg.log1('_parse_noobaa_log_stream: finished for source_bucket', replication_source_bucket,
            'log_object_key', log_object_key, 'parsed_entries', logs.length);
        return logs;
    } catch (e) {
        dbg.error("_parse_noobaa_log_stream: error parsing log stream", e);
        throw e;
    } finally {
        log_stream.destroy();
    }
}

/**
 * Parses and filters a single NooBaa bucket log entry for replication.
 *
 * @param {nb.NoobaaBucketLog} log - The log entry object to evaluate.
 * @param {string} [obj_prefix_filter] - Optional key prefix to filter objects.
 * @param {boolean} [sync_deletions] - Whether DELETE operations should be synced.
 * @returns {nb.ReplicationLog|undefined} The formatted log action object, or undefined if filtered out.
 */
function _parse_noobaa_log(log, obj_prefix_filter, sync_deletions) {
    /**
     * @type {nb.ReplicationLog}
     */
    const processed_log = {};
    if (!log.noobaa_bucket_logging) {
        return;
    }

    // mandatory fields required for replication
    if (!log.timestamp || !log.object_key || !log.http_status || !log.source_bucket) {
        return;
    }

    if (log.op === 'DELETE' && !sync_deletions) {
        return;
    }

    // process records with op DELETE with status === 204, PUT/POST with status >= 200 && status < 300
    if (log.op === 'DELETE' && log.http_status !== 204 || ((log.op === 'PUT' || log.op === 'POST') &&
        (log.http_status < 200 || log.http_status >= 300))) {
        return;
    }

    // extract object key
    const key = extract_object_key(log.object_key, log.source_bucket);
    if (obj_prefix_filter !== undefined && !key.startsWith(obj_prefix_filter)) {
        return;
    }

    processed_log.key = key;
    processed_log.time = new Date(log.timestamp);

    let action;
    switch (log.op) {
        case 'DELETE':
            action = 'delete';
            break;
        case 'PUT':
        case 'POST':
            action = 'copy';
            break;
        default:
            return;
    }
    processed_log.action = action;
    return processed_log;
}

/**
 * Extracts and normalizes an S3 object key from a logged key or path string.
 *
 * Bucket logging may store either:
 * - a raw object key from `req.params.key` (e.g. DeleteObjects `Deleted.Key`), where
 *   characters like `?` are part of the key (e.g. `report?draft`), or
 * - a URI path / request URL (`/{bucket}/key?versionId=...`), where `?` starts a query string.
 *
 * Query stripping applies only to URI paths that begin with `/{source_bucket}/`.
 *
 * @param {string} object_key - The raw object key or URI path from logs.
 * @param {string} source_bucket - The source bucket name to strip from the prefix.
 * @returns {string} The normalized and URL-decoded S3 object key, or empty string if invalid.
 */
function extract_object_key(object_key, source_bucket) {
    if (!object_key || typeof object_key !== 'string') {
        return '';
    }

    const bucketPrefix = `/${source_bucket}/`;
    // URI form from request paths / originalUrl — not a bare raw key.
    const is_uri_path = object_key.startsWith(bucketPrefix);

    let path = object_key;
    if (is_uri_path) {
        const queryIdx = path.indexOf('?');
        if (queryIdx >= 0) {
            path = path.slice(0, queryIdx);
        }
    }

    let key;
    if (path.startsWith(bucketPrefix)) {
        key = path.slice(bucketPrefix.length);
    } else {
        // Raw key, or path without a matching bucket prefix: keep `?` in the key.
        key = path.startsWith('/') ? path.slice(1) : path;
    }

    try {
        return decodeURIComponent(key);
    } catch {
        return key;
    }
}

// EXPORTS
exports.get_log_candidates = get_log_candidates;
exports.aws_parse_log_object = aws_parse_log_object;
exports.azure_parse_log_object = azure_parse_log_object;
exports.create_candidates = create_candidates;

// Exported for unit testing
exports._noobaa_parse_log_stream = _parse_noobaa_log_stream;
exports._extract_object_key = extract_object_key;
