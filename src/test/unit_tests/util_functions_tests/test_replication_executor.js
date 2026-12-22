/* Copyright (C) 2016 NooBaa */
'use strict';

/** @typedef {typeof import('../../../sdk/nb')} nb */

const coretest = require('../../utils/coretest/coretest');
coretest.setup();

const mocha = require('mocha');
const assert = require('assert');
const sinon = require('sinon');

const config = require('../../../../config');
const db_client = require('../../../util/db_client');
const { PostgresMessageQueue } = require('../../../util/postgres_message_queue');
const replication_utils = require('../../../server/utils/replication_utils');
const replication_store = require('../../../server/system_services/replication_store').instance();
const system_store = require('../../../server/system_services/system_store').get_instance();
const replication_scanner = require('../../../server/bg_services/replication_scanner');
const { ReplicationScanner } = replication_scanner;
const { BgTaskExecutor, CONSUME_RESULT } = require('../../../server/bg_services/bg_task_executor');
const { BG_TASK_QUEUES } = require('../../../server/bg_services/bg_queues_utils');

const { MessageQueueType } = require('../../../util/message_queue_client');

// Producers and the executor resolve the queue name from this shared spec at call time,
// so each test repoints it at its own table and afterEach restores the production name.
const REPLICATION_QUEUE_SPEC = BG_TASK_QUEUES.replication;
const ORIGINAL_REPLICATION_QUEUE_NAME = REPLICATION_QUEUE_SPEC.queue;

/** @type {PostgresMessageQueue} */
let postgres_queue;
let queue_seq = 0;

