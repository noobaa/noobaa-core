/* Copyright (C) 2016 NooBaa */
'use strict';

const _ = require('lodash');
const path = require('path');
const stream = require('stream');
require('../util/dotenv').load();

const dbg = require('../util/debug_module')(__filename);
const config = require('../../config');
const LRUCache = require('../util/lru_cache');
const cloud_utils = require('../util/cloud_utils');
const http_utils = require('../util/http_utils');
const size_utils = require('../util/size_utils');
const native_fs_utils = require('../util/native_fs_utils');
const signature_utils = require('../util/signature_utils');
const NamespaceNB = require('./namespace_nb');
const NamespaceFS = require('./namespace_fs');
const NamespaceS3 = require('./namespace_s3');
const NamespaceGCP = require('./namespace_gcp');
const NamespaceBlob = require('./namespace_blob');
const NamespaceMerge = require('./namespace_merge');
const NamespaceCache = require('./namespace_cache');
const NamespaceMultipart = require('./namespace_multipart');
const NamespaceNetStorage = require('./namespace_net_storage');
const NamespaceMultiStorageClass = require('./namespace_multi_storage_class');
const BucketSpaceNB = require('./bucketspace_nb');
const s3_utils = require('../endpoint/s3/s3_utils');
const { RpcError } = require('../rpc');
const noobaa_s3_client = require('../sdk/noobaa_s3_client/noobaa_s3_client');

const anonymous_access_key = Symbol('anonymous_access_key');

const bucket_namespace_cache = new LRUCache({
    name: 'ObjectSDK-Bucket-Namespace-Cache',
    // This is intentional. Cache entry expiration is handled by _validate_bucket_namespace().
    // The expiration time is controlled by config.OBJECT_SDK_BUCKET_CACHE_EXPIRY_MS.
    expiry_ms: 0,
    max_usage: 1000,
    /**
     * Set type for the generic template
     * @param {{
     *      name: string;
     *      sdk: ObjectSDK;
     * }} params
     */
    make_key: params => params.name,
    load: params => params.sdk._load_bucket_namespace(params),
    validate: (data, params) => params.sdk._validate_bucket_namespace(data, params),
});

// TODO: account_cache should be in account_sdk
const account_cache = new LRUCache({
    name: 'AccountCache',
    expiry_ms: config.OBJECT_SDK_ACCOUNT_CACHE_EXPIRY_MS,
    /**
     * Set type for the generic template
     * @param {{
     *      access_key: string;
     *      bucketspace: nb.BucketSpace;
     * }} params
     */
    make_key: ({ access_key }) => access_key,
    load: async ({ bucketspace, access_key }) => bucketspace.read_account_by_access_key({ access_key }),
    validate: (data, params) => _validate_account(data, params),
});

// IAM role cache — keyed by owner + role_name (role names are unique per account, not globally)
const iam_roles_cache = new LRUCache({
    name: 'IamRolesCache',
    expiry_ms: config.IAM_ROLES_CACHE_EXPIRY_MS,
    /**
     * Set type for the generic template
     * @param {{
     *      role_name: string;
     *      owner_account_id: string;
     *      bucketspace: nb.BucketSpace;
     * }} params
     */
    make_key: ({ role_name, owner_account_id }) => `${owner_account_id}:${role_name.toLowerCase()}`,
    load: async ({ bucketspace, role_name, owner_account_id }) =>
        bucketspace.read_role_by_name({ role_name, owner_account_id }),
});

const dn_cache = new LRUCache({
    name: 'DistinguishedNameCache',
    // TODO: Decide on a time that we want to invalidate, 1M for now
    expiry_ms: Number(process.env.DN_CACHE_EXPIRY) || 1 * 60 * 1000,
    /**
     * Set type for the generic template
     * @param {{
     *      distinguished_name: string;
     * }} params
     */
    make_key: ({ distinguished_name }) => distinguished_name,
    load: async ({ distinguished_name }) => native_fs_utils.get_user_by_distinguished_name({ distinguished_name }),
});

const supplemental_groups_cache = new LRUCache({
    name: 'SupplementalGroupsCache',
    expiry_ms: config.NSFS_SUPPLEMENTAL_GROUPS_CACHE_EXPIRY_MS,
    /**
     * @param {{ uid: number; name?: string; gid?: number }} params
     */
    make_key: ({ uid }) => uid,
    /**
     * When user_from_dn provides name/gid, use get_supplemental_groups_by_user to avoid redundant getpwuid_r.
     * @param {{ uid: number; name?: string; gid?: number }} params
     */
    load: async ({ uid, name, gid }) => {
        if (name !== undefined && gid !== undefined) {
            return native_fs_utils.get_supplemental_groups_by_user({ name, gid });
        }
        return native_fs_utils.get_supplemental_groups_by_uid({ uid });
    },
});

const MULTIPART_NAMESPACES = [
    'NET_STORAGE'
];

/** _validate_account is an additional layer (to expiry_ms)
 * and in NC deployment it checks the stat of the config file
 * @param {object} data
 * @param {object} params
 * @returns Promise<{boolean>}
 */
// TODO: account function should be handled in account_sdk 
async function _validate_account(data, params) {
    // stat check (only in bucketspace FS)
    const bs = params.bucketspace;
    const bs_allow_stat_account = Boolean(bs.check_same_stat_account);
    if (bs_allow_stat_account && config.NC_ENABLE_ACCOUNT_CACHE_STAT_VALIDATION) {
        const same_stat = await bs.check_same_stat_account(params.access_key, data.stat);
        if (!same_stat) { // config file of account was changed
            return false;
        }
    }
    return true;
}

class ObjectSDK {

