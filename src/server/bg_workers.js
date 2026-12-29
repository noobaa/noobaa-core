/* Copyright (C) 2016 NooBaa */
'use strict';

/* eslint-disable max-statements */

// load .env file before any other modules so that it will contain
// all the arguments even when the modules are loading.
require('../util/dotenv').load();
require('../util/panic');
require('../util/fips');

const dbg = require('../util/debug_module')(__filename);
if (!dbg.get_process_name()) dbg.set_process_name('BGWorkers');
const debug_config = require('../util/debug_config');

const url = require('url');
const http_utils = require('../util/http_utils');
const config = require('../../config.js');
const scrubber = require('./bg_services/scrubber');
const lifecycle = require('./bg_services/lifecycle');
const server_rpc = require('./server_rpc');
const db_client = require('../util/db_client');
const { MessageQueueType } = require('../util/message_queue_client');
const { BucketsReclaimer } = require('./bg_services/buckets_reclaimer');
const { ObjectsReclaimer } = require('./bg_services/objects_reclaimer');
const { LifecycleReclaimer } = require('./bg_services/lifecycle_reclaimer');
const { RestoreWorker } = require('./bg_services/restore_worker');
const { MirrorWriter } = require('./bg_services/mirror_writer');
const { TieringTTFWorker } = require('./bg_services/tier_ttf_worker');
const { TieringSpillbackWorker } = require('./bg_services/tier_spillback_worker');
const AgentBlocksVerifier = require('./bg_services/agent_blocks_verifier').AgentBlocksVerifier;
const AgentBlocksReclaimer = require('./bg_services/agent_blocks_reclaimer').AgentBlocksReclaimer;
const stats_aggregator = require('./system_services/stats_aggregator');
const { NamespaceMonitor } = require('./bg_services/namespace_monitor');
const { ReplicationScanner } = require('./bg_services/replication_scanner');
const replication_server = require('./bg_services/replication_server');
const { LogReplicationScanner } = require('./bg_services/log_replication_scanner');
const { BucketLogUploader } = require('./bg_services/bucket_logs_upload');
const usage_aggregator = require('./bg_services/usage_aggregator');
const md_aggregator = require('./bg_services/md_aggregator');
const background_scheduler = require('../util/background_scheduler').get_instance();
const stats_collector = require('./bg_services/stats_collector');
const dedup_indexer = require('./bg_services/dedup_indexer');
const db_cleaner = require('./bg_services/db_cleaner');
const message_queue_cleaner = require('./bg_services/message_queue_cleaner');
const { KeyRotator } = require('./bg_services/key_rotator');
const prom_reporting = require('./analytic_services/prometheus_reporting');
const { TieringTTLWorker } = require('./bg_services/tier_ttl_worker');
const { Notificator } = require('../util/notifications_util');
const system_store = require('./system_services/system_store').get_instance();
const api = require('../api');
const bg_task_executor = require('./bg_services/bg_task_executor');
const { BG_WORKERS_MODES, get_bg_workers_mode } = require('./bg_services/bg_workers_utils');

function register_rpc() {
    server_rpc.register_bg_services();
    server_rpc.register_common_services();
    const u = url.parse(server_rpc.rpc.router.bg);
    // default cert is MGMT.
    // BG_WORKERS loads the serving cert from /etc/bg-secret.
    return server_rpc.rpc.start_http_server({
        port: u.port,
        protocol: u.protocol,
        logging: true,
        cert_service: 'BG_WORKERS',
    });
}

/**
 * register_rpc, then route this process's own bg calls in-process (fcall). The executor copies replicated
 * objects itself for the local copy path, so client.replication.* resolves here (next to the local S3
 * endpoint) and not via router.bg/BG_ADDR to another bg pod. Called after SystemStore load so the
 * :8445 bind (kube TCP readiness) does not race ahead of init; fcall is set only after register_rpc
 * resolves. Routing is per call.
 * The one exception is update_replication_metrics: it must reach the master bg that owns the aggregated
 * report. We build and return a dedicated external client addressed to the real bg (BG_ADDR) for the
 * executor->owner metrics report, before the override below, so the fcall routing applies only to the shared
 * (internal) client's local copy path and the metrics report reaches the owner instead of looping back here.
 * @returns {Promise<nb.APIClient>} the external client addressed to the master bg (captured before the fcall
 *  override) for the executor->owner metrics report
 */