mocha.describe('replication scanner queue', function() {
    this.timeout(120000); // eslint-disable-line no-invalid-this

    mocha.before(function() {
        postgres_queue = new PostgresMessageQueue();
    });

    mocha.afterEach(function() {
        REPLICATION_QUEUE_SPEC.queue = ORIGINAL_REPLICATION_QUEUE_NAME;
        sinon.restore();
    });

    mocha.it('scan enqueues a replicate task and the executor runs execute', async function() {
        const queue = await connect_to_test_queue();
        const stubs = stub_replication_deps();
        const scanner = new_scan_probe(queue);
        scanner.queue_type = MessageQueueType.POSTGRES;
        const original_execute = ReplicationScanner.prototype._execute;
        ReplicationScanner.prototype._execute = async function() {
            return { had_copy_errors: false };
        };
        try {
            const result = { had_work: false, had_errors: false };
            await scanner.scan_rule({
                replication_id: 'rep-1',
                rule: { rule_id: 'rule-1', destination_bucket: 'dst-id' },
            }, result);

            assert.strictEqual(scanner.execute_called, false);
            assert.strictEqual(result.had_work, true);
            assert.strictEqual(stubs.updates.length, 1);
            assert.strictEqual(stubs.updates[0].status.src_cont_token, 'next-src');
            assert.strictEqual(await queue.size(BG_TASK_QUEUES.replication.queue), 1);

            const outcome = await consume_one(queue);

            assert.strictEqual(outcome, CONSUME_RESULT.OK);
            assert.strictEqual(stubs.updates.length, 1);
            assert.strictEqual(await queue.size(BG_TASK_QUEUES.replication.queue), 0);
        } finally {
            ReplicationScanner.prototype._execute = original_execute;
            stubs.restore();
        }
    });

    mocha.it('enqueues replication work to the replication queue and connects without options', async function() {
        const queue = await connect_to_test_queue();
        const stubs = stub_replication_deps();
        const scanner = new_scan_probe(queue);
        scanner.queue_type = MessageQueueType.POSTGRES;
        scanner._can_run = () => true;
        scanner.noobaa_connection = {};
        scanner.scan = async () => {
            const result = { had_work: false, had_errors: false };
            await scanner.scan_rule({
                replication_id: 'rep-1',
                rule: { rule_id: 'rule-1', destination_bucket: 'dst-id' },
            }, result);
            return result;
        };
        const connect_spy = sinon.spy(queue, 'connect');
        try {
            await scanner.run_batch();

            // The producer connects by name and lets connect apply the queue defaults - it passes no options.
            assert.ok(connect_spy.calledOnce);
            assert.strictEqual(connect_spy.firstCall.args[0], BG_TASK_QUEUES.replication.queue);
            assert.strictEqual(connect_spy.firstCall.args[1], undefined);
            assert.strictEqual(await queue.size(BG_TASK_QUEUES.replication.queue), 1);
        } finally {
            stubs.restore();
        }
    });

    mocha.it('nacks a scan task on a copy error and drops it after the retry limit', async function() {
        const queue = await connect_to_test_queue();
        const stubs = stub_replication_deps();
        const original_execute = ReplicationScanner.prototype._execute;
        let calls = 0;
        ReplicationScanner.prototype._execute = async function() {
            calls += 1;
            return { had_copy_errors: true };
        };
        try {
            await replication_utils.enqueue_replication_task(queue, replication_utils.REPLICATION_TASK_TYPE.SCAN, scan_task());
            // With REPLICATION_QUEUE_RETRY_LIMIT at 0 the first nack dead-letters the task, so the handler runs once.
            assert.strictEqual(await consume_one(queue), CONSUME_RESULT.ERROR);
            assert.strictEqual(await consume_one(queue), CONSUME_RESULT.EMPTY);
            assert.strictEqual(calls, 1);
            // The dead-lettered task is gone from the live queue but kept as a dead row.
            assert.strictEqual(await queue.size(BG_TASK_QUEUES.replication.queue), 0);
            assert.strictEqual(await dead_count(BG_TASK_QUEUES.replication.queue), 1);
        } finally {
            ReplicationScanner.prototype._execute = original_execute;
            stubs.restore();
        }
    });

    mocha.it('nacks a replicate task when its buckets are missing', async function() {
        const queue = await connect_to_test_queue();
        const stubs = stub_replication_deps();
        let looked_up = false;
        system_store.data = {
            get_by_id: () => {
                looked_up = true;
                return undefined;
            },
        };
        try {
            await replication_utils.enqueue_replication_task(
                queue, replication_utils.REPLICATION_TASK_TYPE.SCAN, scan_task());
            assert.strictEqual(await consume_one(queue), CONSUME_RESULT.ERROR);
            assert.strictEqual(looked_up, true);
            // retry_limit 0 dead-letters on the first nack, so the task leaves the live queue.
            assert.strictEqual(await queue.size(BG_TASK_QUEUES.replication.queue), 0);
            assert.strictEqual(await dead_count(BG_TASK_QUEUES.replication.queue), 1);
        } finally {
            stubs.restore();
        }
    });

    mocha.it('publishes scan metrics when the chunk finishes', async function() {
        const updates = [];
        const original_report = replication_utils.update_replication_prom_report;
        const original_copy = replication_utils.copy_objects;
        replication_utils.update_replication_prom_report = (_bucket, _id, rule_status, bucket_status) => {
            updates.push({
                writes: rule_status.last_cycle_writes_num,
                total: bucket_status.bucket_last_cycle_total_objects_num,
            });
        };
        replication_utils.copy_objects = async () => ({ num_of_objects: 1, size_of_objects: 10 });
        const scanner = new ReplicationScanner({
            name: 'metrics',
            client: /** @type {nb.APIClient} */ ({}),
        });
        const src_bucket = /** @type {{ name: nb.SensitiveString }} */ ({ name: 'src' });
        const dst_bucket = /** @type {{ name: nb.SensitiveString }} */ ({ name: 'dst' });
        try {
            await scanner._execute(src_bucket, dst_bucket, { a: [{ Size: 10 }] },
                'rep-metrics', 'rule-1', 'tok',
            );
            assert.strictEqual(updates.length, 1);
            assert.strictEqual(updates[0].total, 1);
            assert.strictEqual(updates[0].writes, 1);
            await scanner._execute(src_bucket, dst_bucket, { b: [{ Size: 10 }] },
                'rep-metrics', 'rule-1', 'tok',
            );
            assert.strictEqual(updates.length, 2);
            assert.strictEqual(updates[1].total, 1);
            assert.strictEqual(updates[1].writes, 1);
        } finally {
            replication_utils.update_replication_prom_report = original_report;
            replication_utils.copy_objects = original_copy;
        }
    });

    register_scan_chunking_tests();

    mocha.it('copies in the scanner when the queue type is none', async function() {
        const queue = await connect_to_test_queue();
        const stubs = stub_replication_deps();
        const scanner = new_scan_probe(queue);
        scanner.queue_type = MessageQueueType.NONE;
        try {
            const result = { had_work: false, had_errors: false };
            await scanner.scan_rule({
                replication_id: 'rep-1',
                rule: { rule_id: 'rule-1', destination_bucket: 'dst-id' },
            }, result);
            assert.strictEqual(scanner.execute_called, true);
            assert.strictEqual(result.had_work, true);
            assert.strictEqual(result.had_errors, false);
            assert.strictEqual(stubs.updates.length, 1);
            assert.strictEqual(stubs.updates[0].status.src_cont_token, 'next-src');
            assert.strictEqual(await queue.size(BG_TASK_QUEUES.replication.queue), 0);
        } finally {
            stubs.restore();
        }
    });

    mocha.it('stores the task type on the queued message', async function() {
        const queue = await connect_to_test_queue();
        await replication_utils.enqueue_replication_task(
            queue, replication_utils.REPLICATION_TASK_TYPE.SCAN, scan_task());
        const scan_message = await queue.dequeue(BG_TASK_QUEUES.replication.queue);
        assert.ok(scan_message);
        assert.strictEqual(scan_message.task_type, replication_utils.REPLICATION_TASK_TYPE.SCAN);
    });

    mocha.it('the scan worker rejects a task with no payload', async function() {
        const scanner = new ReplicationScanner({ name: 'reject', client: /** @type {nb.APIClient} */ ({}) });
        await assert.rejects(
            () => scanner.execute(/** @type {nb.QueueMessage} */ ({ payload: undefined })),
            /task payload is missing/,
        );
    });

    mocha.it('drops a versioned copy retry instead of re-copying, but keeps retrying non-versioned and first deliveries', async function() {
        const scanner = new_scan_probe(/** @type {nb.MessageQueueClient} */ ({}));
        const stubs = stub_replication_deps();
        const original_get_replication = replication_store.get_replication_by_id;
        let copied = false;
        scanner._execute = /** @type {typeof scanner._execute} */ (async () => {
            copied = true;
            return { had_copy_errors: false };
        });
        const message = (/** @type {number} */ retry_count, /** @type {boolean} */ sync_versions = false) =>
            (/** @type {nb.QueueMessage} */ ({
                _id: 'm1',
                retry_count,
                payload: {
                    src_bucket_id: 'src', dst_bucket_id: 'dst',
                    replication_id: 'rep-1', rule_id: 'rule-1',
                    keys_diff_map: { copy_keys: { key: [{ VersionId: 'v1' }] }, delete_keys: [] },
                    src_cont_token: '',
                    sync_versions,
                },
            }));
        try {
            // A versioned retry must not replay the diff - the next scan re-diffs by ETag and re-enqueues the rest.
            copied = false;
            await scanner.execute(message(1, true));
            assert.strictEqual(copied, false, 'a versioned retry must not re-copy');

            // First delivery of a versioned task still copies normally.
            copied = false;
            await scanner.execute(message(0, true));
            assert.strictEqual(copied, true, 'first delivery of a versioned task must copy');

            // Non-versioned re-copies are idempotent, so they keep retrying.
            copied = false;
            await scanner.execute(message(1, false));
            assert.strictEqual(copied, true, 'a non-versioned retry must still copy');
        } finally {
            replication_store.get_replication_by_id = original_get_replication;
            stubs.restore();
        }
    });

    mocha.it('the executor nacks a task whose task_type has no worker', async function() {
        const queue = await connect_to_test_queue();
        const stubs = stub_replication_deps();
        try {
            await queue.enqueue(
                BG_TASK_QUEUES.replication.queue, { replication_id: 'rep-1', rule_id: 'rule-1' }, 'UNKNOWN_TASK_TYPE');
            assert.strictEqual(await consume_one(queue), CONSUME_RESULT.ERROR);
            // retry_limit 0 dead-letters the unknown task on the first nack.
            assert.strictEqual(await queue.size(BG_TASK_QUEUES.replication.queue), 0);
            assert.strictEqual(await dead_count(BG_TASK_QUEUES.replication.queue), 1);
        } finally {
            stubs.restore();
        }
    });

    mocha.it('count_live_messages_by_condition counts only live messages matching the rule and excludes dead ones', async function() {
        const queue = await connect_to_test_queue();
        const qname = BG_TASK_QUEUES.replication.queue;
        const SCAN = replication_utils.REPLICATION_TASK_TYPE.SCAN;
        await replication_utils.enqueue_replication_task(queue, SCAN, { replication_id: 'rep-1', rule_id: 'rule-1' });
        await replication_utils.enqueue_replication_task(queue, SCAN, { replication_id: 'rep-1', rule_id: 'rule-1' });
        await replication_utils.enqueue_replication_task(queue, SCAN, { replication_id: 'rep-1', rule_id: 'rule-2' });

        assert.strictEqual(await queue.count_live_messages_by_condition(qname, { replication_id: 'rep-1', rule_id: 'rule-1' }), 2);
        assert.strictEqual(await queue.count_live_messages_by_condition(qname, { replication_id: 'rep-1', rule_id: 'rule-2' }), 1);
        assert.strictEqual(await queue.count_live_messages_by_condition(qname), 3); // empty match counts all live

        // Dead-lettered messages must not count (retry_limit 0 dead-letters on the first nack).
        const claimed = await queue.dequeue(qname);
        assert.ok(claimed);
        await queue.nack(claimed, 'boom');
        assert.strictEqual(await queue.count_live_messages_by_condition(qname, { replication_id: 'rep-1', rule_id: 'rule-1' }), 1);
        assert.strictEqual(await dead_count(qname), 1);
    });

    mocha.it('commits the cursor before enqueuing, so a failed enqueue still advances the cursor', async function() {
        const queue = await connect_to_test_queue();
        const stubs = stub_replication_deps();
        const scanner = new_scan_probe(queue);
        scanner.queue_type = MessageQueueType.POSTGRES;
        const original_enqueue_diff = replication_utils.enqueue_diff;
        replication_utils.enqueue_diff = async () => { throw new Error('enqueue boom'); };
        try {
            await assert.rejects(() => scanner.scan_rule({
                replication_id: 'rep-1',
                rule: { rule_id: 'rule-1', destination_bucket: 'dst-id' },
            }, { had_work: false, had_errors: false }), /enqueue boom/);

            // The cursor was committed before the failed enqueue, so it advanced to the next page.
            assert.strictEqual(stubs.updates.length, 1);
            assert.strictEqual(stubs.updates[0].status.src_cont_token, 'next-src');
            // Nothing was published, so the page's work is simply re-found on the next full cycle.
            assert.strictEqual(await queue.size(BG_TASK_QUEUES.replication.queue), 0);
        } finally {
            replication_utils.enqueue_diff = original_enqueue_diff;
            stubs.restore();
        }
    });

    mocha.it('holds a new cycle while the rule still has live queued messages', async function() {
        const queue = await connect_to_test_queue();
        const stubs = stub_replication_deps();
        const scanner = new_scan_probe(queue);
        scanner.queue_type = MessageQueueType.POSTGRES;
        let diffed = false;
        scanner.get_rule_diff = async () => {
            diffed = true;
            return { keys_diff_map: { key: [{}] }, src_cont_token: 'next-src', dst_cont_token: 'next-dst' };
        };
        try {
            // A message for this rule is already queued from a prior cycle and not yet applied.
            await replication_utils.enqueue_replication_task(
                queue, replication_utils.REPLICATION_TASK_TYPE.SCAN, scan_task());
            assert.strictEqual(await queue.size(BG_TASK_QUEUES.replication.queue), 1);

            const result = { had_work: false, had_errors: false };
            await scanner.scan_rule({
                replication_id: 'rep-1',
                rule: { rule_id: 'rule-1', destination_bucket: 'dst-id', rule_status: { src_cont_token: '' } },
            }, result);

            // The gate short-circuits before diffing or enqueuing, so no duplicate is queued.
            assert.strictEqual(diffed, false);
            assert.strictEqual(await queue.size(BG_TASK_QUEUES.replication.queue), 1);
            // A skip queues no copies, so it is an idle batch (had_work stays false).
            assert.strictEqual(result.had_work, false);
            // The cursor stays at the cycle start so the rule is re-checked next batch.
            assert.strictEqual(stubs.updates.length, 1);
            assert.strictEqual(stubs.updates[0].status.src_cont_token, '');
        } finally {
            stubs.restore();
        }
    });

    mocha.it('does not hold a new cycle when only another rule has queued messages', async function() {
        const queue = await connect_to_test_queue();
        const stubs = stub_replication_deps();
        const scanner = new_scan_probe(queue);
        scanner.queue_type = MessageQueueType.POSTGRES;
        try {
            // Live message belongs to a different rule, so it must not block rule-1.
            await replication_utils.enqueue_replication_task(queue,
                replication_utils.REPLICATION_TASK_TYPE.SCAN, { ...scan_task(), rule_id: 'rule-2' });

            const result = { had_work: false, had_errors: false };
            await scanner.scan_rule({
                replication_id: 'rep-1',
                rule: { rule_id: 'rule-1', destination_bucket: 'dst-id', rule_status: { src_cont_token: '' } },
            }, result);

            // rule-1 proceeds and enqueues its own message (now 2 total: the pre-existing rule-2 plus rule-1).
            assert.strictEqual(await queue.size(BG_TASK_QUEUES.replication.queue), 2);
            assert.strictEqual(
                await queue.count_live_messages_by_condition(BG_TASK_QUEUES.replication.queue, { replication_id: 'rep-1', rule_id: 'rule-1' }), 1);
            assert.strictEqual(result.had_work, true);
        } finally {
            stubs.restore();
        }
    });

    register_cycle_gate_tests();
});

