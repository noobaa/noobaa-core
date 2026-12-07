/* Copyright (C) 2024 NooBaa */
/* eslint-disable max-statements */
'use strict';

const path = require('path');
const _ = require('lodash');
const fs = require('fs');
const P = require('../../../util/promise');
const mocha = require('mocha');
const assert = require('assert');
const fs_utils = require('../../../util/fs_utils');
const { TMP_PATH, generate_nsfs_account, get_new_buckets_path_by_test_env, generate_s3_client, require_coretest, exec_manage_cli, set_health_mock_functions, create_system_json } = require('../../system_tests/test_utils');
const { TYPES, ACTIONS } = require('../../../manage_nsfs/manage_nsfs_constants');
const { NSFSHealth } = require('../../../manage_nsfs/health');
const { ConfigFS } = require('../../../sdk/config_fs');
const config = require('../../../../config');
const ManageCLIResponse = require('../../../manage_nsfs/manage_nsfs_cli_responses').ManageCLIResponse;
const endpoint = require('../../../endpoint/endpoint');
const sinon = require('sinon');
const http_utils = require('../../../util/http_utils');

const coretest = require_coretest();
const setup_options = { forks: 2, debug: 5 };
coretest.setup(setup_options);
const { rpc_client, EMAIL, get_current_setup_options, stop_nsfs_process, start_nsfs_process,
    config_dir_name, get_nsfs_fork_pids, NC_CORETEST_CONFIG_FS, NC_CORETEST_STORAGE_PATH } = coretest;

const CORETEST_ENDPOINT = coretest.get_http_address();

const config_root = path.join(TMP_PATH, 'test_nc_cache_stat');
const config_fs = new ConfigFS(config_root);
// on NC - new_buckets_path is full absolute path
// on Containerized - new_buckets_path is the directory
const new_bucket_path_param = get_new_buckets_path_by_test_env(config_root, '/');

const bucket_name = 'bucket1';
let s3_admin;