async function register_rpc_by_executor() {
    await register_rpc();
    const bg_workers_rpc_client = server_rpc.rpc.new_client({ address: server_rpc.rpc.router.bg });
    server_rpc.rpc.router.bg = 'fcall://fcall';
    return bg_workers_rpc_client;
}

const register_bg_worker =
    (worker, run_batch_function, pre_batch_fn) =>
    background_scheduler.register_bg_worker(worker, run_batch_function, pre_batch_fn);

function run_master_workers() {
    register_bg_worker({
        name: 'system_server_stats_aggregator',
        delay: config.central_stats.partial_send_time_cycle,
        run_immediate: true
    }, stats_aggregator.background_worker);

    if (config.NAMESPACE_MONITOR_ENABLED) {
        register_bg_worker(new NamespaceMonitor({
            name: 'namespace_monitor',
            client: server_rpc.client,
            should_monitor: nsr => !nsr.nsfs_config,
        }));
    } else {
        dbg.warn('NAMESPACE_MONITOR NOT ENABLED');
    }
    if (config.REPLICATION_ENABLED) {
        register_bg_worker(new ReplicationScanner({
            name: 'replication scanner',
            client: server_rpc.client,
        }));
    } else {
        dbg.warn('REPLICATION NOT ENABLED');
    }
    if (config.LOG_REPLICATION_ENABLED) {
        register_bg_worker(new LogReplicationScanner({
            name: 'log replication scanner',
            client: server_rpc.client,
        }));
    } else {
        dbg.warn('LOG REPLICATION NOT ENABLED');
    }
    if (config.BUCKET_LOG_UPLOAD_ENABLED) {
        register_bg_worker(new BucketLogUploader({
            name: 'Bucket Log Uploader',
            client: server_rpc.client,
        }));
    } else {
        dbg.warn('BUCKET LOG UPLOADER NOT ENABLED');
    }
    if (process.env.NOOBAA_DISABLE_AGGREGATOR !== "true" && config.MD_AGGREGATOR_ENABLED) {
        register_bg_worker({
            name: 'md_aggregator',
            delay: config.MD_AGGREGATOR_INTERVAL
        }, md_aggregator.background_worker);
    }
    register_bg_worker({
        name: 'usage_aggregator',
        delay: config.USAGE_AGGREGATOR_INTERVAL
    }, usage_aggregator.background_worker);

    if (config.SCRUBBER_ENABLED) {
        register_bg_worker({
            name: 'scrubber',
        }, scrubber.background_worker);
    } else {
        dbg.warn('SCRUBBER NOT ENABLED');
    }

    if (config.MIRROR_WRITER_ENABLED) {
        register_bg_worker(new MirrorWriter({
            name: 'mirror_writer',
            client: server_rpc.client
        }));
    } else {
        dbg.warn('MIRROR_WRITER NOT ENABLED');
    }

    if (config.BUCKET_RECLAIMER_ENABLED) {
        register_bg_worker(new BucketsReclaimer({
            name: 'bucket_reclaimer',
            client: server_rpc.client
        }));
    } else {
        dbg.warn('BUCKET_RECLAIMER NOT ENABLED');
    }

    if (config.OBJECT_RECLAIMER_ENABLED) {
        register_bg_worker(new ObjectsReclaimer({
            name: 'object_reclaimer',
            client: server_rpc.client
        }));
    } else {
        dbg.warn('OBJECT_RECLAIMER NOT ENABLED');
    }

    if (config.LIFECYCLE_RECLAIMER_ENABLED) {
        register_bg_worker(new LifecycleReclaimer({
            name: 'lifecycle_reclaimer',
        }));
    } else {
        dbg.warn('LIFECYCLE_RECLAIMER NOT ENABLED');
    }

    if (config.TIER_TTF_WORKER_ENABLED) {
        register_bg_worker(new TieringTTFWorker({
            name: 'tier_ttf_worker',
            client: server_rpc.client
        }));
    } else {
        dbg.warn('TTF_WORKER NOT ENABLED');
    }

    if (config.TIER_SPILLBACK_WORKER_ENABLED) {
        register_bg_worker(new TieringSpillbackWorker({
            name: 'tier_spillover_worker',
            client: server_rpc.client
        }));
    } else {
        dbg.warn('SPILLBACK_WORKER NOT ENABLED');
    }

    if (config.DEDUP_INDEXER_ENABLED) {
        register_bg_worker({
            name: 'dedup_indexer',
        }, dedup_indexer.background_worker);
    } else {
        dbg.warn('DEDUP INDEXER NOT ENABLED');
    }

    if (config.DB_CLEANER_ENABLED) {
        register_bg_worker({
            name: 'db_cleaner',
        }, db_cleaner.background_worker);
    } else {
        dbg.warn('DB CLEANER NOT ENABLED');
    }

    if (config.AGENT_BLOCKS_VERIFIER_ENABLED) {
        register_bg_worker(new AgentBlocksVerifier('agent_blocks_verifier'));
    } else {
        dbg.warn('AGENT BLOCKS VERIFIER NOT ENABLED');
    }

    if (config.AGENT_BLOCKS_RECLAIMER_ENABLED) {
        register_bg_worker(new AgentBlocksReclaimer('agent_blocks_reclaimer'));
    } else {
        dbg.warn('AGENT BLOCKS RECLAIMER NOT ENABLED');
    }

    if (config.LIFECYCLE_ENABLED) {
        register_bg_worker({
            name: 'lifecycle',
            delay: config.LIFECYCLE_INTERVAL,
            run_immediate: true,
        },
            lifecycle.background_worker,
            lifecycle.cleanup,
        );
    }

    if (config.STATISTICS_COLLECTOR_ENABLED) {
        register_bg_worker({
            name: 'statistics_collector',
            delay: config.STATISTICS_COLLECTOR_INTERVAL
        }, stats_collector.collect_all_stats);
    }

    if (config.KEY_ROTATOR_ENABLED) {
        register_bg_worker(new KeyRotator({ name: 'key rotator' }));
    } else {
        dbg.warn('KEY ROATATION NOT ENABLED');
    }

    if (config.TIERING_TTL_WORKER_ENABLED) {
        register_bg_worker(new TieringTTLWorker({
            name: 'tiering_ttl_worker',
            client: server_rpc.client
        }));
    }

    if (config.NOTIFICATION_LOG_DIR) {
        register_bg_worker(new Notificator({
            name: 'Notificator',
            client: server_rpc.client,
        }));
    } else {
        dbg.warn('NOTIFICATIONS NOT ENABLED');
    }

    if (config.RESTORE_WORKER_ENABLED) {
        register_bg_worker(new RestoreWorker({
            name: 'restore_worker',
        }));
    } else {
        dbg.warn('RESTORE_WORKER NOT ENABLED');
    }
}

