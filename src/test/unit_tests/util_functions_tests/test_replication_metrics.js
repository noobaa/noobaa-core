/* Copyright (C) 2016 NooBaa */
'use strict';

/** @typedef {typeof import('../../../sdk/nb')} nb */

const _ = require('lodash');
const mocha = require('mocha');
const assert = require('assert');

const { update_replication_metrics } = require('../../../server/bg_services/replication_server');
const replication_utils = require('../../../server/utils/replication_utils');
const replication_metrics = require('../../../server/bg_services/replication_metrics');
const { ReplicationMetricsAggregator } = replication_metrics;
const replication_store = require('../../../server/system_services/replication_store').instance();
const { ReplicationScanner } = require('../../../server/bg_services/replication_scanner');
const prom_reporting = require('../../../server/analytic_services/prometheus_reporting');
const { NooBaaCoreReport } = require('../../../server/analytic_services/prometheus_reports/noobaa_core_report');
const auth_server = require('../../../server/common_services/auth_server');
const system_store = require('../../../server/system_services/system_store').get_instance();
const SensitiveString = require('../../../util/sensitive_string');

// Rebuild the { rule_status, bucket_status } shape from the flat status that update_replication_prom_report
// hands to the core report, so the assertions can keep reading the two sub-objects.
const RULE_STATUS_FIELDS = ['last_cycle_rule_id', 'last_cycle_writes_num', 'last_cycle_writes_size',
    'last_cycle_error_writes_num', 'last_cycle_error_writes_size', 'last_cycle_src_cont_token'];
const BUCKET_STATUS_FIELDS = ['bucket_last_cycle_total_objects_num', 'bucket_last_cycle_replicated_objects_num',
    'bucket_last_cycle_error_objects_num'];

/**
 * These tests pin the metrics-reporting contract of the executor path:
 * when each chunk of a cycle is delivered once, the metrics published on the core report must be
 * identical whether the copy ran inline (none-queue, the pre-change behavior) or across executors
 * that each report a chunk through the update_replication_metrics RPC handler.
 *
 * The owner process sums every executor report for a rule. Reports are not deduplicated, so a
 * redelivered chunk is counted again; a newer cycle resets the sum and older-cycle stragglers are
 * dropped. Out-of-order delivery within a cycle still converges to the inline result.
 */
