/* Copyright (C) 2026 NooBaa */
'use strict';

jest.mock('../../../../server/system_services/stats_aggregator', () => ({
    standalone_update_nsfs_stats: jest.fn(),
}));
jest.mock('../../../../server/analytic_services/prometheus_reporting', () => ({
    get_endpoint_report: () => ({ inc: jest.fn() }),
}));

const SensitiveString = require('../../../../util/sensitive_string');
const iam_rest = require('../../../../endpoint/iam/iam_rest');
const AccountSDK = require('../../../../sdk/account_sdk');
const { EndpointStatsCollector } = require('../../../../sdk/endpoint_stats_collector');
const { account_id_cache } = require('../../../../sdk/accountspace_fs');
const { IamError } = require('../../../../endpoint/iam/iam_errors');

// account.owner is the owner account id, the same value account_id_cache looks up.
const OWNER_ACCOUNT_ID = '507f1f77bcf86cd799439011';
const MISSING_OWNER_ACCOUNT_ID = '507f1f77bcf86cd799439012';

/**
 * account_id_cache loads the owner with config_fs.get_identity_by_id_and_stat_file(id).
 * A name in account.owner misses that lookup and the metric key falls back to the IAM user name.
 * @param {string} owner_id
 * @param {string} [owner_name]
 */
function owner_config_fs(owner_id, owner_name) {
    const stat = { ino: 1, mtimeNsBigint: 1n };
    const identity = owner_name ? {
        _id: owner_id,
        name: new SensitiveString(owner_name),
        stat,
    } : undefined;
    return {
        get_identity_by_id_and_stat_file: jest.fn(async id => (id === owner_id ? identity : undefined)),
        stat_account_config_file_by_identity: jest.fn(async () => stat),
    };
}

function collector() {
    const stats = new EndpointStatsCollector();
    stats.update_ops_counters = jest.fn();
    stats.update_iam_account_counters = jest.fn();
    return stats;
}

/**
 * @param {{ account?: Object, config_fs?: Object, stats?: Object, nsfs?: boolean }} params
 */
function account_sdk({ account, config_fs, stats, nsfs = true } = {}) {
    const sdk = new AccountSDK({
        rpc_client: null,
        internal_rpc_client: null,
        bucketspace: {},
        accountspace: {
            config_fs,
            list_users: jest.fn(async () => 'listed'),
        },
        stats,
    });
    sdk.requesting_account = account;
    if (nsfs) sdk.nsfs_config_root = '/cfg';
    return sdk;
}

