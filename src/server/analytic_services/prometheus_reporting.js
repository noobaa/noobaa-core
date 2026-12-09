/* Copyright (C) 2016 NooBaa */
'use strict';

const P = require('../../util/promise');
const dbg = require('../../util/debug_module')(__filename);
const config = require('../../../config');

// Import the reports.
const { NodeJsReport } = require('./prometheus_reports/nodejs_report');
const { NooBaaCoreReport } = require('./prometheus_reports/noobaa_core_report');
const { NooBaaEndpointReport } = require('./prometheus_reports/noobaa_endpoint_report');
const stats_aggregator = require('../system_services/stats_aggregator');
const AggregatorRegistry = require('prom-client').AggregatorRegistry;
const aggregatorRegistry = new AggregatorRegistry();
const http_utils = require('../../util/http_utils');
const nb_native = require('../../util/nb_native');
const { get_process_fs_context } = require('../../util/native_fs_utils');

// Currenty supported reprots
const reports = Object.seal({
    nodejs: new NodeJsReport(),
    core: null, // optional
    endpoint: null // optional
});

const ROLE_METRICS = 'metrics';
const ROLE_ADMIN = 'admin';
const BUCKET_METRIC_URL = '/metrics/bucket/';

let io_stats_complete = {};
let ops_stats_complete = {};
let iam_ops_stats_complete = {};
let fs_worker_stats_complete = {};
let nc_buckets_stats = {};

function get_nodejs_report() {
    return reports.nodejs;
}

function get_core_report(peek = false) {
    if (!reports.core && !peek) reports.core = new NooBaaCoreReport();
    return reports.core;
}

function get_endpoint_report(peek = false) {
    if (!reports.endpoint && !peek) reports.endpoint = new NooBaaEndpointReport();
    return reports.endpoint;
}

async function export_all_metrics() {
    const all_metrics = await Promise.all(
        Object.values(reports)
            .filter(Boolean)
            .map(report => report.export_metrics())
    );
    return all_metrics.join('\n\n');
}

/** @type {Record<string, Record<string, number>>} */
const nsfs_metrics_statfs_path_cache = {};

/**
 *
 * @param {Record<string, number>} statfs
 * @returns
 */
function get_disk_usage_perc(statfs) {
    if (!statfs || !statfs.blocks || typeof statfs.bfree !== 'number') return undefined;
    const ratio = (statfs.blocks - statfs.bfree) / statfs.blocks;
    return Number((ratio * 100).toFixed(3));
}

/**
 * @param {Record<string, Record<string, number>>} statfs_map
 */
function get_disk_usage_report(statfs_map) {
    return Object.keys(statfs_map).reduce((acc, curr) => ({ ...acc, [curr]: get_disk_usage_perc(statfs_map[curr]) }), {});
}

function setup_statfs_monitor() {
    // avoid piling up statfs calls on the threadpool when a path is hanging.
    // tracked per path so a hanging path does not block updates of the healthy ones.
    const pending_paths = new Set();
    setInterval(async () => {
        const fs_context = get_process_fs_context();
        await Promise.all(config.NSFS_GLACIER_METRICS_STATFS_PATHS?.map(async path => {
            if (pending_paths.has(path)) return;
            pending_paths.add(path);
            try {
                nsfs_metrics_statfs_path_cache[path] = await nb_native().fs.statfs(fs_context, path);
                dbg.log4('updated \'nsfs_metrics_statfs_path_cache\' with', nsfs_metrics_statfs_path_cache);
            } catch (error) {
                dbg.warn('failed to updated \'nsfs_metrics_statfs_path_cache\':', error);
            } finally {
                pending_paths.delete(path);
            }
        }) || []);
    }, config.NSFS_GLACIER_METRICS_STATFS_INTERVAL).unref();
}

/**
 * Start Noobaa metrics server for http and https server
 *
 * @param {number?} port prometheus metris port.
 * @param {number?} ssl_port prometheus metris https port.
 * @param {boolean?} fork_enabled request from frok or not.
 * @param {string?} nsfs_config_root nsfs configuration path
 */