mocha.describe('replication metrics aggregation', function() {

    /**
     * Capture what the owner publishes on the core report, without loading prometheus.
     * Stub the prometheus boundary (get_core_report) rather than the sibling reporter function, so the real
     * update_replication_prom_report runs and we observe exactly what it hands to the core report.
     * The fake emulates the gauge: numeric fields are incremented when accumulate=true (chunks of the same
     * cycle) and overwritten when accumulate=false (a new cycle resets); labels (rule_id, token) are set.
     */
    function capture_published() {
        const published = [];
        const original = prom_reporting.get_core_report;
        /** @type {Record<string, any>} */
        const gauge = {}; // one series, matching the single rule/bucket each test drives
        const fake_core_report = {
            set_replication_status: (flat, accumulate = false) => {
                for (const field of [...RULE_STATUS_FIELDS, ...BUCKET_STATUS_FIELDS]) {
                    const value = flat[field];
                    if (accumulate && typeof value === 'number') gauge[field] = (gauge[field] || 0) + value;
                    else gauge[field] = value;
                }
                published.push({
                    rule_status: _.pick(gauge, RULE_STATUS_FIELDS),
                    bucket_status: _.pick(gauge, BUCKET_STATUS_FIELDS),
                });
            },
        };
        prom_reporting.get_core_report = () => fake_core_report;
        return {
            published,
            last: () => published[published.length - 1],
            restore: () => { prom_reporting.get_core_report = original; },
        };
    }

    /**
     * Build a page of `num_keys` keys, each with `versions_per_key` versions of `size` bytes.
     * @returns {Record<string, Array<{ Size: number }>>}
     */
    function make_page(num_keys, versions_per_key = 2, size = 10) {
        /** @type {Record<string, Array<{ Size: number }>>} */
        const page = {};
        for (let i = 0; i < num_keys; i++) {
            page[`key-${i}`] = Array.from({ length: versions_per_key }, () => ({ Size: size }));
        }
        return page;
    }

    const key_index = key => Number(key.split('-')[1]);

    /**
     * copy_res for a sub-map: every key whose index does not fail moves all of its versions.
     * `fails(i)` is a per-key predicate so the same keys fail regardless of how the page is split -
     * this is what makes the inline whole-page outcome and the chunked outcome comparable.
     */
    function copy_res_for(sub, fails, size = 10) {
        let moved_versions = 0;
        for (const key of Object.keys(sub)) {
            if (!fails(key_index(key))) moved_versions += sub[key].length;
        }
        return { num_of_objects: moved_versions, size_of_objects: moved_versions * size };
    }

    /** The pre-change (inline / none-queue) path: one whole-page status published directly. */
    function run_inline(replication_id, rule_id, token, page, fails) {
        const cap = capture_published();
        try {
            const whole = replication_metrics.get_rule_and_bucket_status(rule_id, token, page, copy_res_for(page, fails));
            replication_metrics.update_replication_prom_report('src', replication_id, whole.rule_status, whole.bucket_status);
            return cap.last();
        } finally {
            cap.restore();
        }
    }

    /**
     * Partition the page across `num_executors`, send each chunk through the RPC handler, and return
     * the final published sum. `order` controls the delivery order of the chunk reports.
     * @param {object} opts
     * @returns {{ rule_status: object, bucket_status: object }}
     */
    function run_executors({ replication_id, rule_id, token, page, fails, chunk_size, cycle = 1, order = 'in-order' }) {
        ReplicationMetricsAggregator._instance = undefined;
        const cap = capture_published();
        try {
            const keys = Object.keys(page);
            // Build the per-chunk reports first; each chunk is a disjoint slice of the page, delivered once.
            const reports = [];
            for (let offset = 0; offset < keys.length; offset += chunk_size) {
                /** @type {Record<string, Array<{ Size: number }>>} */
                const chunk = {};
                for (const k of keys.slice(offset, offset + chunk_size)) chunk[k] = page[k];
                const { rule_status, bucket_status } =
                    replication_metrics.get_rule_and_bucket_status(rule_id, token, chunk, copy_res_for(chunk, fails));
                reports.push({
                    replication_id, rule_id, bucket_name: new SensitiveString('src'),
                    last_cycle_start: cycle, rule_status, bucket_status,
                });
            }

            let delivery = reports;
            if (order === 'reversed') delivery = reports.slice().reverse();
            else if (order === 'shuffled') delivery = shuffle(reports.slice());
            for (const rpc_params of delivery) update_replication_metrics({ rpc_params });

            return cap.last();
        } finally {
            cap.restore();
        }
    }

    // Deterministic shuffle so a failure reproduces. MINSTD LCG, no bitwise ops.
    function shuffle(arr) {
        let seed = 1337;
        const rand = () => {
            seed = (seed * 48271) % 0x7fffffff;
            return seed / 0x7fffffff;
        };
        for (let i = arr.length - 1; i > 0; i--) {
            const j = Math.floor(rand() * (i + 1));
            [arr[i], arr[j]] = [arr[j], arr[i]];
        }
        return arr;
    }

    const SCENARIOS = [
        { name: 'all copied', keys: 120, chunk: 50, fails: () => false },
        { name: 'partial copy failures', keys: 55, chunk: 20, fails: i => i % 10 === 0 },
        { name: 'all failed', keys: 30, chunk: 7, fails: () => true },
        { name: 'single chunk', keys: 10, chunk: 50, fails: i => i % 3 === 0 },
    ];

    mocha.describe('parity: none-queue vs chunked executor reports', function() {
        for (const sc of SCENARIOS) {
            const token = 'src-tok';
            const page_of = () => make_page(sc.keys);

            mocha.it(`chunked (postgres) summed metrics equal none-queue whole-page metrics (${sc.name})`, function() {
                const rep = `rep-${sc.name}`;
                const rule = `rule-${sc.name}`;
                const inline = run_inline(rep, rule, token, page_of(), sc.fails);
                const chunked = run_executors({
                    replication_id: rep, rule_id: rule, token, page: page_of(),
                    fails: sc.fails, chunk_size: sc.chunk,
                });
                assert.deepStrictEqual(chunked.rule_status, inline.rule_status);
                assert.deepStrictEqual(chunked.bucket_status, inline.bucket_status);
            });
        }
    });

    mocha.describe('concurrency: delivery order must not change the result', function() {
        const token = 'src-tok';
        const sc = { name: 'partial', keys: 83, chunk: 9, fails: i => i % 7 === 0 };

        mocha.it('in-order, reversed and shuffled delivery converge to the same sum', function() {
            const rep = 'rep-order';
            const rule = 'rule-order';
            const base = {
                replication_id: rep, rule_id: rule, token,
                page: make_page(sc.keys), fails: sc.fails, chunk_size: sc.chunk,
            };
            const in_order = run_executors({ ...base, order: 'in-order' });
            const reversed = run_executors({ ...base, order: 'reversed' });
            const shuffled = run_executors({ ...base, order: 'shuffled' });
            assert.deepStrictEqual(reversed, in_order);
            assert.deepStrictEqual(shuffled, in_order);
            // and all of them equal the inline whole-page result
            const inline = run_inline(rep, rule, token, make_page(sc.keys), sc.fails);
            assert.deepStrictEqual(in_order.rule_status, inline.rule_status);
            assert.deepStrictEqual(in_order.bucket_status, inline.bucket_status);
        });
    });

    mocha.describe('retries, late reports and cycle boundaries', function() {
        mocha.beforeEach(function() {
            ReplicationMetricsAggregator._instance = undefined;
        });

        const rule_status = (writes, token) => ({
            last_cycle_rule_id: 'rule-sum',
            last_cycle_writes_num: writes,
            last_cycle_writes_size: writes,
            last_cycle_error_writes_num: 0,
            last_cycle_error_writes_size: 0,
            last_cycle_src_cont_token: token,
        });
        const bucket_status = (total, replicated) => ({
            bucket_last_cycle_total_objects_num: total,
            bucket_last_cycle_replicated_objects_num: replicated,
            bucket_last_cycle_error_objects_num: total - replicated,
        });
        const send = (cycle, rs, bs) => update_replication_metrics({
            rpc_params: {
                replication_id: 'rep-sum', rule_id: 'rule-sum', bucket_name: new SensitiveString('src'),
                last_cycle_start: cycle, rule_status: rs, bucket_status: bs,
            },
        });

        mocha.it('reports accumulate, and a redelivered report is counted again (no dedup)', function() {
            const cap = capture_published();
            try {
                send(1, rule_status(1, 'page-1'), bucket_status(1, 1));
                send(1, rule_status(2, 'page-1'), bucket_status(4, 2));
                assert.strictEqual(cap.last().rule_status.last_cycle_writes_num, 3);
                assert.strictEqual(cap.last().bucket_status.bucket_last_cycle_total_objects_num, 5);

                // the second chunk is redelivered: with no dedup its numbers are added again.
                send(1, rule_status(2, 'page-1'), bucket_status(4, 2));
                assert.strictEqual(cap.last().rule_status.last_cycle_writes_num, 5);
                assert.strictEqual(cap.last().bucket_status.bucket_last_cycle_total_objects_num, 9);
            } finally {
                cap.restore();
            }
        });

        mocha.it('a strictly newer cycle starts a fresh sum', function() {
            const cap = capture_published();
            try {
                send(1, rule_status(5, 'page-1'), bucket_status(5, 5));
                send(1, rule_status(5, 'page-1'), bucket_status(5, 5));
                assert.strictEqual(cap.last().rule_status.last_cycle_writes_num, 10);

                send(2, rule_status(4, 'page-2'), bucket_status(4, 4));
                assert.strictEqual(cap.last().rule_status.last_cycle_writes_num, 4);
                assert.strictEqual(cap.last().rule_status.last_cycle_src_cont_token, 'page-2');
                assert.strictEqual(cap.last().bucket_status.bucket_last_cycle_total_objects_num, 4);
            } finally {
                cap.restore();
            }
        });

        mocha.it('a late report from an older cycle is dropped and does not regress the current sum', function() {
            const cap = capture_published();
            try {
                send(2, rule_status(4, 'page-2'), bucket_status(4, 4));
                const before = cap.published.length;
                // A straggler from cycle 1 arrives after cycle 2 already started.
                send(1, rule_status(99, 'page-1'), bucket_status(99, 99));
                // It must not publish anything new, and the current sum stays at cycle 2.
                assert.strictEqual(cap.published.length, before);
                assert.strictEqual(cap.last().rule_status.last_cycle_writes_num, 4);
                assert.strictEqual(cap.last().rule_status.last_cycle_src_cont_token, 'page-2');
            } finally {
                cap.restore();
            }
        });

        mocha.it('rejects a report that is missing an id', function() {
            assert.throws(() => update_replication_metrics({ rpc_params: {
                replication_id: '', rule_id: 'rule-sum', bucket_name: new SensitiveString('src'),
                last_cycle_start: 1, rule_status: rule_status(1, 'page-1'), bucket_status: bucket_status(1, 1),
            } }), /replication metrics report is missing its id/);
        });
    });

    // Producer side: the scanner decides where a rule's metrics go based on BG_WORKERS_MODE.
    mocha.describe('scanner picks the metrics destination by worker mode', function() {
        /**
         * Stub the copy so _execute() runs without a server, stub make_auth_token, and give system_store a
         * minimal system so the executor path's send_replication_metrics can build the auth token args
         * without a loaded store.
         */
        function stub_scanner_deps(copy_res) {
            const original = {
                update_status: replication_store.update_replication_status_by_id,
                copy_objects: replication_utils.copy_objects,
                make_auth_token: auth_server.make_auth_token,
                data: system_store.data,
                mode: process.env.BG_WORKERS_MODE,
            };
            replication_store.update_replication_status_by_id = async () => undefined;
            replication_utils.copy_objects = async () => copy_res;
            auth_server.make_auth_token = () => 'test-auth-token';
            system_store.data = { systems: [{ _id: 'sys', owner: { _id: 'owner' } }] };
            return {
                restore() {
                    replication_store.update_replication_status_by_id = original.update_status;
                    replication_utils.copy_objects = original.copy_objects;
                    auth_server.make_auth_token = original.make_auth_token;
                    system_store.data = original.data;
                    if (original.mode === undefined) delete process.env.BG_WORKERS_MODE;
                    else process.env.BG_WORKERS_MODE = original.mode;
                },
            };
        }

        // A client whose RPC handler records the params the executor would send over the wire. Stands in for
        // the dedicated metrics client (passed to the scanner) that register_rpc_by_executor builds addressed
        // to the master bg.
        function recording_client(sent) {
            return /** @type {any} */ ({
                replication: { update_replication_metrics: async params => { sent.push(params); } },
            });
        }

        const src_bucket = /** @type {{ name: nb.SensitiveString }} */ ({ name: 'src' });
        const dst_bucket = /** @type {{ name: nb.SensitiveString }} */ ({ name: 'dst' });

        mocha.it('executor mode sends the metrics over RPC and does not publish locally', async function() {
            const stubs = stub_scanner_deps({ num_of_objects: 1, size_of_objects: 10 });
            const cap = capture_published();
            const sent = [];
            process.env.BG_WORKERS_MODE = 'executor';
            const scanner = new ReplicationScanner({ name: 'exec',
                client: /** @type {nb.APIClient} */ ({}), bg_workers_rpc_client: recording_client(sent) });
            try {
                await scanner._execute(
                    src_bucket, dst_bucket, { a: [{ Size: 10 }] }, 'rep-x', 'rule-x',
                    'tok', 7);
                assert.strictEqual(cap.published.length, 0, 'an executor must not publish to the core report itself');
                assert.strictEqual(sent.length, 1);
                assert.strictEqual(sent[0].last_cycle_start, 7);
                assert.strictEqual(sent[0].rule_status.last_cycle_writes_num, 1);
                assert.strictEqual(sent[0].bucket_status.bucket_last_cycle_total_objects_num, 1);
            } finally {
                cap.restore();
                stubs.restore();
            }
        });

        mocha.it('default mode publishes locally and does not send over RPC', async function() {
            const stubs = stub_scanner_deps({ num_of_objects: 1, size_of_objects: 10 });
            const cap = capture_published();
            const sent = [];
            delete process.env.BG_WORKERS_MODE; // default
            const scanner = new ReplicationScanner({ name: 'def',
                client: /** @type {nb.APIClient} */ ({}), bg_workers_rpc_client: recording_client(sent) });
            try {
                await scanner._execute(
                    src_bucket, dst_bucket, { a: [{ Size: 10 }] }, 'rep-y', 'rule-y',
                    'tok');
                assert.strictEqual(sent.length, 0, 'the default process must not send metrics over RPC');
                assert.strictEqual(cap.published.length, 1);
            } finally {
                cap.restore();
                stubs.restore();
            }
        });

        mocha.it('executor sends metrics through the dedicated metrics client, not the scanner (internal) client', async function() {
            // The scanner's own client routes replication.* to fcall on an executor (local copy path); the
            // metrics report must go through the dedicated owner-addressed client instead, so it reaches the
            // master bg and does not loop back to this executor.
            const stubs = stub_scanner_deps({ num_of_objects: 1, size_of_objects: 10 });
            const cap = capture_published();
            const metrics_calls = [];
            const scanner_calls = [];
            process.env.BG_WORKERS_MODE = 'executor';
            const scanner = new ReplicationScanner({ name: 'exec',
                client: recording_client(scanner_calls), bg_workers_rpc_client: recording_client(metrics_calls) });
            try {
                await scanner._execute(
                    src_bucket, dst_bucket, { a: [{ Size: 10 }] }, 'rep-z', 'rule-z',
                    'tok', 9);
                assert.strictEqual(metrics_calls.length, 1, 'metrics go through the dedicated owner-addressed client');
                assert.strictEqual(scanner_calls.length, 0, 'metrics must not loop back through the scanner internal client');
            } finally {
                cap.restore();
                stubs.restore();
            }
        });
    });
});

