/* Copyright (C) 2016 NooBaa */
'use strict';

/** @typedef {typeof import('../../../sdk/nb')} nb */

const coretest = require('../../utils/coretest/coretest');
coretest.setup();

const mocha = require('mocha');
const assert = require('assert');
const sinon = require('sinon');

const { PostgresMessageQueue } = require('../../../util/postgres_message_queue');
const replication_utils = require('../../../server/utils/replication_utils');
const system_store = require('../../../server/system_services/system_store').get_instance();
const replication_store = require('../../../server/system_services/replication_store').instance();
const { LogReplicationScanner } = require('../../../server/bg_services/log_replication_scanner');
const { BgTaskExecutor, CONSUME_RESULT } = require('../../../server/bg_services/bg_task_executor');
const { BG_TASK_QUEUES } = require('../../../server/bg_services/bg_queues_utils');
const { MessageQueueType } = require('../../../util/message_queue_client');
const log_parser = require('../../../server/bg_services/replication_log_parser');
const replication_metrics = require('../../../server/bg_services/replication_metrics');

const REPLICATION_QUEUE_SPEC = BG_TASK_QUEUES.replication;
const ORIGINAL_REPLICATION_QUEUE_NAME = REPLICATION_QUEUE_SPEC.queue;

/** @type {PostgresMessageQueue} */
let postgres_queue;
let queue_seq = 0;

