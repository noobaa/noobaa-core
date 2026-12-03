/* Copyright (C) 2016 NooBaa */
'use strict';

const config = require('../../../config');
const dbg = require('../../util/debug_module')(__filename);
const MDStore = require('../object_services/md_store').MDStore;
const system_store = require('../system_services/system_store').get_instance();
const system_utils = require('../utils/system_utils');
const auth_server = require('../common_services/auth_server');
const deep_archive_utils = require('../../util/deep_archive_utils');
const P = require('../../util/promise');

class ObjectsReclaimer {

    constructor({ name, client }) {
        this.name = name;
        this.client = client;
    }

    /**
     * Reclaims deleted objects and returns the delay until the next run.
     * Expired restores and transition source copies are handled by LifecycleReclaimer.
     */
    async run_batch() {
        if (!this._can_run()) return;

        // Two independent jobs per cycle. The second one drains the chunks that
        // earlier cycles queued, so it has to run even when there are no objects
        // left to reclaim.
        const objects = await this.reclaim_deleted_objects();
        const chunks = await this.sweep_pending_delete_chunks();

        const had_errors = objects.had_errors || chunks.had_errors;
        const had_work = objects.had_work || chunks.had_work;
        if (had_errors) return config.OBJECT_RECLAIMER_ERROR_DELAY;
        if (had_work) return config.OBJECT_RECLAIMER_BATCH_DELAY;
        return config.OBJECT_RECLAIMER_EMPTY_DELAY;
    }

    /**
     * Reclaim unreclaimed deleted objects:
     * - STANDARD / tiering: map_deleter, then mark reclaimed.
     * - Incomplete glacier or deep-archive multipart upload (in-progress upload
     *   with an archive upload id): mapping/multipart cleanup, then abort the
     *   archive multipart. If abort fails, the object stays unreclaimed for retry.
     * - Remote archive with restore_status: full map_deleter (local restore copy),
     *   then delete remote keys and mark reclaimed.
     * - Remote archive with unreclaimed transition source: full map_deleter
     *   (local source copy), then delete remote keys and mark reclaimed.
     * - Remote archive without a local copy but with target data
     *   (archive upload id): soft-delete leftover multiparts only, then
     *   delete remote keys and mark reclaimed.
     *   Mapping cleanup must succeed before enqueue so we do not mark reclaimed
     *   while local copies may still remain.
     * @returns {Promise<{ had_work: boolean, had_errors: boolean }>}
     */
    async reclaim_deleted_objects() {
        const unreclaimed_objects = await MDStore.instance().find_unreclaimed_objects(config.OBJECT_RECLAIMER_BATCH_SIZE);
        if (!unreclaimed_objects || !unreclaimed_objects.length) {
            dbg.log0('no objects in "unreclaimed" state. nothing to do');
            return { had_work: false, had_errors: false };
        }

        let had_errors = false;
        dbg.log0('object_reclaimer: starting batch work on objects: ', unreclaimed_objects.map(o => o.key).join(', '));
        const reclaimed_objects_ids = [];
        /** objects whose parts, multiparts and chunks all have to go @type {nb.ID[]} */
        const full_mapping_obj_ids = [];
        /** remote-archive objects with no local copy - only their multiparts go @type {nb.ID[]} */
        const multiparts_only_obj_ids = [];
        /** @type {object[]} */
        const pending_archive_aborts = [];
        /** @type {{ [bucket_id: string]: object[] }} */
        const pending_archive_deletes_by_bucket = {};

        // Sorting pass only - no database work. Each object is placed in the
        // group that decides what happens to its mappings, and the groups are
        // then handled a statement at a time instead of an object at a time.
        for (const obj of unreclaimed_objects) {
            const bucket = system_store.data.get_by_id(obj.bucket);
            const is_remote_data = deep_archive_utils.is_remote_archive_object(obj, bucket);
            const has_local_copy = Boolean(obj.restore_status) || deep_archive_utils.is_transition_source_pending_purge(obj);
            const should_delete_mappings = is_remote_data ? has_local_copy : true;
            const is_md_only_multipart_upload = Boolean(obj.target_data_info?.upload_id);

            if (should_delete_mappings) {
                // a delete marker has no mappings at all, so there is nothing to collect
                if (!obj.delete_marker) full_mapping_obj_ids.push(obj._id);
            } else if (is_remote_data && is_md_only_multipart_upload) {
                multiparts_only_obj_ids.push(obj._id);
            }

            if (is_remote_data) {
                if (obj.upload_started && is_md_only_multipart_upload) {
                    pending_archive_aborts.push(obj);
                } else {
                    (pending_archive_deletes_by_bucket[String(obj.bucket)] ??= []).push(obj);
                }
            } else {
                reclaimed_objects_ids.push(obj._id);
            }
        }

        // These statements are set-based, so a failure here is a database-level
        // failure rather than something one bad object caused: give up on the
        // whole batch and let the next cycle retry it. Every step is idempotent.
        try {
            await this._reclaim_mappings(full_mapping_obj_ids);
            await MDStore.instance().delete_multiparts_of_objects(multiparts_only_obj_ids);
        } catch (err) {
            dbg.error('object_reclaimer: failed deleting mappings for batch, will retry:', err);
            return { had_work: true, had_errors: true };
        }

        if (pending_archive_aborts.length) {
            const abort_result = await this._abort_archive_multiparts(pending_archive_aborts);
            reclaimed_objects_ids.push(...abort_result.reclaimed_ids);
            had_errors = had_errors || abort_result.had_errors;
        }

        if (Object.keys(pending_archive_deletes_by_bucket).length) {
            const archive_result = await this._delete_archived_objects(pending_archive_deletes_by_bucket);
            reclaimed_objects_ids.push(...archive_result.reclaimed_ids);
            had_errors = had_errors || archive_result.had_errors;
        }

        await MDStore.instance().update_objects_by_ids(reclaimed_objects_ids, { reclaimed: new Date() });

        return { had_work: true, had_errors };
    }

