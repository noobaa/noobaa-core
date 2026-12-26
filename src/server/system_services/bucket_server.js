/* Copyright (C) 2016 NooBaa */
/* eslint max-lines: ['error', 3000] */
'use strict';

/** @typedef {typeof import('../../sdk/nb')} nb */

const _ = require('lodash');
const net = require('net');
const fs = require('fs');

const P = require('../../util/promise');
const dbg = require('../../util/debug_module')(__filename);
const SensitiveString = require('../../util/sensitive_string');
const config = require('../../../config');
const MDStore = require('../object_services/md_store').MDStore;
const BucketStatsStore = require('../analytic_services/bucket_stats_store').BucketStatsStore;
const fs_utils = require('../../util/fs_utils');
const js_utils = require('../../util/js_utils');
const { RpcError } = require('../../rpc');
const Dispatcher = require('../notifications/dispatcher');
const size_utils = require('../../util/size_utils');
const BigInteger = size_utils.BigInteger;
const server_rpc = require('../server_rpc');
const tier_server = require('./tier_server');
const cloud_utils = require('../../util/cloud_utils');
const nodes_client = require('../node_services/nodes_client');
const pool_server = require('../system_services/pool_server');
const system_store = require('../system_services/system_store').get_instance();
const replication_store = require('../system_services/replication_store');
const node_allocator = require('../node_services/node_allocator');
const usage_aggregator = require('../bg_services/usage_aggregator');
const chunk_config_utils = require('../utils/chunk_config_utils');
const NetStorage = require('../../util/NetStorageKit-Node-master/lib/netstorage');
const access_policy_utils = require('../../util/access_policy_utils');
const schema_utils = require('../../util/schema_utils');
const path = require('path');
const KeysSemaphore = require('../../util/keys_semaphore');
const bucket_semaphore = new KeysSemaphore(1);
const vector_bucket_semaphore = new KeysSemaphore(1);
const Quota = require('../system_services/objects/quota');
const { STORAGE_CLASS_GLACIER_IR } = require('../../endpoint/s3/s3_utils');
const noobaa_s3_client = require('../../sdk/noobaa_s3_client/noobaa_s3_client');
const replication_utils = require('../../server/utils/replication_utils');
const auth_server = require('../common_services/auth_server');

const VALID_BUCKET_NAME_REGEXP =
    /^(([a-z0-9]|[a-z0-9][a-z0-9-]*[a-z0-9])\.)*([a-z0-9]|[a-z0-9][a-z0-9-]*[a-z0-9])$/;

const EXTERNAL_BUCKET_LIST_TO = 30 * 1000; //30s
const EXTERNAL_BUCKET_ENCRYPTION = 30 * 1000; //30s

function new_bucket_defaults(name, system_id, tiering_policy_id, owner_account_id, tag, lock_enabled) {
    const now = Date.now();
    return {
        _id: system_store.new_system_store_id(),
        name: name,
        tag: js_utils.default_value(tag, ''),
        system: system_id,
        owner_account: owner_account_id,
        tiering: tiering_policy_id,
        storage_stats: {
            chunks_capacity: 0,
            blocks_size: 0,
            pools: {},
            objects_size: 0,
            objects_count: 0,
            objects_hist: [],
            // new buckets creation date will be rounded down to config.MD_AGGREGATOR_INTERVAL (30 seconds)
            last_update: (Math.floor(now / config.MD_AGGREGATOR_INTERVAL) * config.MD_AGGREGATOR_INTERVAL) -
                (2 * config.MD_GRACE_IN_MILLISECONDS),
        },
        versioning: lock_enabled ? 'ENABLED' : 'DISABLED',
        object_lock_configuration: {
            object_lock_enabled: lock_enabled ? 'Enabled' : 'Disabled',
        },
        cors_configuration_rules: config.S3_CORS_DEFAULTS_ENABLED ? [{
            allowed_origins: config.S3_CORS_ALLOW_ORIGIN,
            allowed_methods: config.S3_CORS_ALLOW_METHODS,
            allowed_headers: config.S3_CORS_ALLOW_HEADERS,
            expose_headers: config.S3_CORS_EXPOSE_HEADERS,
        }] : undefined,
    };
}

function new_vector_bucket_defaults(name, system_id, owner_account_id, params = {}) {
    const defaults = {
        _id: system_store.new_system_store_id(),
        name: name,
        system: system_id,
        owner_account: owner_account_id,
        creation_time: Date.now(),
        tags: [],
        vector_db_type: params.vector_db_type,
        namespace_resource: params.namespace_resource,
        bucket_claim: params.bucket_claim
    };
    return defaults;
}

function new_vector_index_defaults(name, system_id, owner_account_id, params = {}) {
    const defaults = {
        _id: system_store.new_system_store_id(),
        name: name,
        system: system_id,
        owner_account: owner_account_id,
        creation_time: Date.now(),
        tags: [],
        rows_since_index: 0
    };
    return defaults;
}

/**
 * resolve_namespace_resource validates the namespace_resource for a vector bucket creation request
 * and replaces the namespace resource name with its corresponding ID.
 * @param {*} req 
 * @returns 
 */
function resolve_namespace_resource(req) {
    const params = { ...req.rpc_params };
    const ns_cfg = params.namespace_resource;
    // TODO: Add back namespace_resource validation when we decide to require it again
    // if (!ns_cfg || !ns_cfg.resource) {
    //     throw new RpcError('INVALID_VECTOR_BUCKET_CONFIGURATION',
    //         'namespace_resource.resource is required');
    // }
    if (ns_cfg && ns_cfg.resource) {
        const ns_resource = req.system.namespace_resources_by_name &&
            req.system.namespace_resources_by_name[ns_cfg.resource];
        if (!ns_resource) {
            throw new RpcError('INVALID_NAMESPACE_RESOURCE',
                'No such namespace resource: ' + ns_cfg.resource);
        }
        params.namespace_resource = {
            ...ns_cfg,
            resource: ns_resource._id,
        };
    }
    return params;
}

/**
 * auto_setup_tier2 is a helper function which consumes an initial tier
 * and a tiering policy and creates a tier2 based on the initial tier
 * and the tiering policy by copying the intial tier's data altering
 * the tiering policy to point to the new tier2.
 * 
 * @param {*} req 
 * @param {{
 *   _id: nb.ID,
 *   name: string,
 *   system: nb.ID,
 *   chunk_config: nb.ChunkConfig,
 *   data_placement: string,
 *   mirrors: nb.TierMirror[],
 *   storage_class: nb.StorageClass,
 * }} initial_tier 
 * @param {{
 *   _id: nb.ID,
 *   name: string,
 *   tiers: Array<{
 *     order: number;
 *     tier: nb.ID;
 *     spillover?: boolean;
 *     disabled?: boolean;
 *  }>,
 *   chunk_split_config: { avg_chunk: number, delta_chunk: number }
 * }} tiering_policy
 * @param {{ insert: { tiers: Array<any> } }} changes 
 * @param {boolean} skip_check
 */
function auto_setup_tier2(req, initial_tier, tiering_policy, changes, skip_check = false) {
    if (!config.BUCKET_AUTOCONF_TIER2_ENABLED) return;

    const initial_tier_name = initial_tier.name;

    const system_id = initial_tier.system;

    const tier2_mirrors = [{
        _id: system_store.new_system_store_id(),
        spread_pools: [initial_tier.mirrors[0].spread_pools[0]]
    }];

    const tier2_name = `${initial_tier_name}_auto_tier2`;

    // skip_check can be set to true in the cases where there is no system
    // consequently, chances of tier2 name collision are -> 0 as well in such cases.
    if (!skip_check) {
        tier_server.check_tier_exists(req, tier2_name);
    }

    const init_tier_order = tiering_policy.tiers.find(tier => String(tier.tier) === String(initial_tier._id)).order;

    const tier2_order = init_tier_order + 1;

    const tier2 = tier_server.new_tier_defaults(
        tier2_name,
        system_id,
        initial_tier.chunk_config,
        tier2_mirrors,
        STORAGE_CLASS_GLACIER_IR,
    );

    changes.insert.tiers.push(tier2);
    tiering_policy.tiers.push({
        tier: tier2._id,
        order: tier2_order,
        spillover: false,
        disabled: false,
    });
}

/**
 *
 * CREATE_BUCKET
 *
 */
async function create_bucket(req) {
    // eslint-disable-next-line max-statements
    return bucket_semaphore.surround_key(String(req.rpc_params.name), async () => {
        req.load_auth();
        if (req.rpc_params.name.unwrap().endsWith('--table-s3-nb')) {
            throw new RpcError('INVALID_BUCKET_NAME', 'The --table-s3-nb suffix is reserved for table backing buckets');
        }
        validate_bucket_creation(req);

        let tiering_policy;
        let should_create_underlying_storage = false;
        const changes = {
            insert: {},
            update: {}
        };

        if (req.rpc_params.tiering) {
            tiering_policy = resolve_tiering_policy(req, req.rpc_params.tiering);
        } else if (req.system.namespace_resources_by_name && req.system.namespace_resources_by_name[req.account.default_resource.name]) {
            dbg.log0('creating bucket on default namespace resource');
            if (!req.account.nsfs_account_config || !req.account.nsfs_account_config.new_buckets_path) {
                throw new RpcError('MISSING_NSFS_ACCOUNT_CONFIGURATION');
            }
            const nsr = {
                resource: req.account.default_resource.name,
                path: path.join(req.account.nsfs_account_config.new_buckets_path, req.rpc_params.name.unwrap())
            };
            req.rpc_params.namespace = {
                read_resources: [nsr],
                write_resource: nsr
            };
            should_create_underlying_storage = true;

        } else if (_.isUndefined(req.rpc_params.namespace) || req.rpc_params.namespace.caching) {
            // we create dedicated tier and tiering policy for the new bucket
            // that uses the default_resource of that account
            const default_pool = req.account.default_resource;
            // Do not allow to create S3 buckets that are attached to mongo resource (internal storage)
            validate_pool_constraints({ default_pool });
            const chunk_config = chunk_config_utils.resolve_chunk_config(
                req.rpc_params.chunk_coder_config, req.account, req.system);
            if (!chunk_config._id) {
                chunk_config._id = system_store.new_system_store_id();
                changes.insert.chunk_configs = [chunk_config];
            }
            const bucket_with_suffix = req.rpc_params.name.unwrap() + '#' + Date.now().toString(36);
            const mirrors = [{
                _id: system_store.new_system_store_id(),
                spread_pools: [default_pool._id]
            }];

            tier_server.check_tier_exists(req, bucket_with_suffix);
            const tier = tier_server.new_tier_defaults(
                bucket_with_suffix,
                req.system._id,
                chunk_config._id,
                mirrors
            );

            tier_server.check_tiering_policy_exists(req, bucket_with_suffix);
            tiering_policy = tier_server.new_policy_defaults(
                bucket_with_suffix,
                req.system._id,
                req.rpc_params.chunk_split_config,
                [{
                    tier: tier._id,
                    order: 0,
                    spillover: false,
                    disabled: false
                }]
            );
            changes.insert.tieringpolicies = [tiering_policy];
            changes.insert.tiers = [tier];

            // Attach a `GLACIER` tier to the bucket if it is not namespace.caching
            // and appropriate configuration is set
            if (!req.rpc_params.namespace?.caching) {
                auto_setup_tier2(
                    req,
                    tier,
                    tiering_policy,
                    // @ts-ignore
                    changes,
                );
            }
        }

        validate_non_nsfs_bucket_creation(req);
        validate_nsfs_bucket(req);
        // Buckets created by IAM users are owned by the IAM account the user belongs to.
        let account_id = req.account._id;
        // Only IAM user will have owner.
        if (req.account.owner) {
            account_id = req.account.owner._id;
        }
        const bucket = new_bucket_defaults(req.rpc_params.name, req.system._id,
            tiering_policy && tiering_policy._id, account_id, req.rpc_params.tag, req.rpc_params.lock_enabled);

        const bucket_m_key = system_store.master_key_manager.new_master_key({
            description: `master key of ${bucket._id} bucket`,
            master_key_id: req.system.master_key_id._id,
            cipher_type: req.system.master_key_id.cipher_type
        });
        bucket.master_key_id = bucket_m_key._id;

        if (req.rpc_params.namespace) {
            const read_resources = _.compact(req.rpc_params.namespace.read_resources
                .map(nsr => {
                    const res = req.system.namespace_resources_by_name && req.system.namespace_resources_by_name[nsr.resource];
                    return res && { resource: res._id, path: nsr.path };
                })
            );
            const wr_obj = req.rpc_params.namespace.write_resource && req.system.namespace_resources_by_name &&
                req.system.namespace_resources_by_name[req.rpc_params.namespace.write_resource.resource];
            const write_resource = wr_obj && { resource: wr_obj._id, path: req.rpc_params.namespace.write_resource.path };
            if (!write_resource) {
                dbg.log0('write resource was not provided, will create a readonly namespace bucket');
            }
            if (req.rpc_params.namespace.read_resources &&
                (!read_resources.length ||
                    (read_resources.length !== req.rpc_params.namespace.read_resources.length)
                )) {
                throw new RpcError('INVALID_READ_RESOURCES');
            }
            if (req.rpc_params.namespace.write_resource.resource && !write_resource) {
                throw new RpcError('INVALID_WRITE_RESOURCES');
            }

            const caching = req.rpc_params.namespace.caching && {
                ttl_ms: config.NAMESPACE_CACHING.DEFAULT_CACHE_TTL_MS,
                ...req.rpc_params.namespace.caching,
            };

            // reorder read resources so that the write resource is the first in the list
            const ordered_read_resources = write_resource ? [write_resource].concat(
                read_resources.filter(rr => rr.resource !== write_resource.resource)) : read_resources;

            bucket.namespace = {
                read_resources: ordered_read_resources,
                write_resource,
                caching,
                should_create_underlying_storage
            };
        }
        if (req.rpc_params.archive_policy) {
            _validate_not_namespace_bucket(bucket);
            bucket.archive_policy = resolve_archive_policy(req);
        }
        if (req.rpc_params.bucket_claim) {
            // TODO: Should implement validity checks
            bucket.bucket_claim = req.rpc_params.bucket_claim;
        }
        bucket.force_md5_etag = req.rpc_params.force_md5_etag;
        changes.insert.buckets = [bucket];
        changes.insert.master_keys = [bucket_m_key];

        Dispatcher.instance().activity({
            event: 'bucket.create',
            level: 'info',
            system: req.system._id,
            actor: req.account && req.account._id,
            bucket: bucket._id,
            desc: `${bucket.name.unwrap()} was created by ${req.account && req.account.email.unwrap()}`,
        });

        await system_store.make_changes(changes);
        req.load_auth();
        if (req.rpc_params.bucket_claim || req.rpc_params.namespace) {
            try {
                // Trigger partial aggregation for the Prometheus metrics
                server_rpc.client.stats.get_partial_stats({
                    requester: 'create_bucket',
                }, {
                    auth_token: req.auth_token
                });
            } catch (error) {
                dbg.error('create_bucket: get_partial_stats failed with', error);
            }
        }
        const created_bucket = find_bucket(req);
        return get_bucket_info({ bucket: created_bucket });
    });
}

