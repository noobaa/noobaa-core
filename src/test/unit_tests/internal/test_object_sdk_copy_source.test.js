/* Copyright (C) 2026 NooBaa */
'use strict';

const { Readable } = require('stream');

const ObjectSDK = require('../../../sdk/object_sdk');
const NamespaceCache = require('../../../sdk/namespace_cache');
const NamespaceMerge = require('../../../sdk/namespace_merge');
const NamespaceNB = require('../../../sdk/namespace_nb');
const NamespaceS3 = require('../../../sdk/namespace_s3');

function source_namespace(Namespace, version_id) {
    const ns = Object.create(Namespace.prototype);
    ns.get_bucket = () => 'hub';
    ns.read_object_md = jest.fn().mockResolvedValue({ version_id, obj_id: 'id', size: 8, tag_count: 1 });
    ns.read_object_stream = jest.fn().mockResolvedValue(Readable.from(['contents']));
    ns.get_object_tagging = jest.fn().mockResolvedValue({ tagging: [{ key: 'key', value: 'value' }] });
    return ns;
}

async function prepare_copy(source_ns, copy_source, server_side = false) {
    const sdk = Object.create(ObjectSDK.prototype);
    sdk._get_bucket_namespace = async () => source_ns;
    const target_ns = {
        get_write_resource: () => target_ns,
        is_server_side_copy: () => server_side,
    };
    const params = { copy_source: { bucket: 'source', key: 'key', ...copy_source }, tagging_copy: true };
    await sdk.fix_copy_source_params(params, target_ns);
    return params;
}

describe('ObjectSDK copy source versions', () => {
    it.each([
        ['S3 without a metadata version', NamespaceS3, 'old', undefined],
        ['S3 with a null version', NamespaceS3, 'null', undefined],
        ['S3 without a requested version', NamespaceS3, undefined, 'current'],
        ['cache with a requested version', NamespaceCache, 'old', undefined],
        ['cache without a requested version', NamespaceCache, undefined, 'current'],
    ])('keeps the requested stream and tagging version for %s', async (name, Namespace, requested, reported) => {
        const ns = source_namespace(Namespace, reported);
        const params = await prepare_copy(ns, requested === undefined ? {} : { version_id: requested });
        expect(ns.read_object_stream.mock.calls[0][0].version_id).toBe(requested);
        expect(ns.get_object_tagging.mock.calls[0][0].version_id).toBe(requested);
        expect(params.tagging).toEqual([{ key: 'key', value: 'value' }]);
    });

    it('uses the S3 namespace selected by a merge source', async () => {
        const ns = source_namespace(NamespaceS3, undefined);
        const merge = new NamespaceMerge({ namespaces: { read_resources: [ns] }, active_triggers: undefined });
        await prepare_copy(merge, { version_id: 'old' });
        expect(ns.read_object_stream.mock.calls[0][0].version_id).toBe('old');
        expect(ns.get_object_tagging.mock.calls[0][0].version_id).toBe('old');
    });

    it('reads data and tags from the same namespace of a merge source', async () => {
        const stale = source_namespace(NamespaceS3, 'stale');
        const latest = source_namespace(NamespaceS3, 'latest');
        stale.read_object_md.mockResolvedValue({ size: 8, tag_count: 1, create_time: 1 });
        latest.read_object_md.mockResolvedValue({ size: 8, tag_count: 1, create_time: 2 });
        stale.get_object_tagging.mockResolvedValue({ tagging: [{ key: 'key', value: 'stale' }] });
        const merge = new NamespaceMerge({ namespaces: { read_resources: [stale, latest] }, active_triggers: undefined });
        const params = await prepare_copy(merge, {});
        expect(latest.read_object_stream).toHaveBeenCalledTimes(1);
        expect(stale.read_object_stream).not.toHaveBeenCalled();
        expect(params.tagging).toEqual([{ key: 'key', value: 'value' }]);
    });

    it('uses the metadata version for server-side copies', async () => {
        const ns = source_namespace(NamespaceS3, 'metadata-version');
        const params = await prepare_copy(ns, { version_id: 'requested' }, true);
        expect(params.copy_source).toEqual({ bucket: 'hub', key: 'key', obj_id: 'id', version_id: 'metadata-version' });
        expect(ns.read_object_stream).not.toHaveBeenCalled();
    });

    it('uses the metadata version for NooBaa stream copies', async () => {
        const ns = source_namespace(NamespaceNB, 'metadata-version');
        await prepare_copy(ns, { version_id: 'requested' });
        expect(ns.read_object_stream.mock.calls[0][0].version_id).toBe('metadata-version');
        expect(ns.get_object_tagging.mock.calls[0][0].version_id).toBe('metadata-version');
    });
});