    /**
     * @param {{
     *      rpc_client: nb.APIClient;
     *      internal_rpc_client: nb.APIClient;
     *      object_io: import('./object_io');
     *      bucketspace?: nb.BucketSpace;
     *      stats?: import('./endpoint_stats_collector').EndpointStatsCollector;
     * }} args
     */
    constructor({ rpc_client, internal_rpc_client, object_io, bucketspace, stats }) {
        this.auth_token = undefined;
        this.requesting_account = undefined;
        this.rpc_client = rpc_client;
        this.internal_rpc_client = internal_rpc_client;
        this.object_io = object_io;
        this.stats = stats;
        this.bucketspace = bucketspace || new BucketSpaceNB({ rpc_client, internal_rpc_client });
        this.abort_controller = new AbortController();
    }

    /**
     * setup_abort_controller adds event handlers to the http request and response,
     * in order to handle aborting requests gracefully. The `abort_controller` member will
     * be used to signal async flows that abort was detected.
     * @see {@link https://nodejs.org/docs/latest/api/globals.html#class-abortcontroller}
     * @param {nb.S3Request} req
     * @param {import('http').ServerResponse} res
     */
    setup_abort_controller(req, res) {
        res.once('error', err => {
            const sys_err = /** @type {NodeJS.ErrnoException} */ (err);
            dbg.log0('S3 RESPONSE ERROR', {
                request_id: req.request_id,
                code: sys_err.code,
                op: req.op_name,
                bucket: req.params?.bucket,
                duration_ms: req.start_time ? Date.now() - req.start_time : undefined,
            }, err.message);
            this.abort_controller.abort(err);
        });

        req.once('error', err => {
            const sys_err = /** @type {NodeJS.ErrnoException} */ (err);
            dbg.log0('S3 REQUEST ERROR', {
                request_id: req.request_id,
                code: sys_err.code,
                op: req.op_name,
                bucket: req.params?.bucket,
                key: req.params?.key,
                duration_ms: req.start_time ? Date.now() - req.start_time : undefined,
            }, err.message);
            this.abort_controller.abort(err);
        });

        // TODO: aborted event is deprecated; use close and check !req.readableEnded instead
        // https://nodejs.org/api/http.html#event-close
        // req.once('close', () => {
        //     dbg.log0('request aborted1', req.url);

        //     if (req.destroyed) {
        //         dbg.log0('request aborted', req.url);
        //         this.abort_controller.abort(new Error('request aborted ' + req.url));
        //     }
        // });

        req.once('aborted', () => {
            dbg.log0('S3 REQUEST ABORTED', {
                request_id: req.request_id,
                op: req.op_name,
                bucket: req.params?.bucket,
                key: req.params?.key,
                duration_ms: req.start_time ? Date.now() - req.start_time : undefined,
            });
            this.abort_controller.abort(new Error('request aborted ' + req.url));
        });
    }

    throw_if_aborted() {
        if (this.abort_controller.signal.aborted) throw new Error('request aborted signal');
    }

    add_abort_handler(handler) {
        const s = this.abort_controller.signal;
        if (s.aborted) {
            setImmediate(handler);
        } else {
            s.addEventListener('abort', handler, { once: true });
        }
    }

    /**
     * @returns {nb.BucketSpace}
     */
    _get_bucketspace() {
        return this.bucketspace;
    }

    /**
     * @param {string} name
     * @returns {Promise<nb.Namespace>}
     */
    async _get_bucket_namespace(name) {
        const { ns } = await bucket_namespace_cache.get_with_cache({ sdk: this, name });
        return ns;
    }

    async read_bucket_sdk_website_info(name) {
        const { bucket } = await bucket_namespace_cache.get_with_cache({ sdk: this, name });
        return bucket.website;
    }

    async read_bucket_sdk_namespace_info(name) {
        const { bucket } = await bucket_namespace_cache.get_with_cache({ sdk: this, name });
        return bucket.namespace;
    }

    async read_bucket_sdk_config_info(name) {
        const { bucket } = await bucket_namespace_cache.get_with_cache({ sdk: this, name });
        return bucket;
    }

    async read_bucket_sdk_caching_info(name) {
        try {
            const { bucket } = await bucket_namespace_cache.get_with_cache({ sdk: this, name });
            return bucket.namespace ? bucket.namespace.caching : undefined;
        } catch (error) {
            dbg.error('read_bucket_sdk_caching_info error', error);
        }
    }

    async read_bucket_sdk_policy_info(name) {
        const { bucket } = await bucket_namespace_cache.get_with_cache({ sdk: this, name });
        const policy_info = {
            s3_policy: bucket.s3_policy,
            system_owner: bucket.system_owner, // note that bucketspace_fs currently doesn't return system_owner
            bucket_owner: bucket.bucket_owner,
            bucket_owner_id: bucket.bucket_owner_id, // in containerized this is the account id that owns the bucket
            owner_account: bucket.owner_account, // in NC NSFS this is an object of account id and name that owns the bucket
            public_access_block: bucket.public_access_block,
        };
        return policy_info;
    }

    async read_bucket_usage_info(name) {
        const { bucket } = await bucket_namespace_cache.get_with_cache({ sdk: this, name });
        return bucket.bucket_info.data;
    }

    async read_bucket_full_info(name) {
        return bucket_namespace_cache.get_with_cache({ sdk: this, name });
    }

    async read_bucket_sdk_cors_info(name) {
        try {
            const { bucket } = await bucket_namespace_cache.get_with_cache({ sdk: this, name });
            return bucket.cors_configuration_rules;
        } catch (error) {
            if (error.rpc_code === 'NO_SUCH_BUCKET') return undefined;
            throw error;
        }
    }

    async read_bucket_sdk_lifecycle_rules(name) {
        const { bucket } = await bucket_namespace_cache.get_with_cache({ sdk: this, name });
        return bucket?.lifecycle_configuration_rules;
    }