mocha.describe('NooBaaCoreReport replication prometheus gauges', function() {

    /**
     * @param {any} metric
     * @param {string} label_key
     * @param {string} label_val
     */
    async function get_gauge_val(metric, label_key, label_val) {
        const data = await metric.get();
        return data.values.find(v => v.labels[label_key] === label_val)?.value;
    }

    mocha.it('accumulates on same cycle (accumulate=true) and replaces on new cycle (accumulate=false)', async function() {
        const report = prom_reporting.get_core_report();
        const rep_id = 'rep-prom-test';
        const bucket = 'bucket-prom-test';

        // First chunk of cycle 1: set (accumulate=false)
        report.set_replication_status({
            replication_id: rep_id,
            bucket_name: bucket,
            last_cycle_rule_id: 'rule-1',
            last_cycle_writes_size: 100,
            last_cycle_writes_num: 10,
            last_cycle_error_writes_size: 20,
            last_cycle_error_writes_num: 2,
            bucket_last_cycle_total_objects_num: 12,
            bucket_last_cycle_replicated_objects_num: 10,
            bucket_last_cycle_error_objects_num: 2,
        }, false);

        assert.strictEqual(await get_gauge_val(report._metrics.replication_last_cycle_writes_num, 'replication_id', rep_id), 10);
        assert.strictEqual(await get_gauge_val(report._metrics.replication_last_cycle_writes_size, 'replication_id', rep_id), 100);
        assert.strictEqual(await get_gauge_val(report._metrics.bucket_last_cycle_total_objects_num, 'bucket_name', bucket), 12);
        assert.strictEqual(await get_gauge_val(report._metrics.bucket_last_cycle_replicated_objects_num, 'bucket_name', bucket), 10);
        assert.strictEqual(await get_gauge_val(report._metrics.bucket_last_cycle_error_objects_num, 'bucket_name', bucket), 2);

        // Second chunk of cycle 1: accumulate (accumulate=true)
        report.set_replication_status({
            replication_id: rep_id,
            bucket_name: bucket,
            last_cycle_rule_id: 'rule-1',
            last_cycle_writes_size: 50,
            last_cycle_writes_num: 5,
            last_cycle_error_writes_size: 10,
            last_cycle_error_writes_num: 1,
            bucket_last_cycle_total_objects_num: 6,
            bucket_last_cycle_replicated_objects_num: 5,
            bucket_last_cycle_error_objects_num: 1,
        }, true);

        assert.strictEqual(await get_gauge_val(report._metrics.replication_last_cycle_writes_num, 'replication_id', rep_id), 15);
        assert.strictEqual(await get_gauge_val(report._metrics.replication_last_cycle_writes_size, 'replication_id', rep_id), 150);
        assert.strictEqual(await get_gauge_val(report._metrics.bucket_last_cycle_total_objects_num, 'bucket_name', bucket), 18);
        assert.strictEqual(await get_gauge_val(report._metrics.bucket_last_cycle_replicated_objects_num, 'bucket_name', bucket), 15);
        assert.strictEqual(await get_gauge_val(report._metrics.bucket_last_cycle_error_objects_num, 'bucket_name', bucket), 3);

        // Cycle 2: reset (accumulate=false)
        report.set_replication_status({
            replication_id: rep_id,
            bucket_name: bucket,
            last_cycle_rule_id: 'rule-1',
            last_cycle_writes_size: 40,
            last_cycle_writes_num: 4,
            last_cycle_error_writes_size: 0,
            last_cycle_error_writes_num: 0,
            bucket_last_cycle_total_objects_num: 4,
            bucket_last_cycle_replicated_objects_num: 4,
            bucket_last_cycle_error_objects_num: 0,
        }, false);

        assert.strictEqual(await get_gauge_val(report._metrics.replication_last_cycle_writes_num, 'replication_id', rep_id), 4);
        assert.strictEqual(await get_gauge_val(report._metrics.replication_last_cycle_writes_size, 'replication_id', rep_id), 40);
        assert.strictEqual(await get_gauge_val(report._metrics.bucket_last_cycle_total_objects_num, 'bucket_name', bucket), 4);
        assert.strictEqual(await get_gauge_val(report._metrics.bucket_last_cycle_replicated_objects_num, 'bucket_name', bucket), 4);
        assert.strictEqual(await get_gauge_val(report._metrics.bucket_last_cycle_error_objects_num, 'bucket_name', bucket), 0);

        // Clean up this test's labeled series from the global gauge to avoid metric conflicts with other tests.
        // prom-client rejects duplicate label sets, so we must remove our test labels before exiting.
        const metrics = [
            report._metrics.replication_last_cycle_writes_num,
            report._metrics.replication_last_cycle_writes_size,
            report._metrics.replication_last_cycle_error_writes_num,
            report._metrics.replication_last_cycle_error_writes_size,
            report._metrics.bucket_last_cycle_total_objects_num,
            report._metrics.bucket_last_cycle_replicated_objects_num,
            report._metrics.bucket_last_cycle_error_objects_num,
        ];
        for (const metric of metrics) {
            metric.remove('rep-prom-test');
            metric.remove('bucket-prom-test');
        }
    });
});