mocha.describe('log replication scanner queue', function() {
    this.timeout(120000); // eslint-disable-line no-invalid-this

    mocha.before(function() {
        postgres_queue = new PostgresMessageQueue();
    });

    mocha.afterEach(function() {
        REPLICATION_QUEUE_SPEC.queue = ORIGINAL_REPLICATION_QUEUE_NAME;
        sinon.restore();
    });

    mocha.it('scan_rule enqueues a log task and BgTaskExecutor drains and executes it', async function() {
        const queue = await connect_to_test_queue();
        const stubs = stub_replication_deps();
        const scanner = new LogReplicationScanner({
            name: 'test log scanner',
            client: stubs.client,
            mq_client: queue,
            bg_workers_rpc_client: stubs.client,
        });
        scanner.queue_type = MessageQueueType.POSTGRES;
        scanner.validate_src = async () => true;
        scanner.validate_dst = async () => true;

        let done_called = false;
        sinon.stub(log_parser, 'get_log_candidates').resolves({
            items: [{ key: 'k1', data: { action: 'copy' } }, { key: 'k2', data: { action: 'delete' } }],
            done: async () => { done_called = true; },
        });

        scanner._copy_and_delete_keys_diff = async () => ({
            copy_keys: { k1: [{ VersionId: 'v1', Size: 100 }] },
            delete_keys: ['k2'],
        });

        // Stub copy_objects and delete_objects on LogReplicationScanner prototype so executor uses them
        const original_copy = LogReplicationScanner.prototype.copy_objects;
        const original_delete = LogReplicationScanner.prototype.delete_objects;
        let copied = false;
        let deleted = false;
        LogReplicationScanner.prototype.copy_objects = async function() {
            copied = true;
            return false;
        };
        LogReplicationScanner.prototype.delete_objects = async function() {
            deleted = true;
            return [];
        };

        try {
            const repl = { _id: 'rep-1', rules: [] };
            const rule = {
                rule_id: 'rule-1',
                destination_bucket: 'dst-id',
                sync_versions: false,
                sync_deletions: true,
            };
            const result = { had_work: false, had_errors: false };

            await scanner.scan_rule(repl, rule, result);

            assert.strictEqual(result.had_work, true);
            assert.strictEqual(done_called, true, 'candidates.done() must be called on successful enqueue');
            assert.strictEqual(stubs.log_status_updates.length, 1);
            assert.strictEqual(await queue.size(BG_TASK_QUEUES.replication.queue), 1);

            const outcome = await consume_one(queue);
            assert.strictEqual(outcome, CONSUME_RESULT.OK);
            assert.strictEqual(copied, true, 'copy_objects must be called by executor');
            assert.strictEqual(deleted, true, 'delete_objects must be called by executor');
            assert.strictEqual(await queue.size(BG_TASK_QUEUES.replication.queue), 0);
        } finally {
            LogReplicationScanner.prototype.copy_objects = original_copy;
            LogReplicationScanner.prototype.delete_objects = original_delete;
            stubs.restore();
        }
    });

    mocha.it('enqueue_log_diff chunks keys_diff_map and handles standalone delete keys', async function() {
        const queue = await connect_to_test_queue();
        const stubs = stub_replication_deps();

        try {
            const src_bucket = { _id: 'src-id' };
            const dst_bucket = { _id: 'dst-id' };
            const diff = {
                copy_keys: {
                    'key-1': [{ VersionId: 'v1', Size: 100 }],
                    'key-2': [{ VersionId: 'v2', Size: 200 }],
                },
                delete_keys: ['key-1', 'key-deleted-standalone'],
            };

            await replication_utils.enqueue_log_diff(queue, {
                replication_id: 'rep-1',
                rule_id: 'rule-1',
                src_bucket,
                dst_bucket,
                diff,
                last_cycle_start: Date.now(),
                sync_versions: false,
                sync_deletions: true,
            });

            const size = await queue.size(BG_TASK_QUEUES.replication.queue);
            assert.strictEqual(size, 2, 'should enqueue 1 chunk with copy+colocated delete, and 1 standalone delete chunk');

            const msg1 = await queue.dequeue(BG_TASK_QUEUES.replication.queue);
            assert.strictEqual(msg1.task_type, replication_utils.REPLICATION_TASK_TYPE.LOG);
            assert.deepStrictEqual(msg1.payload.keys_diff_map.delete_keys, ['key-1']);
            assert.strictEqual(Object.keys(msg1.payload.keys_diff_map.copy_keys).length, 2);

            const msg2 = await queue.dequeue(BG_TASK_QUEUES.replication.queue);
            assert.strictEqual(msg2.task_type, replication_utils.REPLICATION_TASK_TYPE.LOG);
            assert.deepStrictEqual(msg2.payload.keys_diff_map.delete_keys, ['key-deleted-standalone']);
            assert.strictEqual(Object.keys(msg2.payload.keys_diff_map.copy_keys).length, 0);
        } finally {
            stubs.restore();
        }
    });

    mocha.it('scan_rule does not advance log marker when enqueue fails', async function() {
        const queue = await connect_to_test_queue();
        const stubs = stub_replication_deps();
        const scanner = new LogReplicationScanner({
            name: 'test log scanner',
            client: stubs.client,
            mq_client: queue,
            bg_workers_rpc_client: stubs.client,
        });
        scanner.queue_type = MessageQueueType.POSTGRES;
        scanner.validate_src = async () => true;
        scanner.validate_dst = async () => true;

        let done_called = false;
        sinon.stub(log_parser, 'get_log_candidates').resolves({
            items: [{ key: 'k1', data: { action: 'copy' } }],
            done: async () => { done_called = true; },
        });
        scanner._copy_and_delete_keys_diff = async () => ({
            copy_keys: { k1: [{ VersionId: 'v1' }] },
            delete_keys: [],
        });

        const orig_enqueue_log_diff = replication_utils.enqueue_log_diff;
        replication_utils.enqueue_log_diff = async () => {
            throw new Error('enqueue failed');
        };

        try {
            const repl = { _id: 'rep-1', rules: [] };
            const rule = { rule_id: 'rule-1', destination_bucket: 'dst-id' };
            const result = { had_work: false, had_errors: false };

            await assert.rejects(() => scanner.scan_rule(repl, rule, result), /enqueue failed/);
            assert.strictEqual(done_called, false, 'candidates.done() must NOT be called if enqueue throws');
            assert.strictEqual(stubs.log_status_updates.length, 0, 'status must NOT be updated if enqueue throws');
        } finally {
            replication_utils.enqueue_log_diff = orig_enqueue_log_diff;
            stubs.restore();
        }
    });

    mocha.it('scan_rule handles empty diff by advancing marker without enqueuing', async function() {
        const queue = await connect_to_test_queue();
        const stubs = stub_replication_deps();
        const scanner = new LogReplicationScanner({
            name: 'test log scanner',
            client: stubs.client,
            mq_client: queue,
            bg_workers_rpc_client: stubs.client,
        });
        scanner.queue_type = MessageQueueType.POSTGRES;
        scanner.validate_src = async () => true;
        scanner.validate_dst = async () => true;

        let done_called = false;
        sinon.stub(log_parser, 'get_log_candidates').resolves({
            items: [{ key: 'k1', data: { action: 'copy' } }],
            done: async () => { done_called = true; },
        });
        scanner._copy_and_delete_keys_diff = async () => ({
            copy_keys: {},
            delete_keys: [],
        });

        try {
            const repl = { _id: 'rep-1', rules: [] };
            const rule = { rule_id: 'rule-1', destination_bucket: 'dst-id' };
            const result = { had_work: false, had_errors: false };

            await scanner.scan_rule(repl, rule, result);

            assert.strictEqual(done_called, true, 'candidates.done() must be called for empty diff');
            assert.strictEqual(stubs.log_status_updates.length, 1);
            assert.strictEqual(await queue.size(BG_TASK_QUEUES.replication.queue), 0, 'nothing should be enqueued');
        } finally {
            stubs.restore();
        }
    });
});