    async load_requesting_account(req) {
        try {
            const token = this.get_auth_token();
            if (this._get_bucketspace().is_nsfs_containerized_user_anonymous(token)) return;
            this.requesting_account = await account_cache.get_with_cache({
                bucketspace: this._get_bucketspace(),
                access_key: token ? token.access_key : anonymous_access_key,
            });
            let distinguished_name;
            if (this.requesting_account?.nsfs_account_config?.distinguished_name) {
                distinguished_name = this.requesting_account.nsfs_account_config.distinguished_name.unwrap();
                const user = await dn_cache.get_with_cache({
                    bucketspace: this._get_bucketspace(),
                    distinguished_name,
                });
                this.requesting_account.nsfs_account_config.uid = user.uid;
                this.requesting_account.nsfs_account_config.gid = user.gid;
            }
            const cfg = this.requesting_account?.nsfs_account_config;
            const enable_dynamic = cfg && config.NSFS_ENABLE_DYNAMIC_SUPPLEMENTAL_GROUPS;
            if (enable_dynamic && !cfg.supplemental_groups) {
                let groups = [];
                try {
                    groups = await supplemental_groups_cache.get_with_cache({
                        uid: this.requesting_account.nsfs_account_config.uid,
                        name: distinguished_name,
                        gid: this.requesting_account.nsfs_account_config.gid
                    });
                } catch (err) {
                    dbg.error('load_requesting_account: supplemental groups lookup failed, proceeding without', err, err.code);
                }
                // Copy instead of mutating: this.requesting_account points at the shared account_cache
                // entry (from get_with_cache above). Mutating it would persist supplemental_groups
                // onto the cache, causing future requests to skip supplemental_groups_cache and
                // serve stale groups until account_cache expires.
                this.requesting_account = {
                    ...this.requesting_account,
                    nsfs_account_config: {
                        ...this.requesting_account.nsfs_account_config,
                        supplemental_groups: groups
                    }
                };
            }
        } catch (error) {
            dbg.error('load_requesting_account error:', error);
            if (error.rpc_code === 'NO_SUCH_ACCOUNT') throw new RpcError('INVALID_ACCESS_KEY_ID', `Account with access_key not found`);
            if (error.rpc_code === 'NO_SUCH_USER') throw new RpcError('UNAUTHORIZED', `Distinguished name associated with access_key not found`);
            throw error;
        }
    }

    /**
     * Load a single IAM role through the endpoint cache (not the public IAM GetRole API).
     *
     * Callers must pass owner_account_id (typically from the role ARN).
     * (AssumeRoleWithWebIdentity) or be the caller rather than the role owner (AssumeRole).
     *
     * @param {string} role_name
     * @param {string} owner_account_id
     * @returns {Promise<object>}
     */
    async get_iam_role_by_name(role_name, owner_account_id) {
        if (!owner_account_id) {
            throw new RpcError('UNAUTHORIZED', 'owner_account_id is required');
        }
        return iam_roles_cache.get_with_cache({
            bucketspace: this._get_bucketspace(),
            role_name,
            owner_account_id: String(owner_account_id),
        });
    }

    async authorize_request_account(req) {
        const bucket = req.params?.bucket;
        const token = this.get_auth_token();
        // If the request is signed (authenticated)
        if (token) {
            signature_utils.authorize_request_account_by_token(token, this.requesting_account);
        }
        // check for a specific bucket
        if (bucket && req.op_name !== 'put_bucket' && req.op_name !== 'post_vector_bucket') {
            // ANONYMOUS: cannot work without bucket.
            // Return if the acount is anonymous
            if (this._get_bucketspace().is_nsfs_non_containerized_user_anonymous(token)) return;
            const ns = await this.read_bucket_sdk_namespace_info(bucket);
            if (!token) {
                // TODO: Anonymous access to namespace buckets not supported for containerized Noobaa
                if (ns) {
                    throw new RpcError('UNAUTHORIZED', `Anonymous access to namespace buckets not supported`);
                } else {
                    // TODO: Handle bucketspace operations / RPC auth (i.e system, account, anonymous) and anonymous access
                    return;
                }
            }
            if (!this.has_non_nsfs_bucket_access(this.requesting_account, ns)) {
                throw new RpcError('UNAUTHORIZED', `No permission to access bucket`);
            }
        }
    }

    is_nsfs_bucket(ns) {
        const fs_root_path = ns?.write_resource?.resource?.fs_root_path;
        return Boolean(fs_root_path || fs_root_path === '');
    }

    // validates requests for non nsfs buckets from accounts which are nsfs_only
    has_non_nsfs_bucket_access(account, ns) {
        dbg.log1('validate_non_nsfs_bucket: ', account, ns?.write_resource?.resource);
        if (!account) return false;
        if (this.is_nsfs_bucket(ns) ||
            !account.nsfs_account_config || !account.nsfs_account_config.nsfs_only) return true;
        // nsfs only = true, allow nsfs buckets only
        return false;
    }

    async _load_bucket_namespace(params) {
        // params.bucket might be added by _validate_bucket_namespace
        const bucket = params.bucket || await this._get_bucketspace().read_bucket_sdk_info({ name: params.name });
        return this._setup_bucket_namespace(bucket);
    }

    async _validate_bucket_namespace(data, params) {
        const time = Date.now();
        // stat check (only in bucketspace FS)
        const bs = this._get_bucketspace();
        const bs_allow_stat_bucket = Boolean(bs.check_same_stat_bucket);
        if (bs_allow_stat_bucket && config.NC_ENABLE_BUCKET_NS_CACHE_STAT_VALIDATION) {
            const same_stat = await bs.check_same_stat_bucket(params.name, data.bucket.stat);
            if (!same_stat) { // config file of bucket was changed
                return false;
            }
        }
        if (time <= data.valid_until) return true;
        const bucket = await this._get_bucketspace().read_bucket_sdk_info({ name: params.name });
        if (_.isEqual(bucket, data.bucket)) {
            // namespace unchanged - extend validity for another period
            data.valid_until = time + config.OBJECT_SDK_BUCKET_CACHE_EXPIRY_MS;
            return true;
        } else {
            // namespace changed - _load_bucket_namespace will be called by the cache
            // hang the new bucket on the cache params to reuse it
            params.bucket = bucket;
            return false;
        }
    }

