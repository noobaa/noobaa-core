/* Copyright (C) 2016 NooBaa */
'use strict';

/** @typedef {typeof import('../../sdk/nb')} nb */

const _ = require('lodash');
const util = require('util');
const EventEmitter = require('events').EventEmitter;
const system_schema = require('./schemas/system_schema');
const cluster_schema = require('./schemas/cluster_schema');
const namespace_resource_schema = require('./schemas/namespace_resource_schema');
const role_schema = require('./schemas/role_schema');
const account_schema = require('./schemas/account_schema');
const bucket_schema = require('./schemas/bucket_schema');
const tiering_policy_schema = require('./schemas/tiering_policy_schema');
const tier_schema = require('./schemas/tier_schema');
const pool_schema = require('./schemas/pool_schema');
const agent_config_schema = require('./schemas/agent_config_schema');
const chunk_config_schema = require('./schemas/chunk_config_schema');
const master_key_schema = require('./schemas/master_key_schema');
const system_indexes = require('./schemas/system_indexes');
const cluster_indexes = require('./schemas/cluster_indexes');
const namespace_resource_indexes = require('./schemas/namespace_resource_indexes');
const account_indexes = require('./schemas/account_indexes');
const bucket_indexes = require('./schemas/bucket_indexes');
const tiering_policy_indexes = require('./schemas/tiering_policy_indexes');
const tier_indexes = require('./schemas/tier_indexes');
const pool_indexes = require('./schemas/pool_indexes');
const agent_config_indexes = require('./schemas/agent_config_indexes');
const vector_bucket_schema = require('./schemas/vector_bucket_schema');
const vector_index_schema = require('./schemas/vector_index_schema');
const vector_index_indexes = require('./schemas/vector_index_indexes');

const P = require('../../util/promise');
const dbg = require('../../util/debug_module')(__filename);
const js_utils = require('../../util/js_utils');
const semaphore = require('../../util/semaphore');
const server_rpc = require('../server_rpc');
const time_utils = require('../../util/time_utils');
const size_utils = require('../../util/size_utils');
const os_utils = require('../../util/os_utils');
const config = require('../../../config');
const db_client = require('../../util/db_client');
const { decode_json } = require('../../util/postgres_client');

const { RpcError, RPC_BUFFERS } = require('../../rpc');
const master_key_manager = require('./master_key_manager');

const COLLECTIONS = [{
    name: 'clusters',
    schema: cluster_schema,
    mem_indexes: [{
        name: 'cluster_by_server',
        key: 'owner_secret'
    }],
    db_indexes: cluster_indexes,
}, {
    name: 'namespace_resources',
    schema: namespace_resource_schema,
    mem_indexes: [{
        name: 'namespace_resources_by_name',
        context: 'system',
        key: 'name'
    }],
    db_indexes: namespace_resource_indexes,
}, {
    name: 'systems',
    schema: system_schema,
    mem_indexes: [{
        name: 'systems_by_name',
        key: 'name'
    }],
    db_indexes: system_indexes,
}, {
    name: 'roles',
    schema: role_schema,
    mem_indexes: [{
        name: 'roles_by_account',
        context: 'system',
        key: 'account._id',
        val: 'role',
        val_array: true,
    }, {
        name: 'roles_by_system',
        context: 'account',
        key: 'system._id',
        val: 'role',
        val_array: true,
    }],
}, {
    name: 'accounts',
    schema: account_schema,
    mem_indexes: [{
        name: 'accounts_by_email',
        key: 'email'
    }],
    db_indexes: account_indexes,
}, {
    name: 'buckets',
    schema: bucket_schema,
    mem_indexes: [{
        name: 'buckets_by_name',
        context: 'system',
        key: 'name'
    }],
    db_indexes: bucket_indexes,
}, {
    name: 'tieringpolicies',
    schema: tiering_policy_schema,
    mem_indexes: [{
        name: 'tiering_policies_by_name',
        context: 'system',
        key: 'name'
    }],
    db_indexes: tiering_policy_indexes,
}, {
    name: 'tiers',
    schema: tier_schema,
    mem_indexes: [{
        name: 'tiers_by_name',
        context: 'system',
        key: 'name'
    }],
    db_indexes: tier_indexes,
}, {
    name: 'pools',
    schema: pool_schema,
    mem_indexes: [{
        name: 'pools_by_name',
        context: 'system',
        key: 'name'
    }],
    db_indexes: pool_indexes,
}, {
    name: 'agent_configs',
    schema: agent_config_schema,
    db_indexes: agent_config_indexes,
}, {
    name: 'chunk_configs',
    schema: chunk_config_schema,
    mem_indexes: [{
        name: 'chunk_configs_by_id',
        context: 'system',
        key: '_id'
    }],
}, {
    name: 'master_keys',
    schema: master_key_schema,
    mem_indexes: [{
        name: 'master_keys_by_id',
        key: '_id'
    }],
}, {
    name: 'vector_buckets',
    schema: vector_bucket_schema,
    mem_indexes: [{
        name: 'vector_buckets_by_name',
        context: 'system',
        key: 'name'
    }],
    db_indexes: bucket_indexes,
}, {
    name: 'vector_indices',
    schema: vector_index_schema,
    mem_indexes: [{
        name: 'vector_indices_by_name',
        context: 'vector_bucket',
        key: 'name'
    }],
    db_indexes: vector_index_indexes,
}];