async function start_server(
    port,
    ssl_port = 0,
    fork_enabled = false,
    nsfs_config_root = '',
    retry_count = config.PROMETHEUS_SERVER_RETRY_COUNT,
    retry_https_count = config.PROMETHEUS_SERVER_RETRY_COUNT,
    delay = config.PROMETHEUS_SERVER_RETRY_DELAY
) {
    if (!config.PROMETHEUS_ENABLED) {
        return;
    }

    if (config.NSFS_GLACIER_METRICS_STATFS_PATHS?.length) {
        setup_statfs_monitor();
    }

    const metrics_request_handler_impl = async (req, res) => {
        if (config.NOOBAA_METRICS_AUTH_ENABLED && !http_utils.authorize_bearer(req, res, [ ROLE_METRICS, ROLE_ADMIN ])) {
            // Authorize bearer token metrics endpoint
            // Role 'metrics' is used in operator RPC call,
            // Update operator RPC call first before changing role
            return;
        }
        // Serve all metrics on the root path for system that do have one or more fork running.
        if (fork_enabled) {
            // we would like this part to be first as clusterMetrics might fail.
            if (req.url === '/metrics/nsfs_stats') {
                res.writeHead(200, { 'Content-Type': 'text/plain' });
                const nsfs_report = {
                    nsfs_counters: io_stats_complete,
                    op_stats_counters: ops_stats_complete,
                    iam_op_stats_counters: iam_ops_stats_complete,
                    fs_worker_stats_counters: fs_worker_stats_complete,
                    disk_usage: get_disk_usage_report(nsfs_metrics_statfs_path_cache),
                };
                res.end(JSON.stringify(nsfs_report));
                return;
            }
            let metrics;
            try {
                metrics = await aggregatorRegistry.clusterMetrics();
            } catch (err) {
                dbg.error('start_server: Could not get the metrics, got an error', err);
                res.writeHead(504, { 'Content-Type': 'application/json' });
                const reply = JSON.stringify({
                    error: 'Internal server error - timeout',
                    message: 'Looks like the server is taking a long time to respond (Could not get the metrics)',
                });
                res.end(reply);
                return;
            }
            if (req.url.startsWith(BUCKET_METRIC_URL)) {
                write_nsfs_bucket_metrics(req, res, metrics);
                return;
            }
            if (req.url === '' || req.url === '/') {
                res.writeHead(200, { 'Content-Type': aggregatorRegistry.contentType });
                res.end(metrics);
                return;
            }
            // Serve report's metrics on the report name path
            const report_name = req.url.substr(1);
            const single_metrics = export_single_metrics(metrics, report_name);
            if (single_metrics !== "") {
                res.writeHead(200, { 'Content-Type': 'text/plain' });
                res.end(single_metrics);
                return;
            }
        } else {
            // Serve all metrics on the root path for system that do not have any fork running.
            if (req.url === '' || req.url === '/') {
                res.writeHead(200, { 'Content-Type': 'text/plain' });
                res.end(await export_all_metrics());
                return;
            }
            if (req.url === '/metrics/nsfs_stats') {
                res.writeHead(200, { 'Content-Type': 'text/plain' });
                res.end(await metrics_nsfs_stats_handler());
                return;
            }
            if (req.url.startsWith(BUCKET_METRIC_URL)) {
                write_nsfs_bucket_metrics(req, res, await export_all_metrics());
                return;
            }
            const report_name = req.url.substr(1);
            const report = reports[report_name];
            if (report) {
                res.writeHead(200, { 'Content-Type': 'text/plain' });
                res.end(await report.export_metrics(report_name));
                return;
            }
        }

        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end();
    };

    // Wrap the handler so that any failure is answered and the socket is not left hanging,
    // since the http server ignores the promise returned by the handler.
    const metrics_request_handler = async (req, res) => {
        try {
            await metrics_request_handler_impl(req, res);
        } catch (err) {
            dbg.error('metrics_request_handler: failed to handle request', req.url, err);
            if (res.headersSent) {
                res.destroy();
            } else {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Internal server error' }));
            }
        }
    };

    // Try to open the port for listening, will retry then exist.
    while (retry_count) {
        try {
            // ALLOW_HTTP_METRICS is false on the containerized endpoint pod (LOCAL_MD_SERVER=true).
            // On core pod or on NC, it can be explicitly set to false via config.json to disable HTTP metrics.
            if (port > 0 && !config.ALLOW_HTTP_METRICS) {
                dbg.warn('HTTP is not allowed for metrics server.');
            } else if (port > 0) {
                await http_utils.start_http_server(port, 'METRICS', metrics_request_handler);
            } else if (ssl_port <= 0) {
                dbg.warn('Port is not configured for metrics server');
            }
            // Set retry_count to 0 to exit the loop
            retry_count = 0;

        } catch (err) {
            if (retry_count) {
                dbg.error(`Metrics server failed to listen on ${port} (retries left: ${retry_count}), got`, err);
                await P.delay_unblocking(delay);
            } else {
                dbg.error(`Metrics server failed to listen on ${port} too many times, existing the process`);
                process.exit();
            }
        }
    }

    while (retry_https_count) {
        try {
            if (ssl_port > 0 && config.ALLOW_HTTPS_METRICS) {
                // BG metrics use the BG serving cert. Other callers keep METRICS.
                const cert_service = ssl_port === config.BG_METRICS_SERVER_SSL_PORT ? 'BG_METRICS' : 'METRICS';
                await http_utils.start_https_server(ssl_port, cert_service, metrics_request_handler, nsfs_config_root);
            } else {
                dbg.warn('HTTPS is not allowed or ssl port missing for Noobaa metrics server. ssl_port: ', ssl_port);
            }
            // Set retry_https_count to 0 to exit the loop
            retry_https_count = 0;

        } catch (err) {
            if (retry_https_count) {
                dbg.error(`Metrics server failed to listen on ${ssl_port} (retries left: ${retry_https_count}), got`, err);
                await P.delay_unblocking(delay);
            } else {
                dbg.error(`Metrics server failed to listen on ${ssl_port} too many times, existing the process`);
                process.exit();
            }
        }
    }
}