    /**
     * @returns {{
     *      ns: nb.Namespace;
     *      bucket: object;
     *      valid_until: number;
     * }}
     */
    _setup_bucket_namespace(bucket) {
        const time = Date.now();
        dbg.log1('_load_bucket_namespace', bucket);
        try {
            if (bucket.archive_policy) {
                return {
                    ns: this._setup_multi_storage_class_namespace(bucket),
                    bucket,
                    valid_until: time + config.OBJECT_SDK_BUCKET_CACHE_EXPIRY_MS,
                };
            }

            if (bucket.namespace) {

                if (bucket.namespace.caching) {
                    const namespace_nb = new NamespaceNB();
                    const namespace_hub = this._setup_single_namespace(bucket.namespace.read_resources[0]);
                    const namespace_cache = new NamespaceCache({
                        namespace_hub,
                        namespace_nb,
                        active_triggers: bucket.active_triggers,
                        caching: bucket.namespace.caching,
                        stats: this.stats,
                    });
                    return {
                        ns: namespace_cache,
                        bucket,
                        valid_until: time + config.OBJECT_SDK_BUCKET_CACHE_EXPIRY_MS,
                    };
                }
                if (this._is_single_namespace(bucket.namespace)) {
                    return {
                        ns: this._setup_single_namespace(
                            bucket.namespace.read_resources[0],
                            bucket._id, {
                                versioning: bucket.bucket_info && bucket.bucket_info.versioning,
                                force_md5_etag: bucket.force_md5_etag
                            },
                        ),
                        bucket,
                        valid_until: time + config.OBJECT_SDK_BUCKET_CACHE_EXPIRY_MS,
                    };
                }
                // MERGE NAMESPACE
                return {
                    ns: this._setup_merge_namespace(bucket),
                    bucket,
                    valid_until: time + config.OBJECT_SDK_BUCKET_CACHE_EXPIRY_MS,
                };
            }

        } catch (err) {
            dbg.error('Failed to setup bucket namespace (fallback to no namespace)', err);
        }

        // non-namespace buckets
        const namespace_nb = new NamespaceNB();
        namespace_nb.set_triggers_for_bucket(bucket.name.unwrap(), bucket.active_triggers);
        return {
            ns: namespace_nb,
            bucket,
            valid_until: time + config.OBJECT_SDK_BUCKET_CACHE_EXPIRY_MS,
        };
    }

    /**
     * @returns {nb.Namespace}
     */
    _setup_merge_namespace(bucket) {
        const rr = _.cloneDeep(bucket.namespace.read_resources);

        /** @type {nb.Namespace} */
        let wr = bucket.namespace.write_resource && this._setup_single_namespace(bucket.namespace.write_resource);

        if (MULTIPART_NAMESPACES.includes(bucket.namespace.write_resource?.resource.endpoint_type)) {
            const wr_index = rr.findIndex(r => _.isEqual(r, bucket.namespace.write_resource.resource));
            // @ts-ignore
            wr = new NamespaceMultipart(
                this._setup_single_namespace(bucket.namespace.write_resource),
                new NamespaceNB());
            rr.splice(wr_index, 1, {
                endpoint_type: 'MULTIPART',
                ns: wr
            });
        }

        return new NamespaceMerge({
            namespaces: {
                write_resource: wr,
                read_resources: _.map(rr, it => (
                    it.resource.endpoint_type === 'MULTIPART' ?
                    it.ns :
                    this._setup_single_namespace(it)
                ))
            },
            active_triggers: bucket.active_triggers
        });
    }

    /**
     * Builds a NamespaceMultiStorageClass for buckets with an archive_policy.
     * STANDARD maps to NamespaceNB (metadata + data).
     * DEEP_ARCHIVE / GLACIER map to NamespaceS3 (data only); metadata is owned by NamespaceMultiStorageClass
     * @returns {nb.Namespace}
     */
    _setup_multi_storage_class_namespace(bucket) {
        const namespace_nb = new NamespaceNB();
        namespace_nb.set_triggers_for_bucket(bucket.name.unwrap(), bucket.active_triggers);

        const namespace_by_storage_class = { [s3_utils.STORAGE_CLASS_STANDARD]: namespace_nb };

        if (bucket.archive_policy?.deep_archive_resource) {
            const deep_archive_ns = this._setup_single_namespace(bucket.archive_policy.deep_archive_resource);
            namespace_by_storage_class[s3_utils.STORAGE_CLASS_DEEP_ARCHIVE] = deep_archive_ns;
            namespace_by_storage_class[s3_utils.STORAGE_CLASS_GLACIER] = deep_archive_ns;
        }

        return new NamespaceMultiStorageClass({ namespace_by_storage_class });
    }