const COLLECTIONS_BY_NAME = _.keyBy(COLLECTIONS, 'name');

const accounts_by_email_lowercase = [];

const SOURCE = Object.freeze({
    DB: 'DB',
    CORE: 'CORE',
});

/**
 *
 * SystemStoreData
 *
 */
class SystemStoreData {

    constructor(data) {
        this.time = Date.now();

        // define the properties of collections and mem_indexes for type checks
        this.clusters = undefined;
        this.cluster_by_server = undefined;
        this.namespace_resources = undefined;
        /** @type {nb.System[]} */
        this.systems = undefined;
        /** @type {{ [name: string]: nb.System }} */
        this.systems_by_name = undefined;
        this.roles = undefined;
        /** @type {nb.Account[]} */
        this.accounts = undefined;
        /** @type {{ [email: string]: nb.Account }} */
        this.accounts_by_email = undefined;
        /** @type {nb.Bucket[]} */
        this.buckets = undefined;
        /** @type {nb.Tiering[]} */
        this.tieringpolicies = undefined;
        /** @type {nb.Tier[]} */
        this.tiers = undefined;
        /** @type {nb.Pool[]} */
        this.pools = undefined;
        /** @type {nb.ChunkConfig[]} */
        this.chunk_configs = undefined;
        this.agent_configs = undefined;
        this.master_keys_by_id = undefined;
    }

    /**
     * If id is falsy return undefined, because it should mean there is no entity to resolve.
     * Otherwise lookup the id in the map, and if not found return null to indicate the id is not found.
     * @param {string|nb.ID} id
     */
    get_by_id(id) {
        if (!id) return undefined;
        return this.idmap[String(id)] || null;
    }

    //Return the mongo record (if found) and an indication if the
    //object is linkable (not deleted) -> used in the activity log to link the
    //various entities
    async get_by_id_include_deleted(id, name) {
        const res = this.get_by_id(id);
        if (res) {
            return {
                record: res,
                linkable: true
            };
        }
        //Query deleted !== null
        const collection = db_client.instance().collection(name);
        const find_res = await collection.findOne({
            _id: id,
            deleted: {
                $ne: null
            }
        });
        if (find_res) {
            return {
                record: find_res,
                linkable: false
            };
        }
    }

    resolve_object_ids_paths(item, paths, allow_missing) {
        return db_client.instance().resolve_object_ids_paths(this.idmap, item, paths, allow_missing);
    }

    resolve_object_ids_recursive(item) {
        return db_client.instance().resolve_object_ids_recursive(this.idmap, item);
    }

