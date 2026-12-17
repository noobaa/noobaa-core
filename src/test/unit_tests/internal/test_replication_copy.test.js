/* Copyright (C) 2026 NooBaa */
'use strict';

// Covers replication_utils.copy_keys_diff - the single data-moving loop the replication server runs,
// whichever S3 connection it picks (the endpoint pods, or the executor's own local endpoint). The copy
// runs through noobaa_con.copyObject, so it gets what the S3 handler gives (auth, bucket logging,
// notifications, stats).
// Version-id rule: a key with a single version is copied as the current object (no versionId);
// a key with multiple versions is copied oldest-first, each by its versionId.
// Also covers replication_utils.copy_objects, which always asks the replication server to copy over RPC
// (the server selects the connection).

process.env.DISABLE_INIT_RANDOM_SEED = 'true';

jest.mock('../../../util/debug_module', () => () => ({
    set_module_level: () => undefined,
    log0: () => undefined,
    log1: () => undefined,
    log2: () => undefined,
    warn: () => undefined,
    error: () => undefined,
}));
jest.mock('../../../server/system_services/replication_store', () => ({
    instance: () => ({ get_all_replication_configs: jest.fn() }),
}));
jest.mock('../../../server/analytic_services/prometheus_reporting', () => ({ get_core_report: () => ({}) }));
jest.mock('../../../server/system_services/system_store', () => ({
    get_instance: () => ({ data: { systems: [{ _id: 'sys1', owner: { _id: 'owner1' } }] } }),
}));
// copy_keys_diff doesn't use auth_server; mock it so the real one (and the config file-watcher it
// loads) stays out of this unit test.
jest.mock('../../../server/common_services/auth_server', () => ({ make_auth_token: () => ({}) }));

const SensitiveString = require('../../../util/sensitive_string');
const u = require('../../../server/utils/replication_utils');

const SRC = new SensitiveString('src-bucket');
const DST = new SensitiveString('dst-bucket');

describe('replication_utils.copy_keys_diff', () => {

    const make_con = () => {
        const calls = [];
        return { calls, copyObject: jest.fn(async params => { calls.push(params); }) };
    };
    const copy = (con, keys_diff_map) => u.copy_keys_diff(SRC, DST, keys_diff_map, { noobaa_con: con });

    it('copies a single-version key as the current object (no versionId) and counts it', async () => {
        const con = make_con();
        const res = await copy(con, { key1: [{ Size: 7 }] });
        expect(con.copyObject).toHaveBeenCalledTimes(1);
        expect(con.calls[0]).toEqual({ Bucket: 'dst-bucket', CopySource: '/src-bucket/key1', Key: 'key1' });
        expect(res).toEqual({ num_of_objects: 1, size_of_objects: 7 });
    });

    it('omits the versionId for a single version even when it has a VersionId (length-based rule)', async () => {
        const con = make_con();
        await copy(con, { key1: [{ VersionId: 'v1', Size: 3 }] });
        expect(con.calls[0].CopySource).toBe('/src-bucket/key1');
    });

    it('prefers ContentLength over Size for sizing', async () => {
        const con = make_con();
        const res = await copy(con, { key1: [{ ContentLength: 10, Size: 999 }] });
        expect(res).toEqual({ num_of_objects: 1, size_of_objects: 10 });
    });

    it('copies the oldest version first for a multi-version key and sums sizes', async () => {
        const con = make_con();
        // ListObjectVersions returns newest first - the loop must replicate oldest first.
        const res = await copy(con, { key1: [
            { VersionId: 'v3', Size: 3 },
            { VersionId: 'v2', Size: 2 },
            { VersionId: 'v1', Size: 1 },
        ] });
        expect(con.calls.map(c => c.CopySource)).toEqual([
            '/src-bucket/key1?versionId=v1',
            '/src-bucket/key1?versionId=v2',
            '/src-bucket/key1?versionId=v3',
        ]);
        expect(res).toEqual({ num_of_objects: 3, size_of_objects: 6 });
    });

    it('stops at the first failed version in a multi-version key, leaving a contiguous oldest-prefix', async () => {
        const con = make_con();
        // Oldest-first: v1 copies, v2 fails, v3 must NOT be attempted - copying it would bury the v2 gap behind a
        // newer version where later scans (which diff only above the newest matching ETag) could not re-find it.
        con.copyObject.mockImplementation(async params => {
            if (params.CopySource.endsWith('versionId=v2')) throw new Error('boom');
            con.calls.push(params);
        });
        const res = await copy(con, { key1: [
            { VersionId: 'v3', Size: 3 },
            { VersionId: 'v2', Size: 2 },
            { VersionId: 'v1', Size: 1 },
        ] });
        // v1 and v2 are attempted, v3 is not (the loop breaks on v2's failure).
        expect(con.copyObject.mock.calls.map(c => c[0].CopySource)).toEqual([
            '/src-bucket/key1?versionId=v1',
            '/src-bucket/key1?versionId=v2',
        ]);
        expect(con.calls.map(c => c.CopySource)).toEqual(['/src-bucket/key1?versionId=v1']);
        expect(res).toEqual({ num_of_objects: 1, size_of_objects: 1 });
    });

    it('url-encodes the source key', async () => {
        const con = make_con();
        await copy(con, { 'dir/my key': [{ Size: 1 }] });
        expect(con.calls[0].CopySource).toBe('/src-bucket/dir/my%20key');
    });

    it('swallows per-object copy errors and does not count failed objects', async () => {
        const con = make_con();
        con.copyObject.mockImplementation(async params => {
            if (params.Key === 'bad') throw new Error('boom');
            con.calls.push(params);
        });
        const res = await copy(con, { good: [{ Size: 4 }], bad: [{ Size: 5 }] });
        expect(res).toEqual({ num_of_objects: 1, size_of_objects: 4 });
    });

    it('returns zeros for an empty keys_diff_map', async () => {
        const con = make_con();
        const res = await copy(con, {});
        expect(con.copyObject).not.toHaveBeenCalled();
        expect(res).toEqual({ num_of_objects: 0, size_of_objects: 0 });
    });
});

describe('replication_utils.copy_objects', () => {
    const KEYS = { key1: [{ Size: 7 }] };
    const semaphore = { surround_count: (_count, func) => func() };
    const make_client = () => ({ replication: { copy_objects: jest.fn(async () => ({ num_of_objects: 1, size_of_objects: 7 })) } });

    it('asks the replication server to copy over RPC and returns its result', async () => {
        const client = make_client();
        const res = await u.copy_objects(semaphore, client, 'MIX', SRC, DST, KEYS, undefined);
        expect(client.replication.copy_objects).toHaveBeenCalledTimes(1);
        expect(client.replication.copy_objects).toHaveBeenCalledWith(
            expect.objectContaining({ copy_type: 'MIX', src_bucket_name: SRC, dst_bucket_name: DST, keys_diff_map: KEYS }),
            expect.anything(),
        );
        expect(res).toEqual({ num_of_objects: 1, size_of_objects: 7 });
    });

    it('does not call the replication server when the diff is empty', async () => {
        const client = make_client();
        const res = await u.copy_objects(semaphore, client, 'MIX', SRC, DST, {}, undefined);
        expect(client.replication.copy_objects).not.toHaveBeenCalled();
        expect(res).toEqual({ num_of_objects: 0, size_of_objects: 0 });
    });
});
