/* Copyright (C) 2016 NooBaa */
'use strict';

const mocha = require('mocha');
const assert = require('assert');
const coretest = require('../../utils/coretest/coretest');
const db_client = require('../../../util/db_client');
const { SystemStore, SOURCE } = require('../../../server/system_services/system_store');

// setup coretest first to prepare the env
coretest.setup();

const TEST_NAME_PREFIX = 'JenTheMajesticSloth';

mocha.describe('system_store', function() {
    this.timeout(90000); // eslint-disable-line no-invalid-this

    // eslint-disable-next-line global-require
    const system_store = require('../../../server/system_services/system_store').get_instance();

    // eslint-disable-next-line no-undef
    afterEach(async function() {
        // hacky - all the added systems were failing some of the next tests
        // remove all dummy systems
        coretest.log('cleaning test systems:');
        await db_client.instance().collection('systems').deleteMany({
            name: {
                $nin: ['demo', 'coretest']
            }
        });
        // drop accounts/buckets created by these tests (keep demo/support accounts)
        await db_client.instance().collection('accounts').deleteMany({
            name: { $regex: `^${TEST_NAME_PREFIX}` }
        });
        await db_client.instance().collection('buckets').deleteMany({
            name: { $regex: `^${TEST_NAME_PREFIX}` }
        });
        system_store.clean_system_store();
        await system_store.load();
    });

    mocha.it('load()', async function() {
        await system_store.load();
    });

    mocha.it('Loop make_changes', async function() {
        const LOOP_CYCLES = 26;
        for (let cycle = 0; cycle < LOOP_CYCLES; ++cycle) {
            await system_store.make_changes({
                insert: {
                    systems: [{
                        _id: system_store.new_system_store_id(),
                        name: `JenTheMajesticSlothSystemStoreLoop-${cycle}`,
                        owner: system_store.new_system_store_id()
                    }]
                }
            });
        }
    });

    mocha.it('Parallel make_changes', async function() {
        const PARALLEL_CHANGES = 26;
        await Promise.all(Array(PARALLEL_CHANGES).fill().map(async (x, i) => {
            await system_store.make_changes({
                insert: {
                    systems: [{
                        _id: system_store.new_system_store_id(),
                        name: `JenTheMajesticSlothSystemStoreParallel-${i}`,
                        owner: system_store.new_system_store_id()
                    }]
                }
            });
        }));
    });

    mocha.it('Check make_changes updates new created systems', async function() {
        const LOOP_CYCLES = 10;
        const data1 = await system_store.load();
        console.log('first_data_store', data1.systems.length);
        for (let cycle = 0; cycle < LOOP_CYCLES; ++cycle) {
            await system_store.make_changes({
                insert: {
                    systems: [{
                        _id: system_store.new_system_store_id(),
                        name: `JenTheMajesticSlothSystemStoreLoop2-${cycle}`,
                        owner: system_store.new_system_store_id()
                    }]
                }
            });
        }
        const data2 = await system_store.load();
        console.log('new_data_store', data2.systems.length);
        assert.deepStrictEqual(data1.systems.length + LOOP_CYCLES, data2.systems.length);
    });

    mocha.it('Check make_changes returns no diff when not changing last_update', async function() {
        const system_id = system_store.new_system_store_id();
        const orig_name = `JenTheMajesticSlothSystemStoreLoop3`;
        await system_store.load();
        await system_store.make_changes({
            insert: {
                systems: [{
                    _id: system_id,
                    name: orig_name,
                    owner: system_store.new_system_store_id(),
                }]
            }
        });
        await system_store.make_changes({
            update: {
                systems: [{
                    _id: system_id,
                    name: 'new_name',
                    dont_change_last_update: true
                }]
            }
        });
        const data2 = await system_store.load();
        console.log('new_data_store', data2.systems.length);
        assert.strictEqual(data2.systems[0].name, orig_name);
    });

    mocha.it('Check make_changes returns diff when changing last_update', async function() {
        const system_id = system_store.new_system_store_id();
        const orig_name = `JenTheMajesticSlothSystemStoreLoop3`;
        await system_store.load();
        await system_store.make_changes({
            insert: {
                systems: [{
                    _id: system_id,
                    name: orig_name,
                    owner: system_store.new_system_store_id(),
                }]
            }
        });
        await system_store.make_changes({
            update: {
                systems: [{
                    _id: system_id,
                    name: 'new_name',
                    dont_change_last_update: false
                }]
            }
        });
        const data2 = await system_store.load();
        console.log('new_data_store', data2.systems.length);
        assert.strictEqual(data2.systems[0].name, 'new_name');
    });

    mocha.it("Load from core", async function() {

        const system_store_from_core = new SystemStore({
            source: SOURCE.CORE,
            skip_define_for_tests: true
        });

        const from_db = await system_store.load();
        const from_core = await system_store_from_core.load(undefined, SOURCE.CORE);

        assert.deepStrictEqual(from_db.data, from_core.data);

    });

    mocha.it('load reads all collections in a single statement', async function() {
        const client = db_client.instance();
        const original = client.executeSQL.bind(client);
        const queries = [];
        client.executeSQL = async (query, params, options) => {
            queries.push(query);
            return original(query, params, options);
        };
        try {
            system_store.clean_system_store();
            await system_store.load();
        } finally {
            client.executeSQL = original;
        }
        // a single statement always runs against a single snapshot, so the loaded
        // view can never be torn across collections
        const load_queries = queries.filter(q => q.includes('UNION ALL'));
        assert.strictEqual(load_queries.length, 1, 'load should read the DB with a single statement');
        for (const name of ['systems', 'accounts', 'buckets', 'tieringpolicies', 'tiers', 'pools']) {
            assert.ok(load_queries[0].includes(`FROM ${name} `),
                `load statement should cover the ${name} collection`);
        }
        // every branch must tag its rows with the table it selected from, or rows get
        // decoded against the wrong schema
        const tagged = [...load_queries[0].matchAll(/SELECT '(\w+)' AS col.*?FROM (\w+) /g)];
        assert.ok(tagged.length > 1, 'load statement should cover multiple collections');
        for (const [, tag, table] of tagged) assert.strictEqual(tag, table);
    });

    mocha.it('make_changes multi-collection insert succeeds', async function() {
        const bucket_id = system_store.new_system_store_id();
        const account_id = system_store.new_system_store_id();
        const bucket_name = `${TEST_NAME_PREFIX}MultiInsertBucket`;
        const account_name = `${TEST_NAME_PREFIX}MultiInsertAccount`;
        const account_email = `${TEST_NAME_PREFIX}MultiInsert@noobaa.test`;

        await system_store.load();
        const system_id = system_store.data.systems[0]._id;
        await system_store.make_changes({
            insert: {
                buckets: [{
                    _id: bucket_id,
                    name: bucket_name,
                    system: system_id,
                    versioning: 'DISABLED',
                    owner_account: account_id,
                }],
                accounts: [{
                    _id: account_id,
                    name: account_name,
                    email: account_email,
                    has_login: false,
                    identity_type: 'ACCOUNT',
                }],
            }
        });

        const data = await system_store.load();
        const bucket = data.buckets.find(b => String(b._id) === String(bucket_id));
        const account = data.accounts.find(a => String(a._id) === String(account_id));
        assert.ok(bucket, 'bucket should be inserted');
        assert.strictEqual(bucket.name.unwrap(), bucket_name);
        assert.ok(account, 'account should be inserted');
        assert.strictEqual(account.name.unwrap(), account_name);
        assert.strictEqual(account.email.unwrap(), account_email);
    });

    mocha.it('make_changes multi-collection rolls back on mid-batch failure', async function() {
        const existing_account_id = system_store.new_system_store_id();
        const new_bucket_id = system_store.new_system_store_id();
        const existing_account_name = `${TEST_NAME_PREFIX}RollbackSeedAccount`;
        const new_bucket_name = `${TEST_NAME_PREFIX}RollbackBucket`;

        await system_store.load();
        const system_id = system_store.data.systems[0]._id;
        await system_store.make_changes({
            insert: {
                accounts: [{
                    _id: existing_account_id,
                    name: existing_account_name,
                    email: `${TEST_NAME_PREFIX}RollbackSeed@noobaa.test`,
                    has_login: false,
                    identity_type: 'ACCOUNT',
                }],
            }
        });

        await assert.rejects(
            () => system_store.make_changes({
                insert: {
                    // buckets first so the account duplicate fails after the bucket write
                    buckets: [{
                        _id: new_bucket_id,
                        name: new_bucket_name,
                        system: system_id,
                        versioning: 'DISABLED',
                        owner_account: existing_account_id,
                    }],
                    accounts: [{
                        _id: existing_account_id,
                        name: `${TEST_NAME_PREFIX}RollbackDupAccount`,
                        email: `${TEST_NAME_PREFIX}RollbackDup@noobaa.test`,
                        has_login: false,
                        identity_type: 'ACCOUNT',
                    }],
                }
            }),
            { code: '23505' } // unique_violation from the accounts insert, after the bucket write
        );

        const data = await system_store.load();
        const rolled_back_bucket = data.buckets.find(b => String(b._id) === String(new_bucket_id));
        assert.strictEqual(rolled_back_bucket, undefined, 'bucket insert must roll back with failed account insert');
        const seed_account = data.accounts.find(a => String(a._id) === String(existing_account_id));
        assert.ok(seed_account, 'seed account should still exist');
        assert.strictEqual(seed_account.name.unwrap(), existing_account_name);
    });

    // DFBUGS-12607: refresh() runs as RPC middleware on every request. In the
    // START_REFRESH_THRESHOLD tier it used to call `this.load().catch(_.noop)` unconditionally,
    // so a load that never settles collected a new queued load on every request - one incident
    // accumulated 11,688 of them.
    mocha.describe('background load guard', function() {

        // The constructor schedules an initial load ~100ms later (initial_load -> P.delay(100) ->
        // initial_load_from_mount -> load). Left alone it would take _load_serial, or call a
        // test's load() stub, in the middle of a test. The delayed call resolves
        // initial_load_from_mount off the instance, so stubbing it here disarms it.
        function make_store() {
            const store = new SystemStore({ source: SOURCE.DB, skip_define_for_tests: true });
            store.initial_load_from_mount = async () => undefined;
            return store;
        }

        mocha.it('should keep only one background load in flight', async function() {
            const store = make_store();
            let calls = 0;
            let finish_load;
            store.load = () => {
                calls += 1;
                return new Promise(resolve => { finish_load = resolve; });
            };

            const first = store._start_background_load();
            store._start_background_load();
            store._start_background_load();

            assert.strictEqual(calls, 1, `expected a single load, got ${calls}`);
            assert.ok(store._background_load, 'latch should be held while the load is in flight');

            finish_load();
            await first;

            assert.strictEqual(store._background_load, undefined,
                'latch must be cleared once the load settles');

            // a later refresh must be able to start a fresh load
            store._start_background_load();
            assert.strictEqual(calls, 2, 'a new load should start after the previous one settled');
            finish_load();
        });

        mocha.it('should clear the latch when the background load rejects', async function() {
            const store = make_store();
            let calls = 0;
            store.load = () => {
                calls += 1;
                return Promise.reject(new Error('load failed'));
            };

            // must not reject - refresh() callers rely on this being fire-and-forget
            await store._start_background_load();

            assert.strictEqual(store._background_load, undefined,
                'a rejected load must not latch _background_load permanently');

            await store._start_background_load();
            assert.strictEqual(calls, 2, 'a failed load must not block later attempts');
        });
    });

});