/**
 * Uses BG_WORKERS_MODE, or default when that env var is unset.
 * @returns {Promise<void>}
 */
async function main() {
    const mode = get_bg_workers_mode();
    dbg.log0(`BGWorkers mode=${mode}`);
    if (mode === BG_WORKERS_MODES.EXECUTOR) {
        // Install before any await so a SIGTERM during startup still exits.
        install_executor_sigterm_handler();
    }

    if (process.env.NOOBAA_LOG_LEVEL) {
        const dbg_conf = debug_config.get_debug_config(process.env.NOOBAA_LOG_LEVEL);
        dbg_conf.core.map(module => dbg.set_module_level(dbg_conf.level, module));
    }

    // Applies MGMT_ADDR / MD_ADDR / BG_ADDR / HOSTED_AGENTS_ADDR to the process RPC router.
    server_rpc.rpc.router = api.new_router_from_env(process.env);

    await db_client.instance().connect();

    //Set KeepAlive to all http/https agents in bg_workers
    http_utils.update_http_agents({ keepAlive: true });
    http_utils.update_https_agents({ keepAlive: true });

    if (mode === BG_WORKERS_MODES.EXECUTOR) {
        await setup_bg_workers_executor();
        return;
    }

    if (config.MESSAGE_QUEUE_CLEANER_ENABLED) {
        register_bg_worker({
            name: 'message_queue_cleaner',
            delay: config.MESSAGE_QUEUE_CLEANER_ERROR_DELAY,
            run_immediate: true,
        }, message_queue_cleaner.background_worker);
    } else {
        dbg.warn('MESSAGE QUEUE CLEANER NOT ENABLED');
    }

    // HTTPS only. The serving cert is /etc/bg-secret, or a generated cert when that dir is missing.
    await prom_reporting.start_server(0, config.BG_METRICS_SERVER_SSL_PORT);

    dbg.log0('BGWorkers waiting for SystemStore load...');
    await system_store.wait_for_load();
    dbg.log0('BGWorkers SystemStore loaded, starting master workers');
    run_master_workers();
    // Bind last so readinessProbe tcpSocket :8445 means store loaded + workers armed.
    await register_rpc();
}

