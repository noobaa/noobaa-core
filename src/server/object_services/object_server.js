/* Copyright (C) 2016 NooBaa */
/*eslint max-lines: ["error", 3100]*/
'use strict';

require('../../util/fips');

const _ = require('lodash');
const os = require('os');
const util = require('util');
const mime = require('mime-types');
const crypto = require('crypto');
const assert = require('assert');
const glob_to_regexp = require('glob-to-regexp');

const P = require('../../util/promise');
const dbg = require('../../util/debug_module')(__filename);
const { MDStore, make_md_id } = require('./md_store');
const LRUCache = require('../../util/lru_cache');
const size_utils = require('../../util/size_utils');
const time_utils = require('../../util/time_utils');
const addr_utils = require('../../util/addr_utils');
const { RpcError } = require('../../rpc');
const db_client = require('../../util/db_client');
const Dispatcher = require('../notifications/dispatcher');
const http_utils = require('../../util/http_utils');
const map_server = require('./map_server');
const map_reader = require('./map_reader');
const map_deleter = require('./map_deleter');
const cloud_utils = require('../../util/cloud_utils');
const system_utils = require('../utils/system_utils');
const nodes_client = require('../node_services/nodes_client');
const system_store = require('../system_services/system_store').get_instance();
const { BucketStatsStore } = require('../analytic_services/bucket_stats_store');
const { EndpointStatsStore } = require('../analytic_services/endpoint_stats_store');
const { IoStatsStore } = require('../analytic_services/io_stats_store');
const { ChunkAPI } = require('../../sdk/map_api_types');
const config = require('../../../config');
const CONSTANTS = require('../../common/constants');
const Quota = require('../system_services/objects/quota');
const quota_usage_cache = require('./quota_usage_cache');
const { STORAGE_CLASS_STANDARD, GLACIER_STORAGE_CLASSES } = require('../../endpoint/s3/s3_utils');
const { is_expired_restore_pending_purge, is_transition_source_pending_purge } = require('../../util/deep_archive_utils');
const checksum_utils = require('../../util/checksum_utils');

// short living cache for objects
// the purpose is to reduce hitting the DB many many times per second during upload/download.
const object_md_cache = new LRUCache({
    name: 'ObjectMDCache',
    max_usage: 1000,
    expiry_ms: 1000, // 1 second of blissful ignorance
    load: function(id_str) {
        const obj_id = MDStore.instance().make_md_id(id_str);
        return MDStore.instance().find_object_by_id(obj_id);
    }
});

/**
 *
 * create_object_upload
 *
 */
async function create_object_upload(req) {
    dbg.log1('create_object_upload:', req.rpc_params);
    throw_if_maintenance(req);
    load_bucket(req);
    check_quota(req.bucket);
    // Glacier/Deep Archive objects are unreadable without an archive target and restore path.
    if (config.ARCHIVE_POLICY_STORAGE_CLASS_CHECK_ENABLED && GLACIER_STORAGE_CLASSES.includes(req.rpc_params.storage_class) &&
            !req.bucket.archive_policy?.deep_archive_resource) {
        throw new RpcError('INVALID_STORAGE_CLASS',
            `The storage class you specified is not valid. ${req.rpc_params.storage_class} requires the bucket to have an archive policy.`);
    }

    const encryption = _get_encryption_for_object(req);
    const obj_id = MDStore.instance().make_md_id();
    const info = {
        _id: obj_id,
        system: req.system._id,
        bucket: req.bucket._id,
        key: req.rpc_params.key,
        content_type: req.rpc_params.content_type ||
            mime.lookup(req.rpc_params.key) ||
            'application/octet-stream',
        tagging: req.rpc_params.tagging,
        storage_class: req.rpc_params.storage_class,
        target_data_info: req.rpc_params.target_data_info,
        encryption
    };

    if (req.rpc_params.complete_upload) {
        if (!req.rpc_params.size || req.rpc_params.size < 0) {
            throw new RpcError('INVALID_REQUEST', 'valid size must be provided when using complete_upload');
        }
        if (!req.rpc_params.etag) {
            throw new RpcError('INVALID_REQUEST', 'etag must be provided when using complete_upload');
        }
        if (!req.rpc_params.last_modified_time) {
            throw new RpcError('INVALID_REQUEST', 'last_modified_time must be provided when using complete_upload');
        }
        info.etag = req.rpc_params.etag;
        info.last_modified_time = new Date(req.rpc_params.last_modified_time);
    } else {
        info.upload_size = 0;
        info.upload_started = obj_id;
    }

    if (req.bucket.namespace && req.bucket.namespace.caching) {
        info.cache_last_valid_time = new Date();
    }

    const lock_settings = calc_retention(req);
    if (lock_settings) info.lock_settings = lock_settings;

    if (req.rpc_params.size >= 0) info.size = req.rpc_params.size;
    if (req.rpc_params.md5_b64) info.md5_b64 = req.rpc_params.md5_b64;
    if (req.rpc_params.sha256_b64) info.sha256_b64 = req.rpc_params.sha256_b64;
    checksum_utils.assign_checksum_fields(info, checksum_utils.algorithm_only_params(req.rpc_params.checksum_params));

    if (req.rpc_params.xattr) {
        // translating xattr names to valid mongo property names which do not allow dots
        // we use `@` since it is not a valid char in HTTP header names
        info.xattr = _.mapKeys(req.rpc_params.xattr, (v, k) => k.replace(/\./g, '@'));
    }

    if (req.rpc_params.content_encoding) {
        info.content_encoding = req.rpc_params.content_encoding;
    }

    const tier = req.bucket.tiering && await map_server.select_tier_for_write(req.bucket);
    if (tier && tier.storage_class && tier.storage_class !== STORAGE_CLASS_STANDARD) {
        info.storage_class = tier.storage_class;
    }

    // for now we defer put mapping only for simple uploads and when versioning is disabled
    // This should work the same for versioned buckets, but out of scope for now.
    // TODO: revisit for versioned buckets
    const defer_put_mapping = Boolean(
        req.rpc_params.defer_put_mapping &&
        !req.rpc_params.complete_upload &&
        (!req.bucket.versioning || req.bucket.versioning === 'DISABLED')
    );
    if (is_strict_quota(req.bucket)) {
        await check_strict_quota_usage(req.bucket, req.rpc_params.key, info.size, 1);
        info.triggers = ["quota"];
    }
    if (!defer_put_mapping) {
        await MDStore.instance().insert_object(info);
        object_md_cache.put_in_cache(String(info._id), info);
    }

    return {
        obj_id: info._id,
        bucket_id: req.bucket._id,
        tier_id: tier?._id,
        chunk_split_config: req.bucket.tiering ? req.bucket.tiering.chunk_split_config : {},
        chunk_coder_config: req.bucket.tiering ? tier.chunk_config.chunk_coder_config : {},
        encryption,
        bucket_master_key_id: (req.bucket.master_key_id.disabled === false && req.bucket.master_key_id._id) || undefined,
        deferred_object_md: defer_put_mapping ? info : undefined,
    };
}

function _get_encryption_for_object(req) {
    const bucket_encryption = req.bucket.encryption;
    const requested_encryption = req.rpc_params.encryption;
    if (requested_encryption) return requested_encryption; // TODO: Should omit key => _.omit(requested_encryption, 'key_b64');
    if (bucket_encryption) return bucket_encryption;
}

/**
 *
 * put_object_tagging
 *
 */
async function put_object_tagging(req) {
    dbg.log1('put_object_tagging:', req.rpc_params);
    throw_if_maintenance(req);
    load_bucket(req);
    const obj = await find_object_md(req);
    const info = get_object_info(obj);

    await MDStore.instance().update_object_by_id(
        obj._id, { tagging: req.rpc_params.tagging }, undefined, undefined
    );

    return {
        version_id: info.version_id
    };
}

/**
 *
 * get_object_tagging
 *
 */
async function get_object_tagging(req) {
    dbg.log1('get_object_tagging:', req.rpc_params);
    load_bucket(req);

    const obj = await find_object_md(req);
    const info = get_object_info(obj);

    return {
        tagging: info.tagging,
        version_id: info.version_id
    };
}

/**
 *
 * delete_object_tagging
 *
 */
async function delete_object_tagging(req) {
    dbg.log1('delete_object_tagging:', req.rpc_params);
    throw_if_maintenance(req);
    load_bucket(req);

    const obj = await find_object_md(req);
    const info = get_object_info(obj);

    await MDStore.instance().update_object_by_id(
        obj._id, undefined, { 'tagging': 1 }, undefined
    );

    return {
        version_id: info.version_id,
    };
}

function calc_retention(req) {
    dbg.log1('calc_retention:', req.rpc_params);
    let obj_settings = req.rpc_params.lock_settings;

    if (!obj_settings) {
        const retention_conf = get_default_lock_config(req.bucket);
        if (!retention_conf) return;

        const today = new Date();
        const retain_until_date = retention_conf.days ? new Date(today.setDate(today.getDate() + retention_conf.days)) :
            new Date(today.setFullYear(today.getFullYear() + retention_conf.years));

        obj_settings = { retention: { mode: retention_conf.mode, retain_until_date } };

    } else if (obj_settings.retention && obj_settings.retention.retain_until_date) {
        obj_settings.retention.retain_until_date = new Date(obj_settings.retention.retain_until_date);
    }
    return obj_settings;
}

function get_default_lock_config(bucket) {
    dbg.log1('get_default_lock_config:', bucket.object_lock_configuration);
    const bucket_info = bucket.object_lock_configuration;
    if (!bucket_info) {
        return;
    }
    if (bucket_info.object_lock_enabled !== 'Enabled') {
        return;
    }
    if (bucket_info.rule) return bucket_info.rule.default_retention;
}
/**
 *
 * get_object_legal_hold
 *
 */

async function get_object_legal_hold(req) {
    dbg.log1('get_object_legal_hold:', req.rpc_params);
    load_bucket(req);
    const obj = await find_object_md(req);
    const info = get_object_info(obj, { role: req.role });

    if (req.role !== 'admin') {
        throw new RpcError('UNAUTHORIZED');
    }
    if (!info.lock_settings || !info.lock_settings.legal_hold) {
        throw new RpcError('INVALID_REQUEST');
    }
    return {
        legal_hold: { status: info.lock_settings.legal_hold.status }
    };
}
/**
 *
 * put_object_legal_hold
 *
 */
async function put_object_legal_hold(req) {
    dbg.log1('put_object_legal_hold:', req.rpc_params);
    throw_if_maintenance(req);
    load_bucket(req);
    const obj = await find_object_md(req);
    const info = get_object_info(obj, { role: req.role });

    let retention;

    if (req.role !== 'admin') {
        throw new RpcError('UNAUTHORIZED');
    }
    if (!req.bucket.object_lock_configuration || req.bucket.object_lock_configuration.object_lock_enabled !== 'Enabled') {
        throw new RpcError('INVALID_REQUEST');
    }
    if (info.lock_settings && info.lock_settings.retention) {
        retention = {
            mode: info.lock_settings.retention.mode,
            retain_until_date: info.lock_settings.retention.retain_until_date,
        };
    }
    await MDStore.instance().update_object_by_id(
        obj._id, {
            lock_settings: {
                legal_hold: {
                    status: req.params.legal_hold.status
                },
                retention,
            }
        }, undefined, undefined
    );

}
/**
 *
 * get_object_retention
 *
 */
async function get_object_retention(req) {
    dbg.log1('get_object_retention:', req.rpc_params);
    load_bucket(req);
    const obj = await find_object_md(req);
    const info = get_object_info(obj, { role: req.role });

    if (req.role !== 'admin') {
        throw new RpcError('UNAUTHORIZED');
    }
    if (!req.bucket.object_lock_configuration || req.bucket.object_lock_configuration.object_lock_enabled !== 'Enabled') throw new RpcError('INVALID_REQUEST');
    if (!info.lock_settings || !info.lock_settings.retention) throw new RpcError('NO_SUCH_OBJECT_LOCK_CONFIGURATION');

    return {
        retention: {
            retain_until_date: new Date(info.lock_settings.retention.retain_until_date).getTime(),
            mode: info.lock_settings.retention.mode
        }
    };
}

/**
 * put_object_retention
 */
async function put_object_retention(req) {
    dbg.log1('put_object_retention:', req.rpc_params);
    throw_if_maintenance(req);
    load_bucket(req);
    const obj = await find_object_md(req);
    const current_lock = obj.lock_settings;
    if (!req.bucket.object_lock_configuration || req.bucket.object_lock_configuration.object_lock_enabled !== 'Enabled') {
        throw new RpcError('INVALID_REQUEST');
    }
    const new_retention = req.rpc_params.retention;
    const is_clear = !new_retention.mode && !new_retention.retain_until_date;
    const current_retention = current_lock?.retention;
    _throw_if_retention_update_forbidden({
        key: obj.key,
        obj_id: obj._id,
        current_retention,
        new_retention: is_clear ? undefined : new_retention,
        bypass_governance: Boolean(req.rpc_params.bypass_governance),
    });
    const legal_hold_status = current_lock?.legal_hold?.status;
    const legal_hold = legal_hold_status ? { status: legal_hold_status } : undefined;
    if (is_clear) {
        if (legal_hold) {
            await MDStore.instance().update_object_by_id(
                obj._id, { lock_settings: { legal_hold } }, undefined, undefined
            );
        } else {
            await MDStore.instance().update_object_by_id(
                obj._id, undefined, { lock_settings: 1 }, undefined
            );
        }
        return;
    }
    await MDStore.instance().update_object_by_id(
        obj._id, {
            lock_settings: {
                retention: {
                    mode: new_retention.mode,
                    retain_until_date: new_retention.retain_until_date,
                },
                legal_hold,
            }
        }, undefined, undefined
    );
}