mocha.describe('operations with a couple of forks', async function() {
    this.timeout(50000); // eslint-disable-line no-invalid-this
    const bucket_path = path.join(TMP_PATH, 'bucket1');

    mocha.before(async function() {
        // we want to make sure that we run this test with a couple of forks (by default setup it is 0)
        const current_setup_options = get_current_setup_options();
        const same_setup = _.isEqual(current_setup_options, setup_options);
        if (!same_setup) {
            console.log('current_setup_options', current_setup_options, 'same_setup', same_setup);
            await stop_nsfs_process();
            await start_nsfs_process(setup_options);
        }

        await fs_utils.create_fresh_path(bucket_path);
        await fs_utils.file_must_exist(bucket_path);
        const res = await generate_nsfs_account(rpc_client, EMAIL, new_bucket_path_param, { admin: true });
        s3_admin = generate_s3_client(res.access_key, res.secret_key, CORETEST_ENDPOINT);
    });

    mocha.after(async function() {
        fs_utils.folder_delete(`${config_root}`);
        fs_utils.folder_delete(`${new_bucket_path_param}`);
    });

    mocha.it('versioning change with a couple of forks', async function() {
        const res_bucket_create = await s3_admin.createBucket({ Bucket: bucket_name });
        assert.equal(res_bucket_create.$metadata.httpStatusCode, 200);

        // 1 request for bucket versioning enabled (can be handled by any of the forks)
        await s3_admin.putBucketVersioning({ Bucket: bucket_name, VersioningConfiguration: { MFADelete: 'Disabled', Status: 'Enabled' } });

        // a couple of requests for get bucket versioning
        const failed_operations = [];
        const successful_operations = [];
        const num_of_concurrency = 10;
        for (let i = 0; i < num_of_concurrency; i++) {
            s3_admin.getBucketVersioning({ Bucket: bucket_name })
                .catch(err => failed_operations.push(err))
                .then(res => successful_operations.push(res));
        }
        await P.delay(2000);
        assert.equal(successful_operations.length, num_of_concurrency);
        assert.equal(failed_operations.length, 0);
        const all_res_with_enabled = successful_operations.every(res => res.Status === 'Enabled');
        assert.ok(all_res_with_enabled);

        // cleanup
       await s3_admin.deleteBucket({ Bucket: bucket_name });
    });

    mocha.it('list buckets after regenerate access keys', async function() {
        // create additional account
        const account_name = 'James';
        const account_options_create = { account_name, uid: 5, gid: 5, config_root: config_dir_name };
        await fs_utils.create_fresh_path(new_bucket_path_param);
        await fs.promises.chown(new_bucket_path_param, account_options_create.uid, account_options_create.gid);
        await fs.promises.chmod(new_bucket_path_param, 0o700);
        const access_details = await generate_nsfs_account(rpc_client, EMAIL, new_bucket_path_param, account_options_create);
        // check the account status
        const account_options_status = { config_root: config_dir_name, name: account_name};
        const res_account_status = await exec_manage_cli(TYPES.ACCOUNT, ACTIONS.STATUS, account_options_status);
        assert.equal(JSON.parse(res_account_status).response.code, ManageCLIResponse.AccountStatus.code);
        // generate the s3 client
        const s3_uid5_before_access_keys_update = generate_s3_client(access_details.access_key,
            access_details.secret_key, CORETEST_ENDPOINT);
        // check the connection for the new account (can be any of the forks)
        const res_list_buckets = await s3_uid5_before_access_keys_update.listBuckets({});
        assert.equal(res_list_buckets.$metadata.httpStatusCode, 200);
        // create a bucket
        const bucket_name2 = 'bucket2';
        const res_bucket_create = await s3_uid5_before_access_keys_update.createBucket({ Bucket: bucket_name2 });
        assert.equal(res_bucket_create.$metadata.httpStatusCode, 200);
        // update the account
        const account_options_update = { config_root: config_dir_name, name: account_name, regenerate: true};
        const res_account_update = await exec_manage_cli(TYPES.ACCOUNT, ACTIONS.UPDATE, account_options_update);
        const access_key_id_updated = JSON.parse(res_account_update).response.reply.access_keys[0].access_key;
        const secret_key_updated = JSON.parse(res_account_update).response.reply.access_keys[0].secret_key;
        const s3_uid5_after_access_keys_update = generate_s3_client(access_key_id_updated,
            secret_key_updated, CORETEST_ENDPOINT);
        // check the connection for the updated access keys account (can be any of the forks)
        const res_list_buckets3 = await s3_uid5_after_access_keys_update.listBuckets({});
        assert.equal(res_list_buckets3.$metadata.httpStatusCode, 200);

        // a couple of requests with the previous access keys (all should failed)
        // without checking the stat the expiry is OBJECT_SDK_ACCOUNT_CACHE_EXPIRY_MS
        let failed_operations = 0;
        let successful_operations = 0;
        const number_of_requests = 5;
        for (let i = 0; i < number_of_requests; i++) {
            try {
                await s3_uid5_before_access_keys_update.listBuckets({});
                successful_operations += 1;
            } catch (err) {
                failed_operations += 1;
            }
        }
        assert.equal(successful_operations, 0);
        assert.equal(failed_operations, number_of_requests);

        // a couple of requests with the updated access keys (all should success)
        let failed_operations2 = 0;
        let successful_operations2 = 0;
        const number_of_requests2 = 5;
        for (let i = 0; i < number_of_requests2; i++) {
            try {
                await s3_uid5_after_access_keys_update.listBuckets({});
                successful_operations2 += 1;
            } catch (err) {
                failed_operations2 += 1;
            }
        }
        assert.equal(successful_operations2, number_of_requests2);
        assert.equal(failed_operations2, 0);

        // cleanup
        await s3_uid5_after_access_keys_update.deleteBucket({ Bucket: bucket_name2 });
    });

    mocha.it('head a bucket after account update (change fs_backend)', async function() {
        // create additional account
        const account_name = 'Oliver';
        const account_options_create = { account_name, uid: 6001, gid: 6001, config_root: config_dir_name };
        await fs_utils.create_fresh_path(new_bucket_path_param);
        await fs.promises.chown(new_bucket_path_param, account_options_create.uid, account_options_create.gid);
        await fs.promises.chmod(new_bucket_path_param, 0o700);
        const access_details = await generate_nsfs_account(rpc_client, EMAIL, new_bucket_path_param, account_options_create);
        // check the account status
        const account_options_status = { config_root: config_dir_name, name: account_name};
        const res_account_status = await exec_manage_cli(TYPES.ACCOUNT, ACTIONS.STATUS, account_options_status);
        assert.equal(JSON.parse(res_account_status).response.code, ManageCLIResponse.AccountStatus.code);
        // generate the s3 client
const s3_uid6001 = generate_s3_client(access_details.access_key,
            access_details.secret_key, CORETEST_ENDPOINT);
        // check the connection for the new account (can be any of the forks)
        const res_list_buckets = await s3_uid6001.listBuckets({});
        assert.equal(res_list_buckets.$metadata.httpStatusCode, 200);
        // create a bucket
        const bucket_name3 = 'bucket3';
        const res_bucket_create = await s3_uid6001.createBucket({ Bucket: bucket_name3 });
        assert.equal(res_bucket_create.$metadata.httpStatusCode, 200);
        // head the bucket
        const res_head_bucket1 = await s3_uid6001.headBucket({Bucket: bucket_name3});
        assert.equal(res_head_bucket1.$metadata.httpStatusCode, 200);
        // update the account
        const account_options_update = { config_root: config_dir_name, name: account_name, fs_backend: 'GPFS'};
        const res_account_update = await exec_manage_cli(TYPES.ACCOUNT, ACTIONS.UPDATE, account_options_update);
        assert.equal(JSON.parse(res_account_update).response.code, ManageCLIResponse.AccountUpdated.code);
        // head the bucket (again)
        const res_head_bucket2 = await s3_uid6001.headBucket({Bucket: bucket_name3});
        assert.equal(res_head_bucket2.$metadata.httpStatusCode, 200);

        // cleanup
        await s3_uid6001.deleteBucket({ Bucket: bucket_name3 });
    });

    mocha.it('create a bucket after account update (change buckets_path)', async function() {
        // create an additional account
        const account_name = 'John';
        const account_options_create = { account_name, uid: 7001, gid: 7001, config_root: config_dir_name };
        // reuse NC_CORETEST_STORAGE_PATH as new_buckets_path (no need for create fresh path, chmod and chown)
        const access_details = await generate_nsfs_account(rpc_client, EMAIL, NC_CORETEST_STORAGE_PATH, account_options_create);
        // check the account status
        const account_options_status = { config_root: config_dir_name, name: account_name};
        const res_account_status = await exec_manage_cli(TYPES.ACCOUNT, ACTIONS.STATUS, account_options_status);
        assert.equal(JSON.parse(res_account_status).response.code, ManageCLIResponse.AccountStatus.code);
        // generate the s3 client
        const s3_uid6001 = generate_s3_client(access_details.access_key,
        access_details.secret_key, CORETEST_ENDPOINT);
        // check the connection for the new account (can be any of the forks)
        const res_list_buckets = await s3_uid6001.listBuckets({});
        assert.equal(res_list_buckets.$metadata.httpStatusCode, 200);
        // update the account - change its new_bucket_path
        const new_bucket_path_param2 = path.join(TMP_PATH, 'nc_coretest_storage_root_path2/');
        await fs_utils.create_fresh_path(new_bucket_path_param2);
        await fs.promises.chown(new_bucket_path_param2, account_options_create.uid, account_options_create.gid);
        await fs.promises.chmod(new_bucket_path_param2, 0o700);
        const account_options_update = { config_root: config_dir_name, name: account_name, new_buckets_path: new_bucket_path_param2};
        const res_account_update = await exec_manage_cli(TYPES.ACCOUNT, ACTIONS.UPDATE, account_options_update);
        assert.equal(JSON.parse(res_account_update).response.code, ManageCLIResponse.AccountUpdated.code);
        // create a bucket
        const bucket_name4 = 'bucket4';
        const res_bucket_create = await s3_uid6001.createBucket({ Bucket: bucket_name4 });
        assert.equal(res_bucket_create.$metadata.httpStatusCode, 200);
        // validate the bucket was created in the updated path
        const bucket4 = await NC_CORETEST_CONFIG_FS.get_bucket_by_name(bucket_name4);
        const expected_bucket_path = path.join(new_bucket_path_param2, bucket_name4);
        assert.equal(bucket4.path, expected_bucket_path);

        // cleanup
        await s3_uid6001.deleteBucket({ Bucket: bucket_name4 });
        await fs.promises.rm(new_bucket_path_param2, { recursive: true });
    });

    mocha.describe('health server - ping forks', async function() {
        const https_port = 6443;
        const fork_base_port = config.ENDPOINT_PORT + 1;
        const Health = new NSFSHealth({ config_root, https_port, config_fs, fork_base_port });

        mocha.before(async function() {
            await create_system_json(config_fs);
        });

        mocha.it('health concurrency with load - ping forks', async function() {
            this.timeout(100000); // eslint-disable-line no-invalid-this

            for (let i = 0; i < 10; i++) {
                // a couple of requests for health check
                const failed_operations = [];
                const successful_operations = [];
                const num_of_concurrency = 10;
                for (let j = 0; j < num_of_concurrency; j++) {
                    set_health_mock_functions(Health, {
                        get_service_state: [{ service_status: 'active', pid: 1000 }],
                        get_service_memory_usage: [100]
                    });
                    Health.nc_nsfs_health()
                        .catch(err => failed_operations.push(err))
                        .then(res => successful_operations.push(res));
                }
                await P.delay(7000);
                assert.equal(successful_operations.length, num_of_concurrency);
                assert.equal(failed_operations.length, 0);
                for (const res of successful_operations) {
                    assert.strictEqual(res.status, 'OK');
                }
            }
        });

        mocha.it('fork server get the same port after restart', async function() {
            const forks = await get_nsfs_fork_pids();
            assert.equal(forks.length, 2, 'There should be 2 forks running');
            process.kill(forks[0], 'SIGTERM');
            await P.delay(8000); // wait for the fork to be restarted
            const new_forks = await get_nsfs_fork_pids();
            assert.equal(new_forks.length, 2, 'There should be 2 forks running after restart');

            set_health_mock_functions(Health, {
                get_service_state: [{ service_status: 'active', pid: 1000 }],
                get_service_memory_usage: [100]
            });
            const res = await Health.nc_nsfs_health();
            assert.strictEqual(res.status, 'OK');
            assert.strictEqual(res.checks.endpoint.endpoint_state.total_fork_count, 2, 'There should be 2 forks in the health response');
        });

        mocha.it('fork server dont fail to load when changing http server port', async function() {
            const http_server_port = 6003;
            const new_fork_base_port = http_server_port + 1;
            const new_setup_options = { ...setup_options, http_server_port};
            await stop_nsfs_process();
            await start_nsfs_process(new_setup_options);
            await P.delay(8000);

            const health = new NSFSHealth({ config_root, https_port, config_fs, fork_base_port: new_fork_base_port });
            set_health_mock_functions(health, {
                get_service_state: [{ service_status: 'active', pid: 1000 }],
                get_service_memory_usage: [100]
            });
            const res = await health.nc_nsfs_health();
            assert.strictEqual(res.status, 'OK');
            assert.strictEqual(res.checks.endpoint.endpoint_state.total_fork_count, 2, 'There should be 2 forks in the health response');
        });

        mocha.it('manually change forks base server port', async function() {
            const new_fork_base_port = 6050;
            config.ENDPOINT_FORK_PORT_BASE = new_fork_base_port;
            await NC_CORETEST_CONFIG_FS.update_config_json_file(JSON.stringify({ ENDPOINT_FORK_PORT_BASE: new_fork_base_port }));
            await stop_nsfs_process();
            await start_nsfs_process(setup_options);
            await P.delay(8000);

            const health = new NSFSHealth({ config_root, https_port, config_fs, fork_base_port: new_fork_base_port });
            set_health_mock_functions(health, {
                get_service_state: [{ service_status: 'active', pid: 1000 }],
                get_service_memory_usage: [100]
            });
            const res = await health.nc_nsfs_health();
            assert.strictEqual(res.status, 'OK');
            assert.strictEqual(res.checks.endpoint.endpoint_state.total_fork_count, 2, 'There should be 2 forks in the health response');
        });

        mocha.it('fork_message_request_handler ignores messages without health_port', async function() {
            // Simulates messages that workers may receive (e.g. stats) which lack health_port.
            // The handler should return early and not start duplicate fork health servers.
            // This test does not require the NC server to be running.
            const start_https_stub = sinon.stub(http_utils, 'start_https_server').resolves();
            try {
                const messages_without_health_port = [
                    {},
                    { io_stats: { read_count: 1 } },
                    { op_stats: { get_object: { count: 1 } } },
                    { iam_stats: { list_users: { count: 1 } } },
                    { iam_account_stats: { alice: { iam_op_create_user_count: 1, iam_op_create_user_error_count: 1 } } },
                    { fs_workers_stats: { read: { count: 1 } } },
                    { nsfs_config_root: '/some/path' },
                    { ready_to_start_fork_server: true }
                ];
                const message_with_health_port = {health_port: 19999, nsfs_config_root: config_root};
                for (const msg of messages_without_health_port) {
                    await endpoint.fork_message_request_handler(msg);
                }
                assert.strictEqual(start_https_stub.callCount, 0,
                    'start_https_server should not be called for messages without health_port');
                await endpoint.fork_message_request_handler(message_with_health_port);
                assert.strictEqual(start_https_stub.callCount, 1,
                    'start_https_server should be called for messages with health_port');
            } finally {
                start_https_stub.restore();
            }
        });

        mocha.it('fork_message_request_handler removes message listener after first valid message', async function() {
            // After processing a valid health_port message, the handler removes itself to prevent
            // duplicate server starts. This test does not require the NC server to be running.
            process.on('message', endpoint.fork_message_request_handler);
            const listener_count_after_add = process.listenerCount('message');

            const start_https_stub = sinon.stub(http_utils, 'start_https_server').resolves();
            try {
                await endpoint.fork_message_request_handler({
                    health_port: 19999,
                    nsfs_config_root: config_root
                });
                const listener_count_after_remove = process.listenerCount('message');
                assert.strictEqual(listener_count_after_remove, listener_count_after_add - 1,
                    'Expected message listener to be removed after successful fork server start');
            } finally {
                start_https_stub.restore();
                process.off('message', endpoint.fork_message_request_handler);
            }
        });
    });
});
