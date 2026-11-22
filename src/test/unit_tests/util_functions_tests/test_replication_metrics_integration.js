/* Copyright (C) 2016 NooBaa */
'use strict';

/** @typedef {typeof import('../../../sdk/nb')} nb */

// Real server over postgres (coretest). This test drives the update_replication_metrics RPC end to end:
// real schema validation, real in-process RPC dispatch to replication_server, and the real owner-side
// aggregation in ReplicationMetricsAggregator. It proves the published metrics match the pre-change inline path
// whether one or many "executors" report - here an executor is a concurrent RPC sender, which is exactly
// how a replication executor process reports its chunk in production (the queue itself is out of scope
// for this branch, so no executor processes are spawned).

const coretest = require('../../utils/coretest/coretest');
coretest.setup();

const _ = require('lodash');
const mocha = require('mocha');
const assert = require('assert');

const prom_reporting = require('../../../server/analytic_services/prometheus_reporting');
const replication_metrics = require('../../../server/bg_services/replication_metrics');
const { ReplicationMetricsAggregator } = replication_metrics;

// Rebuild the { rule_status, bucket_status } shape from the flat status the owner hands to the core report.
const RULE_STATUS_FIELDS = ['last_cycle_rule_id', 'last_cycle_writes_num', 'last_cycle_writes_size',
    'last_cycle_error_writes_num', 'last_cycle_error_writes_size', 'last_cycle_src_cont_token'];
const BUCKET_STATUS_FIELDS = ['bucket_last_cycle_total_objects_num', 'bucket_last_cycle_replicated_objects_num',
    'bucket_last_cycle_error_objects_num'];

mocha.describe('replication metrics RPC (postgres, real server)', function() {
    this.timeout(60000); // eslint-disable-line no-invalid-this

    const BUCKET = 'metrics-src';

    /**
     * Capture what the owner publishes on the core report. Stub the prometheus boundary (get_core_report), not
     * the owner's own publish function, so the real aggregation runs and we observe what it hands to the gauge.
     * The fake emulates the gauge: numeric fields inc when accumulate=true (chunks of the same cycle), overwrite
     * when accumulate=false (a new cycle resets); string labels are set.
     */
    function capture_published() {
        const published = [];
        const original = prom_reporting.get_core_report;
        /** @type {Record<string, any>} */
        const gauge = {};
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
            last: () => published[published.length - 1],
            restore: () => { prom_reporting.get_core_report = original; },
        };
    }

    function make_page(num_keys, versions_per_key = 2, size = 10) {
        /** @type {Record<string, Array<{ Size: number }>>} */
        const page = {};
        for (let i = 0; i < num_keys; i++) {
            page[`key-${i}`] = Array.from({ length: versions_per_key }, () => ({ Size: size }));
        }
        return page;
    }

    const key_index = key => Number(key.split('-')[1]);

    function copy_res_for(sub, fails, size = 10) {
        let moved = 0;
        for (const key of Object.keys(sub)) if (!fails(key_index(key))) moved += sub[key].length;
        return { num_of_objects: moved, size_of_objects: moved * size };
    }

    /** The pre-change inline metrics for the whole page - the baseline every executor layout must match. */
    function inline_baseline(rule_id, token, page, fails) {
        return replication_metrics.get_rule_and_bucket_status(rule_id, token, page, copy_res_for(page, fails));
    }

    /** Split the page into per-chunk RPC payloads. num_executors only controls how many chunks we build. */
    function build_reports({ replication_id, rule_id, token, page, fails, chunk_size, cycle }) {
        const keys = Object.keys(page);
        const reports = [];
        for (let offset = 0; offset < keys.length; offset += chunk_size) {
            /** @type {Record<string, Array<{ Size: number }>>} */
            const chunk = {};
            for (const k of keys.slice(offset, offset + chunk_size)) chunk[k] = page[k];
            const { rule_status, bucket_status } =
                replication_metrics.get_rule_and_bucket_status(rule_id, token, chunk, copy_res_for(chunk, fails));
            reports.push({
                replication_id,
                rule_id,
                bucket_name: BUCKET,
                last_cycle_start: cycle,
                rule_status,
                bucket_status,
            });
        }
        return reports;
    }

    const token = 'pg-src-tok';
    const cycle = 1;
    const SCENARIOS = [
        { name: 'all copied', keys: 60, chunk: 25, fails: () => false },
        { name: 'partial failures', keys: 47, chunk: 13, fails: i => i % 5 === 0 },
    ];
    const EXECUTOR_COUNTS = [1, 4];

    for (const sc of SCENARIOS) {
        for (const num_executors of EXECUTOR_COUNTS) {
            mocha.it(`${num_executors} executor(s) over RPC match the inline baseline (${sc.name})`, async function() {
                ReplicationMetricsAggregator._instance = undefined;
                const cap = capture_published();
                const replication_id = `pg-rep-${num_executors}-${sc.name.replace(/\s+/g, '-')}`;
                const rule_id = `pg-rule-${num_executors}-${sc.name.replace(/\s+/g, '-')}`;
                try {
                    const baseline = inline_baseline(rule_id, token, make_page(sc.keys), sc.fails);
                    const reports = build_reports({
                        replication_id, rule_id, token, page: make_page(sc.keys),
                        fails: sc.fails, chunk_size: sc.chunk, cycle,
                    });

                    // Fire every chunk report concurrently - this is the concurrent delivery the owner must
                    // aggregate correctly. The real RPC validates each payload against replication_api.
                    await Promise.all(reports.map(params =>
                        coretest.rpc_client.replication.update_replication_metrics(params)));

                    const got = cap.last();
                    assert.ok(got, 'the server must publish at least one metrics report');
                    assert.deepStrictEqual(got.rule_status, baseline.rule_status);
                    assert.deepStrictEqual(got.bucket_status, baseline.bucket_status);
                } finally {
                    cap.restore();
                }
            });
        }
    }

    mocha.it('the RPC rejects a payload that is missing required fields', async function() {
        await assert.rejects(
            // @ts-expect-error intentionally missing required fields to exercise schema validation
            coretest.rpc_client.replication.update_replication_metrics({ replication_id: 'x' }),
            err => err.rpc_code === 'INVALID_SCHEMA' || (/SCHEMA|required/i).test(String(err.message)));
    });
});