function write_nsfs_bucket_metrics(req, res, metrics) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const name = req.url.substr(BUCKET_METRIC_URL.length);
    const stats = nc_buckets_stats[name] || stats_aggregator.get_nsfs_bucket_stats(name) || {};
    const hub = export_single_metrics(metrics, `bucket_name="${name}"`);
    if (hub) {
        const lines = hub.split(/\r?\n/);
        for (const line of lines) {
            const key_end = line.indexOf('{bucket_name=');
            const key = line.slice('NooBaa_Endpoint_hub_'.length, key_end);
            const val = line.split(' ')[1];
            stats[key] = val;
        }
    }
    res.write(JSON.stringify(stats));
    res.end();
}

async function metrics_nsfs_stats_handler() {
    const nsfs_io_stats = {};
    const nsfs_counters = stats_aggregator.get_nsfs_io_stats(false);
    // Building the report per io and value
    for (const [key, value] of Object.entries(nsfs_counters)) {
        nsfs_io_stats[`noobaa_nsfs_io_${key}`.toLowerCase()] = value;
    }

    const op_stats_counters = {};
    const op_stats = stats_aggregator.get_op_stats(false);
    // Building the report per op name key and value
    for (const [op_name, obj] of Object.entries(op_stats)) {
        for (const [key, value] of Object.entries(obj)) {
            op_stats_counters[`noobaa_nsfs_op_${op_name}_${key}`.toLowerCase()] = value;
        }
    }

    const iam_op_stats_counters = {};
    const iam_stats = stats_aggregator.get_iam_stats(false);
    // Building the report per op name key and value
    for (const [op_name, obj] of Object.entries(iam_stats)) {
        for (const [key, value] of Object.entries(obj)) {
            iam_op_stats_counters[`noobaa_nsfs_iam_op_${op_name}_${key}`.toLowerCase()] = value;
        }
    }

    const fs_worker_stats_counters = {};
    const fs_worker_stats = stats_aggregator.get_fs_workers_stats(false);
    // Building the report per fs worker name key and value
    for (const [fs_op_name, obj] of Object.entries(fs_worker_stats)) {
        for (const [key, value] of Object.entries(obj)) {
            fs_worker_stats_counters[`noobaa_nsfs_fs_worker_${fs_op_name}_${key}`.toLowerCase()] = value;
        }
    }


    const nsfs_report = {
        nsfs_counters: nsfs_io_stats,
        op_stats_counters: op_stats_counters,
        iam_op_stats_counters: iam_op_stats_counters,
        fs_worker_stats_counters: fs_worker_stats_counters,
        disk_usage: get_disk_usage_report(nsfs_metrics_statfs_path_cache),
    };
    dbg.log1('_create_nsfs_report: nsfs_report', nsfs_report);
    return JSON.stringify(nsfs_report);
}