function _throw_if_retention_update_forbidden({ key, obj_id, current_retention, new_retention, bypass_governance } = {}) {
    if (!current_retention) return;
    const current_retain_until = new Date(current_retention.retain_until_date);
    const log_ctx = { key, obj_id, current_retention, new_retention };
    // Active COMPLIANCE cannot change mode, even when retain-until stays the same or extends.
    if (new_retention &&
        current_retention.mode === 'COMPLIANCE' &&
        current_retain_until > new Date() &&
        new_retention.mode !== 'COMPLIANCE') {
        dbg.error('put object retention failed: cannot change active COMPLIANCE mode', log_ctx);
        throw new RpcError('OBJECT_LOCKED',
            'Access Denied because object protected by object lock.');
    }
    const date_shortened = !new_retention ||
        new Date(new_retention.retain_until_date) < current_retain_until;
    if (!date_shortened) return;
    if ((current_retention.mode === 'GOVERNANCE' && !bypass_governance) ||
        current_retention.mode === 'COMPLIANCE') {
        dbg.error('put object retention failed due object retention mode', log_ctx);
        throw new RpcError('OBJECT_LOCKED',
            'Access Denied because object protected by object lock.');
    }
}

const ZERO_SIZE_ETAG = crypto.createHash('md5').digest('hex');

/**
 * complete_object_upload
 * Multipart: resequence parts from multiple multiparts, then same completion as before.
 * Simple: no _complete_object_parts; DISABLED uses a single-CTE path in complete_simple_upload_disabled.
 */
async function complete_object_upload(req) {
    throw_if_maintenance(req);
    if (req.rpc_params.multiparts) {
        return _complete_multipart_upload(req);
    }
    return _complete_simple_upload(req);
}

async function _complete_multipart_upload(req) {
    const set_updates = {};
    const unset_updates = {
        upload_size: 1,
        upload_started: 1,
    };
    const obj = await find_cached_object_upload(req);
    if (req.rpc_params.size !== obj.size) {
        if (obj.size >= 0) {
            throw new RpcError('BAD_SIZE',
                `size on complete object (${
                            req.rpc_params.size
                        }) differs from create object (${
                            obj.size
                        })`);
        }
    }
    if (req.rpc_params.md5_b64 && req.rpc_params.md5_b64 !== obj.md5_b64) {
        if (obj.md5_b64) {
            throw new RpcError('BAD_DIGEST_MD5',
                'md5 on complete object differs from create object', {
                    client: req.rpc_params.md5_b64,
                    server: obj.md5_b64,
                });
        }
        set_updates.md5_b64 = req.rpc_params.md5_b64;
    }
    if (req.rpc_params.sha256_b64 && req.rpc_params.sha256_b64 !== obj.sha256_b64) {
        if (obj.sha256_b64) {
            throw new RpcError('BAD_DIGEST_SHA256',
                'sha256 on complete object differs from create object', {
                    client: req.rpc_params.sha256_b64,
                    server: obj.sha256_b64,
                });
        }
        set_updates.sha256_b64 = req.rpc_params.sha256_b64;
    }
    if (is_strict_quota(req.bucket)) {
        // Those part sizes are already in quotausages. Completing the object
        // adds one object and leaves the bytes on the part rows. Deleting the
        // object is what releases data.size.
        await quota_usage_cache.check_quota_usage(req.bucket, { objects: 1 });
    }
    if (obj.triggers?.includes('quota')) {
        // Part bytes are posted by the objectmultiparts quota trigger.
        set_updates.multipart_upload = true;
    }

    const map_res = await _complete_object_multiparts(obj, req.rpc_params.multiparts);

    // Target-namespace MPU parts have no NB chunk mappings (target_data_info.upload_id set on create).
    // Still validates part list / clears uncommitted / soft-deletes unused via map_res.
    // Size comes from rpc (required) — do not compare against map_res.size.
    // num_parts stays map_res.num_parts (0): that field counts NB chunk parts, not S3 MPU parts.
    const md_only = Boolean(obj.target_data_info?.upload_id);
    if (md_only) {
        if (!(req.rpc_params.size >= 0)) {
            throw new RpcError('BAD_SIZE', 'archive multipart complete requires size');
        }
        set_updates.size = req.rpc_params.size;
    } else {
        if (req.rpc_params.size !== map_res.size) {
            if (req.rpc_params.size >= 0) {
                throw new RpcError('BAD_SIZE',
                    `size on complete object (${
                                req.rpc_params.size
                            }) differs from parts (${
                                map_res.size
                            })`);
            }
        }
        set_updates.size = map_res.size;
    }
    set_updates.num_parts = map_res.num_parts;
    if (req.rpc_params.etag) {
        set_updates.etag = req.rpc_params.etag;
    } else if (map_res.size === 0) {
        set_updates.etag = ZERO_SIZE_ETAG;
    } else if (map_res.multipart_etag) {
        set_updates.etag = map_res.multipart_etag;
    } else if (req.rpc_params.md5_b64) {
        set_updates.etag = Buffer.from(req.rpc_params.md5_b64, 'base64').toString('hex');
    }

    checksum_utils.assign_multipart_composite(set_updates, obj.checksum_algorithm, map_res.composite_checksum);
    set_updates.create_time = new Date();
    if (req.bucket.namespace && req.bucket.namespace.caching) {
        set_updates.cache_last_valid_time = new Date();
    }
    set_updates.version_seq = await MDStore.instance().alloc_object_version_seq();
    if (req.bucket.versioning === 'ENABLED') {
        set_updates.version_enabled = true;
    }

    if (req.rpc_params.last_modified_time) {
        set_updates.last_modified_time = new Date(req.rpc_params.last_modified_time);
    }

    await _put_object_handle_latest_with_retries({ req, put_obj: obj, set_updates, unset_updates });

    const took_ms = set_updates.create_time.getTime() - obj._id.getTimestamp().getTime();
    const upload_duration = time_utils.format_time_duration(took_ms);
    const upload_size = size_utils.human_size(set_updates.size);
    const upload_speed = size_utils.human_size(set_updates.size / took_ms * 1000);
    dbg.log1(`${obj.key} was uploaded by ${req.account && req.account.email.unwrap()} into bucket ${req.bucket.name.unwrap()}.` +
        `\nUpload size: ${upload_size}.` +
        `\nUpload duration: ${upload_duration}.` +
        `\nUpload speed: ${upload_speed}/sec.`,
    );
    return {
        etag: get_etag(obj, set_updates),
        version_id: MDStore.instance().get_object_version_id(set_updates),
        encryption: obj.encryption,
        size: set_updates.size,
        content_type: obj.content_type,
        seq: set_updates.version_seq,
        checksum_params: checksum_utils.checksum_reply_fields(set_updates, obj),
    };
}

async function _complete_simple_upload(req) {
    const deferred_object_md = req.rpc_params.deferred_object_md;
    const is_deferred = Boolean(deferred_object_md);

    let obj;
    if (is_deferred) {
        load_bucket(req);
        obj = deferred_object_md;
        // RPC carries round-tripped metadata; reject mismatched tenant/bucket/key (same intent as check_object_mode).
        if (String(obj._id) !== String(req.rpc_params.obj_id) ||
            String(req.system._id) !== String(obj.system) ||
            String(req.bucket._id) !== String(obj.bucket) ||
            req.rpc_params.key !== obj.key) {
            throw new RpcError('NO_SUCH_UPLOAD',
                `deferred object metadata mismatch: bucket ${req.rpc_params.bucket} key ${req.rpc_params.key}`);
        }
    } else {
        obj = await find_cached_object_upload(req);
    }

    if (req.rpc_params.size !== obj.size) {
        if (obj.size >= 0) {
            throw new RpcError('BAD_SIZE',
                `size on complete object (${
                            req.rpc_params.size
                        }) differs from create object (${
                            obj.size
                        })`);
        }
    }

    const set_updates = {};
    if (req.rpc_params.md5_b64 && req.rpc_params.md5_b64 !== obj.md5_b64) {
        if (obj.md5_b64) {
            throw new RpcError('BAD_DIGEST_MD5',
                'md5 on complete object differs from create object', {
                    client: req.rpc_params.md5_b64,
                    server: obj.md5_b64,
                });
        }
        set_updates.md5_b64 = req.rpc_params.md5_b64;
    }
    if (req.rpc_params.sha256_b64 && req.rpc_params.sha256_b64 !== obj.sha256_b64) {
        if (obj.sha256_b64) {
            throw new RpcError('BAD_DIGEST_SHA256',
                'sha256 on complete object differs from create object', {
                    client: req.rpc_params.sha256_b64,
                    server: obj.sha256_b64,
                });
        }
        set_updates.sha256_b64 = req.rpc_params.sha256_b64;
    }

    set_updates.size = req.rpc_params.size >= 0 ? req.rpc_params.size : 0;
    if (is_strict_quota(req.bucket)) {
        await check_strict_quota_usage(req.bucket, req.rpc_params.key, set_updates.size, 1);
    }
    set_updates.num_parts = req.rpc_params.num_parts || 0;
    if (req.rpc_params.etag) {
        set_updates.etag = req.rpc_params.etag;
    } else if (set_updates.size === 0) {
        set_updates.etag = ZERO_SIZE_ETAG;
    } else if (req.rpc_params.md5_b64) {
        set_updates.etag = Buffer.from(req.rpc_params.md5_b64, 'base64').toString('hex');
    }

    checksum_utils.assign_checksum_fields(set_updates, req.rpc_params.checksum_params);

    set_updates.create_time = new Date();
    if (req.bucket.namespace && req.bucket.namespace.caching) {
        set_updates.cache_last_valid_time = new Date();
    }
    if (req.rpc_params.last_modified_time) {
        set_updates.last_modified_time = new Date(req.rpc_params.last_modified_time);
    }

    const unset_updates = { upload_size: 1, upload_started: 1 };

    set_updates.version_seq = await MDStore.instance().alloc_object_version_seq();
    if (req.bucket.versioning === 'ENABLED') set_updates.version_enabled = true;

    let deferred_mappings;
    if (is_deferred) {
        const deferred_chunks = req.rpc_params.deferred_chunks || [];
        const put_map = new map_server.PutMapping({
            chunks: deferred_chunks.map(c => new ChunkAPI(c, system_store)),
        });
        put_map.add_chunks();

        const mapped_size = put_map.new_parts.reduce((max, p) => Math.max(max, p.end), 0);
        const mapped_num_parts = put_map.new_parts.length;
        if (set_updates.size !== mapped_size || set_updates.num_parts !== mapped_num_parts) {
            throw new RpcError('BAD_SIZE',
                `deferred mapping mismatch: size=${set_updates.size}/${mapped_size}` +
                ` num_parts=${set_updates.num_parts}/${mapped_num_parts}`);
        }

        deferred_mappings = {
            chunks: put_map.new_chunks,
            parts: put_map.new_parts,
            blocks: put_map.new_blocks,
        };

        // Apply final metadata to the deferred object before it gets inserted into the DB.
        Object.assign(obj, set_updates);
        for (const key of Object.keys(unset_updates)) delete obj[key];
    }

    await _put_object_handle_latest_with_retries({ req, put_obj: obj, set_updates, unset_updates, deferred_mappings, });

    // Deferred path: obj._id may be a hex string from RPC; normalize for upload-duration logging.
    const obj_id_ts = is_deferred ?
        make_md_id(obj._id).getTimestamp().getTime() :
        obj._id.getTimestamp().getTime();
    const took_ms = set_updates.create_time.getTime() - obj_id_ts;
    const upload_duration = time_utils.format_time_duration(took_ms);
    const upload_size_str = size_utils.human_size(set_updates.size);
    const upload_speed = size_utils.human_size(set_updates.size / took_ms * 1000);
    dbg.log1(`${obj.key} was uploaded by ${req.account && req.account.email.unwrap()} into bucket ${req.bucket.name.unwrap()}.` +
        `\nUpload size: ${upload_size_str}.` +
        `\nUpload duration: ${upload_duration}.` +
        `\nUpload speed: ${upload_speed}/sec.`,
    );
    return {
        etag: get_etag(obj, set_updates),
        version_id: MDStore.instance().get_object_version_id(set_updates),
        encryption: obj.encryption,
        size: set_updates.size,
        content_type: obj.content_type,
        seq: set_updates.version_seq,
        checksum_params: checksum_utils.checksum_reply_fields(set_updates, obj),
    };
}

/**
 * Adjust the size for the object size, in case of overriding the existing object
 * when validating the object size against strict quota limit, 
 * Only check the current size + delta (old object size - new object size). Add object count 
 * @param {object} bucket
 * @param {string} obj_key
 * @param {number} obj_size
 * @param {number} objects
 */
async function check_strict_quota_usage(bucket, obj_key, obj_size, objects) {
    try {
        await quota_usage_cache.check_quota_usage(bucket, { bytes: obj_size, objects });
    } catch (err) {
        if (err.rpc_code === 'QUOTA_EXCEEDED') {
            const { size, count } = await adjust_object_size_for_quota({bucket, obj_key, size: obj_size});
            if (size >= 0) await quota_usage_cache.check_quota_usage(bucket, { bytes: size, objects: count });
        } else {
            dbg.error('check_strict_quota_usage failed with error', err);
            throw err;
        }
    }
}

/**
 * Adjust the size for the object size, in case of overriding the existing object
 * when validating the object size against strict quota limit, 
 * Only check the current size + delta (old object size - new object size). Add object count 
 *
 * @param {{
 *   bucket: Object,
 *   obj_key?: string,
 *   size?: number
 * }} params
 * @returns {Promise<{ size: number, count: number }>}
 */
async function adjust_object_size_for_quota({ bucket, obj_key, size = 0}) {

    if (bucket.versioning === 'ENABLED') {
        return { size, count: 1 };
    }
    const existing = obj_key ? await MDStore.instance().find_object_null_version(bucket._id, obj_key) : undefined;
    if (existing) {
        const obj_size = (typeof existing.size === 'number' && existing.size >= 0) ? existing.size : 0;
        const final_size = (typeof size === 'number' && size >= 0) ? size : 0;
        return { size: final_size - obj_size, count: 0 };
    }
    return { size, count: 1 };
}

async function update_bucket_counters({ system, bucket_name, content_type, read_count, write_count }) {
    const bucket = system.buckets_by_name[bucket_name.unwrap()];
    if (!bucket || bucket.deleting) return;
    await BucketStatsStore.instance().update_bucket_counters({
        system: system._id,
        bucket: bucket._id,
        content_type,
        read_count,
        write_count,
    });
}

/**
 *
 * abort_object_upload
 *
 */