    rebuild() {
        this.rebuild_idmap();
        this.rebuild_object_links();
        this.rebuild_indexes();
        this.rebuild_accounts_by_email_lowercase();

        // TODO: deep freeze the data once tested enough
        // js_utils.deep_freeze(this);
    }

    rebuild_idmap() {
        this.idmap = {};
        _.each(COLLECTIONS, col => {
            const items = this[col.name];
            _.each(items, item => {
                const idstr = String(item._id);
                const existing = this.idmap[idstr];
                if (existing) {
                    dbg.error('SystemStoreData: id collision', item, existing);
                } else {
                    this.idmap[idstr] = item;
                }
            });
        });
    }

    rebuild_object_links() {
        _.each(COLLECTIONS, col => {
            const items = this[col.name];
            _.each(items, item => this.resolve_object_ids_recursive(item));
        });
    }

    rebuild_indexes() {
        _.each(COLLECTIONS, col => {
            _.each(col.mem_indexes, index => {
                _.each(this[col.name], item => {
                    const field = _.get(item, index.key || '_id');
                    if (!field) {
                        dbg.error(`SystemStoreData: Item ${col.name}[${item._id}] could not be indexed for ${index.name}
                            (Index field ${index.key} not found on item), skipping`);
                        return;
                    }
                    const key = field.valueOf();
                    const val = index.val ? _.get(item, index.val) : item;
                    const context = index.context ? _.get(item, index.context) : this;
                    const map = context[index.name] || {};
                    context[index.name] = map;
                    if (index.val_array) {
                        map[key] = map[key] || [];
                        map[key].push(val);
                    } else if (key in map) {
                        dbg.error('SystemStoreData:', index.name,
                            'collision on key', key, val._id, map[key]._id);
                    } else {
                        map[key] = val;
                    }
                });
            });
        });
    }

    rebuild_accounts_by_email_lowercase() {
        _.each(this.accounts, account => {
            accounts_by_email_lowercase[account.email.unwrap().toLowerCase()] = account.email.unwrap();
        });
    }


    check_indexes(col, item) {
        _.each(col.mem_indexes, index => {
            const key = _.get(item, index.key || '_id');
            const context = index.context ? _.get(item, index.context) : this;
            if (!context) return;
            const map = context[index.name];
            if (!index.val_array) {
                const existing = map && map[key];
                if (existing && String(existing._id) !== String(item._id)) {
                    throw new RpcError('CONFLICT', index.name + ' collision on key ' + key);
                }
            }
        });
    }

}


/**
 *
 * SystemStore
 *
 * loads data from the database and keeps in memory optimized way.
 *
 */
class SystemStore extends EventEmitter {

    /**
     * @returns {SystemStore}
     */
    static get_instance(options = {}) {
        const { standalone } = options;
        SystemStore._instance = SystemStore._instance || new SystemStore({ standalone });
        return SystemStore._instance;
    }

    constructor(options) {
        super();
        // // TODO: This is currently used as a cache, maybe will be moved in the future
        // this.valid_for_alloc_by_tier = {};
        this.master_key_manager = master_key_manager.get_instance();
        this.last_update_time = config.NOOBAA_EPOCH;
        this.is_standalone = options.standalone;
        this.is_finished_initial_load = false;
        this.START_REFRESH_THRESHOLD = 10 * 60 * 1000;
        this.FORCE_REFRESH_THRESHOLD = 60 * 60 * 1000;
        this.source = options.source || config.SYSTEM_STORE_SOURCE;
        this.source = this.source.toUpperCase();
        dbg.log0("system store source is", this.source);
        this._load_serial = new semaphore.Semaphore(1, { warning_timeout: this.START_REFRESH_THRESHOLD });
        // the single in-flight background load started by refresh(), see _start_background_load()
        this._background_load = undefined;
        if (options.skip_define_for_tests !== true) {
            for (const col of COLLECTIONS) {
                db_client.instance().define_collection(col);
            }
        }
        js_utils.deep_freeze(COLLECTIONS);
        js_utils.deep_freeze(COLLECTIONS_BY_NAME);
        this.refresh_middleware = () => this.refresh();
        this.initial_load();
    }