describe('call_op_and_update_stats IAM account counters', () => {

    afterEach(() => {
        account_id_cache.invalidate_key(OWNER_ACCOUNT_ID);
        account_id_cache.invalidate_key(MISSING_OWNER_ACCOUNT_ID);
    });

    it('counts a successful operation on the root account name', async () => {
        const stats = collector();
        const reply = await stats.call_op_and_update_stats({
            service: 'iam',
            op_name: 'list_users',
            op_func: async () => 'listed',
            account: { name: new SensitiveString('alice') },
            config_fs: owner_config_fs(OWNER_ACCOUNT_ID, 'alice'),
        });
        expect(reply).toBe('listed');
        expect(stats.update_ops_counters).toHaveBeenCalledWith(expect.objectContaining({
            stats_type: 'iam_stats',
            op_name: 'list_users',
            error: 0,
        }));
        expect(stats.update_iam_account_counters).toHaveBeenCalledWith({
            account_name: 'alice',
            op_name: 'list_users',
            error: 0,
        });
    });

    it('counts a failed operation and still throws', async () => {
        const stats = collector();
        const failure = new IamError(IamError.NoSuchEntity);
        await expect(stats.call_op_and_update_stats({
            service: 'iam',
            op_name: 'list_users',
            op_func: async () => {
                throw failure;
            },
            account: { name: 'alice' },
            config_fs: owner_config_fs(OWNER_ACCOUNT_ID, 'alice'),
        })).rejects.toBeInstanceOf(IamError);
        expect(stats.update_iam_account_counters).toHaveBeenCalledWith({
            account_name: 'alice',
            op_name: 'list_users',
            error: 1,
        });
    });

    it('counts an IAM user as owner_name.iam_user_name using the owner account id', async () => {
        const stats = collector();
        const config_fs = owner_config_fs(OWNER_ACCOUNT_ID, 'alice');
        const account = { name: 'bob', owner: OWNER_ACCOUNT_ID };
        await stats.call_op_and_update_stats({
            service: 'iam',
            op_name: 'list_users',
            op_func: async () => {
                throw new Error('failed');
            },
            account,
            config_fs,
        }).catch(() => undefined);
        await stats.call_op_and_update_stats({
            service: 'iam',
            op_name: 'list_users',
            op_func: async () => 'listed',
            account,
            config_fs,
        });
        expect(config_fs.get_identity_by_id_and_stat_file).toHaveBeenCalledWith(
            OWNER_ACCOUNT_ID,
            expect.anything(),
            expect.objectContaining({ show_secrets: false, decrypt_secret_key: false }),
        );
        expect(stats.update_iam_account_counters).toHaveBeenNthCalledWith(1, {
            account_name: 'alice.bob',
            op_name: 'list_users',
            error: 1,
        });
        expect(stats.update_iam_account_counters).toHaveBeenNthCalledWith(2, {
            account_name: 'alice.bob',
            op_name: 'list_users',
            error: 0,
        });
    });

    it('counts on the IAM user name when the owner id is not in the account cache', async () => {
        const stats = collector();
        const config_fs = owner_config_fs(MISSING_OWNER_ACCOUNT_ID);
        await stats.call_op_and_update_stats({
            service: 'iam',
            op_name: 'list_users',
            op_func: async () => {
                throw new Error('failed');
            },
            account: { name: new SensitiveString('bob'), owner: MISSING_OWNER_ACCOUNT_ID },
            config_fs,
        }).catch(() => undefined);
        expect(config_fs.get_identity_by_id_and_stat_file).toHaveBeenCalledWith(
            MISSING_OWNER_ACCOUNT_ID,
            expect.anything(),
            expect.objectContaining({ show_secrets: false, decrypt_secret_key: false }),
        );
        expect(stats.update_iam_account_counters).toHaveBeenCalledWith({
            account_name: 'bob',
            op_name: 'list_users',
            error: 1,
        });
    });

    it('does not count an IAM operation without an account or outside non-containerized mode', async () => {
        const stats = collector();
        await stats.call_op_and_update_stats({
            service: 'iam',
            op_name: 'list_users',
            op_func: async () => 'listed',
            config_fs: owner_config_fs(OWNER_ACCOUNT_ID, 'alice'),
        });
        await stats.call_op_and_update_stats({
            service: 'iam',
            op_name: 'list_users',
            op_func: async () => 'listed',
            account: { name: 'alice' },
        });
        expect(stats.update_ops_counters).toHaveBeenCalledTimes(2);
        expect(stats.update_iam_account_counters).not.toHaveBeenCalled();
    });

    it('does not count S3 operations as IAM account counters', async () => {
        const stats = collector();
        await stats.call_op_and_update_stats({
            op_name: 'list_objects',
            op_func: async () => 'objects',
            account: { name: 'alice' },
            config_fs: owner_config_fs(OWNER_ACCOUNT_ID, 'alice'),
        });
        expect(stats.update_ops_counters).toHaveBeenCalledWith(expect.objectContaining({
            stats_type: 'op_stats',
            op_name: 'list_objects',
        }));
        expect(stats.update_iam_account_counters).not.toHaveBeenCalled();
    });

    it('swallows account-counter errors so the operation still completes', async () => {
        const stats = collector();
        stats.update_iam_account_counters.mockImplementation(() => {
            throw new Error('stats down');
        });
        await expect(stats.call_op_and_update_stats({
            service: 'iam',
            op_name: 'list_users',
            op_func: async () => 'listed',
            account: { name: 'alice' },
            config_fs: owner_config_fs(OWNER_ACCOUNT_ID, 'alice'),
        })).resolves.toBe('listed');
    });
});

describe('AccountSDK IAM stats', () => {

    it('passes the requesting account and config_fs into call_op_and_update_stats', async () => {
        const config_fs = owner_config_fs(OWNER_ACCOUNT_ID, 'alice');
        const account = { name: 'bob', owner: OWNER_ACCOUNT_ID };
        const stats = {
            call_op_and_update_stats: jest.fn(async ({ op_func }) => op_func()),
        };
        const sdk = account_sdk({ account, config_fs, stats });
        await expect(sdk.list_users({})).resolves.toBe('listed');
        expect(stats.call_op_and_update_stats).toHaveBeenCalledWith(expect.objectContaining({
            service: 'iam',
            op_name: 'list_users',
            account,
            config_fs,
        }));
    });

    it('omits config_fs outside non-containerized mode', async () => {
        const config_fs = owner_config_fs(OWNER_ACCOUNT_ID, 'alice');
        const stats = {
            call_op_and_update_stats: jest.fn(async ({ op_func }) => op_func()),
        };
        const sdk = account_sdk({
            account: { name: 'alice' },
            config_fs,
            stats,
            nsfs: false,
        });
        await sdk.list_users({});
        expect(stats.call_op_and_update_stats).toHaveBeenCalledWith(expect.objectContaining({
            service: 'iam',
            op_name: 'list_users',
            config_fs: undefined,
        }));
    });
});

describe('iam_rest unauthenticated failure', () => {

    it('does not count a request rejected before an account is loaded', async () => {
        const updates = [];
        const req = {
            method: 'POST',
            originalUrl: '/',
            headers: {},
            request_id: 'req-1',
            object_sdk: { nsfs_config_root: '/cfg' },
            account_sdk: {
                stats: {
                    update_iam_account_counters(params) {
                        updates.push(params);
                    },
                },
            },
        };
        const res = {
            statusCode: 0,
            headersSent: false,
            setHeader: jest.fn(),
            end() {
                this.headersSent = true;
            },
        };
        await iam_rest(req, res);
        expect(updates).toEqual([]);
        expect(res.statusCode).toBeGreaterThanOrEqual(400);
    });
});