// Unit tests for the cycle gate decision itself (_can_start_fresh_cycle), with a stubbed queue client.
function register_cycle_gate_tests() {
    mocha.describe('cycle gate (_can_start_fresh_cycle)', function() {
        const replication_id = 'rpl-1';
        const rule_id = 'rule-1';
        let scanner;
        let count_live_stub;

        mocha.beforeEach(function() {
            count_live_stub = sinon.stub();
            scanner = new ReplicationScanner({ name: 'gate', client: /** @type {nb.APIClient} */ ({}) });
            scanner.queue_type = MessageQueueType.POSTGRES;
            scanner.mq_client = /** @type {nb.MessageQueueClient} */ (
                /** @type {unknown} */ ({ count_live_messages_by_condition: count_live_stub }));
        });

        mocha.it('cannot start when a fresh cycle begins and the rule still has live messages', async function() {
            count_live_stub.resolves(3);
            const rule = { rule_status: { src_cont_token: '' } };

            assert.strictEqual(await scanner._can_start_fresh_cycle(replication_id, rule_id, rule), false);
            // counts only this rule's live messages.
            sinon.assert.calledWith(count_live_stub, BG_TASK_QUEUES.replication.queue, { replication_id, rule_id });
        });

        mocha.it('can start when a fresh cycle begins and the queue is drained', async function() {
            count_live_stub.resolves(0);
            const rule = { rule_status: { src_cont_token: '' } };

            assert.strictEqual(await scanner._can_start_fresh_cycle(replication_id, rule_id, rule), true);
            sinon.assert.calledOnce(count_live_stub);
        });

        mocha.it('can start and does not query mid-cycle (non-empty cont token)', async function() {
            const rule = { rule_status: { src_cont_token: 'some-key' } };

            assert.strictEqual(await scanner._can_start_fresh_cycle(replication_id, rule_id, rule), true);
            // mid-cycle the cursor advances by key, no key is re-visited, so there is nothing to check.
            sinon.assert.notCalled(count_live_stub);
        });

        mocha.it('can start when there is no rule_status yet (first ever scan)', async function() {
            count_live_stub.resolves(0);

            assert.strictEqual(await scanner._can_start_fresh_cycle(replication_id, rule_id, {}), true);
            sinon.assert.calledOnce(count_live_stub);
        });

        mocha.it('can start and does not query when the queue type is not Postgres', async function() {
            scanner.queue_type = MessageQueueType.NONE;
            const rule = { rule_status: { src_cont_token: '' } };

            assert.strictEqual(await scanner._can_start_fresh_cycle(replication_id, rule_id, rule), true);
            sinon.assert.notCalled(count_live_stub);
        });
    });
}