mocha.describe('log replication executor execution & recovery', function() {
    this.timeout(120000); // eslint-disable-line no-invalid-this

    mocha.before(function() {
        postgres_queue = new PostgresMessageQueue();
    });

    mocha.afterEach(function() {
        REPLICATION_QUEUE_SPEC.queue = ORIGINAL_REPLICATION_QUEUE_NAME;
        sinon.restore();
    });

    mocha.it('execute executes deletes only when sync_deletions is true', async function() {
        const queue = await connect_to_test_queue();
        const stubs = stub_replication_deps();
        const scanner = new LogReplicationScanner({
            name: 'test log scanner',
            client: stubs.client,
            mq_client: queue,
            bg_workers_rpc_client: stubs.client,
        });

        let delete_called = false;
        scanner.copy_objects = sinon.stub().resolves(false);
        scanner.delete_objects = sinon.stub().callsFake(async () => {
            delete_called = true;
            return [];
        });

        try {
            // Case 1: sync_deletions is false -> delete_objects should NOT be called
            const msg_no_deletions = {
                _id: 'msg-1',
                retry_count: 0,
                payload: {
                    replication_id: 'rep-1',
                    rule_id: 'rule-1',
                    src_bucket_id: 'src-id',
                    dst_bucket_id: 'dst-id',
                    keys_diff_map: { copy_keys: {}, delete_keys: ['k1'] },
                    last_cycle_start: Date.now(),
                    sync_versions: false,
                    sync_deletions: false,
                },
            };
            await scanner.execute(msg_no_deletions);
            assert.strictEqual(delete_called, false, 'delete_objects must not be called when sync_deletions is false');

            // Case 2: sync_deletions is true -> delete_objects SHOULD be called
            const msg_with_deletions = {
                _id: 'msg-2',
                retry_count: 0,
                payload: {
                    replication_id: 'rep-1',
                    rule_id: 'rule-1',
                    src_bucket_id: 'src-id',
                    dst_bucket_id: 'dst-id',
                    keys_diff_map: { copy_keys: {}, delete_keys: ['k1'] },
                    last_cycle_start: Date.now(),
                    sync_versions: false,
                    sync_deletions: true,
                },
            };
            await scanner.execute(msg_with_deletions);
            assert.strictEqual(delete_called, true, 'delete_objects must be called when sync_deletions is true');
        } finally {
            stubs.restore();
        }
    });

    mocha.it('execute drops versioned retries but executes non-versioned retries and first deliveries', async function() {
        const queue = await connect_to_test_queue();
        const stubs = stub_replication_deps();
        const scanner = new LogReplicationScanner({
            name: 'test log scanner',
            client: stubs.client,
            mq_client: queue,
            bg_workers_rpc_client: stubs.client,
        });
        scanner.copy_objects = sinon.stub().resolves(false);

        const make_msg = (retry_count, sync_versions) => ({
            _id: 'msg-1',
            retry_count,
            payload: {
                replication_id: 'rep-1',
                rule_id: 'rule-1',
                src_bucket_id: 'src-id',
                dst_bucket_id: 'dst-id',
                keys_diff_map: { copy_keys: { 'key-1': [{ VersionId: 'v1' }] }, delete_keys: [] },
                last_cycle_start: Date.now(),
                sync_versions,
                sync_deletions: false,
            },
        });

        try {
            // Versioned retry (retry_count > 0 && sync_versions: true) -> drops
            scanner.copy_objects.resetHistory();
            await scanner.execute(make_msg(1, true));
            assert.strictEqual(scanner.copy_objects.called, false, 'retry of versioned copy should not execute');

            // Versioned first delivery (retry_count === 0 && sync_versions: true) -> copies
            scanner.copy_objects.resetHistory();
            await scanner.execute(make_msg(0, true));
            assert.strictEqual(scanner.copy_objects.called, true, 'first delivery of versioned copy should execute');

            // Non-versioned retry (retry_count > 0 && sync_versions: false) -> copies
            scanner.copy_objects.resetHistory();
            await scanner.execute(make_msg(1, false));
            assert.strictEqual(scanner.copy_objects.called, true, 'non-versioned retry should execute');
        } finally {
            stubs.restore();
        }
    });

    mocha.it('execute throws when src or dst bucket is not found', async function() {
        const queue = await connect_to_test_queue();
        const stubs = stub_replication_deps();
        const scanner = new LogReplicationScanner({
            name: 'test log scanner',
            client: stubs.client,
            mq_client: queue,
            bg_workers_rpc_client: stubs.client,
        });

        try {
            const message = {
                _id: 'msg-1',
                retry_count: 0,
                payload: {
                    replication_id: 'rep-1',
                    rule_id: 'rule-1',
                    src_bucket_id: 'non-existent-src',
                    dst_bucket_id: 'dst-id',
                    keys_diff_map: { copy_keys: { 'key-1': [{ VersionId: 'v1' }] }, delete_keys: [] },
                    last_cycle_start: Date.now(),
                    sync_versions: false,
                    sync_deletions: false,
                },
            };

            await assert.rejects(() => scanner.execute(message), /bucket not found/);
        } finally {
            stubs.restore();
        }
    });

    mocha.it('execute throws on copy error', async function() {
        const queue = await connect_to_test_queue();
        const stubs = stub_replication_deps();
        const scanner = new LogReplicationScanner({
            name: 'test log scanner',
            client: stubs.client,
            mq_client: queue,
            bg_workers_rpc_client: stubs.client,
        });
        scanner.copy_objects = sinon.stub().rejects(new Error('copy failed'));

        try {
            const message = {
                _id: 'msg-1',
                retry_count: 0,
                payload: {
                    replication_id: 'rep-1',
                    rule_id: 'rule-1',
                    src_bucket_id: 'src-id',
                    dst_bucket_id: 'dst-id',
                    keys_diff_map: { copy_keys: { 'key-1': [{ VersionId: 'v1', Size: 100 }] }, delete_keys: [] },
                    last_cycle_start: Date.now(),
                    sync_versions: false,
                    sync_deletions: false,
                },
            };

            let threw = false;
            try {
                await scanner.execute(message);
            } catch (err) {
                threw = true;
                assert(err.message.includes('copy failed'));
            }
            assert(threw, 'execute should throw on copy error');
        } finally {
            stubs.restore();
        }
    });

    mocha.it('drain gate skips a rule with live queue messages', async function() {
        const queue = await connect_to_test_queue();
        const stubs = stub_replication_deps();
        const scanner = new LogReplicationScanner({
            name: 'test log scanner',
            client: stubs.client,
            mq_client: queue,
            bg_workers_rpc_client: stubs.client,
        });
        scanner.queue_type = MessageQueueType.POSTGRES;

        try {
            sinon.stub(queue, 'count_live_messages_by_condition').resolves(5);
            const can_start = await replication_utils.can_start_fresh_queue(scanner.mq_client, scanner.queue_type, 'rep-1', 'rule-1');
            assert.strictEqual(can_start, false, 'drain gate should skip when messages are live');

            queue.count_live_messages_by_condition.resolves(0);
            const can_start2 = await replication_utils.can_start_fresh_queue(scanner.mq_client, scanner.queue_type, 'rep-1', 'rule-1');
            assert.strictEqual(can_start2, true, 'drain gate should allow when queue is drained');
        } finally {
            stubs.restore();
        }
    });

    mocha.it('regression: _copy_and_delete_keys_diff initializes delete_keys with sync_versions and no sync_deletions', async function() {
        const stubs = stub_replication_deps();
        const scanner = new LogReplicationScanner({
            name: 'test log scanner',
            client: stubs.client,
            bg_workers_rpc_client: stubs.client,
        });
        scanner.process_candidates_sync_version = sinon.stub().resolves({
            'k1': [{ VersionId: 'v1' }],
        });
        scanner.copy_objects = sinon.stub().resolves(false);

        try {
            const params = {
                src_bucket: { name: 'src-bucket', _id: 'src-id' },
                dst_bucket: { name: 'dst-bucket', _id: 'dst-id' },
                items: [{ key: 'k1', data: { action: 'copy' } }],
                sync_versions: true,
                sync_deletions: false,
                replication_id: 'rep-1',
            };

            const diff = await scanner._copy_and_delete_keys_diff(params);
            assert.deepStrictEqual(diff.delete_keys, [], 'delete_keys must be an array, not undefined');

            // Should execute without throwing TypeError: Cannot read properties of undefined (reading 'length')
            const exec_res = await scanner._execute({ ...params, rule_id: 'rule-1', diff });
            assert.strictEqual(exec_res.had_copy_errors, false);
        } finally {
            stubs.restore();
        }
    });
});