    /**
     * @returns {nb.Namespace}
     */
    _setup_single_namespace({ resource: r, path: p }, bucket_id, options) {

        if (r.endpoint_type === 'NOOBAA') {
            if (r.target_bucket) {
                return new NamespaceNB(r.target_bucket);
            } else {
                return new NamespaceNB();
            }
        }
        if (r.endpoint_type === 'AWSSTS' ||
            r.endpoint_type === 'AWS' ||
            r.endpoint_type === 'S3_COMPATIBLE' ||
            r.endpoint_type === 'FLASHBLADE' ||
            r.endpoint_type === 'IBM_COS') {

            return new NamespaceS3({
                namespace_resource_id: r.id,
                s3_params: {
                    endpoint: r.endpoint,
                    aws_sts_arn: r.aws_sts_arn,
                    credentials: {
                        accessKeyId: r.access_key.unwrap(),
                        secretAccessKey: r.secret_key.unwrap(),
                    },
                    region: r.region || config.DEFAULT_REGION, // SDKv3 needs region
                    forcePathStyle: true,
                    requestHandler: noobaa_s3_client.get_requestHandler_with_suitable_agent(r.endpoint),
                    requestChecksumCalculation: 'WHEN_REQUIRED',
                    access_mode: r.access_mode,
                },
                bucket: r.target_bucket,
                stats: this.stats,
            });
        }
        if (r.endpoint_type === 'AZURE' || r.endpoint_type === 'AZURESTS') {
            return new NamespaceBlob({
                namespace_resource_id: r.id,
                container: r.target_bucket,
                connection_string: cloud_utils.get_azure_new_connection_string(r),
                // Azure storage account name is stored as the access key.
                account_name: r.access_key.unwrap(),
                account_key: r.secret_key.unwrap(),
                access_mode: r.access_mode,
                endpoint: r.endpoint,
                endpoint_type: r.endpoint_type,
                azure_client_id: r.azure_sts_credentials?.azure_client_id?.unwrap(),
                azure_tenant_id: r.azure_sts_credentials?.azure_tenant_id?.unwrap(),
                stats: this.stats,
            });
        }
        if (r.endpoint_type === 'GOOGLE' || r.endpoint_type === 'GOOGLE_STS') {
            return new NamespaceGCP({
                namespace_resource_id: r.id,
                target_bucket: r.target_bucket,
                credentials_json: r.secret_key.unwrap(),
                access_mode: r.access_mode,
                stats: this.stats,
            });
        }
        if (r.fs_root_path || r.fs_root_path === '') {
            return new NamespaceFS({
                fs_backend: r.fs_backend,
                bucket_path: path.join(r.fs_root_path, p || ''),
                bucket_id: String(bucket_id),
                namespace_resource_id: r.id,
                access_mode: r.access_mode,
                versioning: options && options.versioning,
                stats: this.stats,
                force_md5_etag: options && options.force_md5_etag,
            });
        }
        // TODO: Should convert to cp_code and target_bucket as folder inside
        // Did not do that yet because we do not understand how deep listing works
        if (r.endpoint_type === 'NET_STORAGE') {
            // @ts-ignore
            return new NamespaceNetStorage({
                // This is the endpoint
                hostname: r.endpoint,
                // This is the access key
                keyName: r.access_key,
                // This is the secret key
                key: r.secret_key,
                // Should be the target bucket regarding the S3 storage
                cpCode: r.target_bucket,
                // Just used that in order to not handle certificate mess
                // TODO: Should I use SSL with HTTPS instead of HTTP?
                ssl: false
            });
        }
        throw new Error('Unrecognized namespace endpoint type ' + r.endpoint_type);
    }

    set_auth_token(auth_token) {
        this.auth_token = auth_token;
        if (this.rpc_client) this.rpc_client.options.auth_token = auth_token;
    }

    get_auth_token() {
        return this.auth_token;
    }

    _check_is_readonly_namespace(ns) {
        if (ns.is_readonly_namespace()) {
            throw new RpcError('UNAUTHORIZED', `Read Only namespace bucket`);
        }
    }

    _is_single_namespace(ns_info) {
        if (!ns_info.write_resource && ns_info.read_resources.length() === 1) {
            return true;
        }
        if (ns_info.write_resource && _.isEqual(ns_info.read_resources, [ns_info.write_resource])) {
            return true;
        }
        return false;
    }


    /////////////////
    // OBJECT LIST //
    /////////////////

    async list_objects(params) {
        const op_func = async () => {
            const ns = await this._get_bucket_namespace(params.bucket);
            return ns.list_objects(params, this);
        };
        if (!this.stats) return op_func();
        return this.stats.call_op_and_update_stats({
            op_name: 'list_objects',
            op_func,
        });
    }

    async list_uploads(params) {
        const ns = await this._get_bucket_namespace(params.bucket);
        return ns.list_uploads(params, this);
    }

    async list_object_versions(params) {
        const ns = await this._get_bucket_namespace(params.bucket);
        return ns.list_object_versions(params, this);
    }

    /////////////////
    // OBJECT READ //
    /////////////////

    async read_object_md(params) {
        const op_func = async () => {
            const ns = await this._get_bucket_namespace(params.bucket);
            return ns.read_object_md(params, this);
        };
        if (!this.stats) return op_func();
        return this.stats.call_op_and_update_stats({
            op_name: 'read_object',
            op_func,
        });
    }

    async read_object_stream(params, res) {
        const op_func = async () => {
            const ns = await this._get_bucket_namespace(params.bucket);
            return ns.read_object_stream(params, this, res);
        };
        if (!this.stats) return op_func();
        return this.stats.call_op_and_update_stats({
            op_name: 'read_object',
            op_func,
            on_success: () => {
                this.stats.update_bucket_read_counters({
                    bucket_name: params.bucket,
                    key: params.key,
                    content_type: params.content_type
                });
            },
        });
    }

    ///////////////////
    // OBJECT UPLOAD //
    ///////////////////