/**
 * @returns {object}
 */
function scan_task() {
    return {
        replication_id: 'rep-1',
        rule_id: 'rule-1',
        src_bucket_id: 'src-id',
        dst_bucket_id: 'dst-id',
        keys_diff_map: { copy_keys: { key: [{}] }, delete_keys: [] },
        status: { last_cycle_start: 1 },
        src_cont_token: 'next-src',
        dst_cont_token: 'next-dst',
    };
}

function stub_replication_deps() {
    const original_find = replication_utils.find_src_and_dst_buckets;
    const original_update = replication_store.update_replication_status_by_id;
    const original_system_data = system_store.data;
    system_store.data = {
        // Reject a missing id so execute()'s missing-bucket guard is exercised when a payload field is absent.
        get_by_id: id => (id ? { _id: id, name: `${id}-bucket` } : undefined),
    };
    /** @type {Array<{ id: string, rule_id: string, status: { src_cont_token?: string } }>} */
    const updates = [];
    replication_utils.find_src_and_dst_buckets = /** @type {typeof replication_utils.find_src_and_dst_buckets} */ (
        /** @type {unknown} */ (() => ({
            src_bucket: { _id: 'src', name: 'src-bucket' },
            dst_bucket: { _id: 'dst', name: 'dst-bucket' },
        }))
    );
    replication_store.update_replication_status_by_id = async (
        /** @type {string} */ id,
        /** @type {string} */ rule_id,
        /** @type {{ src_cont_token?: string }} */ status,
    ) => {
        updates.push({ id: String(id), rule_id: String(rule_id), status });
    };
    return {
        updates,
        restore() {
            replication_utils.find_src_and_dst_buckets = original_find;
            replication_store.update_replication_status_by_id = original_update;
            system_store.data = original_system_data;
        },
    };
}