// ============ Helper functions ============

async function connect_to_test_queue() {
    queue_seq += 1;
    const test_queue = `test_replication_queue_${queue_seq}`;
    REPLICATION_QUEUE_SPEC.queue = test_queue;
    await postgres_queue.connect(test_queue);
    return postgres_queue;
}

function stub_replication_deps() {
    const log_status_updates = [];
    sinon.stub(replication_store, 'update_log_replication_status_by_id')
        .callsFake(async (id, last_cycle_end) => {
            log_status_updates.push({ id, last_cycle_end });
        });

    const stubs = {
        client: {
            replication: {
                copy_objects: sinon.stub().resolves({ num_of_objects: 1, size_of_objects: 100 }),
                delete_objects: sinon.stub().resolves([]),
                update_replication_metrics: sinon.stub().resolves(),
            },
        },
        connection: {
            copyObject: sinon.stub().resolves({}),
            deleteObjects: sinon.stub().resolves({}),
        },
        copy_keys_diff: sinon.stub(replication_utils, 'copy_keys_diff')
            .resolves({ num_of_objects: 1, size_of_objects: 100 }),
        report_rule_metrics: sinon.stub(replication_metrics, 'report_rule_metrics')
            .resolves(),
        get_rule_and_bucket_status: sinon.stub(replication_metrics, 'get_rule_and_bucket_status')
            .returns({
                rule_status: { last_cycle_rule_id: 'rule-1', last_cycle_writes_num: 1,
                    last_cycle_error_writes_num: 0 },
                bucket_status: { bucket_last_cycle_total_objects_num: 1,
                    bucket_last_cycle_replicated_objects_num: 1,
                    bucket_last_cycle_error_objects_num: 0 },
            }),
        count_live: sinon.stub().resolves(0),
        log_status_updates,
    };

    sinon.stub(system_store.data, 'get_by_id')
        .callsFake(id => {
            if (id === 'src-id') return { name: { unwrap: () => 'src-bucket' }, _id: 'src-id' };
            if (id === 'dst-id') return { name: { unwrap: () => 'dst-bucket' }, _id: 'dst-id' };
            return undefined;
        });

    sinon.stub(replication_utils, 'find_src_and_dst_buckets')
        .returns({
            src_bucket: { name: 'src-bucket', _id: 'src-id' },
            dst_bucket: { name: 'dst-bucket', _id: 'dst-id' },
        });

    stubs.restore = () => {
        sinon.restore();
    };

    return stubs;
}

/**
 * Dequeue one replication message with the background task executor.
 * @param {nb.MessageQueueClient} queue
 * @returns {Promise<typeof CONSUME_RESULT.EMPTY | typeof CONSUME_RESULT.OK | typeof CONSUME_RESULT.ERROR>}
 */
function consume_one(queue) {
    const task_executor = new BgTaskExecutor(/** @type {nb.APIClient} */ ({}));
    task_executor.mq_client = queue;
    return task_executor.consume_message('replication');
}

exports.tests = mocha;