async function abort_object_upload(req) {
    //TODO: Maybe mark the ul as aborted so we won't continue to allocate parts
    //and only then delete. Thus not having currently allocated parts deleted,
    //while continuing to ul resulting in a partial file
    const obj = await find_object_upload(req);
    // The upload has ended - drop any stale cached entry so that a racing
    // create_multipart (served from object_md_cache) won't see upload_started
    // still set and insert an orphan multipart row for a deleted object.
    // Part bytes follow the upload's quota tag. The tag stays after the bucket
    // leaves strict mode, so abort releases those parts in this transaction.
    if (obj.triggers?.includes('quota')) {
        await MDStore.instance().delete_object_and_multiparts_by_id(obj._id);
    } else {
        await MDStore.instance().delete_object_by_id(obj._id);
    }
    object_md_cache.invalidate_key(String(obj._id));
}

/**
 * Read metadata for an in-progress object upload by obj_id.
 * @param {Object} req
 * @returns {Promise<{ storage_class?: string, target_data_info?: { upload_id?: string } }>}
 */
async function read_object_upload(req) {
    const obj = await find_object_upload(req);
    return {
        storage_class: obj.storage_class,
        target_data_info: obj.target_data_info,
    };
}


/**
 *
 * create_multipart
 *
 */
async function create_multipart(req) {
    throw_if_maintenance(req);
    // Cached lookup: the upload's object row is immutable for the upload's lifetime
    // (upload_size is set at create_object_upload and only unset at completion, never
    // mutated per-part), so serving it from object_md_cache saves a SELECT on every
    // UploadPart in the common high-part-count case.
    const obj = await find_cached_object_upload(req);
    _check_encryption_permissions(obj.encryption, req.rpc_params.encryption);
    const tier = await map_server.select_tier_for_write(req.bucket);
    /** @type {Record<string, any>} */
    const multipart = {
        _id: MDStore.instance().make_md_id(),
        system: req.system._id,
        bucket: req.bucket._id,
        obj: obj._id,
        num: req.rpc_params.num,
        size: req.rpc_params.size,
        md5_b64: req.rpc_params.md5_b64,
        sha256_b64: req.rpc_params.sha256_b64,
        uncommitted: true,
    };

    // Early reject when this part's Content-Length would overflow. The
    // objectmultiparts trigger adds this part's size to quotausages when the
    // part row is completed, while the object upload is still in progress.
    // The part is tagged so the trigger only fires for strict quota buckets.
    if (obj.triggers?.includes('quota')) {
        await quota_usage_cache.check_quota_usage(req.bucket, { bytes: multipart.size, objects: 0 });
        multipart.triggers = ['quota'];
    }
    // Defer the multipart insert so it can be folded into a single batched transaction with
    // the part mappings at complete_multipart (see _upload_chunks / _complete_multipart_deferred).
    // The md-only / target-namespace path has no NB chunk mappings, so there is nothing to batch.
    const defer_put_mapping = Boolean(
        req.rpc_params.defer_put_mapping &&
        !obj.target_data_info?.upload_id
    );

    if (!defer_put_mapping) {
        await MDStore.instance().insert_multipart(multipart);
    }
    return {
        multipart_id: multipart._id,
        bucket_id: req.bucket._id,
        tier_id: tier._id,
        chunk_split_config: req.bucket.tiering.chunk_split_config,
        chunk_coder_config: tier.chunk_config.chunk_coder_config,
        encryption: obj.encryption,
        bucket_master_key_id: (req.bucket.master_key_id.disabled === false && req.bucket.master_key_id._id) || undefined,
        deferred_multipart_md: defer_put_mapping ? multipart : undefined,
    };
}


/**
 *
 * complete_multipart
 *
 */
async function complete_multipart(req) {
    throw_if_maintenance(req);
    const multipart_id = MDStore.instance().make_md_id(req.rpc_params.multipart_id);
    const deferred_multipart_md = req.rpc_params.deferred_multipart_md;
    const is_deferred = Boolean(deferred_multipart_md);
    const set_updates = {};

    // Cached lookup — see create_multipart; the object row is immutable for the upload's lifetime.
    const obj = await find_cached_object_upload(req);
    // Deferred path: the multipart row was never inserted at create_multipart; the client carries
    // it back here (deferred_multipart_md) together with the accumulated part mappings, so we can
    // insert the multipart row + chunks/parts/blocks in a single batched transaction.
    const multipart = is_deferred ?
        deferred_multipart_md :
        await MDStore.instance().find_multipart_by_id(multipart_id);

    if (is_deferred) {
        // RPC carries round-tripped metadata; reject mismatched tenant/bucket/upload (same intent as create_multipart lookup).
        if (String(multipart._id) !== String(req.rpc_params.multipart_id) ||
            String(req.system._id) !== String(multipart.system) ||
            String(req.bucket._id) !== String(multipart.bucket) ||
            String(obj._id) !== String(multipart.obj)) {
            throw new RpcError('NO_SUCH_MULTIPART',
                `deferred multipart metadata mismatch: bucket ${req.rpc_params.bucket} key ${req.rpc_params.key} num ${req.rpc_params.num}`);
        }
    } else if (!_.isEqual(multipart.obj, obj._id)) {
        throw new RpcError('NO_SUCH_MULTIPART', 'Object id mismatch');
    }
    if (req.rpc_params.num !== multipart.num) throw new RpcError('NO_SUCH_MULTIPART', 'Multipart number mismatch');
    if (req.rpc_params.size !== multipart.size) {
        if (multipart.size >= 0) {
            throw new RpcError('BAD_SIZE',
                `size on complete multipart (${
                            req.rpc_params.size
                        }) differs from create multipart (${
                            multipart.size
                        })`);
        }
        set_updates.size = req.rpc_params.size;
    }
    if (req.rpc_params.md5_b64 && req.rpc_params.md5_b64 !== multipart.md5_b64) {
        if (multipart.md5_b64) {
            throw new RpcError('BAD_DIGEST_MD5',
                'md5 on complete multipart differs from create multipart', {
                    client: req.rpc_params.md5_b64,
                    server: multipart.md5_b64,
                });
        }
        set_updates.md5_b64 = req.rpc_params.md5_b64;
    }
    if (req.rpc_params.sha256_b64 && req.rpc_params.sha256_b64 !== multipart.sha256_b64) {
        if (multipart.sha256_b64) {
            throw new RpcError('BAD_DIGEST_SHA256',
                'sha256 on complete multipart differs from create multipart', {
                    client: req.rpc_params.sha256_b64,
                    server: multipart.sha256_b64,
                });
        }
        set_updates.sha256_b64 = req.rpc_params.sha256_b64;
    }
    checksum_utils.assign_part_checksum(set_updates, req.rpc_params.checksum_params);
    set_updates.num_parts = req.rpc_params.num_parts;
    set_updates.create_time = new Date();
    // STANDARD MPU keeps digest-derived etags (md5_b64) 
    // Target-namespace MPU (obj.target_data_info.upload_id) - does not use digest-derived etags, so we need to store the etag from the client
    // client's Etag is not necessarily md5 (opaque), therefore we store in the multipart etag
    if (obj.target_data_info?.upload_id && req.rpc_params.etag) {
        set_updates.etag = req.rpc_params.etag;
    }
    if (is_strict_quota(req.bucket)) {
        const part_size = multipart.size >= 0 ? multipart.size : set_updates.size;
        await quota_usage_cache.check_quota_usage(req.bucket, { bytes: part_size, objects: 0 });
    }
    if (is_deferred) {
        // Persist the multipart row + accumulated part mappings in one batched transaction.
        // Parts keep uncommitted: true (set client-side) so complete_object_upload still resequences them.
        Object.assign(multipart, set_updates);
        const deferred_chunks = req.rpc_params.deferred_chunks || [];
        const put_map = new map_server.PutMapping({
            chunks: deferred_chunks.map(c => new ChunkAPI(c, system_store)),
        });
        put_map.add_chunks();

        const mapped_size = put_map.new_parts.reduce((max, p) => Math.max(max, p.end), 0);
        const mapped_num_parts = put_map.new_parts.length;
        if ((req.rpc_params.size >= 0 && req.rpc_params.size !== mapped_size) ||
            (req.rpc_params.num_parts >= 0 && req.rpc_params.num_parts !== mapped_num_parts)) {
            throw new RpcError('BAD_SIZE',
                `deferred multipart mapping mismatch: size=${req.rpc_params.size}/${mapped_size}` +
                ` num_parts=${req.rpc_params.num_parts}/${mapped_num_parts}`);
        }

        await MDStore.instance().insert_mappings_in_transaction({
            multipart_md: multipart,
            chunks: put_map.new_chunks,
            parts: put_map.new_parts,
            blocks: put_map.new_blocks,
        });
    } else {
        await MDStore.instance().update_multipart_by_id(multipart_id, set_updates);
    }

    return {
        etag: get_etag(multipart, set_updates),
        create_time: set_updates.create_time.getTime(),
        checksum_params: checksum_utils.checksum_reply_fields(set_updates, multipart),
        encryption: obj.encryption
    };
}

/**
 *
 * list_multiparts
 *
 */
async function list_multiparts(req) {
    const num_gt = req.rpc_params.num_marker || 0;
    const limit = req.rpc_params.max || 1000;
    const obj = await find_object_upload(req);
    const multiparts = await MDStore.instance().find_completed_multiparts_of_object(obj._id, num_gt, limit);
    const reply = {
        is_truncated: false,
        multiparts: [],
    };
    let last_num = 0;
    for (const multipart of multiparts) {
        if (last_num === multipart.num) continue;
        last_num = multipart.num;
        const part = {
            num: multipart.num,
            size: multipart.size,
            etag: get_etag(multipart),
            last_modified: multipart.create_time.getTime(),
        };
        if (multipart.checksum_algorithm === 'SHA512' && multipart.checksum_value) {
            part.checksum_value = multipart.checksum_value;
        }
        reply.multiparts.push(part);
    }
    if (reply.multiparts.length > 0 && reply.multiparts.length >= limit) {
        reply.is_truncated = true;
        reply.next_num_marker = last_num;
    }
    return reply;
}


/**
 *
 * GET_MAPPING
 *
 */
async function get_mapping(req) {
    throw_if_maintenance(req);
    const { chunks, move_to_tier, check_dups, location_info } = req.rpc_params;
    // TODO: const obj = await find_cached_object_upload(req);
    const get_map = new map_server.GetMapping({
        chunks: chunks.map(chunk_info => new ChunkAPI(chunk_info, system_store)),
        check_dups: Boolean(check_dups),
        move_to_tier: move_to_tier && system_store.data.get_by_id(move_to_tier),
        location_info,
    });
    const res_chunks = await get_map.run();
    return { chunks: res_chunks.map(chunk => chunk.to_api()) };
}

/**
 *
 * PUT_MAPPING
 *
 */
async function put_mapping(req) {
    throw_if_maintenance(req);
    const { chunks, move_to_tier, deferred_object_md, deferred_multipart_md } = req.rpc_params;
    if (deferred_object_md && String(deferred_object_md.system) !== String(req.system._id)) {
        throw new RpcError('NO_SUCH_UPLOAD', 'deferred_object_md system mismatch');
    }
    if (deferred_multipart_md && String(deferred_multipart_md.system) !== String(req.system._id)) {
        throw new RpcError('NO_SUCH_MULTIPART', 'deferred_multipart_md system mismatch');
    }
    const put_map = new map_server.PutMapping({
        chunks: chunks.map(chunk_info => new ChunkAPI(chunk_info, system_store)),
        move_to_tier: move_to_tier && system_store.data.get_by_id(move_to_tier),
        deferred_object_md,
        deferred_multipart_md,
    });
    await put_map.run();
}

/**
 *
 * copy_object_mapping
 *
 */
async function copy_object_mapping(req) {
    throw_if_maintenance(req);
    const [obj, source_obj, multipart] = await Promise.all([
        find_object_upload(req),
        MDStore.instance().find_object_by_id(MDStore.instance().make_md_id(req.rpc_params.copy_source.obj_id)),
        req.rpc_params.multipart_id && MDStore.instance().find_multipart_by_id(
            MDStore.instance().make_md_id(req.rpc_params.multipart_id)
        ),
    ]);
    const parts = await MDStore.instance().find_all_parts_of_object(source_obj);
    for (const part of parts) {
        part._id = MDStore.instance().make_md_id();
        part.obj = obj._id;
        part.bucket = req.bucket._id;
        part.multipart = multipart ? multipart._id : undefined;
        part.uncommitted = multipart ? true : undefined;
    }
    // The copy points new parts at the source's existing chunks without writing
    // the chunk rows, so it has to ask whether those chunks are still usable.
    // Reading the source's parts is not enough: the source object may have been
    // deleted since, and its chunks queued for deletion, between that read and
    // this insert. Queued chunks are kept readable for config.RECLAIM_GRACE, so
    // a plain read here is sufficient - by the time the sweep could delete them
    // this insert is long committed.
    const unusable = await MDStore.instance().find_chunks_not_referenceable(
        db_client.instance().uniq_ids(parts, 'chunk'));
    if (unusable.length) {
        throw new RpcError('NO_SUCH_OBJECT',
            `source data was reclaimed while the copy was in flight: ${unusable.join(', ')}`);
    }
    await MDStore.instance().insert_parts(parts);
    return {
        object_md: get_object_info(source_obj),
        num_parts: parts.length,
    };
}

/**
 *
 * read_object_mapping
 *
 */
async function read_object_mapping(req) {
    const { obj_id, key, size, start, end, location_info, prefetched_chunks } = req.rpc_params;

    load_bucket(req);
    const obj = {
        _id: MDStore.instance().make_md_id(obj_id),
        key,
        size,
    };

    // Check if the requesting account is authorized to read the object
    if (!await req.has_s3_bucket_permission(req.bucket, 's3:GetObject', '/' + obj.key, undefined)) {
        throw new RpcError('UNAUTHORIZED', 'requesting account is not authorized to read the object');
    }

    const chunks = await map_reader.read_object_mapping(obj, start, end, location_info, prefetched_chunks);


    // only update the object read stats if the bucket has more than one tier
    if ((req.bucket.tiering?.tiers?.length || 0) > 1) {
        // update the object read stats and the chunks hit date
        // TODO: coalesce multiple updates into a single operation to reduce the number of DB updates
        const date_now = new Date();
        Promise.all([
            MDStore.instance().update_object_by_id(
                obj._id, { 'stats.last_read': date_now },
                undefined, { 'stats.reads': 1 }
            ),
            MDStore.instance().update_chunks_by_ids(
                chunks.map(chunk => chunk._id), { tier_lru: date_now }
            ),
        ]).catch(err => dbg.error('read_object_mapping: error updating object read stats and chunks tier_lru. bucket=', req.bucket.name, 'key=', obj.key, 'obj_id=', obj._id, 'err=', err));
    }

    return {
        chunks: chunks.map(chunk => chunk.to_api()),
    };
}

