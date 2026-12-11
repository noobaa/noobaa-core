/* Copyright (C) 2016 NooBaa */
/* eslint max-lines-per-function: ["error", 1000] */
'use strict';

// setup coretest first to prepare the env
const coretest = require('../../utils/coretest/coretest');
coretest.setup();

const mocha = require('mocha');
const assert = require('assert');

const config = require('../../../../config');
const MDStore = require('../../../server/object_services/md_store').MDStore;
const db_client = require('../../../util/db_client');
const map_deleter = require('../../../server/object_services/map_deleter');
const map_server = require('../../../server/object_services/map_server');
const system_store = require('../../../server/system_services/system_store').get_instance();
const { ObjectsReclaimer } = require('../../../server/bg_services/objects_reclaimer');

/**
 * Covers the batched object reclaim path and the grace period it rests on.
 *
 * The design has three moving parts and they only make sense together:
 *
 *  - the reclaimer releases a whole batch of objects' mappings per statement,
 *    and queues the chunks that lost their last part instead of deleting them;
 *  - a queued chunk is deleted only once config.RECLAIM_GRACE has passed, and a
 *    deleted object is only picked up once the same grace has passed;
 *  - because of that delay, every liveness check on the upload path can be a
 *    plain read. There are no row locks anywhere in this flow.
 *
 * The tests below are grouped the same way, and the last group is the one that
 * matters most: it drives real uploads against a reclaim in progress.
 *
 * Most of it runs against a private set of tables so the assertions do not
 * depend on anything else in the database. The tests that exercise map_deleter
 * or ObjectsReclaimer have to use MDStore.instance(), since those modules reach
 * for the singleton.
 */