function validate_pool_constraints({ default_pool }) {
    if (config.ALLOW_BUCKET_CREATE_ON_INTERNAL !== true) {
        if (!(default_pool && default_pool._id)) throw new RpcError('SERVICE_UNAVAILABLE', 'Non existing pool');
    }
}

/**
 *
 * GET_BUCKET_TAGGING
 *
 */
async function get_bucket_tagging(req) {
    dbg.log0('get_bucket_tagging:', req.rpc_params);
    const bucket = find_bucket(req);
    return {
        tagging: bucket.tagging,
    };
}


/**
 *
 * PUT_BUCKET_TAGGING
 *
 */
async function put_bucket_tagging(req) {
    dbg.log0('put_bucket_tagging:', req.rpc_params);
    const bucket = find_bucket(req);
    await system_store.make_changes({
        update: {
            buckets: [{
                _id: bucket._id,
                tagging: req.rpc_params.tagging
            }]
        }
    });
}


/**
 *
 * DELETE_BUCKET_TAGGING
 *
 */
async function delete_bucket_tagging(req) {
    dbg.log0('delete_bucket_tagging:', req.rpc_params);
    const bucket = find_bucket(req);
    await system_store.make_changes({
        update: {
            buckets: [{
                _id: bucket._id,
                $unset: { tagging: 1 }
            }]
        }
    });
}


/*
 * Bucket Logging functions
 */

async function put_bucket_logging(req) {
    dbg.log0('put_bucket_logging:', req.rpc_params);
    const bucket = find_bucket(req);
    const log_bucket_name = req.rpc_params.logging.log_bucket;
    const log_bucket = req.system.buckets_by_name && req.system.buckets_by_name[log_bucket_name.unwrap()];
    if (!log_bucket) {
        dbg.error('TARGET BUCKET NOT EXIST', log_bucket);
        throw new RpcError('INVALID_TARGET_BUCKET', 'The target bucket for logging does not exist');
    }
    if (log_bucket.owner_account._id.toString() !== bucket.owner_account._id.toString()) {
        dbg.error('TARGET BUCKET NOT OWNED BY USER', log_bucket);
        throw new RpcError('INVALID_TARGET_BUCKET', 'The target bucket for logging is not owned by you');
    }

    await system_store.make_changes({
        update: {
            buckets: [{
                _id: bucket._id,
                logging: req.rpc_params.logging,
            }]
        }
    });
}

async function get_bucket_logging(req) {

    dbg.log0('get_bucket_logging:', req.rpc_params);
    const bucket = find_bucket(req);

    const logging = bucket.logging ? {
        log_bucket: bucket.logging.log_bucket,
        log_prefix: bucket.logging.log_prefix
    } : null;
    return logging;
}

async function delete_bucket_logging(req) {

    dbg.log0('delete_bucket_logging:', req.rpc_params);
    const bucket = find_bucket(req);
    await system_store.make_changes({
        update: {
            buckets: [{
                _id: bucket._id,
                $unset: { logging: 1 }
            }]
        }
    });
}

/******************************/

async function get_bucket_encryption(req) {
    dbg.log0('get_bucket_encryption:', req.rpc_params);
    const bucket = find_bucket(req);
    // we will return default encryption for data buckets
    const encryption = bucket.encryption || (bucket.tiering && { algorithm: "AES256" });
    // bucket_key_enabled not supported yet - will default to false  
    if (encryption) return { encryption: { ...encryption, bucket_key_enabled: false } };
    const connection = bucket.namespace?.write_resource.resource.connection;
    if (connection && (connection.endpoint_type === 'AWS' || connection.endpoint_type === 'AWSSTS' ||
            connection.endpoint_type === 'S3_COMPATIBLE')) {
        const s3 = await _get_s3_client(connection);
        try {
            const res = await P.timeout(EXTERNAL_BUCKET_ENCRYPTION,
                s3.getBucketEncryption({ Bucket: connection.target_bucket }));
            const enc = res.ServerSideEncryptionConfiguration.Rules[0];
            return {
                encryption: {
                    algorithm: enc.ApplyServerSideEncryptionByDefault.SSEAlgorithm,
                    kms_key_id: enc.ApplyServerSideEncryptionByDefault.KMSMasterKeyID,
                    bucket_key_enabled: enc.BucketKeyEnabled
                }
            };
        } catch (err) {
            dbg.error('get_bucket_encryption: failed to get bucket encryption from external bucket',
                err, 'returning default encryption');
        }
    } // for now - for the other namspace types we will return undefined
    return { encryption: undefined };
}


/**
 *
 * GET_BUCKET_WEBSITE
 *
 */
async function get_bucket_website(req) {
    dbg.log0('get_bucket_website:', req.rpc_params);
    const bucket = find_bucket(req, req.rpc_params.name);
    return {
        website: bucket.website,
    };
}


async function put_bucket_encryption(req) {
    dbg.log0('put_bucket_encryption:', req.rpc_params);
    const bucket = find_bucket(req);
    assert_not_table_backing_bucket(bucket);
    await system_store.make_changes({
        update: {
            buckets: [{
                _id: bucket._id,
                encryption: req.rpc_params.encryption
            }]
        }
    });
}

async function get_bucket_policy(req) {
    dbg.log0('get_bucket_policy:', req.rpc_params);
    const bucket = find_bucket(req, req.rpc_params.name);
    let response_policy = bucket.s3_policy;
    if (bucket.s3_policy) {
        // convert bucket policy principals to API ARNs
        response_policy = await access_policy_utils.expand_bucket_policy_principals_for_api(
            bucket.s3_policy,
            principal => resolve_stored_principal_to_api_arn(principal)
        );
    }
    return {
        policy: response_policy
    };
}

/** 
    Validate and return account by principal ARN.
    1. validate basic ARN, like arn prefix `arn:aws:iam::`
    2. If principal ARN ends with `root` suffix, it's an account and get account with id 
       eg: arn:aws:iam::${account_id}:root
    3. if principal ARN contains `user`, it's an IAM user and get account with username and id
       eg: arn:aws:iam::${account_id}:user/${iam_path}/${user_name}
         account email = ${iam_user_name}:${account_id}

    @param {String} principal_as_string Bucket policy principal string
*/
async function account_exists_by_principal_arn(principal_as_string) {
    const parsed = access_policy_utils.parse_iam_arn_principal(principal_as_string);
    if (!parsed) return;
    if (parsed.is_root) {
        return system_store.data.accounts.find(account => account._id.toString() === parsed.account_id);
    }
    return system_store.get_account_by_email(
        new SensitiveString(`${parsed.iam_user_name.toLowerCase()}:${parsed.account_id}`)
    );
}

/** 
    Validate and return account by principal ARN and account id.

    @param {SensitiveString | String} principal Bucket policy principal
*/
async function get_account_by_principal(principal) {
    const principal_as_string = access_policy_utils.aws_principal_to_string(principal);
    const is_principal_arn = principal_as_string.startsWith('arn:aws:iam::');
    if (principal_as_string === '*') return '*';
    if (is_principal_arn) {
        const principal_by_arn = await account_exists_by_principal_arn(principal_as_string);
        dbg.log3('get_account_by_principal: principal_by_arn', principal_by_arn);
        if (!principal_by_arn) return;
        // check if the principal ARN matches the account's principal ARN
        if (access_policy_utils.get_policy_principal_arn(principal_by_arn) !== principal_as_string) return;
        return principal_by_arn._id.toString();
    }
    const account = system_store.data.accounts.find(acc => acc._id.toString() === principal_as_string);
    if (account && access_policy_utils.is_owned_identity(account)) {
        dbg.log3('get_account_by_principal: principal_by_id not supported for IAM users');
        return;
    }
    return account && account._id.toString();
}

/**
 * Map a stored principal to the ARN returned by GetBucketPolicy.
 * Ids expand to ARNs. Legacy ARN/name strings pass through.
 * @param {string|SensitiveString} principal
 * @returns {string}
 */
function resolve_stored_principal_to_api_arn(principal) {
    const principal_as_string = access_policy_utils.aws_principal_to_string(principal);
    if (!schema_utils.is_object_id_string(principal_as_string)) return principal_as_string;
    const account = system_store.data.accounts.find(acc => acc._id.toString() === principal_as_string);
    if (!account) return principal_as_string;
    return access_policy_utils.get_policy_principal_arn(account);
}

async function put_bucket_policy(req) {
    dbg.log0('put_bucket_policy:', req.rpc_params);
    const bucket = find_bucket(req, req.rpc_params.name);
    assert_not_table_backing_bucket(bucket);
    await access_policy_utils.validate_bucket_policy(req.rpc_params.policy, bucket.name,
        principal => get_account_by_principal(principal));

    if (
        bucket.public_access_block?.block_public_policy &&
        access_policy_utils.allows_public_access(req.rpc_params.policy)
    ) {
            // Should result in AccessDenied error
            throw new RpcError('UNAUTHORIZED');
    }

    // accept id or ARN; persist only the account id
    const stored_policy = await access_policy_utils.normalize_bucket_policy_for_storage(
        req.rpc_params.policy,
        principal => get_account_by_principal(principal)
    );

    await system_store.make_changes({
        update: {
            buckets: [{
                _id: bucket._id,
                s3_policy: stored_policy
            }]
        }
    });
}



async function delete_bucket_policy(req) {
    dbg.log0('delete_bucket_policy:', req.rpc_params);
    const bucket = find_bucket(req, req.rpc_params.name);
    assert_not_table_backing_bucket(bucket);
    await system_store.make_changes({
        update: {
            buckets: [{
                _id: bucket._id,
                $unset: { s3_policy: 1 }
            }]
        }
    });
}


/**
 *
 * PUT_BUCKET_WEBSITE
 *
 */
async function put_bucket_website(req) {
    dbg.log0('put_bucket_website:', req.rpc_params);
    const bucket = find_bucket(req, req.rpc_params.name);
    assert_not_table_backing_bucket(bucket);
    await system_store.make_changes({
        update: {
            buckets: [{
                _id: bucket._id,
                website: req.rpc_params.website
            }]
        }
    });
}


async function delete_bucket_encryption(req) {
    dbg.log0('delete_bucket_encryption:', req.rpc_params);
    const bucket = find_bucket(req);
    assert_not_table_backing_bucket(bucket);
    await system_store.make_changes({
        update: {
            buckets: [{
                _id: bucket._id,
                $unset: { encryption: 1 }
            }]
        }
    });
}

/**
 *
 * NOTIFICATIONS
 *
 */
async function put_bucket_notification(req) {
    dbg.log0('put_bucket_notification:', req.rpc_params);
    const bucket = find_bucket(req);
    await system_store.make_changes({
        update: {
            buckets: [{
                _id: bucket._id,
                notifications: req.rpc_params.notifications
            }]
        }
    });
}


async function get_bucket_notification(req) {
    dbg.log0('get_bucket_notification:', req.rpc_params);
    const bucket = find_bucket(req);
    return {
        notifications: bucket.notifications ? bucket.notifications : [],
    };
}

/**
 *
 * DELETE_BUCKET_WEBSITE
 *
 */
async function delete_bucket_website(req) {
    dbg.log0('delete_bucket_website:', req.rpc_params);
    const bucket = find_bucket(req, req.rpc_params.name);
    assert_not_table_backing_bucket(bucket);
    await system_store.make_changes({
        update: {
            buckets: [{
                _id: bucket._id,
                $unset: { website: 1 }
            }]
        }
    });
}

/**
 *
 * CORS
 *
 */
async function put_bucket_cors(req) {
    dbg.log0('put_bucket_cors:', req.rpc_params);
    const bucket = find_bucket(req);
    await system_store.make_changes({
        update: {
            buckets: [{
                _id: bucket._id,
                cors_configuration_rules: req.rpc_params.cors_rules
            }]
        }
    });
}

async function get_bucket_cors(req) {
    dbg.log0('get_bucket_cors:', req.rpc_params);
    const bucket = find_bucket(req, req.rpc_params.name);
    return {
        cors: bucket.cors_configuration_rules || [],
    };
}

async function delete_bucket_cors(req) {
    dbg.log0('delete_bucket_cors:', req.rpc_params);
    const bucket = find_bucket(req, req.rpc_params.name);
    await system_store.make_changes({
        update: {
            buckets: [{
                _id: bucket._id,
                $unset: { cors_configuration_rules: 1 }
            }]
        }
    });
}

/**
 *
 * READ_BUCKET
 *
 */
async function read_bucket(req) {
    const bucket_sdk_info = await read_bucket_sdk_info(req);
    return bucket_sdk_info.bucket_info;
}