/**
 *
 * read_object_mapping_admin
 *
 */
async function read_object_mapping_admin(req) {
    const { skip, limit } = req.rpc_params;

    const obj = await find_object_md(req);
    const chunks = await map_reader.read_object_mapping_admin(obj, skip, limit);
    const object_md = get_object_info(obj);

    return {
        object_md,
        chunks: chunks.map(chunk => chunk.to_api(true)),
    };
}


/**
 *
 * READ_NODE_MAPPING
 *
 */
async function read_node_mapping(req) {
    const { name, skip, limit, by_host, adminfo } = req.rpc_params;

    if (adminfo && req.role !== 'admin') {
        throw new RpcError('UNAUTHORIZED', 'read_node_mapping: role should be admin');
    }

    const node_ids = await nodes_client.instance().get_node_ids_by_name(req.system._id, name, by_host);

    const [chunks, total_chunks] = await Promise.all([
        map_reader.read_node_mapping(node_ids, skip, limit),
        adminfo ? MDStore.instance().count_blocks_of_nodes(node_ids) : undefined,
    ]);

    const obj_ids = _.flatten(chunks.map(chunk => chunk.parts.map(part => part.obj_id)));
    const objects = await MDStore.instance().find_objects_by_id(obj_ids);

    return {
        chunks: chunks.map(chunk => chunk.to_api(true)),
        objects: objects.map(get_object_info),
        total_chunks,
    };
}

/**
 * Converts RPC parameters to a bucket policy request query.
 * Extracts the version ID (if present) to construct a query object.
 * @param {object} rpc_params - The RPC parameters object.
 * @returns {object|null} A query object or null.
 */

function _convert_rpc_params_to_bucket_policy_req(rpc_params) {

    let req_query = null;
    if (rpc_params && rpc_params.version_id) {
        req_query = {
            query: {
                versionId: rpc_params.version_id
            }
        };
    }
    return req_query;
}

/**
 *
 * READ_OBJECT_MD
 *
 */
async function read_object_md(req) {
    dbg.log1('object_server.read_object_md:', req.rpc_params);
    const { bucket, key, md_conditions, adminfo, encryption, version_id, should_prefetch_mappings } = req.rpc_params;

    if (adminfo && req.role !== 'admin') {
        throw new RpcError('UNAUTHORIZED', 'read_object_md: role should be admin');
    }

    const req_query = _convert_rpc_params_to_bucket_policy_req(req.rpc_params);

    // Fast path: fetch obj + parts + chunks + blocks in a single DB round-trip.
    // Only used when should_prefetch_mappings is set and there is no version or obj_id pinning
    // (which would require different lookup logic).
    let obj;
    let prefetched_parts;
    let prefetched_chunks_db;
    if (should_prefetch_mappings && !version_id && !req.rpc_params.obj_id && config.DB_TYPE === 'postgres') {
        load_bucket(req);
        const bucket_id = String(req.bucket._id);
        const result = await MDStore.instance().find_object_with_mapping_by_key(
            bucket_id, key, config.MAPPINGS_PREFETCH_NUM_PARTS
        );
        if (!result) throw new RpcError('NO_SUCH_OBJECT', `object not found key=${key}`);
        obj = result.obj;
        prefetched_parts = result.parts;
        prefetched_chunks_db = result.chunks_db;
        check_object_mode(req, obj, 'NO_SUCH_OBJECT');
    } else {
        obj = await find_object_md(req);
    }

    // Check if the requesting account is authorized to read the object
    const action = version_id ? 's3:GetObjectVersion' : 's3:GetObject';

    if (!await req.has_s3_bucket_permission(req.bucket, action, '/' + obj.key, req_query)) {
        throw new RpcError('UNAUTHORIZED', 'requesting account is not authorized to read the object');
    }

    http_utils.check_md_conditions(md_conditions, obj);
    const info = get_object_info(obj, { role: req.role });
    _check_encryption_permissions(obj.encryption, encryption);

    if (adminfo) {

        // using the internal IP doesn't work when there is a different external ip
        // or when the intention is to use dns name.
        const endpoint =
            adminfo.signed_url_endpoint ||
            addr_utils.get_base_address(req.system.system_address, { hint: 'EXTERNAL' }).hostname;

        const account_keys = req.account.access_keys[0];
        info.s3_signed_url = cloud_utils.get_signed_url({
            endpoint: endpoint,
            access_key: account_keys.access_key,
            secret_key: account_keys.secret_key,
            bucket,
            key,
            version_id: info.version_id
        });

        // count object capacity
        const MAX_SIZE_CAP_FOR_OBJECT_RAW_QUERY = 20 * 1024 * 1024 * 1024;
        if (info.size < MAX_SIZE_CAP_FOR_OBJECT_RAW_QUERY) {
            const chunks = await map_reader.read_object_mapping_admin(obj);
            info.capacity_size = 0;
            for (const chunk of chunks) {
                for (const frag of chunk.frags) {
                    for (const block of frag.blocks) {
                        info.capacity_size += block.size;
                    }
                }
            }
        }
    }

    if (should_prefetch_mappings && prefetched_parts) {
        try {
            const chunks = await map_reader.assemble_chunks_from_parts(prefetched_parts, prefetched_chunks_db);
            info.prefetched_mappings = chunks.map(c => c.to_api());
        } catch (err) {
            dbg.warn('read_object_md: failed to build prefetched mappings', err);
        }
    }

    return info;
}


function _check_encryption_permissions(src_enc, req_enc) {
    if (!src_enc) return;
    // TODO: Perform a check on KMS/S3/Non Encrypted
    if (src_enc.key_md5_b64) {
        if (!req_enc) throw new RpcError('BAD_REQUEST', 'Bad Request');
        if (src_enc.algorithm !== req_enc.algorithm) throw new RpcError('BAD_REQUEST', 'Bad Request');
        const req_key_md5_b64 = req_enc.key_md5_b64 || crypto.createHash('md5').update(req_enc.key_b64).digest('base64');
        if (src_enc.key_md5_b64 !== req_key_md5_b64) throw new RpcError('BAD_REQUEST', 'Bad Request');
    }
}


/**
 *
 * READ_OBJECT_MD_BY_ID
 *
 */
async function read_object_md_by_id(req) {
    dbg.log1('object_server.read_object_md_by_id:', req.rpc_params);
    const _id = get_obj_id(req, 'BAD_OBJECT_ID');
    const obj = await MDStore.instance().find_object_by_id(_id);
    if (!obj || obj.deleted) {
        throw new RpcError('NO_SUCH_OBJECT', 'object not found obj_id=' + req.rpc_params.obj_id);
    }
    if (String(req.system._id) !== String(obj.system)) {
        throw new RpcError('NO_SUCH_OBJECT', 'object not found in system obj_id=' + req.rpc_params.obj_id);
    }
    return get_object_info(obj);
}

/**
 *
 * UPDATE_OBJECT_MD
 */
async function update_object_md(req) {
    dbg.log1('object_server.update object md', req.rpc_params);
    throw_if_maintenance(req);
    const set_updates = _.pick(req.rpc_params, 'content_type', 'xattr', 'cache_last_valid_time', 'last_modified_time', 'target_data_info', 'restore_status');
    if (set_updates.xattr) {
        set_updates.xattr = _.mapKeys(set_updates.xattr, (v, k) => k.replace(/\./g, '@'));
    }
    if (set_updates.cache_last_valid_time) {
        set_updates.cache_last_valid_time = new Date(set_updates.cache_last_valid_time);
    }
    if (set_updates.last_modified_time) {
        set_updates.last_modified_time = new Date(set_updates.last_modified_time);
    }
    if (set_updates.restore_status?.expiry_time) {
        set_updates.restore_status.expiry_time = new Date(set_updates.restore_status.expiry_time);
    }
    if (set_updates.restore_status?.ongoing_since) {
        set_updates.restore_status.ongoing_since = new Date(set_updates.restore_status.ongoing_since);
    }
    const obj = await find_object_md(req);

    // TODO we should try avoid blocking the restore in this race condition
    // the issue here that might happen if we don't block a race condition of trying to do a restore when
    // the old restore is still pending to be deleted or the transitioned object on the standard is
    // still pending to be deleted. currently we decided to avoid this situation and client can retry after reclaimer runs
    if (set_updates.restore_status && (is_expired_restore_pending_purge(obj) || is_transition_source_pending_purge(obj))) {
        throw new RpcError('INTERNAL_ERROR',
            'object restore/transition data is pending reclaim; retry later');
    }
    await MDStore.instance().update_object_by_id(obj._id, set_updates);
    if (req.rpc_params.invalidate_md_cache) {
        object_md_cache.invalidate_key(String(obj._id));
    }
}

/**
 * Finds current (non-versioned) objects eligible for S3 lifecycle Transition.
 *
 * Queries the metadata store for objects in the specified bucket whose creation time
 * has passed the transition timestamp cutoff. Only returns objects that are not deleted,
 * reclaimed, upload-in-progress, version-past, delete markers, or already transitioning.
 * Supports paginated listing via key_marker.
 *
 * @param {Object} req - The RPC request object.
 * @returns {Promise<{objects: Array<Object>, is_truncated: boolean, next_marker: string|undefined}>}
 *          Paginated list of object_info items with truncation flag and continuation marker.
 * @throws {RpcError}
 */
async function find_objects_to_transition(req) {
    throw_if_maintenance(req);
    load_bucket(req, { include_deleting: true });

    const { key_marker, transition_ts, prefix, size_less, size_greater, tags, is_date } = req.rpc_params;
    const batch_size = req.rpc_params.batch_size || 1000;
    const objects = await MDStore.instance().find_objects_to_transition({
        bucket: req.bucket,
        batch_size,
        key_marker,
        transition_ts,
        prefix,
        size_less,
        size_greater,
        tags,
        is_date,
    });

    return {
        objects: objects.map(get_object_info),
        is_truncated: objects.length >= batch_size,
        next_marker: objects.length ? objects[objects.length - 1].key : undefined,
    };
}

/**
 * Finds versioned objects eligible for S3 lifecycle transition.
 *
 * Handles two distinct transition rule types based on the is_latest flag:
 *  - is_latest=true (Transition rule): Finds the latest (current) versions of objects
 *    whose creation time is older than the transition timestamp.
 *  - is_latest=false (NoncurrentVersionTransition rule): Finds noncurrent object versions
 *    that have been noncurrent for at least noncurrent_days, optionally retaining up to
 *    newer_noncurrent_versions newer noncurrent versions per key.
 *
 * Supports paginated listing via key_marker and version_seq_marker.
 *
 * @param {Object} req - The RPC request object.
 * @returns {Promise<{objects: Array<Object>, is_truncated: boolean, next_marker: string|undefined, next_version_seq_marker: number|undefined}>}
 *          Paginated list of object_info items with truncation flag and continuation markers.
 * @throws {RpcError}
 */
async function find_versioned_objects_to_transition(req) {
    throw_if_maintenance(req);
    load_bucket(req, { include_deleting: true });

    const { key_marker, version_seq_marker, transition_ts, is_latest,
        newer_noncurrent_versions, noncurrent_days,
        prefix, size_less, size_greater, tags, is_date } = req.rpc_params;
    const batch_size = req.rpc_params.batch_size || 1000;
    let objects = [];

    if (is_latest) {
        objects = await MDStore.instance().find_objects_to_transition({
            bucket: req.bucket,
            batch_size,
            key_marker,
            transition_ts,
            prefix,
            size_less,
            size_greater,
            tags,
            is_date,
        });
    } else {
        objects = await MDStore.instance().find_versioned_objects_to_transition({
            bucket_id: req.bucket._id,
            batch_size,
            key_marker,
            version_seq_marker,
            noncurrent_days,
            newer_noncurrent_versions,
            prefix,
            size_less,
            size_greater,
            tags,
        });
    }

    const last_obj = objects.length ? objects[objects.length - 1] : undefined;
    return {
        objects: objects.map(get_object_info),
        is_truncated: objects.length >= batch_size,
        next_marker: last_obj ? last_obj.key : undefined,
        next_version_seq_marker: last_obj ? last_obj.version_seq : undefined,
    };
}

/**
 * Updates the transition status of an object during lifecycle archival.
 * Can also unset the transition_info entirely (used to roll back on failure).
 *
 * @param {Object} req - The RPC request object.
 * @returns {Promise<boolean>} true if the update succeeded, false if the object did not match
 *                             the filter criteria (NO_SUCH_OBJECT).
 * @throws {RpcError}
 */
async function update_transition_info(req) {
    dbg.log1("rececived object transition request", req.rpc_params);
    throw_if_maintenance(req);
    const { rpc_params } = req;

    let set_updates;
    if (rpc_params.update_transition_status) {
        const transition_info = {
            status: rpc_params.update_transition_status
        };
        if (rpc_params.update_transition_status === CONSTANTS.ARCHIVE.TRANSITION_STATUS.DONE) {
            if (!rpc_params.storage_class) {
                throw new Error("update_transition_info: storage_class is required for updating to DONE");
            } else if (!rpc_params.source_info?.storage_class) {
                throw new Error("update_transition_info: source_info.storage_class is required for updating to DONE");
            }
            transition_info.transition_end_ts = new Date();
            transition_info.source_info = {
                storage_class: rpc_params.source_info?.storage_class || STORAGE_CLASS_STANDARD,
            };
            set_updates = { transition_info, storage_class: rpc_params.storage_class};
        } else {
            if (rpc_params.update_transition_status === CONSTANTS.ARCHIVE.TRANSITION_STATUS.IN_PROGRESS) {
                transition_info.transition_start_ts = new Date();
            }
            set_updates = { transition_info };
        }
    }

    let unset_updates;
    if (rpc_params.unset_transition_status) {
        unset_updates = {
            transition_info: 1
        };
    }

    const filter = {
        _id: rpc_params.obj_id,
        deleted: null,
    };
    if (rpc_params.transition_status) {
        filter['transition_info.status'] = rpc_params.transition_status;
    } else {
        filter.transition_info = null;
    }

    if (rpc_params.include_deleted) {
        delete filter.deleted;
    }

    try {
        await MDStore.instance().find_and_update_object(filter, set_updates, unset_updates);
    } catch (e) {
        if (e instanceof RpcError && e.rpc_code === 'NO_SUCH_OBJECT') {
            dbg.warn("object to transition may be deleted or already being transitioned",
                req.rpc_params);
            return false;
        }
        throw e;
    }
    return true;
}