    [util.inspect.custom]() { return 'SystemStore'; }

    async initial_load_from_mount() {
        if (!process.env.NOOBAA_ROOT_SECRET) {
            await P.retry({
                attempts: 3,
                delay_ms: 1000,
                func: () => this.master_key_manager.load_root_keys_from_mount()
            });
        }
        if (db_client.instance().is_connected()) {
            return this.load();
        }
    }

    initial_load() {
        db_client.instance().on('reconnect', () => this.initial_load_from_mount());
        P.delay(100)
            .then(() => this.initial_load_from_mount())
            .catch(_.noop);
    }

    /**
     * Returns a promise that resolves when the initial SystemStore load completes.
     * Safe to call before or after load has already fired.
     */
    wait_for_load() {
        if (this.is_finished_initial_load) return Promise.resolve();
        return new Promise(resolve => this.once('load', resolve));
    }

    clean_system_store() {
        this.old_db_data = undefined;
        this.last_update_time = config.NOOBAA_EPOCH;
    }

    async refresh() {
        let load_time = 0;
        if (this.data) {
            load_time = this.data.time;
        }
        const since_load = Date.now() - load_time;
        if (since_load < this.START_REFRESH_THRESHOLD) {
            return this.data;
        } else if (since_load < this.FORCE_REFRESH_THRESHOLD) {
            dbg.warn(`system_store.refresh: system_store.data.time > START_REFRESH_THRESHOLD, since_load = ${since_load}, START_REFRESH_THRESHOLD = ${this.START_REFRESH_THRESHOLD}`);
            this._start_background_load();
            return this.data;
        } else {
            dbg.warn(`system_store.refresh: system_store.data.time > FORCE_REFRESH_THRESHOLD, since_load = ${since_load}, FORCE_REFRESH_THRESHOLD = ${this.FORCE_REFRESH_THRESHOLD}`);
            return this.load();
        }
    }

    /**
     * Start a background load, reusing the one already in flight if there is one.
     *
     * refresh() runs as RPC middleware on every request, so without this guard the
     * START_REFRESH_THRESHOLD tier starts a brand new load on every request and each one queues on
     * _load_serial behind the first - 1,391 of them in a single incident before the data aged past
     * FORCE_REFRESH_THRESHOLD.
     *
     * NOTE this bounds the START_REFRESH_THRESHOLD tier only. Past FORCE_REFRESH_THRESHOLD
     * refresh() calls load() directly, because it must block on a real load rather than serve
     * stale data, and those calls still queue on _load_serial.
     *
     * The latch is cleared in finally and not then, so that a load which rejects still allows the
     * next attempt to start.
     * @returns {Promise<void>}
     */
    _start_background_load() {
        if (!this._background_load) {
            // call load() synchronously, as the previous `this.load().catch(_.noop)` did - deferring
            // it would let several refresh() calls slip past the latch before the first one is set
            this._background_load = this.load()
                .catch(err => {
                    dbg.warn('system_store._start_background_load: background load failed', err);
                })
                .finally(() => {
                    this._background_load = undefined;
                });
        }
        return this._background_load;
    }