async function read_bucket_sdk_info(req) {
    const bucket = find_bucket(req);
    let pools = [];

    _.forEach(bucket.tiering && bucket.tiering.tiers, tier_and_order => {
        _.forEach(tier_and_order.tier.mirrors, mirror_object => {
            pools = _.concat(pools, mirror_object.spread_pools);
        });
    });
    pools = _.compact(pools);
    const pool_names = pools.map(pool => pool.name);

    const system = req.system;

    const reply = {
        _id: bucket._id,
        name: bucket.name,
        website: bucket.website,
        s3_policy: bucket.s3_policy,
        system_owner: bucket.system.owner.email,
        bucket_owner: bucket.owner_account.email,
        bucket_owner_id: bucket.owner_account._id.toString(),
        bucket_info: await P.map_props({
                bucket,
                nodes_aggregate_pool: bucket.tiering && nodes_client.instance().aggregate_nodes_by_pool(pool_names, system._id),
                hosts_aggregate_pool: bucket.tiering && nodes_client.instance().aggregate_hosts_by_pool(null, system._id),
                // num_of_objects: MDStore.instance().count_objects_of_bucket(bucket._id),
                unused_refresh_tiering_alloc: bucket.tiering && node_allocator.refresh_tiering_alloc(bucket.tiering),
            })
            .then(get_bucket_info),
        notifications: bucket.notifications,
        cors_configuration_rules: bucket.cors_configuration_rules,
        public_access_block: bucket.public_access_block,
    };
    if (Array.isArray(bucket.lifecycle_configuration_rules)) reply.lifecycle_configuration_rules = bucket.lifecycle_configuration_rules;

    if (bucket.namespace) {
        reply.namespace = {
            write_resource: bucket.namespace.write_resource ? {
                resource: pool_server.get_namespace_resource_extended_info(
                    system.namespace_resources_by_name[bucket.namespace.write_resource.resource.name]),
                path: bucket.namespace.write_resource.path,
            } : undefined,
            read_resources: _.map(bucket.namespace.read_resources, rs =>
                ({ resource: pool_server.get_namespace_resource_extended_info(rs.resource), path: rs.path })
            ),
            caching: bucket.namespace.caching,
            should_create_underlying_storage: bucket.namespace.should_create_underlying_storage
        };
    }
    if (bucket.archive_policy && bucket.archive_policy.deep_archive_resource) {
        reply.archive_policy = {
            deep_archive_resource: {
                resource: pool_server.get_namespace_resource_extended_info(
                    bucket.archive_policy.deep_archive_resource.resource),
                path: bucket.archive_policy.deep_archive_resource.path,
            }
        };
    }
    return reply;
}

/**
 *
 * UPDATE_BUCKET
 *
 */
async function update_bucket(req) {
    const bucket = find_bucket(req, req.name);
    if (req.rpc_params.new_name !== undefined || req.rpc_params.versioning !== undefined) {
        assert_not_table_backing_bucket(bucket);
    }
    const conf = bucket.object_lock_configuration;
    if (conf && conf.object_lock_enabled === 'Enabled' &&
        req.rpc_params.versioning && req.rpc_params.versioning !== 'ENABLED') {
        throw new RpcError('INVALID_BUCKET_STATE', 'An Object Lock configuration is present on this bucket, so the versioning state cannot be changed.');
    }

    const new_req = { ...req, rpc_params: [req.rpc_params] };
    validate_nsfs_bucket(req);
    return update_buckets(new_req);
}


async function get_bucket_changes(req, update_request, bucket, tiering_policy) {
    const changes = {
        updates: {},
        inserts: {},
        events: [],
        alerts: []
    };
    const quota = update_request.quota;
    // const spillover_sent = !_.isUndefined(update_request.spillover);

    const single_bucket_update = {
        _id: bucket._id
    };
    changes.updates.buckets = [single_bucket_update];

    if (update_request.namespace) {
        get_bucket_changes_namespace(req, bucket, update_request, single_bucket_update);
    }

    if (update_request.new_name) {
        single_bucket_update.name = update_request.new_name;
    }
    if (update_request.new_tag) {
        single_bucket_update.tag = update_request.new_tag;
    }
    if (tiering_policy) {
        single_bucket_update.tiering = tiering_policy._id;
    }
    if (update_request.versioning) {
        get_bucket_changes_versioning(req, bucket, update_request, single_bucket_update, changes);
    }

    if (!_.isUndefined(update_request.force_md5_etag)) {
        single_bucket_update.force_md5_etag = update_request.force_md5_etag;
    }

    if (!_.isUndefined(quota)) {
        await get_bucket_changes_quota(req, bucket, quota, single_bucket_update, changes);
    }

    if (update_request.archive_policy || update_request.remove_archive_policy) {
        await get_bucket_changes_archive_policy(req, bucket, update_request, single_bucket_update);
    }

    // if (spillover_sent) {
    //     get_bucket_changes_spillover(req, bucket, update_request, tiering_policy, changes);
    // }

    return changes;
}

function get_bucket_changes_versioning(req, bucket, update_request, single_bucket_update, changes) {
    const versioning_event = {
        event: 'bucket.versioning',
        level: 'info',
        system: req.system._id,
        actor: req.account && req.account._id,
        bucket: bucket._id,
        desc: `Bucket versioning was changed from ${bucket.versioning} to ${update_request.versioning}`
    };

    if (update_request.versioning === 'DISABLED') {
        throw new RpcError('BAD_REQUEST', 'Cannot set versioning to DISABLED');
    }
    if (bucket.namespace && !bucket.namespace.write_resource.resource.nsfs_config) {
        throw new RpcError('BAD_REQUEST', 'Cannot set versioning on non nsfs namespace buckets');
    }

    single_bucket_update.versioning = update_request.versioning;
    changes.events.push(versioning_event);
}

function get_bucket_changes_namespace(req, bucket, update_request, single_bucket_update) {
    if (!bucket.namespace) throw new RpcError('CANNOT_CONVERT_BUCKET_TO_NAMESPACE_BUCKET');
    if (!update_request.namespace.read_resources.length) throw new RpcError('INVALID_READ_RESOURCES');

    const read_resources = _.compact(update_request.namespace.read_resources
        .map(nsr => {
            const res = req.system.namespace_resources_by_name && req.system.namespace_resources_by_name[nsr.resource];
            return res && { resource: res._id, path: nsr.path };
        }));
    if (!read_resources.length || (read_resources.length !== update_request.namespace.read_resources.length)) {
        throw new RpcError('INVALID_READ_RESOURCES');
    }
    _.set(single_bucket_update, 'namespace.read_resources', read_resources);
    const wr_obj = req.system.namespace_resources_by_name &&
        req.system.namespace_resources_by_name[update_request.namespace.write_resource.resource];
    const write_resource = wr_obj && { resource: wr_obj._id, path: update_request.namespace.write_resource.path };
    if (!write_resource) throw new RpcError('INVALID_WRITE_RESOURCES');
    _.set(single_bucket_update, 'namespace.write_resource', write_resource);
    // _.find in opposed to _.includes does a correct search for objects in array
    if (!_.find(update_request.namespace.read_resources, update_request.namespace.write_resource)) {
        throw new RpcError('INVALID_NAMESPACE_CONFIGURATION');
    }

    // reorder read resources so that the write resource is the first in the list
    const ordered_read_resources = [write_resource].concat(read_resources.filter(rr => rr.resource !== write_resource.resource));

    _.set(single_bucket_update, 'namespace.read_resources', ordered_read_resources);
    _.set(single_bucket_update, 'namespace.write_resource', write_resource);

    if (req.params.namespace.caching) {
        // If the update request contains a caching policy, set it to the bucket
        _.set(single_bucket_update, 'namespace.caching', req.params.namespace.caching);
    } else if (bucket.namespace.caching) {
        // If the update request does not contains a caching policy, but one was already set
        // for the bucket, prevent it from being overridden
        _.set(single_bucket_update, 'namespace.caching', bucket.namespace.caching);
    }
}

/**
 * Handles archive policy changes for a bucket update.
 * When the bucket already has an archive policy, validates that no objects exist in
 * archive storage classes (DEEP_ARCHIVE, GLACIER) before allowing the change.
 * Supports both setting a new archive policy and removing an existing one via remove_archive_policy.
 * @param {Object} req - the RPC request (carries system context for namespace resource lookup)
 * @param {Object} bucket - the existing bucket document from system_store
 * @param {Object} update_request - the update params from the API call
 * @param {Object} single_bucket_update - the bucket update object to populate for system_store.make_changes
 */
async function get_bucket_changes_archive_policy(req, bucket, update_request, single_bucket_update) {
    if (bucket.archive_policy) {
        await _validate_no_archived_objects(bucket);
    }
    if (update_request.remove_archive_policy) {
        single_bucket_update.$unset = { ...(single_bucket_update.$unset || {}), archive_policy: 1 };
    } else {
        _validate_not_namespace_bucket(bucket);
        _validate_archive_and_replication_exclusive(bucket, update_request);
        single_bucket_update.archive_policy = resolve_archive_policy({ ...req, rpc_params: update_request });
    }
}

/**
 * Archive policy is only supported on placement (non-namespace) buckets.
 * Namespace buckets use external storage for STANDARD and cannot be combined with archive_policy.
 */
function _validate_not_namespace_bucket(bucket) {
    if (bucket.namespace) {
        throw new RpcError('CANNOT_SET_ARCHIVE_POLICY_ON_NAMESPACE_BUCKET', 'Cannot set archive policy on a namespace bucket');
    }
}

/**
 * Builds the config used to construct the new Quota from the requested quota_config
 * and the previously stored quota.
 * - { mode: 'async' } keeps the stored size and quantity.
 * - { mode: 'strict' } alone is suspended strict (no size and no quantity).
 * - Any other update uses the requested values, with the previous mode as default.
 * @param {Quota} prev_quota
 * @param {Record<string, any>} quota_config - non null quota config from the update request
 * @returns {Record<string, any>}
 */
function _resolve_quota_input(prev_quota, quota_config) {
    const mode = _.isUndefined(quota_config.mode) ? prev_quota.mode : quota_config.mode;
    const is_mode_only_update = !_.isUndefined(quota_config.mode) &&
        !quota_config.size && !quota_config.quantity;
    if (is_mode_only_update && mode === 'strict') {
        return { mode: 'strict' };
    }
    if (is_mode_only_update) {
        return { ...prev_quota.get_config(), mode };
    }
    return { ...quota_config, mode };
}

async function get_bucket_changes_quota(req, bucket, quota_config, single_bucket_update, changes) {
    const quota_event = {
        event: 'bucket.quota',
        level: 'info',
        system: req.system._id,
        actor: req.account && req.account._id,
        bucket: bucket._id,
    };

    if (_.isNull(quota_config)) {
        single_bucket_update.$unset = { quota: 1 };
        quota_event.desc = `Bucket quota was removed from ${bucket.name.unwrap()} by ${req.account && req.account.email.unwrap()}`;
        changes.events.push(quota_event);
        return;
    }

    const prev_quota = new Quota(bucket.quota);
    const quota = new Quota(_resolve_quota_input(prev_quota, quota_config));
    if (quota.is_empty_quota()) {
        single_bucket_update.$unset = { quota: 1 };
        quota_event.desc = `Bucket quota was removed from ${bucket.name.unwrap()} by ${req.account && req.account.email.unwrap()}`;
    } else {
        if (!quota.is_valid_quota()) throw new RpcError('BAD_REQUEST', 'quota config values must be positive');
        if (quota.is_strict()) {
            if (bucket.namespace) {
                throw new RpcError('BAD_REQUEST', 'Strict quota is not supported on namespace buckets');
            }
            // Entering strict from async or no quota requires an empty bucket,
            // including suspended strict. Enabled strict to suspended, and
            // resuming with size and quantity, keep the counter as it is.
            if (!prev_quota.is_strict()) {
                const has_objects = await MDStore.instance().has_any_objects_for_bucket(bucket._id);
                if (has_objects) {
                    throw new RpcError('INVALID_BUCKET_STATE',
                        'Strict quota can only be set on an empty bucket');
                }
            }
            if (quota.is_strict() && !prev_quota.is_strict()) changes.enable_strict = true;
        }
        quota.add_quota_alerts(system_store.data.systems[0]._id, bucket, changes.alerts);

        //Make event description
        const quota_size_raw_value = quota.get_quota_by_size();
        const quota_quantity_raw_data = quota.get_quota_by_quantity();
        let mode_desc = '';
        if (quota.is_strict()) {
            mode_desc = quota.is_strict_enabled() ? ' (strict)' : ' (strict suspended)';
        }
        quota_event.desc = `Quota of ${quota_size_raw_value > 0 ? size_utils.human_size(quota_size_raw_value) : 'unlimited'} size
        and ${quota_quantity_raw_data > 0 ? size_utils.human_size(quota_quantity_raw_data) : 'unlimited'} quantity ${mode_desc}
        was set on ${bucket.name.unwrap()} by ${req.account && req.account.email.unwrap()}`;

        single_bucket_update.quota = quota.get_config();
    }
    changes.events.push(quota_event);
}

/**
 * Resolves an archive_policy from the API representation to the DB representation.
 * deep_archive_resource is a namespace_resource_config {resource: name, path?} in the API,
 * and an equivalent namespace resource db config {resource: ObjectId, path?} in the DB.
 * Throws INVALID_ARCHIVE_RESOURCE if the named namespace resource does not exist.
 */
function resolve_archive_policy(req) {
    const archive_policy = req.rpc_params.archive_policy;
    if (!archive_policy.deep_archive_resource) {
        throw new RpcError('INVALID_ARCHIVE_POLICY', `Archive policy missing deep archive resource`);
    }
    const { resource: resource_name, path: resource_path } = archive_policy.deep_archive_resource;
    const nsr = req.system.namespace_resources_by_name && req.system.namespace_resources_by_name[resource_name];
    if (!nsr) {
        throw new RpcError('INVALID_ARCHIVE_RESOURCE', `Namespace resource not found: ${resource_name}`);
    }
    if (!nsr.archive) {
        throw new RpcError(
            'INVALID_ARCHIVE_RESOURCE',
            `Namespace resource "${resource_name}" must have archive:true to be used as a deep archive resource`
        );
    }
    return { deep_archive_resource: { resource: nsr._id, path: resource_path } };
}

/**
 * Validates that a bucket has no completed objects stored in archive storage classes
 * (DEEP_ARCHIVE or GLACIER). This check prevents archive policy changes or removal
 * when objects have already been archived, as those objects would become inaccessible
 * without the archive policy.
 */
async function _validate_no_archived_objects(bucket) {
    const deep_archive_storage_classes = ['DEEP_ARCHIVE', 'GLACIER'];
    const has_archived_objects = await MDStore.instance()
        .has_any_completed_objects_in_bucket_with_storage_class(bucket._id, deep_archive_storage_classes);
    dbg.log0(`_validate_no_archived_objects: has_archived_objects ${has_archived_objects}`);
    if (has_archived_objects) {
        throw new RpcError('BUCKET_HAS_ARCHIVED_OBJECTS',
            `Cannot update or remove archive policy on bucket ${bucket.name.unwrap()}: ` +
            `bucket contains objects in archive storage classes (${deep_archive_storage_classes.join(', ')})`);
    }
}

/**
 *
 * GET_BUCKET_UPDATE
 *
 */