/**
  * Clears stale lifecycle transitions that have remained in progress
  * beyond the specified cutoff date.
  *
  * @param {object} req - RPC request containing the cutoff date.
  * @returns {Promise<void>}
  */
async function unset_transition_in_progress(req) {
    throw_if_maintenance(req);
    const cutoff_date = new Date(req.rpc_params.cutoff_date);
    await MDStore.instance().unset_transition_in_progress(cutoff_date);
}

/**
 *
 * DELETE_OBJECT
 *
 */
async function delete_object(req) {
    throw_if_maintenance(req);
    load_bucket(req, { include_deleting: true });

    const { reply, obj } = req.rpc_params.version_id ?
        await _delete_object_version(req) :
        await _delete_object_only_key(req);

    if (obj) {
        dbg.log1(`${obj.key} was deleted by ${req.account && req.account.email.unwrap()}`);
    }
    reply.seq = await MDStore.instance().alloc_object_version_seq();
    return reply;
}

/**
 *
 * DELETE_MULTIPLE_OBJECTS
 *
 */
async function delete_multiple_objects(req) {
    dbg.log1('delete_multiple_objects: keys =', req.rpc_params.objects);
    throw_if_maintenance(req);
    load_bucket(req, { include_deleting: true });
    const objects = req.rpc_params.objects;

    const results = [];
    results.length = objects.length;

    const any_md_conditions = objects.some(obj => http_utils.has_md_conditions(obj.md_conditions));

    // if bucket versioning is disabled, optimize the DB operations
    if (req.bucket.versioning === CONSTANTS.S3.VERSIONING.DISABLED && !any_md_conditions) {
        dbg.log1('Optimizing delete for non versioned bucket');

        const keys = [];
        const object_index_map = Object.create(null);
        let valid_objects_count = 0;

        objects.forEach((obj, idx) => {
            if (object_index_map[obj.key]) {
                object_index_map[obj.key].push(idx);
                valid_objects_count += 1;
                return;
            }

            if (obj.version_id && obj.version_id !== CONSTANTS.S3.VERSION_NULL) {
                // For a bucket with versioning disabled, only null version can be specified for an object
                return;
            }
            keys.push(obj.key);
            object_index_map[obj.key] = [idx];
            valid_objects_count += 1;
        });

        try {
            if (keys.length) {
                const objs = [];
                const batch_size = config.DELETE_OBJECTS_BATCH_SIZE;
                const batch_count = Math.ceil(keys.length / batch_size);
                const batches = Array.from({ length: batch_count }, (v, i) =>
                    keys.slice(i * batch_size, i * batch_size + batch_size)
                );

                for (const batch of batches) {
                    const batch_objs = await MDStore.instance().delete_objects_by_keys({ bucket_id: String(req.bucket._id), keys: batch });
                    objs.push(...batch_objs);
                }
                await update_bulk_delete_results(objs, object_index_map, results, valid_objects_count);
            }

            // in case object is not found, map empty result with object sequence as delete is idempotent
            for (let i = 0; i < results.length; i++) {
                if (!results[i]) {
                    results[i] = {
                        seq: await MDStore.instance().alloc_object_version_seq()
                    };
                }
            }
        } catch (e) {
            dbg.error("error executing bulk delete for non-versioned bucket", e);
            for (let i = 0; i < results.length; i++) {
                results[i] = {
                    err_code: 'InternalError',
                    err_message: e.message || 'InternalError'
                };
            }
        }
        return results;
    }

    // group objects by key to run different keys concurrently but same keys sequentially.
    // we keep indexes to the requested objects list to return the results in the same order.
    const group_by_key = {};
    for (let i = 0; i < objects.length; ++i) {
        const obj = objects[i];
        let group = group_by_key[obj.key];
        if (!group) {
            group = [];
            group_by_key[obj.key] = group;
        }
        group.push(i);
    }

    await Promise.all(Object.keys(group_by_key).map(async key => {
        for (const index of group_by_key[key]) {
            const obj = objects[index];
            let res;
            try {
                res = await delete_object(
                    _.defaults({
                        rpc_params: {
                            bucket: req.bucket.name,
                            key: obj.key,
                            version_id: obj.version_id,
                            md_conditions: obj.md_conditions,
                            bypass_governance: req.rpc_params.bypass_governance,
                        }
                    }, req)
                );
            } catch (err) {
                dbg.error('Multiple delete for obj', obj, 'failed with reason', err);
                res = {
                    err_code: err.rpc_code || 'InternalError',
                    err_message: err.message || 'InternalError'
                };

            }
            results[index] = res;
        }
    }));

    return results;
}

/**
 *
 * DELETE_MULTIPLE_OBJECTS
 *
 */
async function delete_multiple_objects_by_filter(req) {
    load_bucket(req, { include_deleting: true });
    dbg.log1(`delete_multiple_objects_by_filter: bucket=${req.bucket.name} filter=${util.inspect(req.rpc_params)}`);
    const key = new RegExp('^' + _.escapeRegExp(req.rpc_params.prefix));
    const bucket_id = req.bucket._id;
    const reply_objects = req.rpc_params.reply_objects;

    const query = {
        bucket_id,
        key,
        max_create_time: req.rpc_params.create_time,
        tagging: req.rpc_params.tags,
        latest_versions: req.rpc_params.latest_versions,
        filter_delete_markers: req.rpc_params.filter_delete_markers,
        max_size: req.rpc_params.size_less,
        min_size: req.rpc_params.size_greater,
        limit: req.rpc_params.limit,
    };
    let delete_results;
    let objects;
    // TODO: Add support to delete_objects_by_query also for versioning or add another function to support versioning.
    if (req.bucket.versioning === 'DISABLED' && reply_objects !== true) {
        query.return_results = true; // we want to return the objects that were deleted
        objects = await MDStore.instance().delete_objects_by_query(query);
    } else {
        // TODO: change it to perform changes in batch. Won't scale
        objects = await MDStore.instance().find_objects(query);

        delete_results = await delete_multiple_objects(_.assign(req, {
            rpc_params: {
                bucket: req.bucket.name,
                objects: _.map(objects, obj => ({
                    key: obj.key,
                    version_id: req.rpc_params.delete_version ? MDStore.instance().get_object_version_id(obj) : '',
                }))
            }
        }));
    }

    const reply = { num_objects_deleted: objects.length };
    if (reply_objects) {
        //reply needs to include deleted objects
        //(this is used for LifecycleExpiratoin event notifications)
        //so map the md into (api friendly) object info,
        //or incude the error if deletion failed
        reply.deleted_objects = [];
        for (let i = 0; i < objects.length; ++i) {
            if (delete_results && delete_results[i].err_code) {
                reply.deleted_objects[i] = {
                    err_code: delete_results[i].err_code,
                    err_message: delete_results[i].err_message
                };
            } else {
                reply.deleted_objects[i] = get_object_info(objects[i]);
                reply.deleted_objects[i].delete_marker = delete_results && delete_results[i] && delete_results[i].created_delete_marker;
            }
        }
    }

    return reply;
}

/**
 * delete_multiple_objects_unordered deletes up to `limit` objects from a
 * bucket in no particular order (bucket wipe / reclaim). Fail closed on
 * Object Lock: refuse if any object is still locked.
 * @param {*} req
 */
async function delete_multiple_objects_unordered(req) {
    load_bucket(req, { include_deleting: true });
    const bucket_id = req.bucket._id;
    const limit = req.rpc_params.limit;
    dbg.log0(`delete_multiple_objects_unordered: bucket=${req.bucket.name} limit=${limit}`);

    // Stop if any object in the bucket is still locked.
    const has_locked_objects = await MDStore.instance().has_any_locked_objects_in_bucket(bucket_id);
    if (has_locked_objects) {
        dbg.error('delete_multiple_objects_unordered: refusing Object Lock protected wipe',
            req.bucket.name);
        throw new RpcError('OBJECT_LOCKED',
            'Cannot delete bucket objects: one or more objects are protected by Object Lock (retention or legal hold)');
    }

    // find_objects skips objects already marked for deletion.
    const objects = await MDStore.instance().find_objects({
        bucket_id: make_md_id(bucket_id),
        limit,
        key: undefined,
    });

    // Re-check batch before soft-delete (in-flight upload race after fence).
    // Reclaim never bypasses governance.
    if (objects.some(obj => _is_object_locked(obj))) {
        dbg.error('delete_multiple_objects_unordered: refusing locked objects in batch',
            req.bucket.name);
        throw new RpcError('OBJECT_LOCKED',
            'Cannot delete bucket objects: one or more objects are protected by Object Lock (retention or legal hold)');
    }

    await MDStore.instance().remove_objects_and_unset_latest(objects);

    const bucket_has_objects = await MDStore.instance().has_any_objects_for_bucket(bucket_id);
    return { is_empty: !bucket_has_objects };
}

// Sets the "deleted" field for all Object MDs with `upload_started: { $exists: true } and create_time < expiration threshold
async function delete_incomplete_multiparts(req) {
    load_bucket(req);
    dbg.log1(`[delete_incomplete_multiparts] LIFECYCLE from ${req.bucket.name} with days_after_initiation: ${req.rpc_params.days_after_initiation}`);
    const delete_count = await MDStore.instance().remove_pending_multiparts({
        bucket_id: req.bucket._id,
        days_after_initiation: req.rpc_params.days_after_initiation,
        prefix: req.rpc_params.prefix,
        limit: req.rpc_params.limit,
        size_less: req.rpc_params.size_less,
        size_greater: req.rpc_params.size_greater,
    });
    dbg.log1(`[delete_incomplete_multiparts] LIFECYCLE multipart deleted ${delete_count}`);

    const reply = { num_objects_deleted: delete_count };
    return reply;
}

async function delete_noncurrent_versions(req) {
    load_bucket(req);
    dbg.log1(`[delete_noncurrent_versions] LIFECYCLE from ${req.bucket.name} with params: ${req.rpc_params}`);
    const delete_count = await MDStore.instance().remove_noncurrent_versions({
        bucket_id: req.bucket._id,
        noncurrent_days: req.rpc_params.noncurrent_days,
        newer_noncurrent_versions: req.rpc_params.newer_noncurrent_versions,
        prefix: req.rpc_params.prefix,
        limit: req.rpc_params.limit,
        size_less: req.rpc_params.size_less,
        size_greater: req.rpc_params.size_greater,
        tags: req.rpc_params.tags
    });
    dbg.log1(`[delete_noncurrent_versions] LIFECYCLE deleted ${delete_count}`);

    const reply = { num_objects_deleted: delete_count };
    return reply;
}

async function delete_expired_delete_markers(req) {
    load_bucket(req);
    dbg.log1(`[delete_expired_delete_markers] LIFECYCLE from ${req.bucket.name} with params: ${req.rpc_params}`);
    const delete_count = await MDStore.instance().delete_orphaned_delete_marker({
        bucket_id: req.bucket._id,
        prefix: req.rpc_params.prefix,
        limit: req.rpc_params.limit,
        size_less: req.rpc_params.size_less,
        size_greater: req.rpc_params.size_greater,
    });
    dbg.log1(`[delete_expired_delete_markers] LIFECYCLE deleted ${delete_count}`);

    const reply = { num_objects_deleted: delete_count };
    return reply;
}

// The method list_objects is used for s3 access exclusively
// Read: http://docs.aws.amazon.com/AmazonS3/latest/API/RESTBucketGET.html
// TODO: Currently we implement v1 of list-objects need to implement v2 as well
// There are two main ways to store objects inside folders:
// First way (mainly used by Cyberduck) - The objects are stored inside folders
// In this case Cyberduck will create an empty "object" (size 0) for each folder
// So to upload /tmp/object.mp4, Cyberduck will upload 0 sized object with key tmp/
// And afterwards upload an object with the key /tmp/object.mp4, which will have the content
// Second way - The objects are stored inside folders but we don't create the folders
// In this case we just upload the objects and write the folder hierarchy in it's key
// So to we just upload a file with key /tmp/object.mp4 and the list_objects will resolve it
async function list_objects(req) {
    dbg.log1('object_server.list_objects', req.rpc_params);
    load_bucket(req);

    if (!await req.has_s3_bucket_permission(req.bucket, "s3:ListBucket")) {
        throw new RpcError('UNAUTHORIZED', 'requesting account is not authorized to list objects');
    }

    const limit = _list_limit(req.rpc_params.limit);
    if (!limit) return { is_truncated: false, objects: [], common_prefixes: [] };

    const state = {
        bucket_id: req.bucket._id,
        delimiter: req.rpc_params.delimiter || '',
        prefix: req.rpc_params.prefix || '',
        key_marker: req.rpc_params.key_marker || '',
        limit: limit + 1,
        user_limit: limit,
        objects: [],
        common_prefixes: [],
        is_truncated: false,
        done: false,
    };

    while (!state.done) {
        const results = await MDStore.instance().list_objects(state);
        _list_add_results(state, results);
    }

    return {
        objects: state.objects,
        common_prefixes: state.common_prefixes,
        is_truncated: state.is_truncated,
        next_marker: (state.is_truncated && state.key_marker) || undefined,
    };
}