/**
 * Connect, load the system store, and drain the task queues.
 * Returns without workers when there is no queue.
 * @returns {Promise<void>}
 */
async function setup_bg_workers_executor() {
    dbg.set_process_name('BGWorkersExecutor');
    // Executor mode with no queue is a misconfiguration: this process only drains queues.
    if (config.MESSAGE_QUEUE_TYPE === MessageQueueType.NONE) {
        dbg.warn(`BGWorkers executor mode: MESSAGE_QUEUE_TYPE=${MessageQueueType.NONE} is a misconfiguration, there is no queue to drain`);
        return;
    }

    // Catch startup failures here so they never bubble up as an unhandled rejection (main() is not awaited
    // by the cmd entry). On failure we log and exit, so the pod restarts and retries cleanly.
    try {
        dbg.log0('BGWorkers executor waiting for SystemStore load...');
        await system_store.wait_for_load();

        // Bind after store load (same readiness contract as default mode), then fcall, before
        // draining queues so handlers are registered when the first message runs.
        const bg_workers_rpc_client = await register_rpc_by_executor();

        // Local copy path (REPLICATION_COPY_USE_LOCAL_ENDPOINT): serve an S3 endpoint in-process so the
        // executor copies replicated objects itself, and hand the endpoint to the replication server (which
        // runs in this process) so it copies through it. The endpoint also serves md in-process when
        // LOCAL_MD_SERVER is set (handled in start_local_s3_endpoint; LOCAL_MD_SERVER also sizes the md
        // postgres pool via config.POSTGRES_MD_MAX_CLIENTS); otherwise its md calls go to an endpoint pod
        // over the network. When the whole local path is disabled, copies go to the endpoint pods over RPC,
        // with no in-process md/S3 endpoint.
        if (config.REPLICATION_COPY_USE_LOCAL_ENDPOINT) {
            const local_s3_endpoint = await bg_task_executor.start_executor_local_s3_endpoint();
            replication_server.set_local_s3_endpoint(local_s3_endpoint);
        }

        dbg.log0('BGWorkers executor mode, starting task executor');
        await bg_task_executor.get_instance(server_rpc.client, bg_workers_rpc_client).init();
    } catch (err) {
        dbg.error('BGWorkers executor: startup failed, exiting for restart', err);
        process.exit(1);
    }
}

/** @type {(() => void)|undefined} */
let executor_sigterm_handler;

/**
 * Installs a SIGTERM handler so executor pods exit promptly.
 * When Node is PID 1, Linux ignores the default SIGTERM disposition until a handler is installed.
 * @returns {void}
 */
function install_executor_sigterm_handler() {
    if (executor_sigterm_handler) return;
    executor_sigterm_handler = () => {
        dbg.log0('executor mode: got SIGTERM, exiting');
        process.exit(0);
    };
    process.once('SIGTERM', executor_sigterm_handler);
}

exports.main = main;
exports.run_master_workers = run_master_workers;
exports.BG_WORKERS_MODES = BG_WORKERS_MODES;
exports.get_bg_workers_mode = get_bg_workers_mode;
exports.install_executor_sigterm_handler = install_executor_sigterm_handler;

if (require.main === module) main();
