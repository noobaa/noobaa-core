/* Copyright (C) 2026 NooBaa */
'use strict';

const SensitiveString = require('../../../../util/sensitive_string');
const iam_rest = require('../../../../endpoint/iam/iam_rest');

function stats_spy() {
    const updates = [];
    return {
        updates,
        update_iam_account_counters(params) {
            updates.push(params);
        },
    };
}

function nc_req({ account, op_name = 'post_list_users', config_fs, stats = stats_spy() } = {}) {
    return {
        op_name,
        object_sdk: { nsfs_config_root: '/cfg' },
        account_sdk: {
            requesting_account: account,
            stats,
            accountspace: { config_fs },
        },
    };
}

describe('iam_rest.record_iam_account_stat', () => {

    it('counts a successful request on the root account name', async () => {
        const stats = stats_spy();
        const req = nc_req({
            stats,
            account: { name: new SensitiveString('alice') },
        });
        await iam_rest.record_iam_account_stat(req, false);
        expect(stats.updates).toEqual([{ account_name: 'alice', error: 0 }]);
    });

    it('counts a failed request on the root account', async () => {
        const stats = stats_spy();
        const req = nc_req({
            stats,
            account: { name: 'alice' },
        });
        await iam_rest.record_iam_account_stat(req, true);
        expect(stats.updates).toEqual([{ account_name: 'alice', error: 1 }]);
    });

    it('rolls an IAM user call up to the owner root account and caches the name', async () => {
        const stats = stats_spy();
        const get_identity_by_id = jest.fn().mockResolvedValue({ name: new SensitiveString('alice') });
        const account = { name: 'bob', owner: 'owner-1' };
        const config_fs = { get_identity_by_id };
        await iam_rest.record_iam_account_stat(nc_req({ stats, account, config_fs }), true);
        await iam_rest.record_iam_account_stat(nc_req({ stats, account, config_fs }), false);
        expect(get_identity_by_id).toHaveBeenCalledTimes(1);
        expect(stats.updates).toEqual([
            { account_name: 'alice', error: 1 },
            { account_name: 'alice', error: 0 },
        ]);
    });

    it('counts on the caller name when the owner identity is missing', async () => {
        const stats = stats_spy();
        const config_fs = { get_identity_by_id: jest.fn().mockResolvedValue(undefined) };
        const req = nc_req({
            stats,
            config_fs,
            account: { name: 'bob', owner: 'missing-owner' },
        });
        await iam_rest.record_iam_account_stat(req, true);
        expect(stats.updates).toEqual([{ account_name: 'bob', error: 1 }]);
    });

    it('does not count before the account or the operation is known', async () => {
        const stats = stats_spy();
        await iam_rest.record_iam_account_stat(nc_req({ stats, account: undefined }), true);
        await iam_rest.record_iam_account_stat(nc_req({ stats, account: { name: 'alice' }, op_name: '' }), true);
        expect(stats.updates).toEqual([]);
    });

    it('does not count outside non-containerized mode', async () => {
        const stats = stats_spy();
        const req = nc_req({ stats, account: { name: 'alice' } });
        req.object_sdk.nsfs_config_root = '';
        await iam_rest.record_iam_account_stat(req, true);
        expect(stats.updates).toEqual([]);
    });

    it('swallows stats errors so the IAM response still completes', async () => {
        const req = nc_req({
            account: { name: 'alice' },
            stats: {
                update_iam_account_counters() {
                    throw new Error('stats down');
                },
            },
        });
        await expect(iam_rest.record_iam_account_stat(req, true)).resolves.toBeUndefined();
    });
});

describe('iam_rest unauthenticated failure', () => {

    it('does not count a request rejected before an account is loaded', async () => {
        const stats = stats_spy();
        const req = {
            method: 'POST',
            originalUrl: '/',
            headers: {},
            request_id: 'req-1',
            object_sdk: { nsfs_config_root: '/cfg' },
            account_sdk: { stats },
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
        expect(stats.updates).toEqual([]);
        expect(res.statusCode).toBeGreaterThanOrEqual(400);
    });
});
