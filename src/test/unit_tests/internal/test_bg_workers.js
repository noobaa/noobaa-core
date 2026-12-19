/* Copyright (C) 2016 NooBaa */
'use strict';

const mocha = require('mocha');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const sinon = require('sinon');

const bg_workers = require('../../../server/bg_workers');
const { BG_WORKERS_MODES, get_bg_workers_mode } = bg_workers;
const db_client = require('../../../util/db_client');
const server_rpc = require('../../../server/server_rpc');
const system_store = require('../../../server/system_services/system_store').get_instance();
const background_scheduler = require('../../../util/background_scheduler').get_instance();
const prom_reporting = require('../../../server/analytic_services/prometheus_reporting');
const bg_task_executor = require('../../../server/bg_services/bg_task_executor');
const config = require('../../../../config');

/** @returns {{ promise: Promise<void>, resolve: () => void }} */
function deferred() {
    /** @type {() => void} */
    let resolve;
    const promise = new Promise(r => {
        resolve = r;
    });
    return { promise, resolve };
}

/**
 * Wait until predicate() is true, or fail after timeout_ms.
 * @param {() => boolean} predicate
 * @param {string} label
 * @param {number} [timeout_ms]
 * @returns {Promise<void>}
 */
async function wait_until(predicate, label, timeout_ms = 2000) {
    const start = Date.now();
    while (!predicate()) {
        if (Date.now() - start > timeout_ms) {
            throw new Error(`timed out waiting for ${label}`);
        }
        await new Promise(r => setImmediate(r));
    }
}