async function list_object_versions(req) {
    dbg.log1('list_object_versions', req.rpc_params);
    load_bucket(req);

    const limit = _list_limit(req.rpc_params.limit);
    if (!limit) return { is_truncated: false, objects: [], common_prefixes: [] };

    const key_marker = req.rpc_params.key_marker || '';
    let version_seq_marker;
    if (key_marker && req.rpc_params.version_id_marker) {
        // in any case where the requested version_id_marker could not be resolved to a valid version_seq
        // we use a version_seq_marker=undefined which will inherently skip that key.
        if (req.rpc_params.version_id_marker === 'null') {
            const null_version = await MDStore.instance().find_object_null_version(req.bucket._id, key_marker);
            version_seq_marker = (null_version && null_version.version_seq) || undefined;
        } else {
            version_seq_marker = _parse_version_seq_from_version_id(req.rpc_params.version_id_marker);
        }
    }

    const state = {
        bucket_id: req.bucket._id,
        delimiter: req.rpc_params.delimiter || '',
        prefix: req.rpc_params.prefix || '',
        key_marker,
        version_seq_marker,
        limit: limit + 1,
        user_limit: limit,
        objects: [],
        common_prefixes: [],
        is_truncated: false,
        done: false,
    };

    while (!state.done) {
        const results = await MDStore.instance().list_object_versions(state);
        _list_add_results(state, results);
    }

    return {
        objects: state.objects,
        common_prefixes: state.common_prefixes,
        is_truncated: state.is_truncated,
        next_marker: (state.is_truncated && state.key_marker) || undefined,
        next_version_id_marker: (
            state.is_truncated &&
            state.version_seq_marker &&
            MDStore.instance().get_object_version_id({
                version_enabled: true,
                version_seq: state.version_seq_marker,
            })
        ) || undefined,
    };
}

async function list_uploads(req) {
    dbg.log1('list_uploads', req.rpc_params);
    load_bucket(req);

    const limit = _list_limit(req.rpc_params.limit);
    if (!limit) return { is_truncated: false, objects: [], common_prefixes: [] };

    const state = {
        bucket_id: req.bucket._id,
        delimiter: req.rpc_params.delimiter || '',
        prefix: req.rpc_params.prefix || '',
        key_marker: req.rpc_params.key_marker || '',
        upload_started_marker: req.rpc_params.key_marker && req.rpc_params.upload_id_marker ?
            MDStore.instance().make_md_id(req.rpc_params.upload_id_marker) : undefined,
        limit: limit + 1,
        user_limit: limit,
        objects: [],
        common_prefixes: [],
        is_truncated: false,
        done: false,
    };
    while (!state.done) {
        const results = await MDStore.instance().list_uploads(state);
        _list_add_results(state, results);
    }

    return {
        objects: state.objects,
        common_prefixes: state.common_prefixes,
        is_truncated: state.is_truncated,
        next_marker: (state.is_truncated && state.key_marker) || undefined,
        next_upload_id_marker: (state.is_truncated && String(state.upload_started_marker)) || undefined,
    };
}

function _list_limit(limit) {
    limit = _.isUndefined(limit) ? 1000 : limit;
    if (limit < 0) throw new Error('Limit must be a positive Integer');
    // In case that we've received max-keys 0, we should return an empty reply without is_truncated
    // This is used in order to follow aws spec and behaviour
    return Math.min(limit, 1000);
}

function _list_add_results(state, results) {
    let count = state.objects.length + state.common_prefixes.length;
    assert(count <= state.user_limit);

    if (!results.length) {
        state.done = true;
        return;
    }

    let has_common_prefixes = false;
    for (const obj of results) {
        // We always fetch user_limit+1 results which allows us to detect truncated reply
        if (count >= state.user_limit) {
            state.is_truncated = true;
            state.done = true;
            return;
        }
        state.limit -= 1;
        count += 1;
        if (obj.common_prefix) {
            state.key_marker = obj.key;
            state.upload_started_marker = undefined;
            state.version_seq_marker = undefined;
            state.common_prefixes.push(obj.key);
            has_common_prefixes = true;
        } else {
            state.key_marker = obj.key;
            state.upload_started_marker = obj.upload_started;
            state.version_seq_marker = obj.version_seq;
            state.objects.push(get_object_info(obj));
        }
    }

    // this case avoids another last query when we got less results and no common prefixes
    // with common prefixes we cannot avoid the last query because the results might be
    // less than the requested limit although there are more results to fetch
    //
    // for postgres we should not do another query, since the list command returns the required limit
    if (config.DB_TYPE === 'postgres' || (!has_common_prefixes && count >= state.user_limit)) {
        state.done = true;
    }
}

async function list_objects_admin(req) {
    dbg.log1('list_objects_admin', req.rpc_params);
    load_bucket(req);

    /** @type {RegExp} */
    let key;
    if (req.rpc_params.prefix) {
        key = new RegExp('^' + _.escapeRegExp(req.rpc_params.prefix));
    } else if (req.rpc_params.key_query) {
        key = new RegExp(_.escapeRegExp(req.rpc_params.key_query), 'i');
    } else if (req.rpc_params.key_regexp) {
        key = new RegExp(req.rpc_params.key_regexp);
    } else if (req.rpc_params.key_glob) {
        key = glob_to_regexp(req.rpc_params.key_glob);
    }

    let sort = req.rpc_params.sort;
    if (sort === 'state') sort = 'upload_started';

    const objects = await MDStore.instance().find_objects({
        bucket_id: req.bucket._id,
        key: key,
        upload_mode: req.rpc_params.upload_mode,
        latest_versions: req.rpc_params.latest_versions,
        filter_delete_markers: req.rpc_params.filter_delete_markers,
        max_create_time: req.rpc_params.create_time,
        limit: req.rpc_params.limit,
        skip: req.rpc_params.skip,
        sort,
        order: req.rpc_params.order,
        pagination: req.rpc_params.pagination
    });

    const objects_info = _.map(objects, obj => {
        const object_info = get_object_info(obj);
        // using the internal IP doesn't work when there is a different external ip
        // or when the intention is to use dns name.
        const { adminfo } = req.rpc_params;
        const endpoint =
            (adminfo && adminfo.signed_url_endpoint) ||
            addr_utils.get_base_address(req.system.system_address, { hint: 'EXTERNAL' }).hostname;

        const account_keys = req.account.access_keys[0];
        object_info.s3_signed_url = cloud_utils.get_signed_url({
            endpoint: endpoint,
            access_key: account_keys.access_key,
            secret_key: account_keys.secret_key,
            bucket: req.rpc_params.bucket,
            key: object_info.key,
            version_id: object_info.version_id
        });
        return object_info;
    });

    /** @type {string} */
    let empty_reason;
    if (!objects_info.length) {
        if (key) {
            empty_reason = 'NO_MATCHING_KEYS';
        } else if (req.rpc_params.upload_mode) {
            const has_uploads = await MDStore.instance().has_any_uploads_for_bucket(req.bucket._id);
            if (has_uploads) {
                empty_reason = 'NO_RESULTS';
            } else {
                empty_reason = 'NO_UPLOADS';
            }
        } else {
            const has_objects = await MDStore.instance().has_any_objects_for_bucket(req.bucket._id, req.rpc_params.upload_mode);
            if (has_objects) {
                const has_latests = await MDStore.instance().has_any_latest_objects_for_bucket(req.bucket._id, req.rpc_params.upload_mode);
                if (has_latests) {
                    empty_reason = 'NO_RESULTS';
                } else {
                    empty_reason = 'NO_LATEST';
                }
            } else {
                empty_reason = 'NO_OBJECTS';
            }
        }
    }

    return {
        objects: objects_info,
        empty_reason,
    };
}


async function report_error_on_object(req) {
    const bucket = req.rpc_params.bucket;
    // const key = req.rpc_params.key;
    // TODO should mark read errors on the object part & chunk?

    // report the blocks error to nodes monitor and allocator
    // so that next allocation attempts will use working nodes
    return nodes_client.instance().report_error_on_node_blocks(
        req.system._id, req.rpc_params.blocks_report, bucket);
}

function reset_s3_ops_counters(req) {
    return EndpointStatsStore.instance.reset_s3_ops_counters(req.system);
}

function read_s3_ops_counters(req) {
    return EndpointStatsStore.instance.get_s3_ops_counters(req.system);
}

async function add_endpoint_report(req) {
    const params = req.rpc_params;
    const bandwidth = (params.bandwidth || []).map(record => {
        const account = system_store.data.accounts.find(acc => {
            const access_key = acc.access_keys &&
                acc.access_keys[0] &&
                acc.access_keys[0].access_key;
            return access_key && (access_key.unwrap() === record.access_key.unwrap());
        });
        const bucket = system_store.data.buckets.find(bkt =>
            bkt.name.unwrap() === record.bucket.unwrap()
        );
        return {
            bucket: bucket && bucket._id,
            account: account && account._id,
            read_bytes: record.read_bytes,
            write_bytes: record.write_bytes,
            read_count: record.read_count,
            write_count: record.write_count
        };
    });

    return EndpointStatsStore.instance.accept_endpoint_report(req.system, {
        timestamp: params.timestamp,
        endpoint_group: params.group_name,
        hostname: params.hostname,
        cpu: params.cpu,
        memory: params.memory,
        s3_ops: params.s3_ops,
        bandwidth
    });
}

function report_endpoint_problems(req) {
    const HOUR_IN_MILI = 3600000;
    const params = req.rpc_params;
    const server_info = system_store.get_local_cluster_info();
    switch (params.problem) {
        case 'STRESS':
            return P.resolve()
                .then(() => {
                    if (params.node_id) {
                        return nodes_client.instance().read_node_by_id(req.system && req.system._id, params.node_id);
                    }
                })
                .then(node => {
                    const endpoint_name = node ? `node ${node.os_info.hostname}-${node.ip}` :
                        `server ${os.hostname()}-${(server_info && server_info.owner_secret) || '?'}`;
                    return Dispatcher.instance().alert(
                        'MAJOR',
                        req.system && req.system._id,
                        `Due to ${endpoint_name} high memory utilization,
                        the S3 service may suffer some slowdown. To increase service performance,
                        you can either increase the ${node ? "node's" : "server's"} resources or scale out S3 agents.`,
                        Dispatcher.rules.once_every(HOUR_IN_MILI)
                    );
                });
        default:
            dbg.error('got unknown problem from endpoint - ', params);
            break;
    }
}

// UTILS //////////////////////////////////////////////////////////


/**
 * @param {nb.ObjectMD} md
 * @returns {nb.ObjectInfo}
 */
function get_object_info(md, options = {}) {
    const bucket = system_store.data.get_by_id(md.bucket);
    return {
        obj_id: md._id.toHexString(),
        bucket: bucket.name,
        key: md.key,
        size: md.size || 0,
        etag: get_etag(md),
        md5_b64: md.md5_b64 || undefined,
        sha256_b64: md.sha256_b64 || undefined,
        storage_class: md.storage_class,
        target_data_info: md.target_data_info || undefined,
        content_type: md.content_type || 'application/octet-stream',
        content_encoding: md.content_encoding,
        create_time: md.create_time ? md.create_time.getTime() : md._id.getTimestamp().getTime(),
        last_modified_time: md.last_modified_time ? (md.last_modified_time.getTime()) : undefined,
        cache_last_valid_time: md.cache_last_valid_time ? md.cache_last_valid_time.getTime() : undefined,
        upload_started: md.upload_started ? md.upload_started.getTimestamp().getTime() : undefined,
        upload_size: _.isNumber(md.upload_size) ? md.upload_size : undefined,
        num_parts: md.num_parts,
        version_id: bucket.versioning === 'DISABLED' ? undefined : MDStore.instance().get_object_version_id(md),
        lock_settings: options.role === 'admin' ? md.lock_settings : undefined,
        is_latest: !md.version_past,
        delete_marker: md.delete_marker,
        xattr: md.xattr && _.mapKeys(md.xattr, (v, k) => k.replace(/@/g, '.')),
        stats: md.stats ? {
            reads: md.stats.reads || 0,
            last_read: (md.stats.last_read && md.stats.last_read.getTime()) || 0,
        } : {
            reads: 0,
            last_read: 0,
        },
        ...checksum_utils.checksum_reply_fields(md),
        tagging: md.tagging,
        encryption: md.encryption,
        tag_count: (md.tagging && md.tagging.length) || 0,
        object_owner: _get_object_owner(),
        transition_info: md.transition_info ? {
            status: md.transition_info.status,
            transition_start_ts: md.transition_info.transition_start_ts ?
                new Date(md.transition_info.transition_start_ts).getTime() : undefined,
            transition_end_ts: md.transition_info.transition_end_ts ?
                new Date(md.transition_info.transition_end_ts).getTime() : undefined,
            source_info: md.transition_info.source_info ? {
                storage_class: md.transition_info.source_info.storage_class,
                reclaimed: md.transition_info.source_info.reclaimed ?
                    new Date(md.transition_info.source_info.reclaimed).getTime() : undefined,
            } : undefined,
        } : undefined,
        restore_status: md.restore_status ? {
            ongoing: md.restore_status.ongoing,
            days: md.restore_status.days,
            ongoing_since: md.restore_status.ongoing_since ?
                new Date(md.restore_status.ongoing_since).getTime() : undefined,
            expiry_time: md.restore_status.expiry_time ?
                new Date(md.restore_status.expiry_time).getTime() : undefined,
        } : undefined,
    };
}

/**
 * _get_object_owner in the future we will return object owner
 * currently not implemented because ACLs are not implemented as well
 */
function _get_object_owner() {
    return undefined;
}

function load_bucket(req, { include_deleting } = {}) {
    const bucket = req.system.buckets_by_name && req.system.buckets_by_name[req.rpc_params.bucket.unwrap()];
    if (!bucket || (bucket.deleting && !include_deleting)) {
        throw new RpcError('NO_SUCH_BUCKET', 'No such bucket: ' + req.rpc_params.bucket);
    }

    // Don't check for permission here - assume authorized in the endpoint
    req.bucket = bucket;
}

/**
 * @param {Object} req
 * @returns {Promise<nb.ObjectMD>}
 */
async function find_object_md(req) {
    let obj;
    load_bucket(req);
    // requests can omit obj_id if the caller does not care about consistency of the object identity between calls
    // which is othersize
    if (req.rpc_params.obj_id) {
        const _id = get_obj_id(req, 'BAD_OBJECT_ID');
        obj = await MDStore.instance().find_object_by_id(_id);
    } else if (req.rpc_params.version_id) {
        if (req.rpc_params.version_id === 'null') {
            obj = await MDStore.instance().find_object_null_version(req.bucket._id, req.rpc_params.key);
        } else {
            const version_seq = _parse_version_seq_from_version_id(req.rpc_params.version_id);
            if (!version_seq) {
                throw new RpcError('BAD_OBJECT_VERSION_ID', `bad version id ${req.rpc_params.version_id}`);
            }
            obj = await MDStore.instance().find_object_by_version(req.bucket._id, req.rpc_params.key, version_seq);
        }
    } else {
        obj = await MDStore.instance().find_object_latest(req.bucket._id, req.rpc_params.key);
    }
    check_object_mode(req, obj, 'NO_SUCH_OBJECT');
    return obj;
}