mocha.describe('objects reclaimer - batch', function() {
    this.timeout(300000); // eslint-disable-line no-invalid-this

    const md_store = new MDStore(`_test_reclaim_batch_${Date.now().toString(36)}`);
    const system_id = md_store.make_md_id();
    const bucket_id = md_store.make_md_id();

    let saved_grace;
    mocha.before(function() {
        saved_grace = config.RECLAIM_GRACE;
    });
    mocha.afterEach(function() {
        config.RECLAIM_GRACE = saved_grace;
    });

    // The tests that drive ObjectsReclaimer or map_deleter cannot use the
    // private tables - those modules reach for MDStore.instance() - so they
    // leave fixtures in the shared tables, under ids that belong to no real
    // system, bucket or node.
    //
    // Those rows have to be removed here, because the background workers scan
    // their tables globally with no system filter and would pick them up in a
    // later suite of the same mocha run: agent_blocks_reclaimer takes every
    // deleted-but-unreclaimed block and crashes resolving a node that never
    // existed, and ObjectsReclaimer does the same with their bucket.
    //
    // system_id is minted per run and nothing outside this suite uses it, so
    // deleting by it removes exactly what the suite created.
    mocha.after(async function() {
        const shared = MDStore.instance();
        for (const table of [shared._blocks, shared._parts, shared._multiparts,
            shared._chunks, shared._objects]) {
            await table.deleteMany({ system: system_id });
        }
    });

    //////////////////////
    // fixture builders //
    //////////////////////

    /**
     * An object with one part, one chunk and one block - the smallest thing the
     * reclaimer can be asked to release. The object is created live and deleted
     * afterwards, the way a real one is: the upload guards refuse to attach a
     * mapping to an already-deleted object, so a fixture cannot shortcut that.
     *
     * @param {Object} [opts]
     * @param {MDStore} [opts.store] which table set to write to
     * @param {number} [opts.deleted_millis_ago] how long ago the object was deleted
     * @param {nb.ID} [opts.chunk_id] attach to an existing chunk instead of a new one
     */
    async function make_deleted_object({ store = md_store, deleted_millis_ago = 0, chunk_id } = {}) {
        const obj = await make_live_object({ store });
        const chunk = chunk_id ? { _id: chunk_id } : await make_chunk({ store });
        await store.insert_parts([make_part(store, obj._id, chunk._id)]);
        const deleted = new Date(Date.now() - deleted_millis_ago);
        await store.update_object_by_id(obj._id, { deleted });
        return { obj: { ...obj, deleted }, chunk };
    }

    async function make_live_object({ store = md_store, key_suffix = '' } = {}) {
        const obj = {
            _id: store.make_md_id(),
            system: system_id,
            bucket: bucket_id,
            key: `reclaim_${key_suffix}${Date.now().toString(36)}_${store.make_md_id()}`,
            create_time: new Date(),
            content_type: 'application/octet-stream',
            size: 100,
        };
        await store.insert_object(obj);
        return obj;
    }

    /** a chunk with one block, and a dedup_key so dedup eligibility can be observed */
    async function make_chunk({ store = md_store } = {}) {
        const frag_id = store.make_md_id();
        const digest = Buffer.from(`digest-${store.make_md_id()}`);
        const chunk = {
            _id: store.make_md_id(), system: system_id, bucket: bucket_id,
            size: 100, frag_size: 100, digest, dedup_key: digest,
            frags: [{ _id: frag_id }],
        };
        await store.insert_chunks([chunk]);
        await store.insert_blocks([{
            _id: store.make_md_id(), system: system_id, bucket: bucket_id,
            node: store.make_md_id(), chunk: chunk._id, frag: frag_id, size: 100,
        }]);
        return chunk;
    }

    function make_part(store, obj_id, chunk_id, seq = 0) {
        return {
            _id: store.make_md_id(), system: system_id, bucket: bucket_id,
            obj: obj_id, chunk: chunk_id, start: seq * 100, end: (seq + 1) * 100, seq,
        };
    }

    /**
     * The reclaimer's per-batch mapping work, against the private tables.
     * Mirrors ObjectsReclaimer#_reclaim_mappings, which cannot be called here
     * because it uses the singleton.
     *
     * `stamped` is the call's row count. It also covers multiparts tombstoned
     * for quota, but none of these fixtures carry a quota trigger - that is
     * only set on a strict-quota bucket - so here it is the chunks queued and
     * nothing else. See test_strict_quota for the side that does.
     */
    async function reclaim_mappings(store, obj_ids) {
        const stamped = await store.release_mappings_of_objects(obj_ids);
        return { stamped };
    }

    async function read_chunk(chunk_id, store = md_store) {
        const [row] = await store.find_chunks_by_ids([chunk_id]);
        return row;
    }

    ////////////////////////////////////////////////////////////////////////
    mocha.describe('releasing a batch of objects', function() {

        mocha.it('hard-deletes the parts and multiparts of the whole batch', async function() {
            const a = await make_deleted_object();
            const b = await make_deleted_object();
            const multipart_id = md_store.make_md_id();
            await md_store.insert_multipart({
                _id: multipart_id, system: system_id, bucket: bucket_id,
                obj: a.obj._id, num: 1, size: 100,
            });

            await reclaim_mappings(md_store, [a.obj._id, b.obj._id]);

            // hard-deleted, not tombstoned - nothing has to come back for these
            assert.strictEqual((await md_store.find_all_parts_of_object(a.obj)).length, 0);
            assert.strictEqual((await md_store.find_all_parts_of_object(b.obj)).length, 0);
            await assert.rejects(md_store.find_multipart_by_id(multipart_id),
                'the multipart row is gone, not left as a tombstone');
        });

        mocha.it('queues the chunks instead of deleting them, and keeps the blocks readable',
            async function() {
                const { obj, chunk } = await make_deleted_object();

                await reclaim_mappings(md_store, [obj._id]);

                const row = await read_chunk(chunk._id);
                assert.ok(row.pending_delete, 'the chunk must be queued, not deleted');
                assert.ok(!row.deleted, 'and not deleted yet - the grace has not passed');
                assert.ok(!row.dedup_key,
                    'queuing must drop dedup_key, which is what takes the chunk out of ' +
                    'find_chunks_by_dedup_key so no new upload can dedup against it');
                const blocks = await md_store.find_blocks_of_chunks([chunk._id]);
                assert.ok(blocks.length && blocks.every(b => !b.deleted),
                    'the data stays readable for the whole grace period');
            });

        mocha.it('leaves a chunk that another live object still references', async function() {
            const shared = await make_chunk();
            const going = await make_deleted_object({ chunk_id: shared._id });
            const staying = await make_live_object();
            await md_store.insert_parts([make_part(md_store, staying._id, shared._id)]);

            await reclaim_mappings(md_store, [going.obj._id]);

            const row = await read_chunk(shared._id);
            assert.ok(!row.pending_delete,
                'a chunk still referenced from outside the batch must not be queued');
        });

        mocha.it('queues a shared chunk once the last referencing object goes', async function() {
            const shared = await make_chunk();
            const first = await make_deleted_object({ chunk_id: shared._id });
            const second = await make_deleted_object({ chunk_id: shared._id });

            await reclaim_mappings(md_store, [first.obj._id]);
            assert.ok(!(await read_chunk(shared._id)).pending_delete, 'still held by the second object');

            await reclaim_mappings(md_store, [second.obj._id]);
            assert.ok((await read_chunk(shared._id)).pending_delete, 'now nothing references it');
        });

        mocha.it('de-duplicates a chunk shared inside one batch', async function() {
            const shared = await make_chunk();
            const first = await make_deleted_object({ chunk_id: shared._id });
            const second = await make_deleted_object({ chunk_id: shared._id });

            const { stamped } = await reclaim_mappings(md_store, [first.obj._id, second.obj._id]);

            assert.strictEqual(stamped, 1,
                'the chunk is queued once, not once per object - and it is queued at all: ' +
                'the stamp runs while the batch\'s own parts still exist, so the reference ' +
                'check must not count them');
            assert.ok((await read_chunk(shared._id)).pending_delete);
        });

        mocha.it('does not push the stamp forward when a batch is re-run', async function() {
            const { obj, chunk } = await make_deleted_object();

            await reclaim_mappings(md_store, [obj._id]);
            const first_stamp = (await read_chunk(chunk._id)).pending_delete;

            // the whole flow is idempotent, so a retried batch must not reset the
            // clock - otherwise a chunk could be starved out of the sweep forever
            await reclaim_mappings(md_store, [obj._id]);
            const second_stamp = (await read_chunk(chunk._id)).pending_delete;
            assert.deepStrictEqual(second_stamp, first_stamp);
        });

        mocha.it('also removes mappings an earlier path had only soft-deleted', async function() {
            // An object can reach the reclaimer with some of its rows already
            // tombstoned - delete_object_parts soft-deletes them when a restore
            // expires, for one, and an older version's interrupted reclaim leaves
            // the same state. The batch delete has one DELETE per state so each
            // matches one of the two partial indexes on obj; this is the half
            // that would be easy to forget, and forgetting it would leave the
            // rows behind forever once the object is gone.
            const { obj: fixture, chunk } = await make_deleted_object();
            const obj = /** @type {nb.ObjectMD} */ (/** @type {unknown} */ (fixture));
            await md_store.delete_parts_of_object(obj);
            const multipart_id = md_store.make_md_id();
            await md_store.insert_multipart({
                _id: multipart_id, system: system_id, bucket: bucket_id,
                obj: obj._id, num: 1, size: 100,
            });
            await md_store.delete_multiparts([{ _id: multipart_id }]);
            assert.deepStrictEqual((await md_store.find_deleted_parts_chunk_ids(obj)).map(String),
                [String(chunk._id)], 'precondition: the part is tombstoned, not gone');

            await reclaim_mappings(md_store, [obj._id]);

            assert.strictEqual((await md_store.find_deleted_parts_chunk_ids(obj)).length, 0,
                'the tombstoned parts must be gone too');
            await assert.rejects(md_store.find_multipart_by_id(multipart_id),
                'and the tombstoned multipart');
            assert.ok((await read_chunk(chunk._id)).pending_delete,
                'the chunk of a tombstoned part is queued too - that row was the last ' +
                'record of the link, and the statement just deleted it');
        });

        mocha.it('keeps the parts when the stamp fails - stamp and delete commit together',
            async function() {
                const { obj, chunk } = await make_deleted_object();
                // make any write of pending_delete to the private chunks table fail
                const constraint = `no_stamp_${Date.now().toString(36)}`;
                const chunks_table = md_store._chunks.name;
                await db_client.instance().executeSQL(
                    `ALTER TABLE ${chunks_table} ADD CONSTRAINT ${constraint}` +
                    ` CHECK (NOT data ? 'pending_delete') NOT VALID`, [], { preferred_pool: 'md' });
                try {
                    await assert.rejects(reclaim_mappings(md_store, [obj._id]));
                } finally {
                    await db_client.instance().executeSQL(
                        `ALTER TABLE ${chunks_table} DROP CONSTRAINT ${constraint}`, [], { preferred_pool: 'md' });
                }
                assert.strictEqual((await md_store.find_all_parts_of_object(obj)).length, 1,
                    'the failed stamp must roll the part delete back, or the retry finds ' +
                    'nothing and the chunk is left with no parts and no stamp');
                assert.ok(!(await read_chunk(chunk._id)).pending_delete);

                // and the retry the next cycle makes completes the job
                const { stamped } = await reclaim_mappings(md_store, [obj._id]);
                assert.strictEqual(stamped, 1);
                assert.ok((await read_chunk(chunk._id)).pending_delete);
                assert.strictEqual((await md_store.find_all_parts_of_object(obj)).length, 0);
            });

        mocha.it('handles an empty batch without touching the database', async function() {
            const { stamped } = await reclaim_mappings(md_store, []);
            assert.strictEqual(stamped, 0);
        });

        mocha.it('map_deleter stamps rather than deletes, on the per-object paths too',
            async function() {
                const store = MDStore.instance();
                const { obj, chunk } = await make_deleted_object({ store });

                await map_deleter.delete_object_mappings(obj);

                const row = await read_chunk(chunk._id, store);
                assert.ok(row.pending_delete, 'every path that drops a mapping must queue the chunk');
                assert.ok(!row.deleted, 'no path may delete a chunk without the grace period');
            });
    });

    ////////////////////////////////////////////////////////////////////////
    mocha.describe('the chunk sweep', function() {

        /** queue a chunk with a stamp of the given age */
        async function make_queued_chunk(stamped_millis_ago = 0) {
            const { obj, chunk } = await make_deleted_object();
            await reclaim_mappings(md_store, [obj._id]);
            if (stamped_millis_ago) {
                await md_store.update_chunk_by_id(chunk._id,
                    { pending_delete: new Date(Date.now() - stamped_millis_ago) });
            }
            return chunk;
        }

        mocha.it('returns the queue oldest first, and skips deleted chunks', async function() {
            const older = await make_queued_chunk(60 * 1000);
            const newer = await make_queued_chunk(0);
            const gone = await make_queued_chunk(30 * 1000);
            await md_store.delete_chunks_by_ids([gone._id]);

            const page = await md_store.find_chunks_pending_delete(100);
            const ids = page.map(c => String(c._id));
            assert.ok(ids.includes(String(older._id)) && ids.includes(String(newer._id)));
            assert.ok(!ids.includes(String(gone._id)),
                'a chunk deleted by another path must leave the queue, not sit in it forever');
            assert.ok(ids.indexOf(String(older._id)) < ids.indexOf(String(newer._id)),
                'oldest first, so a backlog drains in order instead of starving');
        });

        mocha.it('deletes the chunk and its blocks together', async function() {
            const chunk = await make_queued_chunk(config.RECLAIM_GRACE + 60 * 1000);

            await md_store.delete_stamped_chunks_and_blocks([chunk._id]);

            const row = await read_chunk(chunk._id);
            assert.ok(row.deleted, 'the chunk is gone');
            assert.ok(!row.pending_delete, 'and leaves the queue');
            assert.ok(!row.dedup_key);
            const blocks = await md_store.find_blocks_of_chunks([chunk._id]);
            assert.ok(blocks.every(b => b.deleted),
                'the blocks go in the same transaction - a crash must never leave ' +
                'live blocks under a deleted chunk');
        });

        /**
         * The page of candidates is read before the delete runs, so the stamp
         * the sweep saw is not necessarily the stamp on the row by then. Both
         * tests below hand the delete a chunk it was told is ripe and that is
         * not, which is exactly what that window produces.
         */

        mocha.it('refuses a chunk whose stamp was replaced by a newer one', async function() {
            // handed back and re-queued since the page was read: it still has
            // "a" stamp, but its own grace has barely started
            const chunk = await make_queued_chunk(config.RECLAIM_GRACE + 60 * 1000);
            await md_store.update_chunk_by_id(chunk._id, { pending_delete: new Date() });

            const rows = await md_store.delete_stamped_chunks_and_blocks([chunk._id]);

            assert.strictEqual(rows, 0, 'ripeness is decided by the statement, not by the caller');
            const row = await read_chunk(chunk._id);
            assert.ok(!row.deleted,
                'an upload that checked this chunk after the re-stamp is still inside its grace');
            const blocks = await md_store.find_blocks_of_chunks([chunk._id]);
            assert.ok(blocks.every(b => !b.deleted), 'and its data must stay readable');
        });

        mocha.it('leaves the blocks alone when the chunk is no longer queued', async function() {
            // handed back to service since the page was read. Addressing the
            // blocks by the ids the caller passed would strip a live chunk of
            // its data - worse than a leak, because nothing goes looking for it
            const chunk = await make_queued_chunk(config.RECLAIM_GRACE + 60 * 1000);
            await md_store.unstamp_chunks([chunk._id]);

            const rows = await md_store.delete_stamped_chunks_and_blocks([chunk._id]);

            assert.strictEqual(rows, 0);
            const row = await read_chunk(chunk._id);
            assert.ok(!row.deleted && !row.pending_delete, 'the chunk is back in service');
            const blocks = await md_store.find_blocks_of_chunks([chunk._id]);
            assert.ok(blocks.length && blocks.every(b => !b.deleted),
                'blocks may only follow a chunk this same statement deleted');
        });

        mocha.it('deletes only the ripe chunks of a mixed batch', async function() {
            const ripe = await make_queued_chunk(config.RECLAIM_GRACE + 60 * 1000);
            const young = await make_queued_chunk(0);

            const rows = await md_store.delete_stamped_chunks_and_blocks([ripe._id, young._id]);

            assert.ok(rows > 0);
            assert.ok((await read_chunk(ripe._id)).deleted);
            assert.ok(!(await read_chunk(young._id)).deleted, 'the young one waits its turn');
            const young_blocks = await md_store.find_blocks_of_chunks([young._id]);
            assert.ok(young_blocks.every(b => !b.deleted),
                'and keeps its blocks - one ripe sibling must not drag it along');
        });

        mocha.it('takes a chunk out of the queue when it has a part again', async function() {
            const chunk = await make_queued_chunk();
            const owner = await make_live_object();
            await md_store.insert_parts([make_part(md_store, owner._id, chunk._id)]);

            await md_store.unstamp_chunks([chunk._id]);

            const row = await read_chunk(chunk._id);
            assert.ok(!row.pending_delete, 'back in service');
            assert.ok(!row.deleted);
            assert.deepStrictEqual(row.dedup_key, row.digest,
                'dedup_key is restored from digest, so the chunk can be deduped against again');
        });

        mocha.it('does not invent a dedup_key for a chunk that has no digest', async function() {
            const obj = await make_live_object();
            const chunk = {
                _id: md_store.make_md_id(), system: system_id, bucket: bucket_id,
                size: 100, frag_size: 100, frags: [{ _id: md_store.make_md_id() }],
            };
            await md_store.insert_chunks([chunk]);
            await md_store.insert_parts([make_part(md_store, obj._id, chunk._id)]);
            await md_store.update_object_by_id(obj._id, { deleted: new Date() });
            await reclaim_mappings(md_store, [obj._id]);

            await md_store.unstamp_chunks([chunk._id]);

            const row = await read_chunk(chunk._id);
            assert.ok(!row.pending_delete);
            assert.ok(!row.dedup_key, 'no digest means no dedup_key to restore');
        });

        mocha.it('does nothing when given nothing', async function() {
            await md_store.unstamp_chunks([]);
            assert.strictEqual(await md_store.delete_stamped_chunks_and_blocks([]), 0);
        });
    });

    ////////////////////////////////////////////////////////////////////////
    mocha.describe('the grace period', function() {

        /**
         * The grace is what replaces row locking in this design, so these are
         * the tests that justify the absence of locks.
         */

        mocha.it('does not pick up an object that was deleted just now', async function() {
            config.RECLAIM_GRACE = 5 * 60 * 1000;
            const { obj } = await make_deleted_object();

            const found = await md_store.find_unreclaimed_objects(100);

            assert.ok(!found.some(o => String(o._id) === String(obj._id)),
                'an upload that just checked this object must have time to commit its ' +
                'parts before the reclaimer may touch it');
        });

        mocha.it('picks the object up once the grace has passed', async function() {
            config.RECLAIM_GRACE = 5 * 60 * 1000;
            const { obj } = await make_deleted_object({ deleted_millis_ago: 10 * 60 * 1000 });

            const found = await md_store.find_unreclaimed_objects(100);

            assert.ok(found.some(o => String(o._id) === String(obj._id)));
        });

        mocha.it('does not delete a chunk that is still inside its grace', async function() {
            config.RECLAIM_GRACE = 5 * 60 * 1000;
            const reclaimer = new ObjectsReclaimer({ name: 'test_grace', client: undefined });
            const store = MDStore.instance();
            const { obj, chunk } = await make_deleted_object({ store });
            await map_deleter.delete_object_mappings(obj);
            assert.ok((await read_chunk(chunk._id, store)).pending_delete, 'precondition: queued');

            await reclaimer.sweep_pending_delete_chunks();

            const row = await read_chunk(chunk._id, store);
            assert.ok(!row.deleted, 'still inside the grace');
            assert.ok(row.pending_delete, 'and still queued for a later cycle');
        });

        mocha.it('deletes the chunk once its grace has passed', async function() {
            const reclaimer = new ObjectsReclaimer({ name: 'test_grace_passed', client: undefined });
            const store = MDStore.instance();
            const { obj, chunk } = await make_deleted_object({ store });
            await map_deleter.delete_object_mappings(obj);

            config.RECLAIM_GRACE = 0;
            await reclaimer.sweep_pending_delete_chunks();

            const row = await read_chunk(chunk._id, store);
            assert.ok(row.deleted, 'the grace has passed, the chunk goes');
            const blocks = await store.find_blocks_of_chunks([chunk._id]);
            assert.ok(blocks.every(b => b.deleted));
        });

        mocha.it('hands a ripe chunk back if it gained a part', async function() {
            const reclaimer = new ObjectsReclaimer({ name: 'test_grace_ref', client: undefined });
            const store = MDStore.instance();
            const { obj, chunk } = await make_deleted_object({ store });
            await map_deleter.delete_object_mappings(obj);
            const owner = await make_live_object({ store });
            await store.insert_parts([make_part(store, owner._id, chunk._id)]);

            config.RECLAIM_GRACE = 0;
            await reclaimer.sweep_pending_delete_chunks();

            const row = await read_chunk(chunk._id, store);
            assert.ok(!row.deleted, 'a chunk in use is never deleted, however ripe its stamp');
            assert.ok(!row.pending_delete, 'and it leaves the queue so later sweeps stop rescanning it');
        });
    });

    ////////////////////////////////////////////////////////////////////////
    mocha.describe('upload guards', function() {

        /**
         * The reclaimer can only be lock-free because the upload paths refuse to
         * attach a mapping to something it has already claimed. These are the
         * checks that make that true, and the reason the whole design holds:
         * a part written onto a reclaimed object can never be collected, since
         * finding one would mean scanning every part row in the system.
         */

        mocha.it('refuses to write to an object that was deleted', async function() {
            const { obj } = await make_deleted_object();
            const live = await make_live_object();

            const dead = await md_store.find_objects_not_writable([obj._id, live._id]);

            assert.deepStrictEqual(dead.map(String), [String(obj._id)]);
        });

        mocha.it('refuses to write to an object that does not exist at all', async function() {
            const missing = md_store.make_md_id();

            const dead = await md_store.find_objects_not_writable([missing]);

            assert.deepStrictEqual(dead.map(String), [String(missing)],
                'a missing row is as unwritable as a deleted one');
        });

        mocha.it('lets an ordinary upload through', async function() {
            const live = await make_live_object();
            assert.deepStrictEqual(await md_store.find_objects_not_writable([live._id]), []);
            assert.deepStrictEqual(await md_store.find_objects_not_writable([]), []);
        });

        mocha.it('refuses to reference a chunk that is queued for deletion', async function() {
            const { obj, chunk } = await make_deleted_object();
            const usable = await make_chunk();
            await reclaim_mappings(md_store, [obj._id]);

            const unusable = await md_store.find_chunks_not_referenceable([chunk._id, usable._id]);

            assert.deepStrictEqual(unusable.map(String), [String(chunk._id)],
                'a copy must not point new parts at a chunk on its way out');
        });

        mocha.it('refuses to reference a chunk that is already deleted or missing', async function() {
            const gone = await make_chunk();
            await md_store.delete_chunks_by_ids([gone._id]);
            const missing = md_store.make_md_id();

            const unusable = await md_store.find_chunks_not_referenceable([gone._id, missing]);

            assert.strictEqual(unusable.length, 2);
        });

        mocha.it('lets an ordinary copy through', async function() {
            const usable = await make_chunk();
            assert.deepStrictEqual(await md_store.find_chunks_not_referenceable([usable._id]), []);
            assert.deepStrictEqual(await md_store.find_chunks_not_referenceable([]), []);
        });

        /**
         * Both guards argue from how long ago something happened, which is only
         * a statement about the primary. A read-only replica may lag by more
         * than the grace, and would then answer "still live" about an object
         * the reclaimer has already finished with. Sending either of these to
         * the replica for speed silently removes the guarantee, so the pool
         * choice is pinned here rather than left to a comment.
         *
         * The sweep's queue read is pinned for a weaker reason - the delete
         * statement re-decides ripeness per row, so a lagging page would only
         * cost a no-op - but it is pinned all the same, because the cost would
         * be paid on every cycle forever and nothing would show it.
         */
        mocha.it('asks the primary, never a replica', async function() {
            /**
             * The pool every find() inside fn resolves to. An omitted
             * preferred_pool is not "no pool" - PostgresTable#get_pool falls
             * back to the table's own pool_key - so the two spellings have to
             * be compared after that fallback, or pinning one of them says
             * nothing about the other.
             */
            async function pools_used(table, fn) {
                const pools = [];
                const original = table.find;
                table.find = function(query, options) {
                    pools.push((options && options.preferred_pool) || table.pool_key);
                    return original.call(this, query, options);
                };
                try {
                    await fn();
                } finally {
                    table.find = original;
                }
                return pools;
            }

            const primary = md_store._postgres_pool;
            assert.notStrictEqual(primary, 'read_only', 'precondition: md_store writes to the primary');

            assert.deepStrictEqual(
                await pools_used(md_store._objects,
                    () => md_store.find_objects_not_writable([md_store.make_md_id()])),
                [primary],
                'the object guard must not read a pool that can lag behind the primary');
            assert.deepStrictEqual(
                await pools_used(md_store._chunks,
                    () => md_store.find_chunks_not_referenceable([md_store.make_md_id()])),
                [primary],
                'nor the chunk guard');
            assert.deepStrictEqual(
                await pools_used(md_store._chunks,
                    () => md_store.find_chunks_pending_delete(1)),
                [primary],
                'nor the sweep, which would otherwise burn a delete statement per ' +
                'cycle on stamps the primary has already cleared');
        });
    });

    ////////////////////////////////////////////////////////////////////////
    mocha.describe('put_mapping guards the chunks it did not write', function() {

        /**
         * A deduped chunk is the one reservation that outlives the request that
         * made it: GetMapping picks it while dedup_key is still set, and the
         * part is written only after the client has finished uploading every
         * other chunk in the batch. Unsetting dedup_key on the stamp stops
         * later lookups, not the one already in flight, so PutMapping has to
         * re-check next to the insert.
         *
         * The stub stands in for nb.Chunk: add_chunks only reaches for
         * dup_chunk_id, _id and parts, and building real ChunkAPI objects here
         * would say nothing extra about the guard.
         */
        function make_chunk_stub({ _id = undefined, dup_chunk_id = undefined } = {}) {
            const part = {
                _id: undefined,
                chunk: undefined,
                set_new_part_id() { this._id = md_store.make_md_id(); },
                set_chunk(chunk_id) { this.chunk = chunk_id; },
                to_db() { return { _id: this._id, chunk: this.chunk, obj: undefined }; },
            };
            return { _id, dup_chunk_id, parts: [part], frags: [] };
        }

        function make_put_mapping(chunks) {
            const put = new map_server.PutMapping({ chunks });
            put.add_chunks();
            return put;
        }

        mocha.it('counts a deduped chunk as one it must check', async function() {
            const dup_chunk_id = md_store.make_md_id();
            const put = make_put_mapping([make_chunk_stub({ dup_chunk_id })]);

            assert.deepStrictEqual(put.new_chunks, [],
                'dedup writes no chunk row - which is why nothing else on this path reads it');
            assert.deepStrictEqual(put.new_parts.map(part => String(part.chunk)), [String(dup_chunk_id)]);
            assert.deepStrictEqual(put.get_existing_chunk_ids().map(String), [String(dup_chunk_id)]);
        });

        mocha.it('leaves out the chunks the same request creates', async function() {
            // derived by subtracting new_chunks from everything referenced, so a
            // request must never end up checking - and rejecting - its own chunk
            const own = { _id: md_store.make_md_id() };
            const put = new map_server.PutMapping({ chunks: [] });
            put.new_chunks.push(/** @type {any} */ (own));
            put.new_parts.push(/** @type {any} */ ({ chunk: own._id }));

            assert.deepStrictEqual(put.get_existing_chunk_ids(), []);
        });

        mocha.it('includes a chunk the rebuild path only adds blocks to', async function() {
            // add_existing_chunk hangs new blocks off a chunk it did not write;
            // if that chunk was swept meanwhile the blocks are orphaned
            const existing_id = md_store.make_md_id();
            const put = new map_server.PutMapping({ chunks: [] });
            put.update_chunk_ids.push(existing_id);

            assert.deepStrictEqual(put.get_existing_chunk_ids().map(String), [String(existing_id)]);
        });

        mocha.it('fails the upload when the dedup target was queued for deletion', async function() {
            const store = MDStore.instance();
            const { obj, chunk } = await make_deleted_object({ store });
            await map_deleter.delete_object_mappings(obj);
            assert.ok((await read_chunk(chunk._id, store)).pending_delete, 'precondition: queued');

            const put = make_put_mapping([make_chunk_stub({ dup_chunk_id: chunk._id })]);

            await assert.rejects(put.check_chunks_referenceable(), /** @param {any} err */ err => {
                // reaches the client as a 500, which S3 clients retry - and the
                // retry finds no dedup_key, so it writes the data fresh. A 404
                // would turn a rare race into a failed upload.
                assert.strictEqual(err.rpc_code, 'INTERNAL_ERROR');
                return true;
            });
        });

        mocha.it('fails the upload when the dedup target is already gone', async function() {
            const store = MDStore.instance();
            const gone = await make_chunk({ store });
            await store.delete_chunks_by_ids([gone._id]);

            const put = make_put_mapping([make_chunk_stub({ dup_chunk_id: gone._id })]);

            await assert.rejects(put.check_chunks_referenceable(), /reclaimed while the upload/);
        });

        mocha.it('lets a healthy dedup hit through', async function() {
            const store = MDStore.instance();
            const usable = await make_chunk({ store });

            const put = make_put_mapping([make_chunk_stub({ dup_chunk_id: usable._id })]);

            await put.check_chunks_referenceable();
        });

        mocha.it('does nothing when the request writes all its own chunks', async function() {
            const put = new map_server.PutMapping({ chunks: [] });
            await put.check_chunks_referenceable();
        });
    });

    ////////////////////////////////////////////////////////////////////////
    mocha.describe('copy_object_mapping guards the source chunks', function() {

        /**
         * Server-side copy is the second path that points new parts at chunks
         * it does not write, and unlike dedup it is not covered by anything in
         * PutMapping - it reaches MDStore#insert_parts directly. The guard
         * therefore has to live in the handler, and this is the test that it
         * is actually wired in rather than only available.
         *
         * This one goes through the real RPC, so its fixtures belong to the
         * coretest system and bucket rather than the suite's private ids: the
         * handler loads the destination upload through the bucket and would
         * reject anything else before reaching the guard.
         */
        const rpc_client = coretest.rpc_client;
        const BUCKET = 'first.bucket';
        let real_system_id;
        let real_bucket_id;
        /** @type {nb.ID[]} */
        const created_object_ids = [];
        /** @type {nb.ID[]} */
        const created_chunk_ids = [];

        mocha.before(async function() {
            const bucket_info = await rpc_client.bucket.read_bucket_sdk_info({ name: BUCKET });
            real_bucket_id = MDStore.instance().make_md_id(String(bucket_info._id));
            real_system_id = system_store.data.systems[0]._id;
        });

        // these rows are under the real system, so the suite-level cleanup -
        // which deletes by the synthetic system_id - will not catch them
        mocha.after(async function() {
            const store = MDStore.instance();
            if (created_object_ids.length) {
                await store._parts.deleteMany({ obj: { $in: created_object_ids } });
                await store._objects.deleteMany({ _id: { $in: created_object_ids } });
            }
            if (created_chunk_ids.length) {
                await store._chunks.deleteMany({ _id: { $in: created_chunk_ids } });
            }
        });

        /** a readable source object in the real bucket, with one part on one chunk */
        async function make_source_object() {
            const store = MDStore.instance();
            const frag_id = store.make_md_id();
            const digest = Buffer.from(`digest-${store.make_md_id()}`);
            const chunk_id = store.make_md_id();
            await store.insert_chunks([{
                _id: chunk_id, system: real_system_id, bucket: real_bucket_id,
                size: 100, frag_size: 100, digest, dedup_key: digest,
                frags: [{ _id: frag_id }],
            }]);
            const obj = {
                _id: store.make_md_id(), system: real_system_id, bucket: real_bucket_id,
                key: `copy-src-${Date.now().toString(36)}-${store.make_md_id()}`,
                create_time: new Date(), content_type: 'application/octet-stream',
                size: 100, num_parts: 1,
            };
            await store.insert_object(obj);
            await store.insert_parts([make_part_in(store, obj._id, chunk_id)]);
            created_object_ids.push(obj._id);
            created_chunk_ids.push(chunk_id);
            return { obj, chunk_id };
        }

        function make_part_in(store, obj_id, chunk_id) {
            return {
                _id: store.make_md_id(), system: real_system_id, bucket: real_bucket_id,
                obj: obj_id, chunk: chunk_id, start: 0, end: 100, seq: 0,
            };
        }

        async function start_upload() {
            const key = `copy-dst-${Date.now().toString(36)}-${MDStore.instance().make_md_id()}`;
            const { obj_id } = await rpc_client.object.create_object_upload({
                bucket: BUCKET, key, content_type: 'application/octet-stream',
            });
            created_object_ids.push(MDStore.instance().make_md_id(obj_id));
            return { obj_id, key };
        }

        mocha.it('refuses a copy whose source chunk is queued for deletion', async function() {
            const { obj: source, chunk_id } = await make_source_object();
            const { obj_id, key } = await start_upload();
            await MDStore.instance().stamp_chunks_pending_delete([chunk_id]);

            await assert.rejects(rpc_client.object.copy_object_mapping({
                bucket: BUCKET, key, obj_id,
                copy_source: { obj_id: String(source._id) },
            }), /** @param {any} err */ err => {
                assert.strictEqual(err.rpc_code, 'NO_SUCH_OBJECT');
                return true;
            });

            // the point of failing is that nothing is written: a part on a
            // chunk the sweep is about to delete would be a silent data loss
            // that no later pass goes looking for
            const parts = await MDStore.instance().find_all_parts_of_object(
                { _id: MDStore.instance().make_md_id(obj_id) });
            assert.strictEqual(parts.length, 0,
                'the destination must not keep a part on a chunk on its way out');
        });

        mocha.it('refuses a copy whose source chunk is already deleted', async function() {
            const { obj: source, chunk_id } = await make_source_object();
            const { obj_id, key } = await start_upload();
            await MDStore.instance().delete_chunks_by_ids([chunk_id]);

            await assert.rejects(rpc_client.object.copy_object_mapping({
                bucket: BUCKET, key, obj_id,
                copy_source: { obj_id: String(source._id) },
            }), /source data was reclaimed/);
        });

        mocha.it('lets an ordinary copy through', async function() {
            const { obj: source } = await make_source_object();
            const { obj_id, key } = await start_upload();

            const res = await rpc_client.object.copy_object_mapping({
                bucket: BUCKET, key, obj_id,
                copy_source: { obj_id: String(source._id) },
            });

            assert.strictEqual(res.num_parts, 1, 'a healthy source still copies');
            const parts = await MDStore.instance().find_all_parts_of_object(
                { _id: MDStore.instance().make_md_id(obj_id) });
            assert.strictEqual(parts.length, 1);
        });
    });

    ////////////////////////////////////////////////////////////////////////
    mocha.describe('end to end', function() {

        mocha.it('releases a batch and leaves no chunk or block behind', async function() {
            const reclaimer = new ObjectsReclaimer({ name: 'test_e2e', client: undefined });
            const store = MDStore.instance();
            const made = [];
            for (let i = 0; i < 3; i++) {
                made.push(await make_deleted_object({ store, deleted_millis_ago: 10 * 60 * 1000 }));
            }

            // one full cycle releases the mappings and queues the chunks, the
            // next deletes them once the grace is out of the way
            config.RECLAIM_GRACE = 5 * 60 * 1000;
            await reclaimer.reclaim_deleted_objects();
            for (const { obj, chunk } of made) {
                assert.strictEqual((await store.find_all_parts_of_object(obj)).length, 0);
                assert.ok((await read_chunk(chunk._id, store)).pending_delete);
                const after = await store.find_object_by_id(obj._id);
                assert.ok(after.reclaimed, 'the object is done');
            }

            config.RECLAIM_GRACE = 0;
            await reclaimer.sweep_pending_delete_chunks();
            for (const { chunk } of made) {
                assert.ok((await read_chunk(chunk._id, store)).deleted, 'chunk collected');
                const blocks = await store.find_blocks_of_chunks([chunk._id]);
                assert.ok(blocks.every(b => b.deleted), 'blocks collected');
            }
        });

        mocha.it('a late part keeps its chunk alive, and the guards stop it being written',
            async function() {
                const reclaimer = new ObjectsReclaimer({ name: 'test_e2e_late', client: undefined });
                const store = MDStore.instance();
                const { obj, chunk } = await make_deleted_object({
                    store, deleted_millis_ago: 10 * 60 * 1000,
                });

                config.RECLAIM_GRACE = 5 * 60 * 1000;
                await reclaimer.reclaim_deleted_objects();

                // the object is retired now, so nothing may attach to it - this is
                // the check that keeps a part from being stranded on it forever
                assert.deepStrictEqual(
                    (await store.find_objects_not_writable([obj._id])).map(String),
                    [String(obj._id)]);
                // and its chunk is queued, so a copy may not point at it either
                assert.deepStrictEqual(
                    (await store.find_chunks_not_referenceable([chunk._id])).map(String),
                    [String(chunk._id)]);

                // if one did land anyway, the sweep hands the chunk back rather
                // than deleting data that is in use
                const owner = await make_live_object({ store });
                await store.insert_parts([make_part(store, owner._id, chunk._id)]);
                config.RECLAIM_GRACE = 0;
                await reclaimer.sweep_pending_delete_chunks();
                const row = await read_chunk(chunk._id, store);
                assert.ok(!row.deleted, 'the part is live, so the chunk stays');
                assert.ok(!row.pending_delete, 'and it leaves the queue');
            });

        mocha.it('run_batch drains the chunk queue with no object left to reclaim',
            async function() {
                // The two halves of a cycle are independent jobs. The sweep
                // drains what *earlier* cycles queued, so wiring it behind
                // "did reclaim_deleted_objects find anything" would strand the
                // queue the moment the object side goes quiet - which is the
                // steady state of a system that is not deleting anything.
                const reclaimer = new ObjectsReclaimer({ name: 'test_run_batch', client: undefined });
                const store = MDStore.instance();
                config.RECLAIM_GRACE = 5 * 60 * 1000;

                // leave the object side with nothing to do, including whatever
                // an earlier suite left in the shared tables
                for (let i = 0; i < 10; i++) {
                    const { had_work } = await reclaimer.reclaim_deleted_objects();
                    if (!had_work) break;
                }
                assert.ok(!(await reclaimer.reclaim_deleted_objects()).had_work,
                    'precondition: no object is waiting to be reclaimed');

                // a chunk queued by an earlier cycle, already past its grace.
                // Its own object was deleted just now, so the object half will
                // not pick that up for another RECLAIM_GRACE either.
                const { obj, chunk } = await make_deleted_object({ store });
                await map_deleter.delete_object_mappings(obj);
                await store.update_chunk_by_id(chunk._id,
                    { pending_delete: new Date(Date.now() - config.RECLAIM_GRACE - 60 * 1000) });

                const delay = await reclaimer.run_batch();

                assert.ok((await read_chunk(chunk._id, store)).deleted,
                    'run_batch must sweep whatever reclaim_deleted_objects found');
                assert.strictEqual(delay, config.OBJECT_RECLAIMER_BATCH_DELAY,
                    'and report the cycle as work, so the next one follows promptly ' +
                    'instead of waiting out the empty delay');
            });
    });
});