function export_single_metrics(all_metrics, report_name) {
    let single_metrics = "";
    const metrics_arr = all_metrics.split('\n');
    for (const metrics_line of metrics_arr) {
        if (metrics_line.includes(report_name)) {
            single_metrics = single_metrics + metrics_line + "\n";
        }
    }
    return single_metrics;

}

function set_io_stats(io_stats) {
    const nsfs_io_stats = {};
    for (const [key, value] of Object.entries(io_stats)) {
        nsfs_io_stats[`noobaa_nsfs_io_${key}`.toLowerCase()] = value;
    }
    io_stats_complete = nsfs_io_stats;
}

function set_ops_stats(ops_stats) {
    const op_stats_counters = {};
    // Building the report per op name key and value
    for (const [op_name, obj] of Object.entries(ops_stats)) {
        for (const [key, value] of Object.entries(obj)) {
            op_stats_counters[`noobaa_nsfs_op_${op_name}_${key}`.toLowerCase()] = value;
        }
    }
    ops_stats_complete = op_stats_counters;
}

function set_iam_ops_stats(ops_stats) {
    const iam_op_stats_counters = {};
    // Building the report per op name key and value
    for (const [op_name, obj] of Object.entries(ops_stats)) {
        for (const [key, value] of Object.entries(obj)) {
            iam_op_stats_counters[`noobaa_nsfs_iam_op_${op_name}_${key}`.toLowerCase()] = value;
        }
    }
    iam_ops_stats_complete = iam_op_stats_counters;
}

function set_fs_worker_stats(fs_worker_stats) {
    const fs_worker_stats_counters = {};
    // Building the report per op name key and value
    for (const [fs_op_name, obj] of Object.entries(fs_worker_stats)) {
        for (const [key, value] of Object.entries(obj)) {
            fs_worker_stats_counters[`noobaa_nsfs_fs_worker_${fs_op_name}_${key}`.toLowerCase()] = value;
        }
    }
    fs_worker_stats_complete = fs_worker_stats_counters;
}

function set_nc_buckets_stats(nc_buckets_stats_) {
    nc_buckets_stats = nc_buckets_stats_;
}
// -----------------------------------------
// exports
// -----------------------------------------
exports.get_nodejs_report = get_nodejs_report;
exports.get_core_report = get_core_report;
exports.get_endpoint_report = get_endpoint_report;
exports.export_all_metrics = export_all_metrics;
exports.start_server = start_server;
exports.set_io_stats = set_io_stats;
exports.set_ops_stats = set_ops_stats;
exports.set_iam_ops_stats = set_iam_ops_stats;
exports.set_fs_worker_stats = set_fs_worker_stats;
exports.set_nc_buckets_stats = set_nc_buckets_stats;