    // if upload is using a copy source fix the params according to source and target real location
    async fix_copy_source_params(params, target_ns) {
        const { bucket, key, version_id, encryption } = params.copy_source;
        const source_params = { bucket, key, version_id, md_conditions: params.source_md_conditions, encryption };

        // get the namespace for source bucket
        const source_ns = await this._get_bucket_namespace(bucket);
        const source_md = await source_ns.read_object_md(source_params, this);
        const ranges = http_utils.normalize_http_ranges(
            params.copy_source.ranges, source_md.size, true);
        // For ranged copy we don't have the specific range hashes
        // For non-ranged copy we can verify the content hash on the target object/multipart
        if (ranges) {
            params.size = undefined;
            params.md5_b64 = undefined;
            params.sha256_b64 = undefined;
            params.checksum_params = undefined;
        } else {
            params.size = source_md.size;
            params.md5_b64 = source_md.md5_b64;
            params.sha256_b64 = source_md.sha256_b64;
            // Replace any client checksum. A full copy keeps the source object's stored digest.
            params.checksum_params = source_md.checksum_algorithm && source_md.checksum_value ? {
                checksum_algorithm: source_md.checksum_algorithm,
                checksum_value: source_md.checksum_value,
                checksum_type: source_md.checksum_type,
            } : undefined;
        }
        if (!params.content_type && source_md.content_type) params.content_type = source_md.content_type;
        if (params.xattr_copy) {
            params.xattr = source_md.xattr;
            params.content_type = source_md.content_type;
            params.content_encoding = source_md.content_encoding;
        }
        try {
            //omitBy iterates all xattr calling startsWith on them. this can include symbols such as XATTR_SORT_SYMBOL.
            //in that case startsWith will not apply
            if (params.xattr) params.xattr = _.omitBy(params.xattr, (val, name) => name.startsWith?.('noobaa-namespace'));
        } catch (e) {
            dbg.log3("Got an error while trying to omitBy param.xattr:", params.xattr, "error:", e);
        }
        if (params.tagging_copy) params.tagging = source_md.tagging;

        // check if source and target are the same and can handle server side copy
        // take the actual namespace of the bucket either from md (in case of S3\Blob) or source_ns itself
        const actual_source_ns = source_md.ns || source_ns;
        const actual_target_ns = target_ns.get_write_resource();

        if (actual_target_ns.is_server_side_copy(actual_source_ns, source_md, params)) {
            // fix copy_source in params to point to the correct cloud bucket
            params.copy_source.bucket = actual_source_ns.get_bucket(bucket);
            params.copy_source.obj_id = source_md.obj_id;
            params.copy_source.version_id = source_md.version_id;
        } else {
            // source cannot be copied directly (different plaforms, accounts, etc.)
            // set the source_stream to read from the copy source
            // Source params need these for read operations
            source_params.object_md = source_md;
            source_params.obj_id = source_md.obj_id;
            if (!(actual_source_ns instanceof NamespaceS3 || actual_source_ns instanceof NamespaceCache)) {
                source_params.version_id = source_md.version_id;
            }
            source_params.bucket = actual_source_ns.get_bucket(bucket);
            // param size is needed when doing an upload. Can be overrided during ranged writes
            params.size = source_md.size;

            if (ranges) {
                if (ranges.length !== 1) throw new Error('fix_copy_source_params: multiple ranges not supported');
                source_params.start = ranges[0].start;
                source_params.end = ranges[0].end;
                // Update the param size with the ranges to be written
                params.size = source_params.end - source_params.start;
            }

            // if the source namespace is NSFS then we need to pass the read_object_stream the read_stream
            if (source_ns instanceof NamespaceFS) {
                if (target_ns instanceof NamespaceFS) {
                    params.source_ns = actual_source_ns;
                    params.source_params = source_params;
                } else {
                    //this._populate_nsfs_copy_fallback({ source_params, source_ns, params });
                    throw new Error('TODO fix _populate_nsfs_copy_fallback');
                }
            } else {
                params.source_stream = await source_ns.read_object_stream(source_params, this);
            }
            if (params.size > (100 * size_utils.MEGABYTE)) {
                dbg.warn(`upload_object with copy_sources - copying by reading source first (not server side)
                so it can take some time and cause client timeouts`);
            }
            if (params.tagging_copy) {
                // read the tags from the same namespace as the data
                await this._populate_source_object_tagging({ source_params, source_ns: actual_source_ns, source_md });
                params.tagging = source_md.tagging;
            }
            // reset the copy_source param
            params.copy_source = null;
        }
    }

    // nsfs copy_object & server side copy consisted of link and a fallback to
    // read stream and then upload stream
    // nsfs copy object when can't server side copy - fallback directly
    _populate_nsfs_copy_fallback({ source_ns, params, source_params }) {
        const read_stream = new stream.PassThrough();
        source_ns.read_object_stream(source_params, this, read_stream)
            .catch(err => read_stream.emit('error', err));
        params.source_stream = read_stream;
    }

    async _populate_source_object_tagging({ source_ns, source_md, source_params }) {
        // This is a quick way of knowing if we should load any tags
        if (!source_md.tag_count && !source_params.tag_count) return;
        // In NooBaa namespace we already populate the tags
        if (source_md.tagging) return;
        // In case of other namespace we need to read the tags
        const object_tagging = await source_ns.get_object_tagging(source_params, this);
        source_md.tagging = object_tagging.tagging;
    }

    async upload_object(params) {
        const op_func = async () => {
            const ns = await this._get_bucket_namespace(params.bucket);
            this._check_is_readonly_namespace(ns);
            if (params.copy_source) await this.fix_copy_source_params(params, ns);
            return ns.upload_object(params, this);
        };
        if (!this.stats) return op_func();
        return this.stats.call_op_and_update_stats({
            op_name: 'upload_object',
            op_func,
            on_success: () => {
                this.stats?.update_bucket_write_counters({
                    bucket_name: params.bucket,
                    key: params.key,
                    content_type: params.content_type
                });
            },
        });
    }

    /////////////////////////////
    // OBJECT MULTIPART UPLOAD //
    /////////////////////////////

    async create_object_upload(params) {
        const op_func = async () => {
            const ns = await this._get_bucket_namespace(params.bucket);
            return ns.create_object_upload(params, this);
        };
        if (!this.stats) return op_func();
        return this.stats.call_op_and_update_stats({
            op_name: 'initiate_multipart',
            op_func,
            on_success: () => {
                this.stats?.update_bucket_write_counters({
                    bucket_name: params.bucket,
                    key: params.key,
                    content_type: params.content_type
                });
            },
        });
    }

    async upload_multipart(params) {
        const op_func = async () => {
            const ns = await this._get_bucket_namespace(params.bucket);
            this._check_is_readonly_namespace(ns);
            if (params.copy_source) await this.fix_copy_source_params(params, ns);
            return ns.upload_multipart(params, this);
        };
        if (!this.stats) return op_func();
        return this.stats.call_op_and_update_stats({
            op_name: 'upload_part',
            op_func,
        });
    }