    async load(since, load_source) {
        //if endpoints load from core, and this load is for core
        //(ie, the first load_system_store() out of two with load_source === 'CORE'),
        //then endpoints skip it.
        //endpoints will be updated in the next load_system_store()
        //once core's in memory system store is updated.
        if (load_source && (this.source !== load_source)) {
            return;
        }

        // serializing load requests since we have to run a fresh load after the previous one will finish
        // because it might not see the latest changes if we don't reload right after make_changes.
        return this._load_serial.surround(async () => {
            try {
                dbg.log3('SystemStore: loading ... this.last_update_time  =', this.last_update_time, ", since =", since, "load_source =", load_source);

                // If we get a load request with an timestamp older then our last update time
                // we ensure we load everyting from that timestamp by updating our last_update_time.
                if (!_.isUndefined(since) && since < this.last_update_time) {
                    dbg.log0('SystemStore.load: Got load request with a timestamp', since, 'older than my last update time', this.last_update_time);
                    this.last_update_time = since;
                }
                this.master_key_manager.load_root_key();
                const new_data = new SystemStoreData();
                let millistamp = time_utils.millistamp();
                await this._register_for_changes();
                let from_core_failure = false;

                if (this.source === SOURCE.CORE) {
                    try {
                        await this._read_new_data_from_core(new_data);
                    } catch (e) {
                        dbg.error("Failed to load system store from core. Will load from db.", e);
                        from_core_failure = true;
                    }
                }

                // _read_new_data_from_db overwrites all collections, so partial CORE data is safe
                if (this.source === SOURCE.DB || from_core_failure) {
                    await this._read_new_data_from_db(new_data);
                }

                const secret = await os_utils.read_server_secret();
                this._server_secret = secret;
                if (dbg.should_log(1)) { //param should match below logs' level
                    dbg.log1('SystemStore: fetch took', time_utils.millitook(millistamp));
                    dbg.log1('SystemStore: fetch size', size_utils.human_size(JSON.stringify(new_data).length));
                    dbg.log1('SystemStore: fetch data', util.inspect(new_data, {
                        depth: 4
                    }));
                }
                if (this.source === SOURCE.DB || from_core_failure) {
                    this.old_db_data = this._update_data_from_new(this.old_db_data || {}, new_data);
                    this.data = _.cloneDeep(this.old_db_data);
                } else {
                    // keep old_db_data current so DB fallback has a valid base for incremental merge
                    this.old_db_data = new_data;
                    this.data = _.cloneDeep(new_data);
                }
                millistamp = time_utils.millistamp();
                this.data.rebuild();
                dbg.log1('SystemStore: rebuild took', time_utils.millitook(millistamp));
                if (this.data.master_keys_by_id) {
                    this.master_key_manager.update_master_keys(this.data.master_keys_by_id);
                    await this.master_key_manager.decrypt_all_accounts_secret_keys({
                        accounts: this.data.accounts,
                        pools: this.data.pools,
                        namespace_resources: this.data.namespace_resources
                    });
                }
                this.is_finished_initial_load = true;
                this.emit('load');
                return this.data;
            } catch (err) {
                dbg.error('SystemStore: load failed', err.stack || err);
                throw err;
            }
        });
    }

    //return the latest copy of in-memory data
    async recent_db_data() {
        if (this.source === SOURCE.CORE) {
            throw new RpcError('BAD_REQUEST', 'recent_db_data is not available for CORE source');
        }
        return this._load_serial.surround(async () => this.old_db_data);
    }

    _update_data_from_new(data, new_data) {
        COLLECTIONS.forEach(col => {
            const old_items = data[col.name];
            const new_items = new_data[col.name];
            const u = _.unionBy(new_items, old_items, doc => doc._id.toString());
            new_data[col.name] = u.filter(doc => !doc.deleted);
        });
        return new_data;
    }


    async _register_for_changes() {
        if (this.is_standalone) {
            dbg.log0('system_store is running in standalone mode. skip _register_for_changes');
            return;
        }
        if (!this._registered_for_reconnect) {
            server_rpc.rpc.on('reconnect', conn => this._on_reconnect(conn));
            this._registered_for_reconnect = true;
        }
        return server_rpc.client.redirector.register_to_cluster();
    }

    _on_reconnect(conn) {
        if (conn.url.href === server_rpc.rpc.router.default) {
            dbg.log0('_on_reconnect:', conn.url.href);
            this.load().catch(_.noop);
        }
    }