    /**
     * Release the mappings of a batch of objects.
     *
     * The chunk ids are read first because the part rows are the only record of
     * which chunks an object used - once they are deleted the link is gone. If
     * the process dies between the read and the stamp those chunks are left with
     * no parts and nothing queuing them; the scrubber stamps partless chunks on
     * its own pass, so they are picked up there rather than leaked.
     *
     * @param {nb.ID[]} obj_ids
     */
    async _reclaim_mappings(obj_ids) {
        if (!obj_ids.length) return;
        const chunk_ids = await MDStore.instance().find_parts_chunk_ids_of_objects(obj_ids);
        await MDStore.instance().delete_mappings_of_objects(obj_ids);
        // Asked after the delete, so the answer is simply "does any part still
        // point here" - a chunk shared with an object outside this batch keeps
        // its remaining parts and stays put.
        const unreferenced = await MDStore.instance().find_parts_unreferenced_chunk_ids(chunk_ids);
        await MDStore.instance().stamp_chunks_pending_delete(unreferenced);
    }

    /**
     * Delete the chunks that have been queued for longer than the grace period,
     * and their blocks.
     *
     * Runs on every cycle, independently of which objects were reclaimed. The
     * page comes off the partial pending_delete index, so this costs nothing
     * when the queue is empty however large the chunks table is.
     *
     * @returns {Promise<{ had_work: boolean, had_errors: boolean }>}
     */
    async sweep_pending_delete_chunks() {
        try {
            const pending = await MDStore.instance().find_chunks_pending_delete(
                config.OBJECT_RECLAIMER_CHUNK_BATCH_SIZE);
            if (!pending.length) return { had_work: false, had_errors: false };

            // A queued chunk that has a part again goes back into service. This
            // should not normally happen - the upload paths refuse to reference
            // a queued chunk - so it is the self-healing half of the design,
            // correcting a chunk that was queued while it was still in use.
            const pending_ids = pending.map(chunk => chunk._id);
            const referenced_ids = await MDStore.instance().find_parts_referenced_chunk_ids(pending_ids);
            await MDStore.instance().unstamp_chunks(referenced_ids);

            // Of what is left, delete the ones whose grace has run out. The rest
            // stay queued and come back on a later cycle, still oldest first.
            const referenced = new Set(referenced_ids.map(String));
            const ripe_before = Date.now() - config.RECLAIM_GRACE;
            const ripe_ids = pending
                .filter(chunk => !referenced.has(String(chunk._id)))
                .filter(chunk => chunk.pending_delete.getTime() <= ripe_before)
                .map(chunk => chunk._id);
            if (!ripe_ids.length) return { had_work: referenced_ids.length > 0, had_errors: false };

            dbg.log0('object_reclaimer: deleting chunks past the grace period', ripe_ids.length);
            await MDStore.instance().delete_stamped_chunks_and_blocks(ripe_ids);
            return { had_work: true, had_errors: false };
        } catch (err) {
            dbg.error('object_reclaimer: chunk sweep failed, will retry:', err);
            return { had_work: true, had_errors: true };
        }
    }