mocha.describe('bg_workers', function() {

    mocha.describe('unit', function() {

        mocha.it('get_bg_workers_mode accepts default and executor', function() {
            assert.strictEqual(get_bg_workers_mode(BG_WORKERS_MODES.DEFAULT), 'default');
            assert.strictEqual(get_bg_workers_mode(BG_WORKERS_MODES.EXECUTOR), 'executor');
        });

        mocha.it('get_bg_workers_mode uses default when the env var is unset', function() {
            const prev_mode = process.env.BG_WORKERS_MODE;
            delete process.env.BG_WORKERS_MODE;
            try {
                assert.strictEqual(get_bg_workers_mode(), 'default');
            } finally {
                if (prev_mode === undefined) delete process.env.BG_WORKERS_MODE;
                else process.env.BG_WORKERS_MODE = prev_mode;
            }
        });

        mocha.it('get_bg_workers_mode reads executor from BG_WORKERS_MODE', function() {
            const prev_mode = process.env.BG_WORKERS_MODE;
            process.env.BG_WORKERS_MODE = 'executor';
            try {
                assert.strictEqual(get_bg_workers_mode(), 'executor');
            } finally {
                if (prev_mode === undefined) delete process.env.BG_WORKERS_MODE;
                else process.env.BG_WORKERS_MODE = prev_mode;
            }
        });

        mocha.it('get_bg_workers_mode rejects an invalid mode', function() {
            // null does not trigger the BG_WORKERS_MODE default parameter.
            assert.throws(() => get_bg_workers_mode(null), /invalid BG_WORKERS_MODE: null/);
            assert.throws(() => get_bg_workers_mode('all'), /invalid BG_WORKERS_MODE: all/);
        });

        mocha.it('executor mode exits on SIGTERM', function() {
            const sandbox = sinon.createSandbox();
            const exit_stub = sandbox.stub(process, 'exit');
            const before = new Set(process.listeners('SIGTERM'));
            try {
                bg_workers.install_executor_sigterm_handler();
                process.emit('SIGTERM');
                assert.strictEqual(exit_stub.calledOnce, true);
                assert.strictEqual(exit_stub.firstCall.args[0], 0);
            } finally {
                for (const listener of process.listeners('SIGTERM')) {
                    if (!before.has(listener)) process.removeListener('SIGTERM', listener);
                }
                sandbox.restore();
            }
        });

        mocha.it('default mode binds RPC only after SystemStore load and master workers', async function() {
            const sandbox = sinon.createSandbox();
            const order = [];
            const db_gate = deferred();
            const load_gate = deferred();
            const prev_mode = process.env.BG_WORKERS_MODE;
            const prev_bg = process.env.BG_ADDR;
            const prev_local = config.REPLICATION_COPY_USE_LOCAL_ENDPOINT;
            const prev_router = server_rpc.rpc.router;
            delete process.env.BG_WORKERS_MODE;
            process.env.BG_ADDR = 'wss://localhost:8445';
            config.REPLICATION_COPY_USE_LOCAL_ENDPOINT = false;
            try {
                sandbox.stub(db_client.instance(), 'connect').callsFake(async () => {
                    order.push('db_connect');
                    await db_gate.promise;
                });
                sandbox.stub(prom_reporting, 'start_server').callsFake(async () => {
                    order.push('metrics');
                });
                sandbox.stub(system_store, 'wait_for_load').callsFake(async () => {
                    order.push('wait_for_load');
                    await load_gate.promise;
                });
                sandbox.stub(background_scheduler, 'register_bg_worker').callsFake(worker => {
                    order.push(`worker:${worker.name}`);
                });
                sandbox.stub(server_rpc, 'register_bg_services').callsFake(() => {
                    order.push('register_bg_services');
                });
                sandbox.stub(server_rpc, 'register_common_services').callsFake(() => {
                    order.push('register_common_services');
                });
                sandbox.stub(server_rpc.rpc, 'start_http_server').callsFake(async () => {
                    order.push('bind_rpc');
                    return {};
                });

                const main_p = bg_workers.main();

                await wait_until(() => order.includes('db_connect'), 'db_connect');
                assert.ok(!order.includes('wait_for_load'), `load before db finished: ${order}`);
                assert.ok(!order.includes('bind_rpc'), `bind before db finished: ${order}`);
                db_gate.resolve();

                await wait_until(() => order.includes('wait_for_load'), 'wait_for_load');
                assert.ok(!order.includes('bind_rpc'), `bind before load finished: ${order}`);
                assert.ok(!order.includes('worker:system_server_stats_aggregator'),
                    `master workers before load finished: ${order}`);
                load_gate.resolve();

                await main_p;

                const load_i = order.indexOf('wait_for_load');
                const master_i = order.indexOf('worker:system_server_stats_aggregator');
                const bind_i = order.indexOf('bind_rpc');
                assert.ok(load_i >= 0, `missing wait_for_load in ${order}`);
                assert.ok(master_i >= 0, `missing master worker in ${order}`);
                assert.ok(bind_i >= 0, `missing bind_rpc in ${order}`);
                assert.ok(load_i < bind_i, `bind before load: ${order}`);
                assert.ok(master_i < bind_i, `bind before master workers: ${order}`);
                assert.ok(order.indexOf('db_connect') < load_i, `db after load: ${order}`);
            } finally {
                db_gate.resolve();
                load_gate.resolve();
                if (prev_mode === undefined) delete process.env.BG_WORKERS_MODE;
                else process.env.BG_WORKERS_MODE = prev_mode;
                if (prev_bg === undefined) delete process.env.BG_ADDR;
                else process.env.BG_ADDR = prev_bg;
                config.REPLICATION_COPY_USE_LOCAL_ENDPOINT = prev_local;
                server_rpc.rpc.router = prev_router;
                sandbox.restore();
            }
        });

        mocha.it('executor mode binds RPC after SystemStore load and before task executor init', async function() {
            const sandbox = sinon.createSandbox();
            const order = [];
            const db_gate = deferred();
            const load_gate = deferred();
            const prev_mode = process.env.BG_WORKERS_MODE;
            const prev_bg = process.env.BG_ADDR;
            const prev_local = config.REPLICATION_COPY_USE_LOCAL_ENDPOINT;
            const prev_router = server_rpc.rpc.router;
            process.env.BG_WORKERS_MODE = 'executor';
            process.env.BG_ADDR = 'wss://localhost:8445';
            config.REPLICATION_COPY_USE_LOCAL_ENDPOINT = false;
            const before_sigterm = new Set(process.listeners('SIGTERM'));
            try {
                sandbox.stub(db_client.instance(), 'connect').callsFake(async () => {
                    order.push('db_connect');
                    await db_gate.promise;
                });
                sandbox.stub(system_store, 'wait_for_load').callsFake(async () => {
                    order.push('wait_for_load');
                    await load_gate.promise;
                });
                sandbox.stub(server_rpc, 'register_bg_services').callsFake(() => {
                    order.push('register_bg_services');
                });
                sandbox.stub(server_rpc, 'register_common_services').callsFake(() => {
                    order.push('register_common_services');
                });
                sandbox.stub(server_rpc.rpc, 'start_http_server').callsFake(async () => {
                    order.push('bind_rpc');
                    return {};
                });
                sandbox.stub(bg_task_executor, 'get_instance').returns({
                    init: async () => {
                        order.push('executor_init');
                    },
                });

                const main_p = bg_workers.main();

                await wait_until(() => order.includes('db_connect'), 'db_connect');
                assert.ok(!order.includes('wait_for_load'), `load before db finished: ${order}`);
                assert.ok(!order.includes('bind_rpc'), `bind before db finished: ${order}`);
                db_gate.resolve();

                await wait_until(() => order.includes('wait_for_load'), 'wait_for_load');
                assert.ok(!order.includes('bind_rpc'), `bind before load finished: ${order}`);
                assert.ok(!order.includes('executor_init'), `executor init before load finished: ${order}`);
                load_gate.resolve();

                await main_p;

                const load_i = order.indexOf('wait_for_load');
                const bind_i = order.indexOf('bind_rpc');
                const init_i = order.indexOf('executor_init');
                assert.ok(load_i >= 0, `missing wait_for_load in ${order}`);
                assert.ok(bind_i >= 0, `missing bind_rpc in ${order}`);
                assert.ok(init_i >= 0, `missing executor_init in ${order}`);
                assert.ok(load_i < bind_i, `bind before load: ${order}`);
                assert.ok(bind_i < init_i, `executor init before bind: ${order}`);
                assert.strictEqual(server_rpc.rpc.router.bg, 'fcall://fcall');
            } finally {
                db_gate.resolve();
                load_gate.resolve();
                if (prev_mode === undefined) delete process.env.BG_WORKERS_MODE;
                else process.env.BG_WORKERS_MODE = prev_mode;
                if (prev_bg === undefined) delete process.env.BG_ADDR;
                else process.env.BG_ADDR = prev_bg;
                config.REPLICATION_COPY_USE_LOCAL_ENDPOINT = prev_local;
                server_rpc.rpc.router = prev_router;
                for (const listener of process.listeners('SIGTERM')) {
                    if (!before_sigterm.has(listener)) process.removeListener('SIGTERM', listener);
                }
                sandbox.restore();
            }
        });
    });

    mocha.describe('repo layout parity', function() {

        mocha.it('api.new_router_from_env maps MGMT/MD/BG/HOSTED_AGENTS addrs', function() {
            const api = require('../../../api');
            assert.strictEqual(typeof api.new_router_from_env, 'function');
            const router = api.new_router_from_env({
                MGMT_ADDR: 'wss://mgmt:443',
                BG_ADDR: 'wss://localhost:8445',
                MD_ADDR: 'wss://s3:8444',
                HOSTED_AGENTS_ADDR: 'wss://mgmt:8446',
            });
            assert.strictEqual(router.bg, 'wss://localhost:8445');
            assert.strictEqual(router.default, 'wss://mgmt:443');
            assert.strictEqual(router.md, 'wss://s3:8444');
            assert.strictEqual(router.hosted_agents, 'wss://mgmt:8446');
        });

        mocha.it('legacy cluster heartbeat writers are removed', function() {
            const repo_root = path.resolve(__dirname, '../../../../');
            const bg_workers_src = fs.readFileSync(
                path.join(repo_root, 'src/server/bg_workers.js'), 'utf8');
            const system_server = fs.readFileSync(
                path.join(repo_root, 'src/server/system_services/system_server.js'), 'utf8');
            const config_js = fs.readFileSync(path.join(repo_root, 'config.js'), 'utf8');

            assert.doesNotMatch(bg_workers_src, /cluster_heartbeat_writer/);
            assert.doesNotMatch(bg_workers_src, /cluster_hb/);
            assert.doesNotMatch(system_server, /init_cluster/);
            assert.doesNotMatch(config_js, /CLUSTER_HB_INTERVAL/);
            assert.doesNotMatch(config_js, /CLUSTER_NODE_MISSING_TIME/);
            assert.ok(!fs.existsSync(path.join(repo_root, 'src/server/bg_services/cluster_hb.js')));
            assert.ok(!fs.existsSync(path.join(repo_root, 'src/server/bg_services/server_monitor.js')));
        });
    });
});