    async _read_data_from_db(target) {
        const non_deleted_query = {
            deleted: null
        };
        await db_client.instance().connect();
        return P.map(COLLECTIONS, async col => {
            const res = await db_client.instance().collection(col.name).find(non_deleted_query);
            for (const item of res) {
                this._check_schema(col, item, 'warn');
            }
            target[col.name] = res;
        });
    }

    async _read_new_data_from_db(target) {
        const now = Date.now();
        await db_client.instance().connect();
        // Read every collection in one statement: postgres runs a single statement against a
        // single snapshot, so a concurrent multi-collection make_changes is seen whole or not at all.
        // Collection names are constants - a table can't be bound as a parameter.
        const sql = COLLECTIONS.map(col =>
            `SELECT '${col.name}' AS col, data #- '{last_update}' AS data FROM ${col.name}` +
            ` WHERE data->'last_update' >= to_jsonb($1::bigint)`
        ).join('\nUNION ALL\n');
        const { rows } = await db_client.instance().executeSQL(sql, [this.last_update_time]);

        for (const col of COLLECTIONS) target[col.name] = [];
        for (const row of rows) {
            const col = COLLECTIONS_BY_NAME[row.col];
            const item = decode_json(col.schema, row.data);
            this._check_schema(col, item, 'warn');
            target[col.name].push(item);
        }
        this.last_update_time = now;
    }

    async _read_new_data_from_core(target) {
        dbg.log3("_read_new_data_from_core begins");
        const res = await server_rpc.client.system.get_system_store();
        const ss = JSON.parse(res[RPC_BUFFERS].data.toString());
        dbg.log3("_read_new_data_from_core new system store", ss);
        for (const key of Object.keys(ss)) {
            const collection = COLLECTIONS_BY_NAME[key];
            if (collection) {
                target[key] = [];
                _.each(ss[key], item => {
                    //these two lines will transform string values into appropriately typed objects
                    //(SensitiveString, ObjectId) according to schema
                    const after = decode_json(collection.schema, item);
                    db_client.instance().validate(key, after);
                    target[key].push(after);
                });
            } else {
                target[key] = ss[key];
            }
        }
    }

    _check_schema(col, item, warn) {
        return db_client.instance().validate(col.name, item, warn);
    }

    new_system_store_id() {
        return db_client.instance().new_object_id();
    }

    parse_system_store_id(id_str) {
        return db_client.instance().parse_object_id(id_str);
    }

    has_same_id(obj1, obj2) {
        return String(obj1._id) === String(obj2._id);
    }

    async get_system_collections_dump() {
        const dump = {};
        await db_client.instance().connect();
        await P.map(COLLECTIONS, async col => {
            const docs = await db_client.instance().collection(col.name).find();
            for (const doc of docs) {
                this._check_schema(col, doc, 'warn');
            }
            dump[col.name] = docs;
        });
        return dump;
    }

    async make_changes_with_retries(changes, { max_retries = 3, delay = 1000 } = {}) {
        let retries = 0;
        let changes_updated = false;
        while (!changes_updated) {
            try {
                await this.make_changes(changes);
                changes_updated = true;
            } catch (err) {
                if (retries === max_retries) {
                    dbg.error(`make_changes_with_retries failed. aborting after ${max_retries} retries. changes=`,
                        util.inspect(changes, { depth: 5 }),
                        'error=', err);
                    throw err;
                }
                dbg.warn(`make_changes failed. will retry in ${delay / 1000} seconds. changes=`,
                    util.inspect(changes, { depth: 5 }),
                    'error=', err);
                retries += 1;
                await P.delay(delay);
            }
        }
    }