/**
 * @param {nb.MessageQueueClient} queue
 * @returns {ReplicationScanner & { execute_called: boolean }}
 */
function new_scan_probe(queue) {
    const scanner = /** @type {ReplicationScanner & { execute_called: boolean }} */ (new ReplicationScanner({
        name: 'scan probe',
        client: /** @type {nb.APIClient} */ ({}),
        mq_client: queue,
    }));
    scanner.execute_called = false;
    scanner.validate_src = async () => true;
    scanner.validate_dst = async () => true;
    scanner.get_rule_diff = async () => ({
        keys_diff_map: { key: [{}] },
        src_cont_token: 'next-src',
        dst_cont_token: 'next-dst',
    });
    scanner._execute = async () => {
        scanner.execute_called = true;
        return { had_copy_errors: false };
    };
    return scanner;
}

/**
 * Connect a fresh real Postgres queue table and point the replication spec at it, so the
 * producers and the executor under test run against the same backend as production.
 * Each test gets its own table, so rows never leak between tests, and afterEach restores the name.
 * @param {{ visibility_ms?: number, retry_limit?: number, dead_retention_ms?: number, retry_delay_ms?: number }} [options]
 *   connect options; defaults to the replication queue defaults (retry_limit 0 dead-letters on the first nack).
 * @returns {Promise<PostgresMessageQueue>}
 */