/**
 * @param {Object} req
 * @returns {Promise<nb.ObjectMD>}
 */
async function find_object_upload(req) {
    load_bucket(req);
    const obj_id = get_obj_id(req, 'NO_SUCH_UPLOAD');
    const obj = await MDStore.instance().find_object_by_id(obj_id);
    check_object_mode(req, obj, 'NO_SUCH_UPLOAD');
    return obj;
}

/**
 * @param {Object} req
 */
async function get_upload_object_range_info(req) {
    dbg.log1('object_server.get_upload_object_range_info:', req.rpc_params);
    throw_if_maintenance(req);

    const obj = await find_cached_partial_object_upload(req);
    const tier = await map_server.select_tier_for_write(req.bucket);
    const encryption = _get_encryption_for_object(req);

    return {
        obj_id: obj._id,
        bucket_id: req.bucket._id,
        upload_size: obj.upload_size,
        tier_id: tier._id,
        chunk_split_config: req.bucket.tiering.chunk_split_config,
        chunk_coder_config: tier.chunk_config.chunk_coder_config,
        encryption,
        bucket_master_key_id: (req.bucket.master_key_id.disabled === false && req.bucket.master_key_id._id) || undefined
    };
}

/**
 * @param {Object} req
 * @returns {Promise<nb.ObjectMD>}
 */
async function find_cached_object_upload(req) {
    load_bucket(req);
    const obj_id = get_obj_id(req, 'NO_SUCH_UPLOAD');
    const obj = await object_md_cache.get_with_cache(String(obj_id));
    check_object_mode(req, obj, 'NO_SUCH_UPLOAD');
    return obj;
}

/**
 * @param {Object} req
 * @returns {Promise<nb.ObjectMD>}
 */
async function find_cached_partial_object_upload(req) {
    load_bucket(req);
    // Use "NO_SUCH_OBJECT" for rpc error instead of "NO_SUCH_UPLOAD"
    // since partial object does not always have upload part
    const obj_id = get_obj_id(req, 'NO_SUCH_OBJECT');
    const obj = await object_md_cache.get_with_cache(String(obj_id));
    check_object_mode(req, obj, 'NO_SUCH_OBJECT');
    return obj;
}

function get_obj_id(req, rpc_code) {
    if (!MDStore.instance().is_valid_md_id(req.rpc_params.obj_id)) {
        throw new RpcError(rpc_code, `invalid obj_id ${req.rpc_params.obj_id}`);
    }
    return MDStore.instance().make_md_id(req.rpc_params.obj_id);
}

/**
 * @param {Object} req
 * @param {nb.ObjectMD} obj
 * @param {string} rpc_code
 */
function check_object_mode(req, obj, rpc_code) {
    if (!obj || obj.deleted || obj.delete_marker) {
        throw new RpcError(rpc_code,
            `No such object: obj_id ${req.rpc_params.obj_id} bucket ${req.rpc_params.bucket} key ${req.rpc_params.key}`);
    }
    if (String(req.system._id) !== String(obj.system)) {
        throw new RpcError(rpc_code,
            `No such object in system: obj_id ${req.rpc_params.obj_id} bucket ${req.rpc_params.bucket} key ${req.rpc_params.key}`);
    }
    if (String(req.bucket._id) !== String(obj.bucket)) {
        throw new RpcError(rpc_code,
            `No such object in bucket: obj_id ${req.rpc_params.obj_id} bucket ${req.rpc_params.bucket} key ${req.rpc_params.key}`);
    }
    if (req.rpc_params.key !== obj.key) {
        throw new RpcError(rpc_code,
            `No such object for key: ${obj.key} obj_id ${req.rpc_params.obj_id} bucket ${req.rpc_params.bucket} key ${req.rpc_params.key}`);
    }
    if (rpc_code === 'NO_SUCH_UPLOAD') {
        if (!obj.upload_started) {
            throw new RpcError(rpc_code,
                `Object not in upload mode: obj_id ${req.rpc_params.obj_id} bucket ${req.rpc_params.bucket} key ${req.rpc_params.key}`);
        }
    }
    return obj;
}

/**
 * Return the etag ("Entity tag") for the given entity.
 * Entity can be ObjectMD or ObjectMultipart or an updates for one of those.
 *
 * Notice that if the etag field is returns from md5 hex then we can put it as is,
 * however if we use a sha256 or id we have to add some prefix with a dash so that
 * s3 clients can understand that this is not an md5.
 *
 * These fallbacks allow us to configure our endpoints to disable md5 calculations
 * for use cases where performance matters more, see config.IO_CALC_MD5_ENABLED.
 *
 * @typedef {{
 *  etag?: string;
 *  md5_b64?: string;
 *  sha256_b64?: string;
 *  _id?: nb.ID;
 * }} EtagEntity
 *
 * @param {EtagEntity} entity
 * @param {EtagEntity} [updates]
 * @returns {string}
 */
function get_etag(entity, updates) {
    const etag = updates?.etag || entity.etag;
    if (etag) return etag;

    const md5_b64 = updates?.md5_b64 || entity.md5_b64;
    if (md5_b64) return Buffer.from(md5_b64, 'base64').toString('hex');

    const sha256_b64 = updates?.sha256_b64 || entity.sha256_b64;
    if (sha256_b64) return 'sha256-' + Buffer.from(sha256_b64, 'base64').toString('hex');

    let id = updates?._id || entity._id;
    if (typeof id === 'string') id = make_md_id(id);
    if (id) return 'id-' + id.toHexString();

    return '';
}

function throw_if_maintenance(req) {
    if (req.system && system_utils.system_in_maintenance(req.system._id)) {
        throw new RpcError('SYSTEM_IN_MAINTENANCE',
            'Operation not supported during maintenance mode');
    }
}

function check_quota(bucket) {
    if (!bucket.quota) return;

    const quota = new Quota(bucket.quota);
    const alerts = [];
    const major_messages = [];
    quota.add_quota_alerts(system_store.data.systems[0]._id, bucket, alerts);
    for (const alert of alerts) {
        Dispatcher.instance().alert(alert.sev, alert.sysid, alert.alert, alert.rule);
        if (alert.sev === 'MAJOR') {
            major_messages.push(alert.alert);
        }
    }

    if (major_messages.length > 0) {
        const message = major_messages.join();
        dbg.error(message);
        throw new RpcError('OBJECT_QUOTA_EXCEEDED', message);
    }
}

async function get_object_restore_info(req) {
    dbg.log1('object_server.get_object_restore_info:', req.rpc_params);
    load_bucket(req);
    const obj = await find_object_md(req);
    const info = get_object_info(obj);
    return {
        obj_id: info.obj_id,
        bucket_id: String(obj.bucket),
        storage_class: info.storage_class,
        restore_status: info.restore_status,
    };
}


function _parse_version_seq_from_version_id(version_str) {
    return (version_str.startsWith('nbver-') && Number(version_str.slice(6))) || undefined;
}

function _get_delete_obj_reply(deleted_obj, created_obj) {
    const reply = {};
    if (deleted_obj) {
        reply.deleted_version_id = MDStore.instance().get_object_version_id(deleted_obj);
        reply.deleted_delete_marker = deleted_obj.delete_marker;
    }
    if (created_obj) {
        reply.created_version_id = MDStore.instance().get_object_version_id(created_obj);
        reply.created_delete_marker = created_obj.delete_marker;
    }
    return reply;
}


async function _put_object_handle_latest_with_retries({ req, put_obj, set_updates, unset_updates, deferred_mappings = undefined }) {
    const put_obj_attempts = 3;
    await P.retry({
        func: async () => {
            await _put_object_handle_latest({ req, put_obj, set_updates, unset_updates, deferred_mappings });
        },
        attempts: put_obj_attempts,
        delay_ms: 50,
        should_retry_func: err => MDStore.instance().is_err_duplicate_key(err),
        error_logger: err => dbg.log0('got duplicate key error in _put_object_handle_latest. retrying...',
            'bucket=', req.bucket.name, 'key=', put_obj.key, 'err=', err)
    });
    // The upload has ended (upload_started is unset on completion) - drop any stale
    // cached entry so that a racing create_multipart (served from object_md_cache)
    // won't see upload_started still set and insert an orphan multipart row.
    object_md_cache.invalidate_key(String(put_obj._id));
}

async function _put_object_handle_latest({ req, put_obj, set_updates, unset_updates, deferred_mappings }) {
    const bucket_versioning = req.bucket.versioning;

    if (bucket_versioning === 'DISABLED') {
        if (http_utils.has_md_conditions(req.rpc_params.md_conditions)) {
            const obj = await MDStore.instance().find_object_null_version(req.bucket._id, put_obj.key);
            http_utils.check_md_conditions(req.rpc_params.md_conditions, obj);
            if (obj) {
                if (deferred_mappings) {
                    await MDStore.instance().delete_and_insert_deferred({
                        delete_obj_id: obj._id,
                        object_md: put_obj,
                        ...deferred_mappings,
                    });
                } else {
                    await MDStore.instance().complete_object_upload_latest_mark_remove_current_and_delete({
                        unmark_obj: obj,
                        put_obj: put_obj,
                        set_updates,
                        unset_updates,
                    });
                }
            } else if (deferred_mappings) {
                await MDStore.instance().insert_mappings_in_transaction({
                    object_md: put_obj,
                    ...deferred_mappings,
                });
            } else {
                await MDStore.instance().update_object_by_id(put_obj._id, set_updates, unset_updates);
            }
        } else if (deferred_mappings) {
            // No md_conditions: soft-delete by key + insert new object + mappings in one batch
            await MDStore.instance().delete_and_insert_deferred({
                bucket_id: req.bucket._id,
                key: put_obj.key,
                object_md: put_obj,
                ...deferred_mappings,
            });
        } else {
            // No md_conditions: soft-delete by key + update put_obj in one batch
            await MDStore.instance().complete_object_upload_mark_remove_by_key({
                bucket_id: req.bucket._id,
                key: put_obj.key,
                put_obj,
                set_updates,
                unset_updates,
            });
        }
        return;
    }

    if (bucket_versioning === 'ENABLED') {
        const obj = await MDStore.instance().find_object_latest(req.bucket._id, put_obj.key);
        http_utils.check_md_conditions(req.rpc_params.md_conditions, obj);
        if (obj) {
            // 3, 6
            await MDStore.instance().complete_object_upload_latest_mark_remove_current({
                unmark_obj: obj,
                put_obj,
                set_updates,
                unset_updates,
            });
        } else {
            // 6
            await MDStore.instance().update_object_by_id(put_obj._id, set_updates, unset_updates);
        }
        return;
    }

    if (bucket_versioning === 'SUSPENDED') {
        const obj = await MDStore.instance().find_object_null_version(req.bucket._id, put_obj.key);
        if (obj) {
            // 2, 3, 6, 7
            if (obj.version_past) {
                const latest_obj = await MDStore.instance().find_object_latest(req.bucket._id, put_obj.key);
                http_utils.check_md_conditions(req.rpc_params.md_conditions, latest_obj);
                if (latest_obj) {
                    // 2, 3, 6, 7
                    await MDStore.instance().complete_object_upload_latest_mark_remove_current_and_delete({
                        delete_obj: obj,
                        unmark_obj: latest_obj,
                        put_obj,
                        set_updates,
                        unset_updates,
                    });
                } else {
                    // 6
                    await MDStore.instance().update_object_by_id(put_obj._id, set_updates, unset_updates);
                }
            } else {
                http_utils.check_md_conditions(req.rpc_params.md_conditions, obj);
                await MDStore.instance().complete_object_upload_latest_mark_remove_current_and_delete({
                    unmark_obj: obj,
                    put_obj,
                    set_updates,
                    unset_updates,
                });
            }
        } else {
            const latest_obj = await MDStore.instance().find_object_latest(req.bucket._id, put_obj.key);
            http_utils.check_md_conditions(req.rpc_params.md_conditions, latest_obj);
            if (latest_obj) {
                // 3, 6
                await MDStore.instance().complete_object_upload_latest_mark_remove_current({
                    unmark_obj: latest_obj,
                    put_obj,
                    set_updates,
                    unset_updates,
                });
            } else {
                // 6
                await MDStore.instance().update_object_by_id(put_obj._id, set_updates, unset_updates);
            }
        }
    }
}

/**
 * True when Object Lock still protects the version from permanent delete.
 *   bypass_governance: caller already decided Bypass is allowed for this request
 *   (S3 DeleteObject / PutObjectRetention with the Bypass header). Lifecycle never
 *   calls this helper; NoncurrentVersionExpiration skips locked versions in MDStore
 *   SQL and has no governance bypass path.
 *
 * @param {object} obj
 * @param {{ bypass_governance?: boolean, now?: Date }} [options]
 */
function _is_object_locked(obj, options = {}) {
    const lock = obj.lock_settings;
    if (!lock) return false;
    if (lock.legal_hold?.status === 'ON') return true;
    if (!lock.retention) return false;
    const retain_until_date = new Date(lock.retention.retain_until_date);
    const now = options.now || new Date();
    if (retain_until_date <= now) return false;
    if (lock.retention.mode === 'COMPLIANCE') return true;
    if (lock.retention.mode === 'GOVERNANCE') return !options.bypass_governance;
    // Unknown/missing retention mode with a future retain-until (active retention).
    return true;
}

function _throw_if_object_locked(obj, req) {
    const bypass_governance = Boolean(req.rpc_params?.bypass_governance);
    if (_is_object_locked(obj, { bypass_governance })) {
        dbg.error('object is locked, can not delete object', obj);
        throw new RpcError('OBJECT_LOCKED',
            'Access Denied because object protected by object lock.');
    }
}