async function update_buckets(req) {
    const insert_changes = {};
    const update_changes = {
        buckets: []
    };
    let update_events = [];
    let update_alerts = [];
    let enable_strict = false;
    dbg.log0(`update buckets: updating with params:`, req.rpc_params);
    for (const update_request of req.rpc_params) {
        const bucket = find_bucket(req, update_request.name);
        if (update_request.new_name !== undefined || update_request.versioning !== undefined) {
            assert_not_table_backing_bucket(bucket);
        }
        if (update_request.new_name?.unwrap().endsWith('--table-s3-nb')) {
            throw new RpcError('INVALID_BUCKET_NAME', 'The --table-s3-nb suffix is reserved for table backing buckets');
        }
    }
    for (const update_request of req.rpc_params) {
        const bucket = find_bucket(req, update_request.name);
        const tiering_policy = update_request.tiering &&
            resolve_tiering_policy(req, update_request.tiering);
        const bucket_changes = await get_bucket_changes(
            req, update_request, bucket, tiering_policy);
        const { updates, inserts, events, alerts } = bucket_changes;
        enable_strict = enable_strict || Boolean(bucket_changes.enable_strict);
        _.mergeWith(insert_changes, inserts, (existing_inserts, new_inserts) => (existing_inserts || []).concat(new_inserts));
        _.mergeWith(update_changes, updates, (existing_inserts, new_inserts) => (existing_inserts || []).concat(new_inserts));
        update_events = update_events.concat(events);
        update_alerts = update_alerts.concat(alerts);
    }
    if (enable_strict) await create_bucket_quota_trigger(req.system._id);
    await system_store.make_changes({
        insert: insert_changes,
        update: update_changes
    });

    P.map(update_events, event => Dispatcher.instance().activity(event));
    P.map(update_alerts, alert => Dispatcher.instance().alert(alert.sev, alert.sysid, alert.alert, alert.rule));
}

const DELETE_BUCKET_AND_OBJECTS_MESSAGES = {
    OBJECT_LOCKED: 'Cannot delete bucket: one or more objects are protected by Object Lock (retention or legal hold)',
};

// Holds the in-flight create_quota_trigger call so that concurrent requests
// (e.g. update_bucket retries) share it instead of installing the trigger twice.
/** @type {Promise<void> | undefined} */
let pending_create_quota_trigger;

/**
 * Call create_quota_trigger only if no call is pending, otherwise await the pending one.
 * @param {string} system_id
 */
async function create_quota_trigger_once(system_id) {
    if (pending_create_quota_trigger) {
        dbg.log0('update_buckets: create_quota_trigger already in progress, waiting for it');
    } else {
        pending_create_quota_trigger = server_rpc.client.object.create_quota_trigger({}, {
            auth_token: auth_server.make_auth_token({
                system_id: system_id,
                role: 'admin',
            })
        }).finally(() => {
            pending_create_quota_trigger = undefined;
        });
    }
    await pending_create_quota_trigger;
}

/**
 * Create quota trigger if the bucket update command enable strict mode for bucket
 * @param {string} system_id - system id
 */

async function create_bucket_quota_trigger(system_id) {
    const start_time = Date.now();
    dbg.log0(`update_buckets: create_quota_trigger called started at ${start_time}.`);
    await create_quota_trigger_once(system_id);
    const end_time = Date.now();
    const took_ms = end_time - start_time;
    dbg.log0(`update_buckets: create_quota_trigger called ended at ${end_time}, took ${took_ms} ms`);
}

// Same idea as can_delete_bucket: return an RPC code when wipe must be refused.
// Namespace buckets are not hosted object MD, so these checks do not apply.
// Returns undefined when delete may continue. Further reasons belong here.
async function can_delete_bucket_and_objects(bucket) {
    if (bucket.namespace) return;
    const has_locked_objects = await MDStore.instance().has_any_locked_objects_in_bucket(bucket._id);
    if (has_locked_objects) return 'OBJECT_LOCKED';
}

async function delete_bucket_and_objects(req) {
    return delete_bucket_and_objects_impl(req);
}

// Server-only entry point for table-bucket teardown. Never registered in bucket_api.
// Match the owning record id so a stale cleanup cannot delete another incarnation.
async function delete_table_backing_bucket(req, table_bucket_id) {
    if (!table_bucket_id) throw new RpcError('UNAUTHORIZED', 'A table bucket id is required');
    return delete_bucket_and_objects_impl(req, table_bucket_id);
}

async function delete_bucket_and_objects_impl(req, table_bucket_id) {
    const bucket = find_bucket(req);
    if (table_bucket_id && String(bucket.table_bucket) !== String(table_bucket_id)) {
        throw new RpcError('UNAUTHORIZED', 'Backing bucket belongs to another table bucket');
    }
    if (!table_bucket_id) assert_not_table_backing_bucket(bucket);
    const original_name = bucket.name.unwrap();

    // Refuse before any rename or deleting mark. Throw the code this returns.
    const reason = await can_delete_bucket_and_objects(bucket);
    if (reason) {
        dbg.error('delete_bucket_and_objects: refused', original_name, reason);
        throw new RpcError(reason, DELETE_BUCKET_AND_OBJECTS_MESSAGES[reason] || 'Cannot delete bucket');
    }

    const now = new Date();
    // mark the bucket as deleting. it will be excluded from system_store indexes
    // rename the bucket to prevent collisions if a new bucket with the same name is created immediately.
    await system_store.make_changes({
        update: {
            buckets: [{
                _id: bucket._id,
                $set: {
                    name: `${original_name}-deleting-${now.getTime()}`,
                    deleting: now
                }
            }]
        }
    });

    if (bucket.replication_policy_id) {
        // delete replication from replication collection
        await replication_store.instance().mark_deleted_replication_by_id(bucket.replication_policy_id);
    }

    const req_account = req.account &&
        (req.account.email.unwrap() === config.OPERATOR_ACCOUNT_EMAIL ?
            'NooBaa operator' :
            req.account.email.unwrap());
    Dispatcher.instance().activity({
        event: 'bucket.delete',
        level: 'info',
        system: req.system._id,
        bucket: bucket._id,
        desc: `The bucket "${original_name}" and its content were deleted by ${req_account}`,
    });
}

/**
 *
 * DELETE_BUCKET
 *
 */
async function delete_bucket(req) {
    return bucket_semaphore.surround_key(String(req.rpc_params.name), async () => {
        req.load_auth();
        const bucket = find_bucket(req);
        assert_not_table_backing_bucket(bucket);
        // TODO before deleting tier and tiering_policy need to check they are not in use
        const tiering_policy = bucket.tiering;
        const reason = await can_delete_bucket(bucket);
        if (reason) {
            throw new RpcError(reason, 'Cannot delete bucket');
        }
        if (!req.rpc_params.internal_call) {
            Dispatcher.instance().activity({
                event: 'bucket.delete',
                level: 'info',
                system: req.system._id,
                actor: req.account && req.account._id,
                bucket: bucket._id,
                desc: `${bucket.name.unwrap()} was deleted by ${req.account && req.account.email.unwrap()}`,
            });
        }
        const associated_buckets = tier_server.get_associated_buckets(tiering_policy)
            .filter(bucket_id => String(bucket_id) !== String(bucket._id));
        const tieringpolicies = [];
        const tiers = [];
        if (tiering_policy && _.isEmpty(associated_buckets)) {
            tieringpolicies.push(tiering_policy._id);
            tiers.push(..._.compact(_.map(tiering_policy.tiers, tier_and_order => {
                const associated_tiering_policies = tier_server.get_associated_tiering_policies(tier_and_order.tier)
                    .filter(policy_id => String(policy_id) !== String(tiering_policy._id));
                if (_.isEmpty(associated_tiering_policies)) {
                    return tier_and_order.tier._id;
                }
            })));
        }
        await system_store.make_changes({
            remove: {
                buckets: [bucket._id],
                tieringpolicies,
                tiers
            }
        });
        if (bucket.replication_policy_id) {
            // delete replication from replication collection
            await replication_store.instance().mark_deleted_replication_by_id(bucket.replication_policy_id);
        }

        await BucketStatsStore.instance().delete_stats({
            system: req.system._id,
            bucket: bucket._id
        });
        await delete_bucket_quota_usage(req, bucket);
    });
}

 /**
 * Delete the all the bucket related shard from quotausages schema 
 * @param {Object} req
 * @param {Object} bucket
 */
async function delete_bucket_quota_usage(req, bucket) {
    try {
        await server_rpc.client.object.delete_quota_usage({
            scope_id: bucket._id
        }, {
            auth_token: auth_server.make_auth_token({
                system_id: req.system._id,
                role: 'admin',
            })
        });
    } catch (err) {
        dbg.warn('Error deleting quota usage configuration rules', err, err.stack);
    }
}

/**
 *
 * DELETE_BUCKET_LIFECYCLE
 *
 */
async function delete_bucket_lifecycle(req) {
    const bucket = find_bucket(req);
    assert_not_table_backing_bucket(bucket);
    try {
        await system_store.make_changes({
            update: {
                buckets: [{
                    _id: bucket._id,
                    $unset: {
                        lifecycle_configuration_rules: 1
                    }
                }]
            }
        });
        const desc_string = [];
        desc_string.push(`lifecycle configuration rules were removed for bucket ${bucket.name.unwrap()} by ${req.account && req.account.email.unwrap()}`);

        Dispatcher.instance().activity({
            event: 'bucket.delete_lifecycle_configuration_rules',
            level: 'info',
            system: req.system._id,
            actor: req.account && req.account._id,
            bucket: bucket._id,
            desc: desc_string.join('\n'),
        });
    } catch (err) {
        dbg.error('Error deleting lifecycle configuration rules', err, err.stack);
        throw err;
    }
}

/**
 *
 * LIST_BUCKETS
 *
 */

async function list_buckets(req) {

    let next_index = 0;
    let is_truncated = false;

    let continuation_token = req.rpc_params?.continuation_token;
    const max_buckets = req.rpc_params?.max_buckets;

    // filter buckets based on ownership
    const bucket_permissions = await P.map(system_store.data.buckets, async bucket => {
        if (bucket.deleting) return null;
        const has_permission = await req.has_bucket_ownership_permission(bucket);
        return has_permission ? bucket : null;
    });
    const accessible_bucket_list = bucket_permissions.filter(bucket => bucket !== null);

    accessible_bucket_list.sort((a, b) => a.name.unwrap().localeCompare(b.name.unwrap()));

    if (!max_buckets) {
        const buckets = accessible_bucket_list.map(b => ({
            name: b.name,
            creation_date: b._id.getTimestamp().getTime()
        }));
        return {
            buckets,
        };
    }

    if (continuation_token) {
        const index = accessible_bucket_list.findIndex(
            bucket => bucket.name.unwrap().localeCompare(continuation_token.unwrap()) >= 0
        );
        if (index !== -1) {
            next_index = index + 1;
        }
    }

    const paged_bucket_list = accessible_bucket_list.slice(next_index, next_index + max_buckets);

    const buckets = paged_bucket_list.map(bucket => ({
        name: bucket.name,
        creation_date: bucket._id.getTimestamp().getTime()
    }));

    is_truncated = accessible_bucket_list.length > next_index + max_buckets;
    continuation_token = is_truncated ? accessible_bucket_list[next_index + max_buckets - 1].name : undefined;

    if (continuation_token) {
        return {
            buckets,
            continuation_token,
        };
    } else {
        return {
            buckets,
        };
    }
}


/**
 *
 * EXPORT BUCKET BANDWIDTH USAGE
 *
 */