async function connect_to_test_queue(options) {
    queue_seq += 1;
    const name = `replication_mq_test_${Date.now().toString(36)}_${queue_seq}`;
    await postgres_queue.connect(name, options || REPLICATION_QUEUE_SPEC.defaults);
    REPLICATION_QUEUE_SPEC.queue = name;
    return postgres_queue;
}

/**
 * Count the dead-lettered rows in a queue table (dead_at is set).
 * @param {string} name Queue table name.
 * @returns {Promise<number>}
 */
async function dead_count(name) {
    const res = await db_client.instance().executeSQL(
        `SELECT count(*)::int AS n FROM ${name} WHERE data->'dead_at' IS NOT NULL`,
        [],
    );
    return Number(res.rows[0].n);
}

/**
 * Dequeue one replication message with the background task executor.
 * @param {nb.MessageQueueClient} queue
 * @returns {Promise<typeof CONSUME_RESULT.EMPTY | typeof CONSUME_RESULT.OK | typeof CONSUME_RESULT.ERROR>}
 */
function consume_one(queue) {
    const task_executor = new BgTaskExecutor(/** @type {nb.APIClient} */ ({}));
    task_executor.mq_client = queue;
    // The constructor already built the task handlers (the scan execute closes over a ReplicationScanner).
    return task_executor.consume_message('replication');
}

/**
 * Chunking of a scan page into queue messages.
 * @returns {void}
 */