async function _delete_object_version(req) {
    const { version_id } = req.rpc_params;
    const bucket_versioning = req.bucket.versioning;
    const version_seq = _parse_version_seq_from_version_id(version_id);
    if (version_id !== 'null' && !version_seq) {
        throw new RpcError('BAD_OBJECT_VERSION_ID', `bad version id ${version_id}`);
    }

    if (bucket_versioning === 'DISABLED') {
        const obj = version_id === 'null' && await MDStore.instance().find_object_or_upload_null_version(req.bucket._id, req.rpc_params.key);
        http_utils.check_md_conditions(req.rpc_params.md_conditions, obj);

        if (!obj) return { reply: {} };
        if (obj.delete_marker) dbg.error('versioning disabled bucket null objects should not have delete_markers', obj);
        // 2, 3, 8

        await MDStore.instance().remove_object_and_unset_latest(obj);
        return { obj, reply: _get_delete_obj_reply(obj) };
    }

    if (bucket_versioning === 'ENABLED' || bucket_versioning === 'SUSPENDED') {
        const obj = version_id === 'null' ?
            await MDStore.instance().find_object_or_upload_null_version(req.bucket._id, req.rpc_params.key) :
            await MDStore.instance().find_object_by_version(req.bucket._id, req.rpc_params.key, version_seq);
        http_utils.check_md_conditions(req.rpc_params.md_conditions, obj);
        if (!obj) return { reply: {} };

        _throw_if_object_locked(obj, req);
        if (obj.version_past) {
            // 2, 8
            await MDStore.instance().delete_object_by_id(obj._id);
            return { obj, reply: _get_delete_obj_reply(obj) };
        } else {
            // deleting latest
            // we need to find the previous and make it the new latest
            const prev_version = await MDStore.instance().find_object_prev_version(req.bucket._id, req.rpc_params.key);
            if (prev_version) {
                // 2, 3, 4, 8
                await MDStore.instance().remove_object_move_latest(obj, prev_version);
                return { obj, reply: _get_delete_obj_reply(obj) };
            } else {
                // 2, 3, 8
                await MDStore.instance().remove_object_and_unset_latest(obj);
                return { obj, reply: _get_delete_obj_reply(obj) };
            }
        }
    }
}

async function _delete_object_only_key(req) {
    const bucket_versioning = req.bucket.versioning;
    // Same gate as create_object_upload: mode strict, including while enforcement is paused.
    const quota_triggers = is_strict_quota(req.bucket) ? ['quota'] : undefined;

    if (bucket_versioning === 'DISABLED') {
        const obj = await MDStore.instance().find_object_latest(req.bucket._id, req.rpc_params.key);
        http_utils.check_md_conditions(req.rpc_params.md_conditions, obj);
        if (!obj) return { reply: {} };
        if (obj.delete_marker) dbg.error('versioning disabled bucket null objects should not have delete_markers', obj);
        // 2, 3, 8

        await MDStore.instance().remove_object_and_unset_latest(obj);
        return { obj, reply: _get_delete_obj_reply(obj) };
    }

    if (bucket_versioning === 'ENABLED') {
        const obj = await MDStore.instance().find_object_latest(req.bucket._id, req.rpc_params.key);
        http_utils.check_md_conditions(req.rpc_params.md_conditions, obj);
        if (obj) {
            // 3, 5
            const delete_marker = await MDStore.instance().insert_object_delete_marker_move_latest(
                obj, /* version_enabled: */ true, quota_triggers);
            return { obj, reply: _get_delete_obj_reply(null, delete_marker) };
        } else {
            // 5
            const delete_marker = await MDStore.instance().insert_object_delete_marker({
                bucket: req.bucket._id,
                system: req.system._id,
                key: req.rpc_params.key,
                version_enabled: true,
            }, quota_triggers);
            return { reply: _get_delete_obj_reply(null, delete_marker) };
        }
    }

    if (bucket_versioning === 'SUSPENDED') {
        const obj = await MDStore.instance().find_object_null_version(req.bucket._id, req.rpc_params.key);
        if (obj) {
            if (obj.version_past) {
                const latest_obj = await MDStore.instance().find_object_latest(req.bucket._id, req.rpc_params.key);
                if (latest_obj) {
                    // 3, 5
                    http_utils.check_md_conditions(req.rpc_params.md_conditions, latest_obj);
                    const delete_marker = await MDStore.instance().insert_object_delete_marker_move_latest_with_delete(
                        obj, latest_obj, quota_triggers);
                    return { obj, reply: _get_delete_obj_reply(obj, delete_marker) };
                } else {
                    // TODO: Should not happen since it means that we do not have latest
                    throw new RpcError('NO_SUCH_OBJECT', 'No such object: ' + req.rpc_params.key);
                }
            } else {
                // 2, 3, 5
                http_utils.check_md_conditions(req.rpc_params.md_conditions, obj);
                const delete_marker = await MDStore.instance().insert_object_delete_marker_move_latest_with_delete(
                    obj, undefined, quota_triggers);
                return { obj, reply: _get_delete_obj_reply(obj, delete_marker) };
            }
        } else {
            const latest_obj = await MDStore.instance().find_object_latest(req.bucket._id, req.rpc_params.key);
            http_utils.check_md_conditions(req.rpc_params.md_conditions, latest_obj);
            if (latest_obj) {
                // 3, 5
                const delete_marker = await MDStore.instance().insert_object_delete_marker_move_latest(
                    latest_obj, undefined, quota_triggers);
                return { reply: _get_delete_obj_reply(null, delete_marker) };
            } else {
                // 5
                const delete_marker = await MDStore.instance().insert_object_delete_marker({
                    bucket: req.bucket._id,
                    system: req.system._id,
                    key: req.rpc_params.key,
                }, quota_triggers);
                return { reply: _get_delete_obj_reply(null, delete_marker) };
            }
        }
    }
}


async function update_endpoint_stats(req) {
    console.log(`update_endpoint_stats. namespace_stats =`, req.rpc_params.namespace_stats);
    const namespace_stats = req.rpc_params.namespace_stats || [];
    const bucket_counters = req.rpc_params.bucket_counters || [];
    await P.all([
        P.map_with_concurrency(5, namespace_stats, stats =>
            IoStatsStore.instance().update_namespace_resource_io_stats({
                system: req.system._id,
                namespace_resource_id: stats.namespace_resource_id,
                stats: stats.io_stats
            })
        ),
        P.map_with_concurrency(5, bucket_counters, counter =>
            update_bucket_counters({ ...counter, system: req.system })
        )
    ]);
}


/**
 * @param {nb.ObjectMD} obj
 * @param {Object} multipart_req
 */
async function _complete_object_multiparts(obj, multipart_req) {
    const context = {
        pos: 0,
        seq: 0,
        num_parts: 0,
        parts_updates: [],
    };

    const [multiparts, parts] = await Promise.all([
        MDStore.instance().find_all_multiparts_of_object(obj._id),
        MDStore.instance().find_all_parts_of_object(obj)
    ]);

    let next_part_num = 1;
    const md5 = crypto.createHash('md5');
    const parts_by_mp = _.groupBy(parts, 'multipart');
    const multiparts_by_num = _.groupBy(multiparts, 'num');
    const used_parts = [];
    const used_multiparts = [];

    for (const { num, etag } of multipart_req) {
        if (num !== next_part_num) {
            throw new RpcError('INVALID_PART',
                `multipart num=${num} etag=${etag} expected next_part_num=${next_part_num}`);
        }
        next_part_num += 1;
        const group = multiparts_by_num[num];
        group.sort(_sort_multiparts_by_create_time);
        const mp = group.find(it => Boolean(get_etag(it) === etag && it.create_time));
        if (!mp) {
            throw new RpcError('INVALID_PART',
                `multipart num=${num} etag=${etag} not found in group ${util.inspect(group)}`);
        }
        if (mp.md5_b64) {
            md5.update(Buffer.from(mp.md5_b64, 'base64'));
        } else {
            md5.update(get_etag(mp));
        }
        const mp_parts = parts_by_mp[mp._id.toHexString()] || [];
        _complete_next_parts(mp_parts, context);
        used_multiparts.push(mp);
        for (const part of mp_parts) {
            used_parts.push(part);
        }
    }

    const multipart_etag = md5.digest('hex') + '-' + (next_part_num - 1);
    const composite_checksum = checksum_utils.composite_checksum_from_parts(used_multiparts);
    checksum_utils.assign_multipart_composite(null, obj.checksum_algorithm, composite_checksum);
    const unused_parts = _.difference(parts, used_parts);
    const unused_multiparts = _.difference(multiparts, used_multiparts);
    const chunks_to_dereference = unused_parts.map(part => part.chunk);
    const used_multiparts_ids = used_multiparts.map(mp => mp._id);

    dbg.log1('_complete_object_multiparts:', obj, 'size', context.pos,
        'num_parts', context.num_parts, 'multipart_etag', multipart_etag);

    // Fold the part/multipart updates + soft-deletes into a single transaction (one round trip).
    await MDStore.instance().complete_multiparts_in_transaction({
        parts_updates: context.parts_updates,
        used_multipart_ids: used_multiparts_ids,
        unused_parts,
        unused_multiparts,
    });
    // Chunk dereferencing must run after the part deletions commit, since it reads which
    // chunks are now unreferenced; keep it out of the batch rather than racing it.
    if (chunks_to_dereference.length) {
        await map_deleter.stamp_chunks_if_unreferenced(chunks_to_dereference);
    }

    return {
        size: context.pos,
        num_parts: context.num_parts,
        multipart_etag,
        composite_checksum,
    };
}


function _sort_multiparts_by_create_time(a, b) {
    if (!b.create_time) return 1;
    if (!a.create_time) return -1;
    return b.create_time - a.create_time;
}

function _complete_next_parts(parts, context) {
    parts.sort(_sort_parts_by_seq);
    const start_pos = context.pos;
    const start_seq = context.seq;
    for (const part of parts) {
        assert.strictEqual(part.start, context.pos - start_pos);
        assert.strictEqual(part.seq, context.seq - start_seq);
        const len = part.end - part.start;
        const updates = {
            _id: part._id,
            unset_updates: { uncommitted: 1 },
        };
        if (part.seq !== context.seq) {
            updates.set_updates = {
                seq: context.seq,
                start: context.pos,
                end: context.pos + len,
            };
        }
        context.parts_updates.push(updates);
        context.pos += len;
        context.seq += 1;
        context.num_parts += 1;
    }
}

function _sort_parts_by_seq(a, b) {
    return a.seq - b.seq;
}

async function update_bulk_delete_results(objects, object_index_map, results, objects_count) {
    if (!objects.length) {
        return;
    }

    const obj_seqs = await MDStore.instance().alloc_next_n_object_version_seq(objects_count);
    let seq = obj_seqs.start;
    for (const { data: obj_md } of objects) {
        const indices = object_index_map[obj_md.key];
        for (const j of indices) {
            const reply = _get_delete_obj_reply(obj_md);
            reply.seq = seq <= obj_seqs.end ? seq : await MDStore.instance().alloc_object_version_seq();
            seq += 1;
            results[j] = reply;
        }
    }
}

/**
 * Create Quota trigger in objectmds schema

 */
async function create_quota_trigger() {
    await MDStore.instance().create_quota_trigger();
}

/**
 * API to delete the all quota usage to rows from the quotausages schema,
 * when the quota no longer strict or bucket deleted.
 *
 * @param {*} req - RPC request containing the scope_id.
 */
async function delete_quota_usage(req) {
    const { scope_id } = req.rpc_params;
    await MDStore.instance().delete_quota_usage(scope_id);
}


function is_strict_quota(bucket) {
    return new Quota(bucket?.quota).is_strict();
}


// EXPORTS
// object upload
exports.create_object_upload = create_object_upload;
exports.complete_object_upload = complete_object_upload;
exports.abort_object_upload = abort_object_upload;
exports.get_upload_object_range_info = get_upload_object_range_info;
exports.read_object_upload = read_object_upload;
// multipart
exports.create_multipart = create_multipart;
exports.complete_multipart = complete_multipart;
exports.list_multiparts = list_multiparts;
// mapping
exports.get_mapping = get_mapping;
exports.put_mapping = put_mapping;
exports.copy_object_mapping = copy_object_mapping;
exports.read_object_mapping = read_object_mapping;
exports.read_object_mapping_admin = read_object_mapping_admin;
exports.read_node_mapping = read_node_mapping;
// object meta-data
exports.read_object_md = read_object_md;
exports.read_object_md_by_id = read_object_md_by_id;
exports.update_object_md = update_object_md;
exports.get_object_restore_info = get_object_restore_info;
// deletion
exports.delete_object = delete_object;
exports.delete_multiple_objects = delete_multiple_objects;
exports.delete_incomplete_multiparts = delete_incomplete_multiparts;
exports.delete_noncurrent_versions = delete_noncurrent_versions;
exports.delete_expired_delete_markers = delete_expired_delete_markers;
exports.delete_multiple_objects_by_filter = delete_multiple_objects_by_filter;
exports.delete_multiple_objects_unordered = delete_multiple_objects_unordered;
// listing
exports.list_objects = list_objects;
exports.list_uploads = list_uploads;
exports.list_object_versions = list_object_versions;
exports.list_objects_admin = list_objects_admin;
// error handling
exports.report_error_on_object = report_error_on_object;
exports.report_endpoint_problems = report_endpoint_problems;
// stats
exports.add_endpoint_report = add_endpoint_report;
exports.read_s3_ops_counters = read_s3_ops_counters;
exports.reset_s3_ops_counters = reset_s3_ops_counters;
exports.check_quota = check_quota;
exports.update_endpoint_stats = update_endpoint_stats;
exports.put_object_tagging = put_object_tagging;
exports.get_object_tagging = get_object_tagging;
exports.delete_object_tagging = delete_object_tagging;
// object lock
exports.put_object_legal_hold = put_object_legal_hold;
exports.get_object_legal_hold = get_object_legal_hold;
exports.put_object_retention = put_object_retention;
exports.get_object_retention = get_object_retention;
exports.calc_retention = calc_retention;
// lifecycle
exports.find_objects_to_transition = find_objects_to_transition;
exports.find_versioned_objects_to_transition = find_versioned_objects_to_transition;
exports.update_transition_info = update_transition_info;
exports.unset_transition_in_progress = unset_transition_in_progress;
exports.delete_quota_usage = delete_quota_usage;
exports.create_quota_trigger = create_quota_trigger;

if (process.env.NODE_ENV === 'test') {
    exports.__testing = {
        update_bulk_delete_results,
        _is_object_locked,
        _throw_if_object_locked,
    };
}