    _can_run() {
        if (!system_store.is_finished_initial_load) {
            dbg.log0('ObjectsReclaimer: system_store did not finish initial load');
            return false;
        }

        const system = system_store.data.systems[0];
        if (!system || system_utils.system_in_maintenance(system._id)) return false;

        return true;
    }

    ////////////////////////
    // DEEP ARCHIVE UTILS //
    ////////////////////////

    /**
     * Per bucket, deletes archive keys via archive_api.
     * @param {{ [bucket_id: string]: object[] }} pending_archive_deletes_by_bucket
     * @returns {Promise<{ reclaimed_ids: object[], had_errors: boolean }>}
     */
    async _delete_archived_objects(pending_archive_deletes_by_bucket) {
        const system = system_store.data.systems[0];
        const auth_token = auth_server.make_auth_token({
            system_id: system._id,
            account_id: system.owner._id,
            role: 'admin',
        });
        const reclaimed_ids = [];
        let had_errors = false;

        await P.all(Object.entries(pending_archive_deletes_by_bucket).map(async ([bucket_id, objects]) => {
            try {
                const objects_to_delete = objects.map(obj => ({ obj_id: obj._id, key: obj.key }));
                const result = await this.client.archive.delete_archive_objects({ bucket_id, objects: objects_to_delete }, { auth_token });
                reclaimed_ids.push(...result.reclaimed_ids);
                had_errors = had_errors || result.had_errors;
            } catch (err) {
                dbg.error(`failed deleting archived objects for bucket ${bucket_id}:`, err);
                had_errors = true;
            }
        }));

        return { reclaimed_ids, had_errors };
    }

    /**
     * Abort incomplete archive MPUs. Failed aborts stay unreclaimed for retry.
     * @param {object[]} objects
     * @returns {Promise<{ reclaimed_ids: object[], had_errors: boolean }>}
     */
    async _abort_archive_multiparts(objects) {
        const system = system_store.data.systems[0];
        const auth_token = auth_server.make_auth_token({ system_id: system._id, account_id: system.owner._id, role: 'admin' });
        const reclaimed_ids = [];
        let had_errors = false;
        await P.map_with_concurrency(config.OBJECT_RECLAIMER_ABORT_CONCURRENCY, objects, async obj => {
            if (await this._abort_archive_multipart(obj, auth_token)) {
                reclaimed_ids.push(obj._id);
            } else {
                had_errors = true;
            }
        });
        return { reclaimed_ids, had_errors };
    }

    /**
     * Abort an incomplete archive MPU on the namespace resource.
     * @param {nb.ObjectMD} obj
     * @param {string} auth_token
     * @returns {Promise<boolean>} true if abort succeeded
     */
    async _abort_archive_multipart(obj, auth_token) {
        const upload_id = obj.target_data_info.upload_id;
        if (!upload_id) return true;
        try {
            await this.client.archive.abort_archive_multipart_upload({ bucket_id: obj.bucket, obj_id: obj._id, upload_id }, { auth_token });
            return true;
        } catch (err) {
            dbg.error(`object_reclaimer: failed to abort archive MPU for ${obj.key}`, { obj_id: obj._id, upload_id, storage_class: obj.storage_class }, err);
            return false;
        }
    }
}


exports.ObjectsReclaimer = ObjectsReclaimer;