function register_scan_chunking_tests() {
    mocha.it('keeps the page in one message when the chunk size is not positive', async function() {
        const queue = await connect_to_test_queue();
        const stubs = stub_replication_deps();
        const scanner = new_scan_probe(queue);
        const keys_diff_map = { a: [{}], b: [{}], c: [{}] };
        scanner.queue_type = MessageQueueType.POSTGRES;
        scanner.get_rule_diff = async () => ({
            keys_diff_map,
            src_cont_token: 'next-src',
            dst_cont_token: 'next-dst',
        });
        const chunk_size = config.REPLICATION_QUEUE_OBJECTS_PER_MESSAGE;
        try {
            // Each size is a separate fresh-cycle scan, so give each its own rule_id: a second
            // fresh cycle on the same rule is held back by _can_start_fresh_cycle while the first
            // cycle's message is still live in the queue, which is not what this test exercises.
            for (const size of [-1, 0]) {
                config.REPLICATION_QUEUE_OBJECTS_PER_MESSAGE = size;
                await scanner.scan_rule({
                    replication_id: 'rep-1',
                    rule: { rule_id: `rule-chunk-${size}`, destination_bucket: 'dst-id' },
                }, { had_work: false, had_errors: false });
            }
            assert.strictEqual(await queue.size(BG_TASK_QUEUES.replication.queue), 2);
            for (let i = 0; i < 2; i++) {
                const message = await queue.dequeue(BG_TASK_QUEUES.replication.queue);
                assert.ok(message);
                const payload = /** @type {{ keys_diff_map: { copy_keys: object } }} */ (message.payload);
                assert.strictEqual(Object.keys(payload.keys_diff_map.copy_keys).length, 3);
            }
        } finally {
            config.REPLICATION_QUEUE_OBJECTS_PER_MESSAGE = chunk_size;
            stubs.restore();
        }
    });

    mocha.it('scan enqueues one message per configured number of keys and commits the cursor once', async function() {
        const queue = await connect_to_test_queue();
        const stubs = stub_replication_deps();
        const scanner = new_scan_probe(queue);
        scanner.queue_type = MessageQueueType.POSTGRES;
        const keys_diff_map = {};
        for (let i = 0; i < 120; i++) keys_diff_map[`key-${i}`] = [{}];
        scanner.get_rule_diff = async () => ({
            keys_diff_map,
            src_cont_token: 'next-src',
            dst_cont_token: 'next-dst',
        });
        const chunk_size = config.REPLICATION_QUEUE_OBJECTS_PER_MESSAGE;
        config.REPLICATION_QUEUE_OBJECTS_PER_MESSAGE = 50;
        try {
            await scanner.scan_rule({
                replication_id: 'rep-1',
                rule: { rule_id: 'rule-1', destination_bucket: 'dst-id' },
            }, { had_work: false, had_errors: false });

            assert.strictEqual(await queue.size(BG_TASK_QUEUES.replication.queue), 3);
            assert.strictEqual(stubs.updates.length, 1);
            assert.strictEqual(stubs.updates[0].status.src_cont_token, 'next-src');
            const sizes = [];
            for (let i = 0; i < 3; i++) {
                const message = await queue.dequeue(BG_TASK_QUEUES.replication.queue);
                assert.ok(message);
                const payload = /** @type {{ keys_diff_map: { copy_keys: object } }} */ (message.payload);
                sizes.push(Object.keys(payload.keys_diff_map.copy_keys).length);
            }
            assert.deepStrictEqual(sizes, [50, 50, 20]);
        } finally {
            config.REPLICATION_QUEUE_OBJECTS_PER_MESSAGE = chunk_size;
            stubs.restore();
        }
    });

    mocha.it('enqueues nothing but commits the cursor and marks the target reachable when the diff is empty', async function() {
        const queue = await connect_to_test_queue();
        const stubs = stub_replication_deps();
        const scanner = new_scan_probe(queue);
        scanner.queue_type = MessageQueueType.POSTGRES;
        scanner.get_rule_diff = async () => ({
            keys_diff_map: {},
            src_cont_token: 'next-src',
            dst_cont_token: 'next-dst',
        });
        const original_target_status = replication_utils.update_replication_target_status;
        /** @type {boolean | undefined} */
        let reachable;
        replication_utils.update_replication_target_status = (_rep, _src, _dst, is_reachable) => {
            reachable = is_reachable;
        };
        try {
            await scanner.scan_rule({
                replication_id: 'rep-1',
                rule: { rule_id: 'rule-1', destination_bucket: 'dst-id' },
            }, { had_work: false, had_errors: false });

            assert.strictEqual(await queue.size(BG_TASK_QUEUES.replication.queue), 0);
            assert.strictEqual(stubs.updates.length, 1);
            assert.strictEqual(stubs.updates[0].status.src_cont_token, 'next-src');
            // A fully-synced rule (empty diff) still refreshes its target-reachable metric in queue mode.
            assert.strictEqual(reachable, true);
        } finally {
            replication_utils.update_replication_target_status = original_target_status;
            stubs.restore();
        }
    });

    mocha.it('keeps every version of a key in the same message', async function() {
        const queue = await connect_to_test_queue();
        const stubs = stub_replication_deps();
        const scanner = new_scan_probe(queue);
        const versions = [{ VersionId: 'v1' }, { VersionId: 'v2' }, { VersionId: 'v3' }];
        const keys_diff_map = {
            'obj-a': versions,
            'obj-b': [{ VersionId: 'v1' }],
        };
        scanner.queue_type = MessageQueueType.POSTGRES;
        scanner.get_rule_diff = async () => ({
            keys_diff_map,
            src_cont_token: 'next-src',
            dst_cont_token: 'next-dst',
        });
        const chunk_size = config.REPLICATION_QUEUE_OBJECTS_PER_MESSAGE;
        config.REPLICATION_QUEUE_OBJECTS_PER_MESSAGE = 1;
        try {
            await scanner.scan_rule({
                replication_id: 'rep-1',
                rule: { rule_id: 'rule-1', destination_bucket: 'dst-id', sync_versions: true },
            }, { had_work: false, had_errors: false });

            assert.strictEqual(await queue.size(BG_TASK_QUEUES.replication.queue), 2);
            const pages = [];
            for (let i = 0; i < 2; i++) {
                const message = await queue.dequeue(BG_TASK_QUEUES.replication.queue);
                assert.ok(message);
                const payload = /** @type {{ keys_diff_map: { copy_keys: Record<string, Array<{ VersionId: string }>> } }} */ (
                    message.payload);
                pages.push(payload.keys_diff_map.copy_keys);
            }
            assert.deepStrictEqual(pages[0]['obj-a'], versions);
            assert.strictEqual(Object.keys(pages[0]).length, 1);
            assert.deepStrictEqual(pages[1]['obj-b'], [{ VersionId: 'v1' }]);
            assert.strictEqual(Object.keys(pages[1]).length, 1);
        } finally {
            config.REPLICATION_QUEUE_OBJECTS_PER_MESSAGE = chunk_size;
            stubs.restore();
        }
    });

    mocha.it('chunks by max versions limit while keeping versions of the same key together', function() {
        const { chunk_keys_diff_map } = replication_utils;
        const orig_chunk_size = config.REPLICATION_QUEUE_OBJECTS_PER_MESSAGE;
        const orig_max_versions = config.REPLICATION_QUEUE_MAX_VERSIONS_PER_MESSAGE;
        config.REPLICATION_QUEUE_OBJECTS_PER_MESSAGE = 100;
        config.REPLICATION_QUEUE_MAX_VERSIONS_PER_MESSAGE = 5;

        try {
            const diff_map = {
                'key-1': [{ VersionId: 'v1' }, { VersionId: 'v2' }, { VersionId: 'v3' }],
                'key-2': [{ VersionId: 'v1' }, { VersionId: 'v2' }, { VersionId: 'v3' }],
                'key-3': [{ VersionId: 'v1' }],
            };

            // max_keys = 100, max_versions = 5
            // key-1 (3 versions) -> chunk 1
            // key-2 (3 versions) would make total 6 > 5 -> pushes chunk 1 {key-1}, starts chunk 2 {key-2}
            // key-3 (1 version) -> added to chunk 2 (3 + 1 = 4 <= 5)
            const chunks = chunk_keys_diff_map(diff_map);
            assert.strictEqual(chunks.length, 2);
            assert.deepStrictEqual(Object.keys(chunks[0].copy_keys), ['key-1']);
            assert.deepStrictEqual(Object.keys(chunks[1].copy_keys), ['key-2', 'key-3']);
        } finally {
            config.REPLICATION_QUEUE_OBJECTS_PER_MESSAGE = orig_chunk_size;
            config.REPLICATION_QUEUE_MAX_VERSIONS_PER_MESSAGE = orig_max_versions;
        }
    });

    mocha.it('flushes a key whose versions exceed max_versions into its own chunk', function() {
        const { chunk_keys_diff_map } = replication_utils;
        const orig_chunk_size = config.REPLICATION_QUEUE_OBJECTS_PER_MESSAGE;
        const orig_max_versions = config.REPLICATION_QUEUE_MAX_VERSIONS_PER_MESSAGE;
        config.REPLICATION_QUEUE_OBJECTS_PER_MESSAGE = 100;
        config.REPLICATION_QUEUE_MAX_VERSIONS_PER_MESSAGE = 5;

        try {
            const heavy_versions = Array.from({ length: 10 }, (_, i) => ({ VersionId: `v${i}` }));
            const diff_map = {
                'small-1': [{ VersionId: 'v1' }],
                'heavy-key': heavy_versions,
                'small-2': [{ VersionId: 'v2' }],
            };

            // max_keys = 100, max_versions = 5
            // small-1 (1 version) -> chunk 1
            // heavy-key (10 versions > 5) -> flushes chunk 1 {small-1}, puts heavy-key in chunk 2 and flushes immediately
            // small-2 (1 version) -> chunk 3
            const chunks = chunk_keys_diff_map(diff_map);
            assert.strictEqual(chunks.length, 3);
            assert.deepStrictEqual(Object.keys(chunks[0].copy_keys), ['small-1']);
            assert.deepStrictEqual(Object.keys(chunks[1].copy_keys), ['heavy-key']);
            assert.deepStrictEqual(Object.keys(chunks[2].copy_keys), ['small-2']);
            assert.strictEqual(chunks[1].copy_keys['heavy-key'].length, 10);
        } finally {
            config.REPLICATION_QUEUE_OBJECTS_PER_MESSAGE = orig_chunk_size;
            config.REPLICATION_QUEUE_MAX_VERSIONS_PER_MESSAGE = orig_max_versions;
        }
    });
}