    async list_multiparts(params) {
        const ns = await this._get_bucket_namespace(params.bucket);
        return ns.list_multiparts(params, this);
    }

    async complete_object_upload(params) {
        const op_func = async () => {
            const ns = await this._get_bucket_namespace(params.bucket);
            this._check_is_readonly_namespace(ns);
            return ns.complete_object_upload(params, this);
        };
        if (!this.stats) return op_func();
        return this.stats.call_op_and_update_stats({
            op_name: 'complete_object_upload',
            op_func,
        });
    }

    async abort_object_upload(params) {
        const ns = await this._get_bucket_namespace(params.bucket);
        this._check_is_readonly_namespace(ns);
        return ns.abort_object_upload(params, this);
    }


    ////////////////////////
    // BLOCK BLOB UPLOADS //
    ////////////////////////

    async upload_blob_block(params) {
        const ns = await this._get_bucket_namespace(params.bucket);
        this._check_is_readonly_namespace(ns);
        return ns.upload_blob_block(params, this);
    }

    async commit_blob_block_list(params) {
        const ns = await this._get_bucket_namespace(params.bucket);
        this._check_is_readonly_namespace(ns);
        return ns.commit_blob_block_list(params, this);
    }

    async get_blob_block_lists(params) {
        const ns = await this._get_bucket_namespace(params.bucket);
        this._check_is_readonly_namespace(ns);
        return ns.get_blob_block_lists(params, this);
    }

    ///////////////////
    // OBJECT DELETE //
    ///////////////////

    async delete_object(params) {
        const op_func = async () => {
            const ns = await this._get_bucket_namespace(params.bucket);
            this._check_is_readonly_namespace(ns);
            return ns.delete_object(params, this);
        };
        if (!this.stats) return op_func();
        return this.stats.call_op_and_update_stats({
            op_name: 'delete_object',
            op_func,
        });
    }

    async delete_multiple_objects(params) {
        const ns = await this._get_bucket_namespace(params.bucket);
        this._check_is_readonly_namespace(ns);
        return ns.delete_multiple_objects(params, this);
    }

    ////////////////////
    // OBJECT TAGGING //
    ////////////////////

    async put_object_tagging(params) {
        const ns = await this._get_bucket_namespace(params.bucket);
        this._check_is_readonly_namespace(ns);
        return ns.put_object_tagging(params, this);
    }

    async delete_object_tagging(params) {
        const ns = await this._get_bucket_namespace(params.bucket);
        this._check_is_readonly_namespace(ns);
        return ns.delete_object_tagging(params, this);
    }

    async get_object_tagging(params) {
        const ns = await this._get_bucket_namespace(params.bucket);
        return ns.get_object_tagging(params, this);
    }

    ////////////////////
    // OBJECT RESTORE //
    ////////////////////

    async restore_object(params) {
        const ns = await this._get_bucket_namespace(params.bucket);
        return ns.restore_object(params, this);
    }

    ////////////
    // BUCKET //
    ////////////

    async list_buckets(params = {}) {
        const op_func = async () => {
            const bs = this._get_bucketspace();
            return bs.list_buckets(params, this);
        };
        if (!this.stats) return op_func();
        return this.stats.call_op_and_update_stats({
            op_name: 'list_buckets',
            op_func,
        });
    }

    async read_bucket(params) {
        const bs = this._get_bucketspace();
        return bs.read_bucket(params);
    }

    async create_bucket(params) {
        const op_func = async () => {
            const bs = this._get_bucketspace();
            return bs.create_bucket(params, this);
        };
        if (!this.stats) return op_func();
        return this.stats.call_op_and_update_stats({
            op_name: 'create_bucket',
            op_func,
        });
    }

    async delete_bucket(params) {
        const op_func = async () => {
            const bs = this._get_bucketspace();
            return bs.delete_bucket(params, this);
        };
        if (!this.stats) return op_func();
        return this.stats.call_op_and_update_stats({
            op_name: 'delete_bucket',
            op_func,
        });
    }

    //////////////////////
    // BUCKET LIFECYCLE //
    //////////////////////

    get_bucket_lifecycle_configuration_rules(params) {
        const bs = this._get_bucketspace();
        return bs.get_bucket_lifecycle_configuration_rules(params);
    }

    set_bucket_lifecycle_configuration_rules(params) {
        const bs = this._get_bucketspace();
        return bs.set_bucket_lifecycle_configuration_rules(params);
    }

    delete_bucket_lifecycle(params) {
        const bs = this._get_bucketspace();
        return bs.delete_bucket_lifecycle(params);
    }

    ///////////////////////
    // BUCKET VERSIONING //
    ///////////////////////

    async set_bucket_versioning(params) {
        const bs = this._get_bucketspace();
        return bs.set_bucket_versioning(params, this);
    }

    ////////////////////
    // BUCKET TAGGING //
    ////////////////////

    async put_bucket_tagging(params) {
        const bs = this._get_bucketspace();
        return bs.put_bucket_tagging(params, this);
    }

    async delete_bucket_tagging(params) {
        const bs = this._get_bucketspace();
        return bs.delete_bucket_tagging(params);
    }

    async get_bucket_tagging(params) {
        const bs = this._get_bucketspace();
        return bs.get_bucket_tagging(params);
    }

    ////////////////////
    // BUCKET LOGGING //
    ////////////////////

    async put_bucket_logging(params) {
        const bs = this._get_bucketspace();
        return bs.put_bucket_logging(params);
    }

    async delete_bucket_logging(params) {
        const bs = this._get_bucketspace();
        return bs.delete_bucket_logging(params);
    }

    async get_bucket_logging(params) {
        const bs = this._get_bucketspace();
        return bs.get_bucket_logging(params);
    }

    ///////////////////////
    // BUCKET ENCRYPTION //
    ///////////////////////

    async put_bucket_encryption(params) {
        const bs = this._get_bucketspace();
        return bs.put_bucket_encryption(params);
    }