    /**
     *
     * make_changes
     *
     * send batch of changes to the system db. example:
     *
     * make_changes({
     *   insert: {
     *      systems: [{...}],
     *      buckets: [{...}],
     *   },
     *   update: {
     *      systems: [{_id:123, ...}],
     *      buckets: [{_id:456, ...}],
     *      buckets: [{ $find: { _id: 543, 'lambda_triggers._id': 567}, $set: {...}}]
     *   },
     *   remove: {
     *      systems: [123, 789],
     *   }
     * })
     *
     * @param {Object} changes
     * @property {Object} [insert]
     * @property {Object} [update]
     * @property {Object} [remove]
     *
     */
    async make_changes(changes, publish = true) {
        // Refreshing must be done outside the semapore lock because refresh
        // might call load that is locking on the same semaphore.
        await this.refresh();
        const { any_news, last_update } = await this._load_serial.surround(
            () => this._make_changes_internal(changes)
        );

        // Reloading must be done outside the semapore lock because the load is
        // locking on the same semaphore.
        if (any_news) {
            if (this.is_standalone) {
                await this.load(last_update);
            } else if (publish) {
                dbg.log2("first phase publish");
                // notify all the cluster (including myself) to reload
                await server_rpc.client.redirector.publish_to_cluster({
                    method_api: 'server_inter_process_api',
                    method_name: 'load_system_store',
                    target: '',
                    request_params: { since: last_update, load_source: SOURCE.DB }
                });

                //if endpoints are loading system store from core, we need to wait until
                //above publish_to_cluster() will update core's in-memory db.
                //the next publist_to_cluster() will make endpoints load the updated
                //system store from core
                dbg.log2("second phase publish");
                await server_rpc.client.redirector.publish_to_cluster({
                    method_api: 'server_inter_process_api',
                    method_name: 'load_system_store',
                    target: '',
                    request_params: { since: last_update, load_source: SOURCE.CORE }
                });
            }
        }
    }

    async _make_changes_internal(changes) {
        // Serialize concurrent make_changes across processes to avoid
        // cross-table row-lock deadlocks inside the multi-table TX.
        const multi = db_client.instance().initializeMultiTableBulkOp({
            transaction_lock: 'system_store.make_changes',
        });
        const now = new Date();
        const last_update = now.getTime();
        let any_news = false;
        dbg.log0('SystemStore.make_changes:', util.inspect(changes, {
            depth: 5
        }));

        const get_collection = name => {
            const col = COLLECTIONS_BY_NAME[name];
            if (!col) {
                throw new Error('SystemStore: make_changes bad collection name - ' + name);
            }
            return col;
        };
        const get_bulk = name => multi.forTable(db_client.instance().collection(name));

        const data = this.data;

        _.each(changes.insert, (list, name) => {
            const col = get_collection(name);
            _.each(list, item => {
                this._check_schema(col, item);
                data.check_indexes(col, item);
                item.last_update = last_update;
                any_news = true;
                get_bulk(name).insert(item);
            });
        });
        _.each(changes.update, (list, name) => {
            const col = get_collection(name);
            _.each(list, item => {
                data.check_indexes(col, item);
                const dont_change_last_update = Boolean(item.dont_change_last_update);
                let updates = _.omit(item, '_id', '$find', 'dont_change_last_update');
                const find_id = _.pick(item, '_id');
                const finds = item.$find || (db_client.instance().is_object_id(find_id._id) && find_id);
                if (_.isEmpty(updates)) return;
                if (!finds) throw new Error(`SystemStore: make_changes id is not of type object_id: ${find_id._id}`);
                const keys = _.keys(updates);

                if (_.first(keys)[0] === '$') {
                    for (const key of keys) {
                        // Validate that all update keys are mongo operators.
                        if (!db_client.instance().operators.has(key)) {
                            throw new Error(`SystemStore: make_changes invalid mix of operators and bare value: ${key}`);
                        }

                        // Delete operators with empty value to comply with
                        // mongo specification.
                        if (_.isEmpty(updates[key])) {
                            delete updates[key];
                        }
                    }
                } else {
                    updates = {
                        $set: updates
                    };
                }

                // TODO how to _check_schema on update?
                // if (updates.$set) {
                //     this._check_schema(col, updates.$set, 'warn');
                // }
                if (!dont_change_last_update) {
                    if (!updates.$set) updates.$set = {};
                    updates.$set.last_update = last_update;
                    any_news = true;
                }
                get_bulk(name).find(finds).updateOne(updates);
            });
        });
        _.each(changes.remove, (list, name) => {
            get_collection(name);
            _.each(list, id => {
                if (!db_client.instance().is_object_id(id)) throw new Error(`SystemStore: make_changes id is not of type object_id: ${id}`);
                any_news = true;
                const query = {
                    _id: id
                };
                const update = {
                    $set: {
                        deleted: now,
                        last_update: last_update,
                    }
                };
                get_bulk(name).find(query).updateOne(update);
            });
        });

        _.each(changes.db_delete, (list, name) => {
            get_collection(name);
            _.each(list, id => {
                if (!db_client.instance().is_object_id(id)) throw new Error(`SystemStore: make_changes id is not of type object_id: ${id}`);
                const query = {
                    _id: id,
                    deleted: { $exists: true }
                };
                get_bulk(name).find(query).removeOne();
            });
        });

        if (multi.length) {
            const res = await multi.execute();
            if (!res.ok) {
                dbg.error('got error on multi-table bulk execute', res.err);
                throw res.err || new Error('SystemStore: multi-table bulk execute failed');
            }
        }

        return { any_news, last_update };
    }