function export_bucket_bandwidth_usage(req) {
    dbg.log0(`export_bucket_bandwidth_usage with params`, req.rpc_params);
    const bucket = find_bucket(req);
    const { since, till, name } = req.rpc_params;

    if (since > till) {
        dbg.error('since is larger than till. since =', since, 'till =', till);
        throw new RpcError('BAD_REQUEST', 'since must be less than till for export time range');
    }

    // generate csv file name:
    const since_str = (new Date(since)).toLocaleDateString()
        .replace(/\//g, '-');
    const till_str = (new Date(till)).toLocaleDateString()
        .replace(/\//g, '-');
    const file_name = `${name}_usage_${since_str}_to_${till_str}.csv`;
    const out_path = `/public/${file_name}`;
    const inner_path = `${process.cwd()}/build${out_path}`;
    return fs_utils.file_delete(inner_path)
        .then(() => fs_utils.create_path(`${process.cwd()}/build/public`))
        .then(() => usage_aggregator.get_bandwidth_report({ bucket: bucket._id, since, till, time_range: 'day' }))
        .then(entries => {
            const out_lines = entries.reduce((lines, entry) => {
                lines.push(`${entry.date}, ${entry.read_count}, ${entry.read_bytes}, ${entry.write_count}, ${entry.write_bytes}`);
                return lines;
            }, [`Date, Read Count, Bytes Read, Write Count, Bytes Written`]);
            return fs.promises.writeFile(inner_path, out_lines.join('\n'));
        })
        .then(() => out_path)
        .catch(err => {
            dbg.error('received error when writing to bucket usage csv file:', inner_path, err);
            throw err;
        });
}

async function get_bucket_throughput_usage(req) {
    const { buckets, since, till, resolution } = req.rpc_params;
    const report = await usage_aggregator.get_bandwith_over_time({
        buckets: buckets && buckets.map(bucket_name => req.system.buckets_by_name[bucket_name.unwrap()]._id),
        resolution,
        since,
        till
    });
    return report.map(entry => _.pick(entry,
        'start_time',
        'end_time',
        'read_count',
        'write_count',
        'write_bytes',
        'read_bytes'));
}



function get_objects_size_histogram(req) {
    return _.map(req.system.buckets_by_name, bucket => ({
        name: bucket.name,
        bins: _.get(bucket, 'storage_stats.objects_hist', []).map(bin => ({
            count: bin.count,
            sum: bin.aggregated_sum
        }))
    }));
}

async function get_buckets_stats_by_content_type(req) {
    const stats = await BucketStatsStore.instance().get_all_buckets_stats({ system: req.system._id });
    return stats.map(bucket_stats => ({
        name: system_store.data.get_by_id(bucket_stats._id).name,
        stats: bucket_stats.stats
    }));
}


/**
 *
 * SET_BUCKET_LIFECYCLE_CONFIGURATION_RULES
 *
 */
async function set_bucket_lifecycle_configuration_rules(req) {
    dbg.log0('set bucket lifecycle configuration rules', req.rpc_params);

    const bucket = find_bucket(req);
    assert_not_table_backing_bucket(bucket);

    const lifecycle_configuration_rules = req.rpc_params.rules;

    try {
        await system_store.make_changes({
            update: {
                buckets: [{
                    _id: bucket._id,
                    lifecycle_configuration_rules: lifecycle_configuration_rules
                }]
            }
        });
        const desc_string = [];
        desc_string.push(`${bucket.name.unwrap()} was updated with lifecycle configuration rules by ${req.account && req.account.email.unwrap()}`);

        Dispatcher.instance().activity({
            event: 'bucket.set_lifecycle_configuration_rules',
            level: 'info',
            system: req.system._id,
            actor: req.account && req.account._id,
            bucket: bucket._id,
            desc: desc_string.join('\n'),
        });
    } catch (err) {
        dbg.error('Error setting lifecycle configuration rules', err, err.stack);
        throw err;
    }
}

/**
 *
 * GET_BUCKET_LIFECYCLE_CONFIGURATION_RULES
 *
 */
function get_bucket_lifecycle_configuration_rules(req) {
    dbg.log0('get bucket lifecycle configuration rules', req.rpc_params);
    const bucket = find_bucket(req);
    return bucket.lifecycle_configuration_rules || [];
}

/**
 *
 * GET_CLOUD_BUCKETS
 *
 */
async function get_cloud_buckets(req) {
    try {
        dbg.log0('get cloud buckets', req.rpc_params);
        const connection = cloud_utils.find_cloud_connection(
            req.account,
            req.rpc_params.connection
        );
        if (connection.endpoint_type === 'AZURE' || connection.endpoint_type === 'AZURESTS') {
            let conn_str;
            if (connection.endpoint_type === 'AZURE') {
                conn_str = cloud_utils.get_azure_new_connection_string({
                    endpoint: connection.endpoint,
                    access_key: connection.access_key,
                    secret_key: connection.secret_key
                });
            }
            /** @type {import('../../util/azure_storage_wrap').BlobServiceClient} */
            const blob_svc = cloud_utils.create_azure_blob_client({
                endpoint: connection.endpoint,
                connection_string: conn_str,
                access_key: connection.access_key.unwrap(),
                azure_client_id: connection.azure_sts_credentials?.azure_client_id.unwrap(),
                azure_tenant_id: connection.azure_sts_credentials?.azure_tenant_id.unwrap(),
            });
            const used_cloud_buckets = cloud_utils.get_used_cloud_targets(['AZURE', 'AZURESTS'],
                system_store.data.buckets, system_store.data.pools, system_store.data.namespace_resources);
            return P.timeout(EXTERNAL_BUCKET_LIST_TO, (async function() {
                const result = [];
                for await (const response of blob_svc.listContainers().byPage({ maxPageSize: 100 })) {
                    if (response.containerItems) {
                        for (const container of response.containerItems) {
                            result.push(_inject_usage_to_cloud_bucket(container.name, connection.endpoint, used_cloud_buckets));
                        }
                    }
                }
                return result;
            }()));
        } else if (connection.endpoint_type === 'NET_STORAGE') {
            const used_cloud_buckets = cloud_utils.get_used_cloud_targets(['NET_STORAGE'],
                system_store.data.buckets, system_store.data.pools, system_store.data.namespace_resources);

            const ns = new NetStorage({
                hostname: connection.endpoint,
                keyName: connection.access_key.unwrap(),
                key: connection.secret_key.unwrap(),
                cpCode: connection.cp_code,
                // Just used that in order to not handle certificate mess
                // TODO: Should I use SSL with HTTPS instead of HTTP?
                ssl: false
            });

            // TODO: Shall I use any other method istead of listing the root cpCode dir?
            return P.timeout(EXTERNAL_BUCKET_LIST_TO, P.fromCallback(callback => {
                    ns.dir(connection.cp_code, callback);
                }))
                .then(data => {
                    const files = data.body.stat.file;
                    const buckets = _.map(files.filter(f => f.type === 'dir'), prefix => ({ name: prefix.name }));
                    return buckets.map(bucket => _inject_usage_to_cloud_bucket(bucket.name, connection.endpoint, used_cloud_buckets));
                });
        } else if (connection.endpoint_type === 'GOOGLE' || connection.endpoint_type === 'GOOGLE_STS') {
            const used_cloud_buckets = cloud_utils.get_used_cloud_targets(['GOOGLE', 'GOOGLE_STS'],
                system_store.data.buckets, system_store.data.pools, system_store.data.namespace_resources);
            let storage;
            try {
                storage = cloud_utils.create_google_storage_from_connection(connection.secret_key.unwrap());
            } catch (err) {
                throw new RpcError('BAD_REQUEST', err.message || 'connection secret is not valid credentials JSON');
            }
            return P.timeout(EXTERNAL_BUCKET_LIST_TO, storage.getBuckets())
                .then(data => data[0].map(bucket =>
                    _inject_usage_to_cloud_bucket(bucket.name, connection.endpoint, used_cloud_buckets)));
        } else { // else if AWS(s3-compatible/aws/sts-aws)/Flashblade/IBM_COS
            const s3 = await _get_s3_client(connection);
            const used_cloud_buckets = cloud_utils.get_used_cloud_targets(['AWS', 'AWSSTS', 'AWS_STS', 'S3_COMPATIBLE', 'FLASHBLADE', 'IBM_COS'],
                system_store.data.buckets, system_store.data.pools, system_store.data.namespace_resources);
            const res = await P.timeout(EXTERNAL_BUCKET_LIST_TO, s3.listBuckets({}));
            const buckets = res.Buckets ?? [];
            return buckets.map(bucket => _inject_usage_to_cloud_bucket(bucket.Name, connection.endpoint, used_cloud_buckets));
        }
    } catch (err) {
        noobaa_s3_client.fix_error_object(err); // only relevant when using AWS SDK v3
        if (err instanceof P.TimeoutError) {
            dbg.log0('failed reading (t/o) external buckets list', req.rpc_params);
        } else {
            dbg.error("get_cloud_buckets ERROR", err.stack || err);
        }
        throw err;
    }
}

async function update_all_buckets_default_pool(req) {
    const pool_name = req.rpc_params.pool_name;
    const pool = req.system.pools_by_name[pool_name];
    if (!pool) throw new RpcError('INVALID_POOL_NAME');
    const internal_pool = pool_server.get_default_pool(pool.system);
    if (!internal_pool || !internal_pool._id) return;
    if (String(pool._id) === String(internal_pool._id)) return;
    const buckets_with_internal_pool = _.filter(req.system.buckets_by_name, bucket =>
        is_using_internal_storage(bucket, internal_pool));
    if (!buckets_with_internal_pool.length) return;

    // The loop pushes one update per bucket
    const updates = _.uniqBy([], '_id');
    for (const bucket of buckets_with_internal_pool) {
        updates.push({
            _id: bucket.tiering.tiers[0].tier._id,
            mirrors: [{
                _id: system_store.new_system_store_id(),
                spread_pools: [pool._id]
            }]
        });
    }
    dbg.log0(`Updating ${buckets_with_internal_pool.length} buckets to use ${pool_name} as default resource`);
    await system_store.make_changes({
        update: {
            tiers: updates
        }
    });
}

/**
 * 
 * PUBLIC_ACCESS_BLOCK
 * 
 */

async function get_public_access_block(req) {
    dbg.log0('get_public_access_block:', req.rpc_params);
    const bucket = find_bucket(req, req.rpc_params.bucket_name);
    return {
        public_access_block: bucket.public_access_block,
    };
}

async function put_public_access_block(req) {
    dbg.log0('put_public_access_block:', req.rpc_params);
    const bucket = find_bucket(req, req.rpc_params.bucket_name);
    await system_store.make_changes({
        update: {
            buckets: [{
                _id: bucket._id,
                public_access_block: req.rpc_params.public_access_block,
            }]
        }
    });
}

async function delete_public_access_block(req) {
    dbg.log0('delete_public_access_block:', req.rpc_params);
    const bucket = find_bucket(req, req.rpc_params.bucket_name);
    await system_store.make_changes({
        update: {
            buckets: [{
                _id: bucket._id,
                $unset: { public_access_block: 1 }
            }]
        }
    });
}

// UTILS //////////////////////////////////////////////////////////

function validate_bucket_creation(req, buckets_by_name, name = req.rpc_params.name) {
    if (name.unwrap().length < 3 ||
        name.unwrap().length > 63 ||
        net.isIP(name.unwrap()) ||
        !VALID_BUCKET_NAME_REGEXP.test(name.unwrap())) {
        throw new RpcError('INVALID_BUCKET_NAME');
    }
    buckets_by_name = buckets_by_name || req.system.buckets_by_name;
    const bucket = buckets_by_name && buckets_by_name[name.unwrap()];

    if (bucket) {
        if (system_store.has_same_id(bucket.owner_account, req.account)) {
            throw new RpcError('BUCKET_ALREADY_OWNED_BY_YOU');
        } else {
            throw new RpcError('BUCKET_ALREADY_EXISTS');
        }
    }

    if (req.account.allow_bucket_creation === false) {
        throw new RpcError('UNAUTHORIZED', 'Not allowed to create new buckets');
    }
}

function validate_nsfs_bucket(req) {
    // do not allow creation of 2 nsfs buckets on the same path - RPC 
    if (req.rpc_params.namespace && req.rpc_params.namespace.write_resource && req.system.namespace_resources_by_name) {
        const write_resource = req.system.namespace_resources_by_name[req.rpc_params.namespace.write_resource.resource];
        const bucket_nsfs_config = write_resource && write_resource.nsfs_config;
        if (bucket_nsfs_config) {

            const bucket_path = path.join(bucket_nsfs_config.fs_root_path, req.rpc_params.namespace.write_resource.path || '');

            const same_nsfs_path = req.system.buckets_by_name && Object.values(req.system.buckets_by_name).filter(buck =>
                buck.namespace && buck.namespace.write_resource.resource.nsfs_config &&
                path.join(buck.namespace.write_resource.resource.nsfs_config.fs_root_path, buck.namespace.write_resource.path || '') === bucket_path);

            if (same_nsfs_path && same_nsfs_path.length > 0) {
                throw new RpcError('BUCKET_ALREADY_EXISTS');
            }
        }
    }
}

function _inject_usage_to_cloud_bucket(target_name, endpoint, usage_list) {
    const res = {
        name: target_name
    };
    const using_target = usage_list.find(candidate_target => (target_name === candidate_target.target_name &&
        endpoint === candidate_target.endpoint));
    if (using_target) {
        res.used_by = {
            name: using_target.source_name,
            usage_type: using_target.usage_type
        };
    }
    return res;
}

// Deliberately independent of the feature flag and catalog availability.
function assert_not_table_backing_bucket(bucket) {
    if (bucket.table_bucket) {
        throw new RpcError('UNAUTHORIZED', 'Table backing bucket configuration is managed by the table bucket');
    }
}

function find_bucket(req, bucket_name = req.rpc_params.name) {
    const bucket = req.system.buckets_by_name && req.system.buckets_by_name[bucket_name.unwrap()];
    if (!bucket) {
        dbg.error('BUCKET NOT FOUND', bucket_name);
        throw new RpcError('NO_SUCH_BUCKET', 'No such bucket: ' + bucket_name);
    }
    // Don't check for permissions - assume successful authn authz in endpoint
    return bucket;
}

function get_bucket_info({
    bucket,
    nodes_aggregate_pool,
    hosts_aggregate_pool,
    bucket_stats = undefined,
    unused_refresh_tiering_alloc = undefined,
}) {
    const tiering_pools_status = node_allocator.get_tiering_status(bucket.tiering);
    const tiering = bucket.tiering && tier_server.get_tiering_policy_info(
        bucket.tiering,
        tiering_pools_status,
        nodes_aggregate_pool,
        hosts_aggregate_pool
    );
    const bucket_last_update = _.get(bucket, 'storage_stats.last_update') || config.NOOBAA_EPOCH;
    const system_last_update = _.get(bucket, 'system.global.last_update') || config.NOOBAA_EPOCH;
    const last_update = Math.max(system_last_update, bucket_last_update);
    const info = {
        name: bucket.name,
        owner_account: bucket.owner_account && bucket.owner_account.email ? {
            email: bucket.owner_account.email,
            id: bucket.owner_account._id,
        } : undefined,
        namespace: bucket.namespace ? {
            write_resource: bucket.namespace.write_resource ? {
                resource: pool_server.get_namespace_resource_info(bucket.namespace.write_resource.resource).name,
                path: bucket.namespace.write_resource.path
            } : undefined,
            read_resources: _.map(bucket.namespace.read_resources, rs =>
                ({ resource: pool_server.get_namespace_resource_info(rs.resource).name, path: rs.path })
            ),
            should_create_underlying_storage: bucket.namespace.should_create_underlying_storage
        } : undefined,
        archive_policy: bucket.archive_policy ? {
            deep_archive_resource: {
                resource: pool_server.get_namespace_resource_info(bucket.archive_policy.deep_archive_resource.resource).name,
                path: bucket.archive_policy.deep_archive_resource.path,
            }
        } : undefined,
        tiering: tiering,
        tag: bucket.tag ? bucket.tag : '',
        num_objects: {
            value: _.get(bucket, 'storage_stats.objects_count') || 0,
            last_update
        },
        writable: false,
        spillover: undefined,
        storage: undefined,
        data: undefined,
        usage_by_pool: {
            pools: [],
            last_update,
        },
        quota: undefined,
        stats: undefined,
        stats_by_type: [],
        mode: undefined,
        host_tolerance: undefined,
        node_tolerance: undefined,
        bucket_type: bucket.namespace ? 'NAMESPACE' : 'REGULAR',
        versioning: bucket.versioning,
        object_lock_configuration: bucket.object_lock_configuration,
        tagging: bucket.tagging,
        force_md5_etag: bucket.force_md5_etag,
        logging: bucket.logging,
        encryption: bucket.encryption,
        bucket_claim: bucket.bucket_claim,
        website: bucket.website,
        s3_policy: bucket.s3_policy,
        replication_policy_id: bucket.replication_policy_id,
    };

    const metrics = _calc_metrics({ bucket, nodes_aggregate_pool, hosts_aggregate_pool, tiering_pools_status, info });
    _.mapKeys(_.get(bucket, 'storage_stats.pools') || {}, function(storage, pool_id) {
        const pool = system_store.data.get_by_id(pool_id);
        if (pool) {
            info.usage_by_pool.pools.push({
                pool_name: system_store.data.get_by_id(pool_id).name,
                storage: storage
            });
        }
    });

    if (!bucket.namespace) {
        info.policy_modes = {
            resiliency_status: calc_data_resiliency_status(metrics),
            quota_status: calc_quota_status(metrics),
        };
    }
    // calc_bucket_aggregated_mode(metrics);
    let ignore_quota = false;
    info.mode = calc_bucket_mode(tiering && tiering.tiers, metrics, ignore_quota, bucket.namespace);

    ignore_quota = true;
    if (info.tiering) {
        info.tiering.mode = calc_bucket_mode(tiering.tiers, metrics, ignore_quota);
    }

    if (bucket_stats) {
        info.stats = {
            reads: bucket_stats.total_reads || 0,
            writes: bucket_stats.total_writes || 0,
            last_read: bucket_stats.last_read || -1,
            last_write: bucket_stats.last_write || -1,
        };
        // group stats by the first part of the content type and reduce
        const content_type_stats = _.get(bucket, 'storage_stats.stats_by_content_type', []);
        const size_by_content_type = _.keyBy(content_type_stats, 'content_type');
        const full_stats = bucket_stats.stats.map(stat => ({
            data_type: stat.content_type.split('/')[0],
            reads: stat.reads || 0,
            writes: stat.writes || 0,
            size: _.get(size_by_content_type[stat.content_type], 'size', 0),
            count: _.get(size_by_content_type[stat.content_type], 'count', 0),
        }));
        info.stats_by_type = _.map(_.groupBy(full_stats, 'data_type'), stats => stats.reduce((prev, curr) => ({
            data_type: prev.data_type,
            reads: prev.reads + curr.reads,
            writes: prev.writes + curr.writes,
            size: size_utils.sum_bigint_json(prev.size, curr.size),
            count: prev.count + curr.count,
        })));
    }

    return info;
}

function is_using_internal_storage(bucket, internal_pool) {
    if (!internal_pool || !internal_pool._id) return false;

    const tiers = bucket.tiering && bucket.tiering.tiers;
    if (!tiers || tiers.length !== 1) return false;

    const mirrors = tiers[0].tier.mirrors;
    if (mirrors.length !== 1) return false;

    const spread_pools = mirrors[0].spread_pools;
    if (spread_pools.length !== 1) return false;

    return String(spread_pools[0]._id) === String(internal_pool._id);
}

function _calc_metrics({
    bucket,
    nodes_aggregate_pool,
    hosts_aggregate_pool,
    tiering_pools_status,
    info
}) {
    const tiering_pools_used_agg = [0];
    let has_any_pool_configured = false;
    let has_enough_healthy_nodes_for_tiering = false;
    let has_enough_total_nodes_for_tiering = false;
    const any_rebuilds = false;

    const objects_aggregate = {
        size: (bucket.storage_stats && bucket.storage_stats.objects_size) || 0,
        count: (bucket.storage_stats && bucket.storage_stats.objects_count) || 0
    };
    let is_quota_exceeded = false;
    let is_quota_low = false;
    if (bucket.quota) {
        const quota = new Quota(bucket.quota);
        info.quota = quota.get_config();
        const quota_exceeded = quota.is_quota_exceeded(bucket);
        is_quota_exceeded = quota_exceeded.is_quota_exceeded;
        is_quota_low = quota_exceeded.is_quota_low;
    }
    let risky_tolerance = false;

    _.each(bucket.tiering && bucket.tiering.tiers, tier_and_order => {
        const tier = tier_and_order.tier;
        const tier_extra_info = tier_server.get_tier_extra_info(tier, tiering_pools_status, nodes_aggregate_pool, hosts_aggregate_pool);
        has_any_pool_configured = has_any_pool_configured || tier_extra_info.has_any_pool_configured;
        tiering_pools_used_agg.push(tier_extra_info.used_of_pools_in_tier || 0);

        const ccc = _.get(tier_and_order, 'tier.chunk_config.chunk_coder_config');
        const configured_failure_tolerance = ccc.parity_frags || ccc.replicas - 1;
        risky_tolerance = configured_failure_tolerance < 0;

        const mirrors_with_valid_pool = tier_extra_info.mirrors_with_valid_pool;
        const mirrors_with_enough_nodes = tier_extra_info.mirrors_with_enough_nodes;

        info.host_tolerance = Math.min(info.host_tolerance || Infinity,
            tier_extra_info.host_tolerance, configured_failure_tolerance);
        info.node_tolerance = Math.min(info.node_tolerance || Infinity,
            tier_extra_info.node_tolerance, configured_failure_tolerance);
        info.writable = mirrors_with_valid_pool > 0;
        if (tier_and_order.tier.mirrors.length > 0) {
            if (mirrors_with_valid_pool === tier_and_order.tier.mirrors.length) has_enough_healthy_nodes_for_tiering = true;
            if (mirrors_with_enough_nodes === tier_and_order.tier.mirrors.length) has_enough_total_nodes_for_tiering = true;
        }
    });

    const used_of_pools_in_policy = size_utils.json_to_bigint(size_utils.reduce_sum('blocks_size', tiering_pools_used_agg));
    const bucket_chunks_capacity = size_utils.json_to_bigint(_.get(bucket, 'storage_stats.chunks_capacity') || 0);
    const bucket_used = size_utils.json_to_bigint(_.get(bucket, 'storage_stats.blocks_size') || 0);
    const bucket_used_other = BigInteger.max(used_of_pools_in_policy.minus(bucket_used), BigInteger.zero);
    const bucket_free = size_utils.json_to_bigint(_.get(info, 'tiering.storage.free') || 0);

    let is_storage_low = false;
    let is_no_storage = false;
    const bucket_total = bucket_free.plus(bucket_used)
        .plus(bucket_used_other);

    const bucket_last_update = _.get(bucket, 'storage_stats.last_update') || config.NOOBAA_EPOCH;
    const system_last_update = _.get(bucket, 'system.global_last_update') || config.NOOBAA_EPOCH;
    const last_update = Math.max(system_last_update, bucket_last_update);

    info.storage = {
        values: size_utils.to_bigint_storage({
            used: bucket_used,
            used_other: bucket_used_other,
            total: bucket_total,
            free: bucket_free,
        }),
        last_update
    };

    const actual_free = size_utils.json_to_bigint(_.get(info, 'tiering.data.free') || 0);

    const quota = new Quota(bucket.quota);
    const available_size_for_upload = quota.get_available_size_for_upload(actual_free, objects_aggregate.size);
    const available_quantity_for_upload = quota.get_available_quantity_for_upload(objects_aggregate.count);

    if (bucket_free.isZero()) {
        is_no_storage = true;
    } else {
        const free_percent = bucket_free.multiply(100).divide(bucket_total);
        if (free_percent < 30) {
            is_storage_low = true;
        }
    }

    const tier_with_issues = _.filter(info.tiering && info.tiering.tiers, tier => tier.mode !== 'OPTIMAL').length;
    info.data = size_utils.to_bigint_storage({
        size: objects_aggregate.size,
        size_reduced: bucket_chunks_capacity,
        free: actual_free,
        available_size_for_upload,
        available_quantity_for_upload,
        last_update,
    });

    return {
        is_using_internal: false,
        has_any_pool_configured,
        has_enough_healthy_nodes_for_tiering,
        has_enough_total_nodes_for_tiering,
        risky_tolerance,
        any_rebuilds,
        is_storage_low,
        is_no_storage,
        tier_with_issues,
        is_quota_enabled: Boolean(bucket.quota),
        is_quota_exceeded,
        is_quota_low
    };
}

function calc_namespace_bucket_mode(namespace_dict) {

    const rrs = namespace_dict.read_resources;
    const rr_modes = _.reduce(rrs, (acc, rr) => {
        const resource_mode = pool_server.calc_namespace_resource_mode(rr.resource);
        acc[resource_mode.toLowerCase()] += 1;
        return acc;
    }, { auth_failed: 0, storage_not_exist: 0, io_errors: 0, optimal: 0 });

    const mode = ((rr_modes.auth_failed + rr_modes.storage_not_exist === rrs.length) && 'NO_RESOURCES') ||
        ((rr_modes.auth_failed || rr_modes.storage_not_exist) && 'NOT_ENOUGH_HEALTHY_RESOURCES') ||
        'OPTIMAL';
    return mode;
}

function calc_bucket_mode(tiers, metrics, ignore_quota, bucket_namespace) {
    // for now we decided for cache buckets to return the mode with priority for the hub resource mode
    // if hub resource mode is optimal we will calculate the cache mode
    // in the future add cache bucket specific modes
    if (bucket_namespace) {
        const bucket_mode = calc_namespace_bucket_mode(bucket_namespace);
        if (!bucket_namespace.caching || (bucket_namespace.caching && bucket_mode !== 'OPTIMAL')) {
            return bucket_mode;
        }
    }
    const {
        NO_RESOURCES = 0,
            NOT_ENOUGH_RESOURCES = 0,
            NOT_ENOUGH_HEALTHY_RESOURCES = 0,
            INTERNAL_STORAGE_ISSUES = 0,
            NO_CAPACITY = 0,
            LOW_CAPACITY = 0
    } = _.countBy(tiers, t => t.mode);

    const issueCount =
        NO_RESOURCES +
        NOT_ENOUGH_RESOURCES +
        NOT_ENOUGH_HEALTHY_RESOURCES;

    return (NO_RESOURCES === tiers.length && 'NO_RESOURCES') ||
        (NOT_ENOUGH_RESOURCES === tiers.length && 'NOT_ENOUGH_RESOURCES') ||
        (NOT_ENOUGH_HEALTHY_RESOURCES === tiers.length && 'NOT_ENOUGH_HEALTHY_RESOURCES') ||
        (INTERNAL_STORAGE_ISSUES && 'NOT_ENOUGH_HEALTHY_RESOURCES') ||
        (NO_CAPACITY === tiers.length && 'NO_CAPACITY') ||
        (issueCount === tiers.length && 'ALL_TIERS_HAVE_ISSUES') ||
        (!ignore_quota && metrics.is_quota_enabled && metrics.is_quota_exceeded && 'EXCEEDING_QUOTA') ||
        (NO_RESOURCES && 'TIER_NO_RESOURCES') ||
        (NOT_ENOUGH_RESOURCES && 'TIER_NOT_ENOUGH_RESOURCES') ||
        (NOT_ENOUGH_HEALTHY_RESOURCES && 'TIER_NOT_ENOUGH_HEALTHY_RESOURCES') ||
        (NO_CAPACITY && 'TIER_NO_CAPACITY') ||
        (metrics.is_storage_low && 'LOW_CAPACITY') ||
        (LOW_CAPACITY && 'TIER_LOW_CAPACITY') ||
        (ignore_quota && return_bucket_issues_mode(metrics)) ||
        'OPTIMAL';
}

function return_bucket_issues_mode(metrics) {
    return (metrics.is_using_internal && 'NO_RESOURCES_INTERNAL') ||
        (metrics.is_quota_enabled && metrics.is_quota_low && 'APPROACHING_QUOTA') ||
        (metrics.any_rebuilds && 'DATA_ACTIVITY');
}

function calc_data_resiliency_status(metrics) {
    if (!metrics.has_enough_total_nodes_for_tiering) {
        return 'NOT_ENOUGH_RESOURCES';
    }
    if (metrics.is_using_internal) {
        return 'POLICY_PARTIALLY_APPLIED';
    }
    if (metrics.risky_tolerance) {
        return 'RISKY_TOLERANCE';
    }
    if (metrics.any_rebuilds) {
        return 'DATA_ACTIVITY';
    }
    return 'OPTIMAL';
}

function calc_quota_status(metrics) {
    if (!metrics.is_quota_enabled) {
        return 'QUOTA_NOT_SET';
    }
    if (metrics.is_quota_low) {
        return 'APPROACHING_QUOTA';
    }
    if (metrics.is_quota_exceeded) {
        return 'EXCEEDING_QUOTA';
    }
    return 'OPTIMAL';
}

function resolve_tiering_policy(req, policy_name) {
    const tiering_policy = req.system.tiering_policies_by_name[policy_name.unwrap()];
    if (!tiering_policy) {
        dbg.error('TIER POLICY NOT FOUND', policy_name);
        throw new RpcError('INVALID_BUCKET_STATE', 'Bucket tiering policy not found');
    }
    return tiering_policy;
}

function can_delete_bucket(bucket) {
    return P.resolve()
        .then(() => {
            if (bucket.namespace) return;
            return MDStore.instance().has_any_completed_objects_in_bucket(bucket._id)
                .then(has_objects => {
                    if (has_objects) {
                        return 'NOT_EMPTY';
                    }
                });
        });
}

async function get_object_lock_configuration(req) {
    const bucket = find_bucket(req);
    dbg.log0('get object lock configuration of bucket', req.rpc_params);

    if (!bucket.object_lock_configuration || bucket.object_lock_configuration.object_lock_enabled !== 'Enabled') {
        throw new RpcError('OBJECT_LOCK_CONFIGURATION_NOT_FOUND_ERROR');
    }
    return bucket.object_lock_configuration;
}

async function put_object_lock_configuration(req) {
    dbg.log0('add object lock configuration to bucket', req.rpc_params);
    const bucket = find_bucket(req);
    assert_not_table_backing_bucket(bucket);

    const enabling_lock_request = req.rpc_params.object_lock_configuration.object_lock_enabled === 'Enabled';

    if (!enabling_lock_request) {
        dbg.error('put_object_lock_configuration: ObjectLockEnabled must be Enabled');
        throw new RpcError('INVALID_SCHEMA_PARAMS');
    }

    if (bucket.versioning !== 'ENABLED') {
        dbg.error('put_object_lock_configuration: versioning must be ENABLED before enabling Object Lock');
        throw new RpcError(
            'INVALID_BUCKET_STATE',
            "Versioning must be 'Enabled' on the bucket to apply a Object Lock configuration"
        );
    }

    await system_store.make_changes({
        update: {
            buckets: [{
                _id: bucket._id,
                object_lock_configuration: req.rpc_params.object_lock_configuration
            }]
        }
    });
}

// account with nsfs_config.nsfs_only = true - should not be allowed to create non nsfs buckets
function validate_non_nsfs_bucket_creation(req) {
    const nsfs_account_config = req.account && req.account.nsfs_account_config;
    dbg.log0('validate_non_nsfs_bucket_create_allowed:', nsfs_account_config, req.rpc_params.namespace);
    if (!nsfs_account_config || !nsfs_account_config.nsfs_only) return;

    const nsr = req.rpc_params.namespace && req.rpc_params.namespace.write_resource && req.system.namespace_resources_by_name &&
        req.system.namespace_resources_by_name[req.rpc_params.namespace.write_resource.resource];

    dbg.log0('validate_non_nsfs_bucket_create_allowed: namespace_bucket_config', nsr && nsr.nsfs_config);

    // non namespace bucket || non namespace fs bucket
    if (!nsr || !nsr.nsfs_config) {
        throw new RpcError('UNAUTHORIZED');
    }
}

async function put_bucket_replication(req) {
    dbg.log0('put_bucket_replication:', req.rpc_params);
    const bucket = find_bucket(req);
    assert_not_table_backing_bucket(bucket);
    _validate_archive_and_replication_exclusive(bucket, req.rpc_params);

    await validate_replication(req);
    const replication_rules = normalize_replication(req);

    const bucket_replication_id = bucket.replication_policy_id;
    const replication_id = bucket_replication_id ?
        await replication_store.instance().update_replication(replication_rules, bucket_replication_id) :
        await replication_store.instance().insert_replication(replication_rules);

    console.log('update_bucket_replication: replication_id: ', replication_id);

    await system_store.make_changes({
        update: {
            buckets: [{ _id: bucket._id, replication_policy_id: replication_id }]
        }
    });
}

async function get_bucket_replication(req) {
    dbg.log0('get_bucket_replication:', req.rpc_params);
    const bucket = find_bucket(req);

    const replication_id = bucket.replication_policy_id;
    if (!replication_id) throw new RpcError('NO_REPLICATION_ON_BUCKET');

    const replication = await replication_store.instance().get_replication_by_id(replication_id);
    if (!replication) throw new RpcError('NO_REPLICATION_ON_BUCKET');
    const bucket_names_replication = _.map(replication.rules, rule => {
        const named_rule = { ...rule, destination_bucket: system_store.data.get_by_id(rule.destination_bucket).name };
        delete named_rule.rule_status;
        return named_rule;
    });

    const res = {
        rules: bucket_names_replication,
    };

    // The RPC API schema expects a flat shape with logs_location / endpoint_type at the top
    // level, so we must denormalize before returning.
    const log_replication_info = replication_utils._denormalize_log_replication_info(replication.log_replication_info);
    if (log_replication_info) {
        res.log_replication_info = log_replication_info;
    }

    return res;
}

async function delete_bucket_replication(req) {
    dbg.log0('delete_bucket_replication:', req.rpc_params);
    const bucket = find_bucket(req);
    assert_not_table_backing_bucket(bucket);
    const replication_id = bucket.replication_policy_id;
    if (!replication_id) return;
    await system_store.make_changes({
        update: {
            buckets: [{
                _id: bucket._id,
                $unset: { replication_policy_id: 1 }
            }]
        }
    });

    // delete replication from replication collection
    await replication_store.instance().mark_deleted_replication_by_id(replication_id);
}

async function validate_replication(req) {
    const replication_rules = req.rpc_params.replication_policy.rules;
    // num of rules in configuration must be in defined limits
    if (replication_rules.length > config.BUCKET_REPLICATION_MAX_RULES ||
        replication_rules.length < 1) throw new RpcError('INVALID_REPLICATION_POLICY', 'Number of rules is invalid');

    const rule_ids = [];
    const pref_by_dst_bucket = {};
    const src_bucket = req.system.buckets_by_name && req.system.buckets_by_name[req.rpc_params.name.unwrap()];
    // fetching all the replication rules already present in the DB
    const db_repl_rules = await replication_store.instance().get_replication_rules();

    for (const rule of replication_rules) {
        const { destination_bucket, filter, rule_id } = rule;

        const dst_bucket = req.system.buckets_by_name && req.system.buckets_by_name[destination_bucket.unwrap()];
        // rule's destination bucket must exist and not equal to the replicated bucket
        if (req.rpc_params.name.unwrap() === destination_bucket.unwrap() || !dst_bucket) {
            throw new RpcError('INVALID_REPLICATION_POLICY', `Rule ${rule_id} destination bucket is invalid`);
        }

        // validation for bidirectional replication - blocking bidirectional replication only for matching prefixes
        // Note: This condition check is specific to OBC, validateReplication() is invoked twice within the OBC
        // lifecycle: once prior to creating the source bucket and once after the source bucket has been created.
        // The condition check only executes if the source bucket is already present.
        if (destination_bucket.unwrap() !== req.rpc_params.name.unwrap() && src_bucket) {
            const prefix = filter?.prefix || '';
            // checking if there already a rule consisting of src_bucket as destination_bucket for matching prefix
            for (const db_rules of db_repl_rules) {
                // checking if db_rules belongs to dst_bucket as source_bucket
                if (_.isEqual(db_rules._id, dst_bucket.replication_policy_id)) {
                    const matching_rule = db_rules.rules.find(
                        db_rule =>
                        _.isEqual(src_bucket._id, db_rule.destination_bucket) &&
                        (!db_rule.filter || db_rule.filter.prefix.toString().startsWith(prefix) ||
                            prefix.toString().startsWith(db_rule.filter.prefix.toString()))
                    );
                    if (matching_rule) {
                        throw new RpcError('INVALID_REPLICATION_POLICY',
                            `Bidirectional replication found for bucket "${destination_bucket.unwrap()}" and prefix is "${prefix}"`);
                    }
                }
            }
        }

        rule_ids.push(rule_id);
        pref_by_dst_bucket[destination_bucket] = pref_by_dst_bucket[destination_bucket] || [];
        pref_by_dst_bucket[destination_bucket].push((filter && filter.prefix) || '');
    }

    // all rule_ids must be different
    if (new Set(rule_ids).size < replication_rules.length) throw new RpcError('INVALID_REPLICATION_POLICY', 'All rule ids must be unique');

    // num of different destination buckets in configuration must be in defined limits
    if (Object.keys(pref_by_dst_bucket).length > config.BUCKET_REPLICATION_MAX_DST_BUCKETS) {
        throw new RpcError('INVALID_REPLICATION_POLICY', 'Number of unique destination buckets is invalid');
    }
    // all prefixes of same destination bucket must not be a prefix of another prefix.
    for (const dst in pref_by_dst_bucket) {
        if (pref_by_dst_bucket[dst].length > 1) {
            const ordered_prefixes = _.orderBy(pref_by_dst_bucket[dst]);
            for (let i = 0; i < ordered_prefixes.length - 1; i++) {
                if (ordered_prefixes[i + 1].startsWith(ordered_prefixes[i])) {
                    throw new RpcError('INVALID_REPLICATION_POLICY', 'All prefixes of same destination bucket must not be a prefix of another prefix');
                }
            }
        }
    }

    validate_log_replication_logs_bucket(req);
}

function validate_log_replication_logs_bucket(req) {
    const log_repl_info = req.rpc_params.replication_policy.log_replication_info;
    if (!log_repl_info) return;

    // Skip for Azure and AWS, as the logs bucket doesn't exist locally.
    if (log_repl_info.endpoint_type !== 'NOOBAA') return;

    // NOOBAA: logs_location.logs_bucket must be an existing NooBaa bucket.
    const logs_bucket_name = log_repl_info.logs_location?.logs_bucket;
    if (!logs_bucket_name) {
        throw new RpcError('INVALID_TARGET_BUCKET', 'logs_location.logs_bucket is required for NOOBAA log-based replication');
    }

    const source_bucket = req.system.buckets_by_name && req.system.buckets_by_name[req.rpc_params.name.unwrap()];

    const logs_bucket = req.system.buckets_by_name && req.system.buckets_by_name[logs_bucket_name];
    if (!logs_bucket) {
        dbg.error('log replication target bucket not exist', logs_bucket_name);
        throw new RpcError('INVALID_TARGET_BUCKET', 'The log bucket for log-based replication does not exist');
    }

    if (source_bucket && !system_store.has_same_id(logs_bucket.owner_account, source_bucket.owner_account)) {
        dbg.error('log replication target bucket', logs_bucket,
            'is not owned by the same owner account as the source bucket');
        throw new RpcError('INVALID_TARGET_BUCKET', 'The log bucket for log-based replication is not owned by you');
    }
}

function normalize_replication(req) {
    const replication_rules = req.rpc_params.replication_policy.rules;

    const validated_replication_rules = replication_rules.map(rule => {
        const { destination_bucket } = rule;
        const dst_bucket = req.system.buckets_by_name && req.system.buckets_by_name[destination_bucket.unwrap()];
        return { ...rule, destination_bucket: dst_bucket._id };
    });


    const { log_replication_info } = req.rpc_params.replication_policy;

    let replication_info_dict;

    // Check whether endpoint_type was supplied or not
    // A default value of AWS is assumed if not supplied in order to ensure backward compatibility.
    // No further checks are in place since endpoint_type is defined as an enum in the API spec, and is limited to AWS, AZURE and NOOBAA at the moment.
    if (req.rpc_params.replication_policy.log_replication_info?.endpoint_type) {
        if (req.rpc_params.replication_policy.log_replication_info.endpoint_type === 'AZURE') {
            replication_info_dict = { azure_log_replication_info: _.omit(log_replication_info, 'endpoint_type') };
        } else if (req.rpc_params.replication_policy.log_replication_info.endpoint_type === 'NOOBAA') {
            replication_info_dict = { noobaa_log_replication_info: _.omit(log_replication_info, 'endpoint_type') };
        }
    } else {
        replication_info_dict = { aws_log_replication_info: log_replication_info };
    }
    const validated_replication = {
        rules: validated_replication_rules,
        log_replication_info: replication_info_dict
    };


    return validated_replication;
}

async function _get_s3_client(connection) {
    let access_key;
    let secret_key;
    if (connection.aws_sts_arn) {
        const creds = await cloud_utils.generate_aws_sdkv3_sts_creds(connection, "get_cloud_buckets_session");
        access_key = creds.accessKeyId;
        secret_key = creds.secretAccessKey;
        connection.sessionToken = creds.sessionToken;
    } else {
        access_key = connection.access_key.unwrap();
        secret_key = connection.secret_key.unwrap();
    }
    const s3_params = {
        endpoint: connection.endpoint,
        credentials: {
            accessKeyId: access_key,
            secretAccessKey: secret_key,
            sessionToken: connection.sessionToken,
        },
        signatureVersion: cloud_utils.get_s3_endpoint_signature_ver(connection.endpoint, connection.auth_method),
        requestHandler: noobaa_s3_client.get_requestHandler_with_suitable_agent(connection.endpoint),
        region: connection.region || config.DEFAULT_REGION
    };
    return noobaa_s3_client.get_s3_client_v3_params(s3_params);
}

async function create_vector_bucket(req) {
    return vector_bucket_semaphore.surround_key(String(req.rpc_params.vector_bucket_name), async () => {
        req.load_auth();
        validate_bucket_creation(req, req.system.vector_buckets_by_name, req.rpc_params.vector_bucket_name);

        const changes = {
            insert: {},
            update: {}
        };

        // Buckets created by IAM users are owned by the IAM account the user belongs to.
        let account_id = req.account._id;
        // Only IAM user will have owner.
        if (req.account.owner) {
            account_id = req.account.owner._id;
        }
        // TODO - req.rpc_params should contain namespace_resource, db_types etc 
        const vector_bucket_params = resolve_namespace_resource(req);
        const vector_bucket = new_vector_bucket_defaults(req.rpc_params.vector_bucket_name,
            req.system._id, account_id, vector_bucket_params);
        changes.insert.vector_buckets = [vector_bucket];

        Dispatcher.instance().activity({
            event: 'vector_bucket.create',
            level: 'info',
            system: req.system._id,
            actor: req.account && req.account._id,
            bucket: vector_bucket._id,
            desc: `${vector_bucket.name.unwrap()} was created by ${req.account && req.account.email.unwrap()}`,
        });

        await system_store.make_changes(changes);
        req.load_auth();
        const created_bucket = find_vector_bucket(req);
        return get_vector_bucket_info(created_bucket);
    });
}

async function get_vector_bucket(req) {
    dbg.log0("get_vector_bucket req.rpc_params =", req.rpc_params);
    const vector_bucket = find_vector_bucket(req, req.rpc_params.vector_bucket_name);
    const vector_bucket_info = get_vector_bucket_info(vector_bucket);
    return vector_bucket_info;
}

async function delete_vector_bucket(req) {
    return vector_bucket_semaphore.surround_key(String(req.rpc_params.vector_bucket_name), async () => {
        req.load_auth();
        const vector_bucket = find_vector_bucket(req, req.rpc_params.vector_bucket_name);
        //don't delete a vector bucket that contains an index
        if (vector_bucket.vector_indices_by_name &&
            Object.keys(vector_bucket.vector_indices_by_name).length > 0) {
            throw new RpcError('VECTOR_BUCKET_NOT_EMPTY', 'Cannot delete non-empty vector bucket.');
        }

        if (!req.rpc_params.internal_call) {
            Dispatcher.instance().activity({
                event: 'vector_bucket.delete',
                level: 'info',
                system: req.system._id,
                actor: req.account && req.account._id,
                bucket: vector_bucket._id,
                desc: `${vector_bucket.name.unwrap()} was deleted by ${req.account && req.account.email.unwrap()}`,
            });
        }
        await system_store.make_changes({
            remove: {
                vector_buckets: [vector_bucket._id],
            }
        });
    });
}

async function list_vector_objects(req, unsorted_system_collection, get_info_func, owner) {
    if (!unsorted_system_collection) {
        return {
            items: []
        };
    }

    const prefix = req.rpc_params.prefix?.unwrap();
    const max_results = req.rpc_params.max_results;
    const next_token = req.rpc_params.next_token;

    //filter for ownership
    const unsorted_owned_collection = [];
    await _.forEach(unsorted_system_collection, async item => {
        if (item.deleting ||
            !(await req.has_bucket_ownership_permission(owner || item)) ||
            (prefix && !item.name.unwrap().startsWith(prefix))) {
            return; //item is not relevant, skip it
        }
        unsorted_owned_collection.push(item);
    });

    let collection;
    const sort = next_token || unsorted_owned_collection.length > max_results;
    if (sort) {
        //need to sort the list
        collection = unsorted_owned_collection.sort((item1, item2) =>
            item1.name.unwrap().localeCompare(item2.name.unwrap()));
    } else {
        //all items fit in this single request. no need to sort it
        collection = unsorted_owned_collection;
    }

    const items = [];
    let place_in_list = 0;
    _.forEach(collection, item => {
        if (items.length === max_results) {
            return false;
        }

        place_in_list += 1;

        //continue (ie, skip items) until we get to name > next_token
        if (item.name.unwrap() <= next_token) {
            return;
        }

        items.push(get_info_func(item));
    });

    const res = {
        items,
    };

    //are there more objects to list?
    if (place_in_list < collection.length) {
        res.next_token = items[items.length - 1].name.unwrap();
    }

    dbg.log2("list vector obj res =", res);
    return res;
}

async function list_vector_buckets(req) {
    dbg.log0("list_vector_buckets req.rpc_params =", req.rpc_params);
    return await list_vector_objects(req, system_store.data.vector_buckets, get_vector_bucket_info);
}

function find_vector_bucket(req, vector_bucket_name = req.rpc_params.vector_bucket_name) {
    dbg.log0("vector_bucket_name = ", vector_bucket_name, ", unw =", vector_bucket_name.unwrap());
    const vector_bucket = req.system.vector_buckets_by_name && req.system.vector_buckets_by_name[vector_bucket_name.unwrap()];
    if (!vector_bucket) {
        dbg.error('VECTOR BUCKET NOT FOUND', vector_bucket_name);
        throw new RpcError('NO_SUCH_BUCKET', 'No such vector bucket: ' + vector_bucket_name);
    }
    return vector_bucket;
}

function find_vector_index(req, vector_bucket_name, vector_index_name) {
    const vector_bucket = find_vector_bucket(req, vector_bucket_name);
    const vector_index = vector_bucket.vector_indices_by_name &&
                         vector_bucket.vector_indices_by_name[vector_index_name.unwrap()];
    if (!vector_index) {
        dbg.error('VECTOR INDEX NOT FOUND', vector_index_name);
        throw new RpcError('NO_SUCH_VECTOR_INDEX', 'No such vector index: ' + vector_index_name);
    }
    return vector_index;
}

function get_vector_bucket_info(vector_bucket) {
    //Access associated NSS only if it's available (it might have been deleted)
    const nsr = vector_bucket.namespace_resource?.resource?._id ?
        pool_server.get_namespace_resource_info(vector_bucket.namespace_resource.resource) :
        null;

    const info = {
        name: vector_bucket.name,
        owner_account: get_owner_account_info(vector_bucket.owner_account),
        creation_time: vector_bucket.creation_time,
        vector_db_type: vector_bucket.vector_db_type,
        namespace_resource: {
            ...vector_bucket.namespace_resource,
            resource: nsr?.name || '',
        },
        bucket_claim: vector_bucket.bucket_claim,
        tags: vector_bucket.tags,
        vector_policy: vector_bucket.vector_policy,
        system_id: vector_bucket.system._id,
        system_owner: {
            id: vector_bucket.system.owner._id,
            email: vector_bucket.system.owner.email
        }
    };
    return info;
}

async function get_vector_bucket_policy(req) {
    dbg.log0('get_vector_bucket_policy:', req.rpc_params);
    const vector_bucket = find_vector_bucket(req, req.rpc_params.vector_bucket_name);
    return {
        policy: vector_bucket.vector_policy,
    };
}

async function put_vector_bucket_policy(req) {
    dbg.log0('put_vector_bucket_policy:', req.rpc_params);
    const vector_bucket = find_vector_bucket(req, req.rpc_params.vector_bucket_name);
    await access_policy_utils.validate_vector_bucket_policy(req.rpc_params.policy, vector_bucket.name,
        principal => get_account_by_principal(principal));

    await system_store.make_changes({
        update: {
            vector_buckets: [{
                _id: vector_bucket._id,
                vector_policy: req.rpc_params.policy
            }]
        }
    });
}

async function delete_vector_bucket_policy(req) {
    dbg.log0('delete_vector_bucket_policy:', req.rpc_params);
    const vector_bucket = find_vector_bucket(req, req.rpc_params.vector_bucket_name);
    await system_store.make_changes({
        update: {
            vector_buckets: [{
                _id: vector_bucket._id,
                $unset: { vector_policy: 1 }
            }]
        }
    });
}

function validate_vector_index_creation(req, indices_by_name) {
    if (req.rpc_params.vector_index_name.unwrap().length < 3 ||
        req.rpc_params.vector_index_name.unwrap().length > 63 ||
        net.isIP(req.rpc_params.vector_index_name.unwrap()) ||
        !VALID_BUCKET_NAME_REGEXP.test(req.rpc_params.vector_index_name.unwrap())) {
        throw new RpcError('INVALID_VECTOR_INDEX_NAME');
    }
    const index = indices_by_name && indices_by_name[req.rpc_params.vector_index_name.unwrap()];

    if (index) {
        if (system_store.has_same_id(index.owner_account, req.account)) {
            throw new RpcError('VECTOR_INDEX_ALREADY_OWNED_BY_YOU');
        } else {
            throw new RpcError('VECTOR_INDEX_ALREADY_EXISTS');
        }
    }
}

async function create_vector_index(req) {
    //lock on vector bucket
    return vector_bucket_semaphore.surround_key(String(req.rpc_params.vector_bucket_name), async () => {
        req.load_auth();
        //validate vector bucket exists
        const vector_bucket = find_vector_bucket(req, req.rpc_params.vector_bucket_name);
        dbg.log0('vector_bucket obj keys = ', Object.keys(vector_bucket));
        validate_vector_index_creation(req, vector_bucket.vector_indices_by_name);

        const changes = {
            insert: {},
            update: {}
        };

        // Buckets created by IAM users are owned by the IAM account the user belongs to.
        let account_id = req.account._id;
        // Only IAM user will have owner.
        if (req.account.owner) {
            account_id = req.account.owner._id;
        }

        const vector_index = new_vector_index_defaults(req.rpc_params.vector_index_name, req.system._id, account_id);
        vector_index.vector_bucket = vector_bucket._id;
        vector_index.distance_metric = req.rpc_params.distance_metric;
        vector_index.dimension = req.rpc_params.dimension;
        vector_index.data_type = req.rpc_params.data_type || 'float32';
        vector_index.metadata_configuration = req.rpc_params.metadata_configuration;

        changes.insert.vector_indices = [vector_index];

        Dispatcher.instance().activity({
            event: 'vector_index.create',
            level: 'info',
            system: req.system._id,
            actor: req.account && req.account._id,
            bucket: vector_index._id,
            desc: `${vector_index.name.unwrap()} was created by ${req.account && req.account.email.unwrap()}`,
        });

        await system_store.make_changes(changes);
        req.load_auth();
        const created_vector_index = find_vector_index(req, req.rpc_params.vector_bucket_name, req.rpc_params.vector_index_name);
        return {name: created_vector_index.name};
    });
}

/**
 * get_owner_account_info returns the email and id of the owner account if exists, otherwise returns undefined
 * @param {*} owner_account 
 * @returns 
 */
function get_owner_account_info(owner_account) {
    return owner_account && owner_account.email ? {
        email: owner_account.email,
        id: owner_account._id,
    } : undefined;
}

function get_vector_index_info(vector_index) {
    const info = {
        name: vector_index.name,
        vector_bucket: vector_index.vector_bucket.name,
        dimension: vector_index.dimension,
        distance_metric: vector_index.distance_metric,
        data_type: vector_index.data_type,
        metadata_configuration: vector_index.metadata_configuration,
        owner_account: get_owner_account_info(vector_index.owner_account),
        creation_time: vector_index.creation_time
    };
    return info;
}

async function get_vector_index(req) {
    dbg.log0("get_vector_index req.rpc_params =", req.rpc_params);
    const vector_index = find_vector_index(req, req.rpc_params.vector_bucket_name, req.rpc_params.vector_index_name);
    const vector_index_info = get_vector_index_info(vector_index);
    return vector_index_info;
}

async function list_vector_indices(req) {
    dbg.log0("list_vector_indices req.rpc_params =", req.rpc_params);
    const vector_bucket = find_vector_bucket(req, req.rpc_params.vector_bucket_name);
    //for OBC, we need to check ownership by account.bucket_claim_owner field
    //(see req.has_bucket_ownership_permission() -> auth_server.js.is_bucket_claim_owner())
    //so for indexes we check ownership via vector bucket (instead of directly on index)
    const res = await list_vector_objects(req, vector_bucket.vector_indices_by_name, get_vector_index_info, vector_bucket);
    return res;
}

async function delete_vector_index(req) {
    dbg.log0("delete_vector_index req.rpc_params =", req.rpc_params);
    const vector_index = find_vector_index(req, req.rpc_params.vector_bucket_name, req.rpc_params.vector_index_name);
    const vector_index_info = get_vector_index_info(vector_index);

    if (!req.rpc_params.internal_call) {
        Dispatcher.instance().activity({
            event: 'vector_index.delete',
            level: 'info',
            system: req.system._id,
            actor: req.account && req.account._id,
            bucket: vector_index._id,
            desc: `${vector_index.name.unwrap()} was deleted by ${req.account && req.account.email.unwrap()}`,
        });
    }

    await system_store.make_changes({
        remove: {
            vector_indices: [vector_index._id],
        }
    });

    return vector_index_info;
}

async function update_rows_since_index(req) {
    dbg.log0("update_rows_since_index req.rpc_params =", req.rpc_params);
    const vector_index = find_vector_index(req, req.rpc_params.vector_bucket_name, req.rpc_params.vector_index_name);
    const change = {
        update: {
            vector_indices: [{
                _id: vector_index._id,
            }]
        }
    };

    if (req.rpc_params.op === 'SET') {
        change.update.vector_indices[0].rows_since_index = req.rpc_params.value;
    } else {
        change.update.vector_indices[0].$inc = {
            rows_since_index: req.rpc_params.value
        };
    }

    await system_store.make_changes(change);
}

/**
 * On NooBaa 6.0, Archive policy and replication policy cannot both be set on the same source bucket.
 * Destination buckets may have archive_policy but currently archive storageclass is not supported as 
 * a destination storageclass so objects will be written to the STANDARD (default) storageclass.
 * @param {object} bucket - existing bucket document from system_store
 * @param {object} params - RPC params (`archive_policy` from update_bucket, `replication_policy` from put_bucket_replication)
 * @returns {void}
 * @throws {RpcError} INVALID_REQUEST when the request would set both policies on the source bucket
 */
function _validate_archive_and_replication_exclusive(bucket, params) {
    if (params.archive_policy && bucket.replication_policy_id) {
        throw new RpcError('INVALID_REQUEST', 'Cannot set archive policy on a bucket that has a replication policy');
    }
    if (params.replication_policy && bucket.archive_policy) {
        throw new RpcError('INVALID_REQUEST', 'Cannot set replication policy on a bucket that has an archive policy');
    }
}

// EXPORTS
exports.new_bucket_defaults = new_bucket_defaults;
exports.get_bucket_info = get_bucket_info;
exports.auto_setup_tier2 = auto_setup_tier2;
//Bucket Management
exports.create_bucket = create_bucket;
exports.read_bucket = read_bucket;
exports.update_bucket = update_bucket;
exports.delete_bucket = delete_bucket;
exports.delete_bucket_and_objects = delete_bucket_and_objects;
exports.delete_table_backing_bucket = delete_table_backing_bucket;
exports.delete_bucket_lifecycle = delete_bucket_lifecycle;
exports.set_bucket_lifecycle_configuration_rules = set_bucket_lifecycle_configuration_rules;
exports.get_bucket_lifecycle_configuration_rules = get_bucket_lifecycle_configuration_rules;
exports.read_bucket_sdk_info = read_bucket_sdk_info;
exports.list_buckets = list_buckets;
exports.update_buckets = update_buckets;
//exports.generate_bucket_access = generate_bucket_access;
//Temporary - TODO: move to new server
exports.get_cloud_buckets = get_cloud_buckets;
exports.export_bucket_bandwidth_usage = export_bucket_bandwidth_usage;
exports.get_bucket_throughput_usage = get_bucket_throughput_usage;
exports.get_objects_size_histogram = get_objects_size_histogram;
exports.get_buckets_stats_by_content_type = get_buckets_stats_by_content_type;
//Tagging
exports.delete_bucket_tagging = delete_bucket_tagging;
exports.put_bucket_tagging = put_bucket_tagging;
exports.get_bucket_tagging = get_bucket_tagging;

exports.put_bucket_logging = put_bucket_logging;
exports.get_bucket_logging = get_bucket_logging;
exports.delete_bucket_logging = delete_bucket_logging;

exports.delete_bucket_encryption = delete_bucket_encryption;
exports.put_bucket_encryption = put_bucket_encryption;
exports.get_bucket_encryption = get_bucket_encryption;
exports.delete_bucket_website = delete_bucket_website;
exports.put_bucket_website = put_bucket_website;
exports.get_bucket_website = get_bucket_website;
exports.delete_bucket_policy = delete_bucket_policy;
exports.put_bucket_policy = put_bucket_policy;
exports.get_bucket_policy = get_bucket_policy;
exports.put_bucket_notification = put_bucket_notification;
exports.get_bucket_notification = get_bucket_notification;
exports.put_bucket_cors = put_bucket_cors;
exports.get_bucket_cors = get_bucket_cors;
exports.delete_bucket_cors = delete_bucket_cors;

exports.update_all_buckets_default_pool = update_all_buckets_default_pool;

exports.get_object_lock_configuration = get_object_lock_configuration;
exports.put_object_lock_configuration = put_object_lock_configuration;

exports.put_bucket_replication = put_bucket_replication;
exports.get_bucket_replication = get_bucket_replication;
exports.delete_bucket_replication = delete_bucket_replication;
exports.validate_replication = validate_replication;
exports.validate_log_replication_logs_bucket = validate_log_replication_logs_bucket;

exports.get_public_access_block = get_public_access_block;
exports.put_public_access_block = put_public_access_block;
exports.delete_public_access_block = delete_public_access_block;

//vector buckets
exports.create_vector_bucket = create_vector_bucket;
exports.get_vector_bucket = get_vector_bucket;
exports.delete_vector_bucket = delete_vector_bucket;
exports.list_vector_buckets = list_vector_buckets;

// vector bucket policy
exports.put_vector_bucket_policy = put_vector_bucket_policy;
exports.get_vector_bucket_policy = get_vector_bucket_policy;
exports.delete_vector_bucket_policy = delete_vector_bucket_policy;

//vector indices
exports.create_vector_index = create_vector_index;
exports.get_vector_index = get_vector_index;
exports.list_vector_indices = list_vector_indices;
exports.delete_vector_index = delete_vector_index;
exports.update_rows_since_index = update_rows_since_index;