    async delete_bucket_encryption(params) {
        const bs = this._get_bucketspace();
        return bs.delete_bucket_encryption(params);
    }

    async get_bucket_encryption(params) {
        const bs = this._get_bucketspace();
        return bs.get_bucket_encryption(params);
    }

    ////////////////////
    // BUCKET WEBSITE //
    ////////////////////

    async put_bucket_website(params) {
        const bs = this._get_bucketspace();
        return bs.put_bucket_website(params);
    }

    async delete_bucket_website(params) {
        const bs = this._get_bucketspace();
        return bs.delete_bucket_website(params);
    }

    async get_bucket_website(params) {
        const bs = this._get_bucketspace();
        return bs.get_bucket_website(params);
    }

    ////////////////////
    // BUCKET POLICY  //
    ////////////////////

    async put_bucket_policy(params) {
        const bs = this._get_bucketspace();
        const result = await bs.put_bucket_policy(params);
        bucket_namespace_cache.invalidate_key(params.name);
        return result;
    }

    async delete_bucket_policy(params) {
        const bs = this._get_bucketspace();
        bucket_namespace_cache.invalidate_key(params.name);
        return bs.delete_bucket_policy(params);
    }

    async get_bucket_policy(params) {
        const bs = this._get_bucketspace();
        bucket_namespace_cache.invalidate_key(params.name);
        return bs.get_bucket_policy(params, this);
    }

    should_run_triggers({ active_triggers, operation, obj }) {
        return _.some(active_triggers, trigger => {
            const { event_name, object_suffix, object_prefix } = trigger;
            if (event_name !== operation) return false;
            // When we do not provide the object we just check if we shall load the objects
            // This is a case in order to avoid read_object_mds flow to happen always
            if (obj && object_prefix && !obj.key.startsWith(object_prefix)) return false;
            if (obj && object_suffix && !obj.key.endsWith(object_suffix)) return false;
            return true;
        });
    }

    /////////////////////////
    // BUCKET NOTIFICATION //
    /////////////////////////

    async put_bucket_notification(params) {
        const bs = this._get_bucketspace();
        const res = bs.put_bucket_notification(params);
        bucket_namespace_cache.invalidate_key(params.bucket_name);
        return res;
    }

    async get_bucket_notification(params) {
        const { bucket } = await bucket_namespace_cache.get_with_cache({ sdk: this, name: params.bucket_name });
        return bucket.notifications;
    }

    ////////////////////
    // BUCKET CORS //
    ////////////////////

    async put_bucket_cors(params) {
        const bs = this._get_bucketspace();
        return bs.put_bucket_cors(params);
    }

    async delete_bucket_cors(params) {
        const bs = this._get_bucketspace();
        return bs.delete_bucket_cors(params);
    }

    async get_bucket_cors(params) {
        const bs = this._get_bucketspace();
        return bs.get_bucket_cors(params);
    }

    ////////////////////
    //  OBJECT LOCK   //
    ////////////////////

    async get_object_lock_configuration(params) {
        const bs = this._get_bucketspace();
        return bs.get_object_lock_configuration(params, this);
    }

    async put_object_lock_configuration(params) {
        const bs = this._get_bucketspace();
        return bs.put_object_lock_configuration(params, this);
    }
    async get_object_legal_hold(params) {
        const ns = await this._get_bucket_namespace(params.bucket);
        return ns.get_object_legal_hold(params, this);
    }

    async put_object_legal_hold(params) {
        const ns = await this._get_bucket_namespace(params.bucket);
        return ns.put_object_legal_hold(params, this);
    }
    async get_object_retention(params) {
        const ns = await this._get_bucket_namespace(params.bucket);
        return ns.get_object_retention(params, this);
    }

    async put_object_retention(params) {
        const ns = await this._get_bucket_namespace(params.bucket);
        return ns.put_object_retention(params, this);
    }

    ////////////////////
    //  OBJECT ACLS   //
    ////////////////////

    async get_object_acl(params) {
        const ns = await this._get_bucket_namespace(params.bucket);
        return ns.get_object_acl(params, this);
    }

    async put_object_acl(params) {
        const ns = await this._get_bucket_namespace(params.bucket);
        this._check_is_readonly_namespace(ns);
        return ns.put_object_acl(params, this);
    }

    //////////////////////////
    //  OBJECT ATTRIBUTES   //
    //////////////////////////

    async get_object_attributes(params) {
        const ns = await this._get_bucket_namespace(params.bucket);
        if (ns.get_object_attributes) {
            return ns.get_object_attributes(params, this);
        } else {
            // fallback to calling get_object_md without attributes params
            dbg.warn('namespace does not implement get_object_attributes action, fallback to read_object_md');
            const md_params = { ...params };
            delete md_params.attributes; // not part of the schema of read_object_md
            return ns.read_object_md(md_params, this);
        }
    }

    //////////////////////////
    // PUBLIC ACCESS BLOCK  //
    //////////////////////////

    async get_public_access_block(params) {
        const bs = this._get_bucketspace();
        return bs.get_public_access_block?.({ bucket_name: params.name });
    }

    async put_public_access_block(params) {
        const bs = this._get_bucketspace();
        return bs.put_public_access_block?.({ bucket_name: params.name, public_access_block: params.public_access_block });
    }

    async delete_public_access_block(params) {
        const bs = this._get_bucketspace();
        return bs.delete_public_access_block?.({ bucket_name: params.name });
    }
}

// EXPORT
module.exports = {
    ObjectSDK,
    anonymous_access_key: anonymous_access_key,
    account_cache: account_cache,
    iam_roles_cache: iam_roles_cache,
    dn_cache: dn_cache,
};

module.exports = ObjectSDK;
module.exports.anonymous_access_key = anonymous_access_key;
module.exports.account_cache = account_cache;
module.exports.iam_roles_cache = iam_roles_cache;
module.exports.dn_cache = dn_cache;
module.exports.supplemental_groups_cache = supplemental_groups_cache;