    make_changes_in_background(changes) {
        this.bg_changes = this.bg_changes || {};
        _.mergeWith(this.bg_changes, changes, (a, b) => {
            if (_.isArray(a) && _.isArray(b)) {
                return a.concat(b);
            }
        });
        if (!this.bg_timeout) {
            this.bg_timeout = setTimeout(() => {
                const bg_changes = this.bg_changes;
                this.bg_changes = null;
                this.bg_timeout = null;
                this.make_changes(bg_changes);
            }, 3000);
        }
    }

    /**
     * @param {boolean} [get_hb]
     * @returns {object}
     */
    get_local_cluster_info(get_hb) {
        const owner_secret = this.get_server_secret();
        let reply;
        _.each(this.data && this.data.clusters, function(cluster_info) {
            if (cluster_info.owner_secret === owner_secret) {
                reply = get_hb ? cluster_info : _.omit(cluster_info, ['heartbeat']);
            }
        });
        return reply;
    }

    get_server_secret() {
        return this._server_secret;
    }

    get_account_by_email(email_wrapped) {
        if (this.data && !_.isEmpty(this.data.accounts)) {
            return this.data.accounts_by_email[email_wrapped.unwrap()];
        }
    }

    get_account_by_access_key(access_key_id) {
        return _.find(this.data.accounts, acc =>
            _.find(acc.access_keys, key => key.access_key.unwrap() === access_key_id.unwrap())
        );
    }

    get_accounts_by_nsfs_account_config(nsfs_account_config) {
        if (this.data && !_.isEmpty(this.data.accounts)) {
            return this.data.accounts.filter(account => account.nsfs_account_config &&
                _.isEqual(account.nsfs_account_config.distinguished_name, nsfs_account_config.distinguished_name) &&
                account.nsfs_account_config.uid === nsfs_account_config.uid &&
                account.nsfs_account_config.gid === nsfs_account_config.gid);
        }
    }

    async find_deleted_docs(name, max_delete_time, limit) {
        const collection = db_client.instance().collection(name);
        const query = {
            deleted: {
                $lt: new Date(max_delete_time)
            },
        };
        const docs = await collection.find(query, {
            limit: Math.min(limit, 1000),
            projection: {
                _id: 1,
                deleted: 1
            }
        });
        return db_client.instance().uniq_ids(docs, '_id');
    }

    async count_total_docs(name) {
        const collection = db_client.instance().collection(name);
        return collection.countDocuments({}); // maybe estimatedDocumentCount()
    }
}

SystemStore._instance = undefined;

// EXPORTS
exports.SystemStore = SystemStore;
exports.get_instance = SystemStore.get_instance;
exports.SOURCE = SOURCE;
