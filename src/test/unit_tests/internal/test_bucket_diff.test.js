/* Copyright (C) 2023 NooBaa */
/* eslint-disable max-lines-per-function */
/* eslint max-lines: ['error', 2650] */
'use strict';

// disabling init_rand_seed as it takes longer than the actual test execution
process.env.DISABLE_INIT_RANDOM_SEED = "true";

const config = require('../../../../config');
const { BucketDiff } = require('../../../server/utils/bucket_diff.js');
const replication_utils = require('../../../server/utils/replication_utils.js');

// @ts-ignore
const mock_fn = jest.fn();
const mock_fn2 = jest.fn();


describe('fail on improper constructor call', () => {
    it('should fail when there is no connection and no s3_params', () => {
        const params = {
            first_bucket: 'first-bucket',
            second_bucket: 'second-bucket',
            version: true,
            for_replication: false,
            for_deletion: false,
        };
        expect(() => new BucketDiff(params)).toThrow('Expected s3_params');
    });
});

describe('BucketDiff', () => {
    describe('get_objects', () => {
        describe('get_objects with version', () => {
            let bucketDiff;
            let response;
            let expected;
            beforeEach(() => {
                const s3_params = {
                    credentials: {
                        accessKeyId: 'YOUR_ACCESS_KEY_ID',
                        secretAccessKey: 'YOUR_SECRET_ACCESS_KEY',
                    },
                };
                bucketDiff = new BucketDiff({
                    first_bucket: 'first-bucket',
                    second_bucket: 'second-bucket',
                    version: true,
                    s3_params: s3_params,
                    for_replication: false,
                    for_deletion: false,
                });
            });
            describe('multiple key names', () => {
                beforeEach(() => {
                    response = {
                        Versions: [
                            { ETag: 'etag1', Size: 24599, Key: '1', VersionId: 'v1.1', IsLatest: true, },
                            { ETag: 'etag1', Size: 89317, Key: '1', VersionId: 'v1.2', IsLatest: false, },
                            { ETag: 'etag1', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
                            { ETag: 'etag2', Size: 24599, Key: '2', VersionId: 'v2', IsLatest: true, },
                            { ETag: 'etag3', Size: 24599, Key: '3', VersionId: 'v3', IsLatest: true, },
                            { ETag: 'etag4', Size: 24599, Key: '4', VersionId: 'v4', IsLatest: true, },
                        ],
                        DeleteMarkers: [],
                    };
                    expected = {
                        "1": [
                            { ETag: 'etag1', Size: 24599, Key: '1', VersionId: 'v1.1', IsLatest: true, },
                            { ETag: 'etag1', Size: 89317, Key: '1', VersionId: 'v1.2', IsLatest: false, },
                            { ETag: 'etag1', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
                        ],
                        "2": [{ ETag: 'etag2', Size: 24599, Key: '2', VersionId: 'v2', IsLatest: true, }],
                        "3": [{ ETag: 'etag3', Size: 24599, Key: '3', VersionId: 'v3', IsLatest: true, }],

                    };
                });
                it('list truncated - should return bucket contents minus last key and continuation token as the last returned key name', async () => {
                    response.IsTruncated = true;
                    response.NextContinuationToken = '3';
                    // Mocking the _list_objects method to return a response
                    bucketDiff._list_objects = mock_fn.mockResolvedValue(response);
                    const result = await bucketDiff.get_objects('bucket-name', '', 100, '');

                    expect(result.bucket_contents_left).toEqual(expected);
                    expect(result.bucket_cont_token).toEqual('3');
                });
                it('list is not truncated - should return bucket contents and continuation token', async () => {
                    response.IsTruncated = false;
                    response.NextContinuationToken = '';
                    // Mocking the _list_objects method to return a response
                    bucketDiff._list_objects = mock_fn.mockResolvedValue(response);
                    const result = await bucketDiff.get_objects('bucket-name', '', 100, '');

                    expected[4] = [{ ETag: 'etag4', Size: 24599, Key: '4', VersionId: 'v4', IsLatest: true, }];
                    expect(result.bucket_contents_left).toEqual(expected);
                    expect(result.bucket_cont_token).toEqual('');
                });
            });
            describe('single key name', () => {
                beforeEach(() => {
                    response = {
                        Versions: [
                            { ETag: 'etag1', Size: 24599, Key: '1', VersionId: 'v1.1', IsLatest: true, },
                            { ETag: 'etag1', Size: 89317, Key: '1', VersionId: 'v1.2', IsLatest: false, },
                            { ETag: 'etag1', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
                        ],
                        DeleteMarkers: [],
                    };
                    expected = {
                        "1": [
                            { ETag: 'etag1', Size: 24599, Key: '1', VersionId: 'v1.1', IsLatest: true, },
                            { ETag: 'etag1', Size: 89317, Key: '1', VersionId: 'v1.2', IsLatest: false, },
                            { ETag: 'etag1', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
                        ],
                    };
                });
                it('list truncated - should return bucket contents and continuation token', async () => {
                    response.IsTruncated = true;
                    response.NextContinuationToken = '1';
                    // Mocking the _list_objects method to return a response
                    bucketDiff._list_objects = mock_fn.mockResolvedValue(response);
                    const result = await bucketDiff.get_objects('bucket-name', '', 100, '');

                    expect(result.bucket_contents_left).toEqual(expected);
                    expect(result.bucket_cont_token).toEqual('1');
                });
                it('list is not truncated - should return bucket contents and continuation token', async () => {
                    response.IsTruncated = false;
                    response.NextContinuationToken = '';
                    // Mocking the _list_objects method to return a response
                    bucketDiff._list_objects = mock_fn.mockResolvedValue(response);
                    const result = await bucketDiff.get_objects('bucket-name', '', 100, '');

                    expect(result.bucket_contents_left).toEqual(expected);
                    expect(result.bucket_cont_token).toEqual('');
                });
            });
            describe('caps versions per key to the latest REPLICATION_MAX_VERSIONS_PER_OBJECT', () => {
                // _cap_versions_per_key caps the computed diff (the copy set), not the listed objects,
                // so the full histories stay available for comparison.
                const original_limit = config.REPLICATION_MAX_VERSIONS_PER_OBJECT;
                afterEach(() => {
                    config.REPLICATION_MAX_VERSIONS_PER_OBJECT = original_limit;
                });
                it('keeps only the latest versions of a key over the limit, others untouched', () => {
                    config.REPLICATION_MAX_VERSIONS_PER_OBJECT = 2;
                    // S3 lists versions newest-first per key, so the first ones are the latest.
                    const keys_diff_map = {
                        "1": [
                            { ETag: 'etag1', Size: 1, Key: '1', VersionId: 'v1.1', IsLatest: true, },
                            { ETag: 'etag1', Size: 1, Key: '1', VersionId: 'v1.2', IsLatest: false, },
                            { ETag: 'etag1', Size: 1, Key: '1', VersionId: 'v1.3', IsLatest: false, },
                        ],
                        "2": [{ ETag: 'etag2', Size: 1, Key: '2', VersionId: 'v2', IsLatest: true, }],
                    };
                    bucketDiff._cap_versions_per_key(keys_diff_map);

                    expect(keys_diff_map).toEqual({
                        "1": [
                            { ETag: 'etag1', Size: 1, Key: '1', VersionId: 'v1.1', IsLatest: true, },
                            { ETag: 'etag1', Size: 1, Key: '1', VersionId: 'v1.2', IsLatest: false, },
                        ],
                        "2": [{ ETag: 'etag2', Size: 1, Key: '2', VersionId: 'v2', IsLatest: true, }],
                    });
                });
                it('does not cap when the limit is 0 (disabled)', () => {
                    config.REPLICATION_MAX_VERSIONS_PER_OBJECT = 0;
                    const keys_diff_map = {
                        "1": [
                            { ETag: 'etag1', Size: 1, Key: '1', VersionId: 'v1.1', IsLatest: true, },
                            { ETag: 'etag1', Size: 1, Key: '1', VersionId: 'v1.2', IsLatest: false, },
                            { ETag: 'etag1', Size: 1, Key: '1', VersionId: 'v1.3', IsLatest: false, },
                        ],
                    };
                    bucketDiff._cap_versions_per_key(keys_diff_map);

                    expect(keys_diff_map['1']).toHaveLength(3);
                });
            });
            describe('latest versions of an object land in a single queue message', () => {
                const original_limit = config.REPLICATION_MAX_VERSIONS_PER_OBJECT;
                afterEach(() => {
                    config.REPLICATION_MAX_VERSIONS_PER_OBJECT = original_limit;
                });
                // The destination is empty, so the whole source becomes the diff and the cap applies to it.
                const diff_params = {
                    prefix: '', max_keys: 1000, current_first_bucket_cont_token: '', current_second_bucket_cont_token: '',
                };
                const with_empty_destination = source_versions => {
                    const pages = {
                        'first-bucket': { Versions: source_versions, DeleteMarkers: [], IsTruncated: false },
                        'second-bucket': { Versions: [], DeleteMarkers: [], IsTruncated: false },
                    };
                    bucketDiff._list_objects = async bucket => pages[bucket];
                };
                it('caps an object over the limit to its latest versions, all in one chunk', async () => {
                    const limit = 100;
                    config.REPLICATION_MAX_VERSIONS_PER_OBJECT = limit;
                    // 150 versions of one object, newest-first as S3 lists them (v0 is the latest).
                    const all_versions = Array.from({ length: 150 }, (_unused, i) => (
                        { ETag: `etag-${i}`, Size: 1, Key: 'obj', VersionId: `v${i}`, IsLatest: i === 0 }
                    ));
                    with_empty_destination(all_versions);

                    const { keys_diff_map } = await bucketDiff.get_buckets_diff(diff_params);

                    // Only the latest 100 versions are in the diff, in order (v0..v99).
                    expect(keys_diff_map.obj).toEqual(all_versions.slice(0, limit));

                    // Chunking keeps the whole object in one message: one chunk, holding exactly those versions.
                    const chunks = replication_utils.chunk_keys_diff_map(
                        keys_diff_map,
                        config.REPLICATION_QUEUE_OBJECTS_PER_MESSAGE,
                        config.REPLICATION_QUEUE_MAX_VERSIONS_PER_MESSAGE,
                    );
                    expect(chunks).toHaveLength(1);
                    expect(Object.keys(chunks[0])).toEqual(['obj']);
                    expect(chunks[0].obj).toEqual(all_versions.slice(0, limit));
                });
                it('two objects over the limit each become their own one-object message', async () => {
                    config.REPLICATION_MAX_VERSIONS_PER_OBJECT = 100;
                    const versions_of = key => Array.from({ length: 500 }, (_unused, i) => (
                        { ETag: `${key}-etag-${i}`, Size: 1, Key: key, VersionId: `${key}-v${i}`, IsLatest: i === 0 }
                    ));
                    with_empty_destination([...versions_of('a'), ...versions_of('b')]);

                    const { keys_diff_map } = await bucketDiff.get_buckets_diff(diff_params);
                    expect(keys_diff_map.a).toHaveLength(100);
                    expect(keys_diff_map.b).toHaveLength(100);

                    const chunks = replication_utils.chunk_keys_diff_map(
                        keys_diff_map,
                        config.REPLICATION_QUEUE_OBJECTS_PER_MESSAGE,
                        config.REPLICATION_QUEUE_MAX_VERSIONS_PER_MESSAGE,
                    );
                    // One object per message (a 100-version key fills a 100-version message on its own).
                    expect(chunks).toHaveLength(2);
                    for (const chunk of chunks) {
                        const keys = Object.keys(chunk);
                        expect(keys).toHaveLength(1);
                        expect(chunk[keys[0]]).toHaveLength(100);
                    }
                });
            });
        });
        describe('get_objects with version for for_deletion enabled', () => {
            let bucketDiff;
            let response;
            let expected;
            beforeEach(() => {
                const s3_params = {
                    credentials: {
                        accessKeyId: 'YOUR_ACCESS_KEY_ID',
                        secretAccessKey: 'YOUR_SECRET_ACCESS_KEY',
                    },
                };
                bucketDiff = new BucketDiff({
                    first_bucket: 'first-bucket',
                    second_bucket: 'second-bucket',
                    version: true,
                    s3_params: s3_params,
                    for_replication: false,
                    for_deletion: true,
                });
            });
            describe('multiple key names', () => {
                beforeEach(() => {
                    response = {
                        Versions: [],
                        DeleteMarkers: [
                            { Key: '1', VersionId: 'v1.3', IsLatest: true, LastModified: '2022-02-29T10:45:00.000Z', },
                            { Key: '1', VersionId: 'v1.2', IsLatest: false, LastModified: '2022-02-28T10:45:00.000Z', },
                            { Key: '1', VersionId: 'v1.1', IsLatest: false, LastModified: '2022-02-27T10:45:00.000Z', },
                            { Key: '2', VersionId: 'v2', IsLatest: true, LastModified: '2022-02-27T10:45:00.000Z', },
                            { Key: '3', VersionId: 'v3', IsLatest: true, LastModified: '2022-02-27T10:45:00.000Z', },
                            { Key: '4', VersionId: 'v4', IsLatest: true, LastModified: '2022-02-27T10:45:00.000Z', },
                        ],
                    };
                    expected = {
                        "1": [
                            { Key: '1', VersionId: 'v1.3', IsLatest: true, LastModified: '2022-02-29T10:45:00.000Z', },
                            { Key: '1', VersionId: 'v1.2', IsLatest: false, LastModified: '2022-02-28T10:45:00.000Z', },
                            { Key: '1', VersionId: 'v1.1', IsLatest: false, LastModified: '2022-02-27T10:45:00.000Z', },
                        ],
                        "2": [{ Key: '2', VersionId: 'v2', IsLatest: true, LastModified: '2022-02-27T10:45:00.000Z', }],
                        "3": [{ Key: '3', VersionId: 'v3', IsLatest: true, LastModified: '2022-02-27T10:45:00.000Z', }],
                    };
                });
                it('list truncated - should return bucket contents minus last key and continuation token as the last returned key name', async () => {
                    response.IsTruncated = true;
                    response.NextContinuationToken = '3';
                    // Mocking the _list_objects method to return a response
                    bucketDiff._list_objects = mock_fn.mockResolvedValue(response);
                    const result = await bucketDiff.get_objects('bucket-name', '', 100, '');
                    expect(result.bucket_contents_left).toEqual(expected);
                    expect(result.bucket_cont_token).toEqual('3');
                });
                it('list is not truncated - should return bucket contents and continuation token', async () => {
                    response.IsTruncated = false;
                    response.NextContinuationToken = '';
                    // Mocking the _list_objects method to return a response
                    bucketDiff._list_objects = mock_fn.mockResolvedValue(response);
                    const result = await bucketDiff.get_objects('bucket-name', '', 100, '');

                    expected[4] = [{ Key: '4', VersionId: 'v4', IsLatest: true, LastModified: '2022-02-27T10:45:00.000Z', }];
                    expect(result.bucket_contents_left).toEqual(expected);
                    expect(result.bucket_cont_token).toEqual('');
                });
            });
            describe('single key name', () => {
                beforeEach(() => {
                    response = {
                        Versions: [],
                        DeleteMarkers: [
                            { Key: '1', VersionId: 'v1.3', IsLatest: true, LastModified: '2022-02-29T10:45:00.000Z', },
                            { Key: '1', VersionId: 'v1.2', IsLatest: false, LastModified: '2022-02-28T10:45:00.000Z', },
                            { Key: '1', VersionId: 'v1.1', IsLatest: false, LastModified: '2022-02-27T10:45:00.000Z', },
                        ],
                    };
                    expected = {
                        "1": [
                            { Key: '1', VersionId: 'v1.3', IsLatest: true, LastModified: '2022-02-29T10:45:00.000Z', },
                            { Key: '1', VersionId: 'v1.2', IsLatest: false, LastModified: '2022-02-28T10:45:00.000Z', },
                            { Key: '1', VersionId: 'v1.1', IsLatest: false, LastModified: '2022-02-27T10:45:00.000Z', },
                        ],
                    };
                });
                it('list truncated - should return bucket contents and continuation token', async () => {
                    response.IsTruncated = true;
                    response.NextContinuationToken = '1';
                    // Mocking the _list_objects method to return a response
                    bucketDiff._list_objects = mock_fn.mockResolvedValue(response);
                    const result = await bucketDiff.get_objects('bucket-name', '', 100, '');

                    expect(result.bucket_contents_left).toEqual(expected);
                    expect(result.bucket_cont_token).toEqual('1');
                });
                it('list is not truncated - should return bucket contents and continuation token', async () => {
                    response.IsTruncated = false;
                    response.NextContinuationToken = '';
                    // Mocking the _list_objects method to return a response
                    bucketDiff._list_objects = mock_fn.mockResolvedValue(response);
                    const result = await bucketDiff.get_objects('bucket-name', '', 100, '');

                    expect(result.bucket_contents_left).toEqual(expected);
                    expect(result.bucket_cont_token).toEqual('');
                });
            });
        });
        describe('get_objects without version', () => {
            let bucketDiff;
            let response;
            let expected;
            beforeEach(() => {
                const s3_params = {
                    credentials: {
                        accessKeyId: 'YOUR_ACCESS_KEY_ID',
                        secretAccessKey: 'YOUR_SECRET_ACCESS_KEY',
                    },
                };
                bucketDiff = new BucketDiff({
                    first_bucket: 'first-bucket',
                    second_bucket: 'second-bucket',
                    version: false,
                    s3_params: s3_params,
                    for_replication: false,
                    for_deletion: false,
                });
                response = {
                    Contents: [
                        { Key: 'key1', Size: 100 },
                        { Key: 'key2', Size: 200 }
                    ],
                };
                expected = {
                    key1: [{ Key: 'key1', Size: 100 }],
                    key2: [{ Key: 'key2', Size: 200 }]
                };
            });
            it('list truncated - should return bucket contents and continuation token', async () => {
                response.IsTruncated = true;
                response.NextContinuationToken = 'next-token';
                // Mocking the _list_objects method to return a response
                bucketDiff._list_objects = mock_fn.mockResolvedValue(response);
                const result = await bucketDiff.get_objects('bucket-name', '', 100, '');

                expect(result.bucket_contents_left).toEqual(expected);
                expect(result.bucket_cont_token).toEqual('next-token');
            });
            it('list is not truncated - should return bucket contents and continuation token', async () => {
                response.IsTruncated = false;
                response.NextContinuationToken = '';
                // Mocking the _list_objects method to return a response
                bucketDiff._list_objects = mock_fn.mockResolvedValue(response);
                const result = await bucketDiff.get_objects('bucket-name', '', 100, '');

                expect(result.bucket_contents_left).toEqual(expected);
                expect(result.bucket_cont_token).toEqual('');
            });
        });
    });

    describe('_process_keys_out_of_range', () => {
        let ans;
        let bucketDiff;
        beforeEach(() => {
            ans = {
                keys_diff_map: {},
                keep_listing_second_bucket: false,
            };
            const s3_params = {
                credentials: {
                    accessKeyId: 'YOUR_ACCESS_KEY_ID',
                    secretAccessKey: 'YOUR_SECRET_ACCESS_KEY',
                },
            };
            bucketDiff = new BucketDiff({
                first_bucket: 'first-bucket',
                second_bucket: 'second-bucket',
                version: false,
                s3_params: s3_params,
                for_replication: false,
                for_deletion: false,
            });
        });

        it('should update keys_diff_map , clean keys_contents_left and return true when second bucket list is empty', () => {

            ans.keys_contents_left = {
                "1": [{ ETag: "etag1", Key: "1", Size: 100 }],
                "2": [{ ETag: "etag2", Key: "2", Size: 200 }]
            };
            const second_bucket_keys = {};

            const stop_compare = bucketDiff._process_keys_out_of_range(ans, second_bucket_keys);

            expect(stop_compare).toBe(true);
            expect(ans.keys_diff_map).toEqual({
                "1": [{ ETag: "etag1", Key: "1", Size: 100 }],
                "2": [{ ETag: "etag2", Key: "2", Size: 200 }]
            });
            expect(ans.keys_contents_left).toEqual({});
        });

        it('should update keys_diff_map , clean keys_contents_left and return true when all keys in first bucket are lexicographic smaller', () => {
            ans.keys_contents_left = {
                "1": [{ ETag: "etag1", Key: "1", Size: 100 }],
                "2": [{ ETag: "etag2", Key: "2", Size: 200 }]
            };
            const second_bucket_keys = {
                "3": [{ ETag: "etag3", Key: "3", Size: 300 }],
                "4": [{ ETag: "etag4", Key: "4", Size: 400 }]
            };

            const stop_compare = bucketDiff._process_keys_out_of_range(ans, second_bucket_keys);

            expect(stop_compare).toBe(true);
            expect(ans.keys_diff_map).toEqual({
                "1": [{ ETag: "etag1", Key: "1", Size: 100 }],
                "2": [{ ETag: "etag2", Key: "2", Size: 200 }]
            });
            expect(ans.keys_contents_left).toEqual({});
        });

        it('should retain ans and return false when keys in first bucket are not lexicographic smaller', () => {
            ans.keys_contents_left = {
                "3": [{ ETag: "etag3", Key: "3", Size: 300 }],
                "4": [{ ETag: "etag4", Key: "4", Size: 400 }]
            };
            const second_bucket_keys = {
                "1": [{ ETag: "etag1", Key: "1", Size: 100 }],
                "2": [{ ETag: "etag2", Key: "2", Size: 200 }]
            };

            const stop_compare = bucketDiff._process_keys_out_of_range(ans, second_bucket_keys);

            expect(stop_compare).toBe(false);
            expect(ans.keys_diff_map).toEqual({});
            expect(ans.keys_contents_left).toEqual({
                "3": [{ ETag: "etag3", Key: "3", Size: 300 }],
                "4": [{ ETag: "etag4", Key: "4", Size: 400 }]
            });
        });
    });

});


describe('_process_keys_in_range with version', () => {
    let ans;
    let bucketDiff;
    let second_bucket_cont_token;
    beforeEach(() => {
        const s3_params = {
            credentials: {
                accessKeyId: 'YOUR_ACCESS_KEY_ID',
                secretAccessKey: 'YOUR_SECRET_ACCESS_KEY',
            },
        };
        bucketDiff = new BucketDiff({
            first_bucket: 'first-bucket',
            second_bucket: 'second-bucket',
            version: true,
            s3_params: s3_params,
            for_replication: false,
            for_deletion: false,
        });

        ans = {
            keys_diff_map: {},
            keep_listing_second_bucket: false,
        };
        second_bucket_cont_token = '';
        const metadata = {
            Metadata: {
                custom_key: "metadata",
            }
        };
        mock_fn2.mockRestore();
        replication_utils.get_object_md = mock_fn2.mockReturnValueOnce(metadata).mockReturnValueOnce(metadata);
    });

    it('case 3: should update keys_diff_map and keys_contents_left when etag appear only once in earlier version', async () => {
        ans.keys_contents_left = {
            "1": [
                { ETag: 'etag1.1', Size: 24599, Key: '1', VersionId: 'v1.1', IsLatest: true, },
                { ETag: 'etag1.2', Size: 89317, Key: '1', VersionId: 'v1.2', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
            ],
            "2": [{ ETag: 'etag2', Size: 24599, Key: '2', VersionId: 'v2', IsLatest: true, }],
        };
        const second_bucket_keys = {
            "1": [{ ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, }, ],
            "2": [{ ETag: 'etag2', Size: 24599, Key: '2', VersionId: 'v2', IsLatest: true, }],
        };

        const result = await bucketDiff._process_keys_in_range(ans, second_bucket_keys, second_bucket_cont_token);

        expect(result).toEqual({
            keys_diff_map: {
                "1": [
                    { ETag: 'etag1.1', Size: 24599, Key: '1', VersionId: 'v1.1', IsLatest: true, },
                    { ETag: 'etag1.2', Size: 89317, Key: '1', VersionId: 'v1.2', IsLatest: false, }
                ]
            },
            keys_contents_left: {},
            keep_listing_second_bucket: false,
        });
    });

    it('recovers a partially-copied versioned key: destination holds only the oldest version, diff re-enqueues the newer versions and not the copied one', async () => {
        // copy_keys_diff copied v1, failed on v2, and stopped before v3 (fail-fast break), so the destination
        // holds only v1. The next scan must re-enqueue v2 and v3 in order and must NOT re-copy v1.
        const v3 = { ETag: 'etag-v3', Size: 3, Key: '1', VersionId: 'v3', IsLatest: true };
        const v2 = { ETag: 'etag-v2', Size: 2, Key: '1', VersionId: 'v2', IsLatest: false };
        const v1 = { ETag: 'etag-v1', Size: 1, Key: '1', VersionId: 'v1', IsLatest: false };
        ans.keys_contents_left = { "1": [v3, v2, v1] };
        const result = await bucketDiff._process_keys_in_range(
            ans, { "1": [{ ...v1, IsLatest: true }] }, second_bucket_cont_token);
        expect(result).toEqual(
            { keys_diff_map: { "1": [v3, v2] }, keys_contents_left: {}, keep_listing_second_bucket: false });
    });

    it('case 3: should not update keys_diff_map when etag (not in pos 0) appear only once in the latest version', async () => {
        ans.keys_contents_left = {
            "1": [
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: true, },
                { ETag: 'etag1.2', Size: 89317, Key: '1', VersionId: 'v1.2', IsLatest: false, },
                { ETag: 'etag1.1', Size: 24599, Key: '1', VersionId: 'v1.1', IsLatest: false, },
            ],
            "2": [{ ETag: 'etag2', Size: 24599, Key: '2', VersionId: 'v2', IsLatest: true, }],
            "3": [{ ETag: 'etag3', Size: 24599, Key: '3', VersionId: 'v3', IsLatest: true, }],

        };
        const second_bucket_keys = {
            "1": [
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: true, },
                { ETag: 'etag1.4', Size: 24599, Key: '1', VersionId: 'v1.4', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
            ],
            "2": [{ ETag: 'etag2', Size: 24599, Key: '2', VersionId: 'v2', IsLatest: true, }],
            "3": [{ ETag: 'etag3', Size: 24599, Key: '3', VersionId: 'v3', IsLatest: true, }],
        };

        const result = await bucketDiff._process_keys_in_range(ans, second_bucket_keys, second_bucket_cont_token);

        expect(result).toEqual({
            keys_diff_map: {},
            keys_contents_left: {},
            keep_listing_second_bucket: false,
        });
    });

    it('case 3: should update keys_diff_map when etag (not in pos 0) appear only once in the not in the latest version', async () => {
        ans.keys_contents_left = {
            "1": [
                { ETag: 'etag1.6', Size: 89317, Key: '1', VersionId: 'v1.6', IsLatest: true, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
                { ETag: 'etag1.2', Size: 89317, Key: '1', VersionId: 'v1.2', IsLatest: false, },
                { ETag: 'etag1.1', Size: 24599, Key: '1', VersionId: 'v1.1', IsLatest: false, },
            ],
            "2": [{ ETag: 'etag2', Size: 24599, Key: '2', VersionId: 'v2', IsLatest: true, }],
            "3": [{ ETag: 'etag3', Size: 24599, Key: '3', VersionId: 'v3', IsLatest: true, }],

        };
        const second_bucket_keys = {
            "1": [
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: true, },
                { ETag: 'etag1.4', Size: 24599, Key: '1', VersionId: 'v1.4', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
            ],
            "2": [{ ETag: 'etag2', Size: 24599, Key: '2', VersionId: 'v2', IsLatest: true, }],
            "3": [{ ETag: 'etag3', Size: 24599, Key: '3', VersionId: 'v3', IsLatest: true, }],
        };

        const result = await bucketDiff._process_keys_in_range(ans, second_bucket_keys, second_bucket_cont_token);

        expect(result).toEqual({
            keys_diff_map: {
                "1": [
                    { ETag: 'etag1.6', Size: 89317, Key: '1', VersionId: 'v1.6', IsLatest: true, },
                ]
            },
            keys_contents_left: {},
            keep_listing_second_bucket: false,
        });
    });

    it('case 3: should update keys_diff_map when non of the etag appear in the second bucket', async () => {
        ans.keys_contents_left = {
            "1": [
                { ETag: 'etag1.8', Size: 89317, Key: '1', VersionId: 'v1.8', IsLatest: true, },
                { ETag: 'etag1.7', Size: 89317, Key: '1', VersionId: 'v1.7', IsLatest: false, },
                { ETag: 'etag1.6', Size: 89317, Key: '1', VersionId: 'v1.6', IsLatest: false, },
            ],
            "2": [{ ETag: 'etag2', Size: 24599, Key: '2', VersionId: 'v2', IsLatest: true, }],
            "3": [{ ETag: 'etag3', Size: 24599, Key: '3', VersionId: 'v3', IsLatest: true, }],

        };
        const second_bucket_keys = {
            "1": [
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: true, },
                { ETag: 'etag1.4', Size: 24599, Key: '1', VersionId: 'v1.4', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
            ],
            "2": [{ ETag: 'etag2', Size: 24599, Key: '2', VersionId: 'v2', IsLatest: true, }],
            "3": [{ ETag: 'etag3', Size: 24599, Key: '3', VersionId: 'v3', IsLatest: true, }],
        };

        const result = await bucketDiff._process_keys_in_range(ans, second_bucket_keys, second_bucket_cont_token);

        expect(result).toEqual({
            keys_diff_map: {
                "1": [
                    { ETag: 'etag1.8', Size: 89317, Key: '1', VersionId: 'v1.8', IsLatest: true, },
                    { ETag: 'etag1.7', Size: 89317, Key: '1', VersionId: 'v1.7', IsLatest: false, },
                    { ETag: 'etag1.6', Size: 89317, Key: '1', VersionId: 'v1.6', IsLatest: false, },
                ],
            },
            keys_contents_left: {},
            keep_listing_second_bucket: false,
        });
    });

    it('case 3: multiple ETags, only consecutive, latest is latest in the first bucket', async () => {
        ans.keys_contents_left = {
            "1": [
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: true, },
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: false, },
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: false, },
                { ETag: 'etag1.4', Size: 24599, Key: '1', VersionId: 'v1.4', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
            ],
            "2": [{ ETag: 'etag2', Size: 24599, Key: '2', VersionId: 'v2', IsLatest: true, }],
            "3": [{ ETag: 'etag3', Size: 24599, Key: '3', VersionId: 'v3', IsLatest: true, }],

        };
        const second_bucket_keys = {
            "1": [
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: true, },
                { ETag: 'etag1.4', Size: 24599, Key: '1', VersionId: 'v1.4', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
            ],
            "2": [{ ETag: 'etag2', Size: 24599, Key: '2', VersionId: 'v2', IsLatest: true, }],
            "3": [{ ETag: 'etag3', Size: 24599, Key: '3', VersionId: 'v3', IsLatest: true, }],
        };

        const result = await bucketDiff._process_keys_in_range(ans, second_bucket_keys, second_bucket_cont_token);

        expect(result).toEqual({
            keys_diff_map: {},
            keys_contents_left: {},
            keep_listing_second_bucket: false,
        });
    });

    it('case 3: multiple ETags, only consecutive, latest is not the latest in the first bucket', async () => {
        ans.keys_contents_left = {
            "1": [
                { ETag: 'etag1.6', Size: 89317, Key: '1', VersionId: 'v1.6', IsLatest: true, },
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: false, },
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: false, },
                { ETag: 'etag1.4', Size: 24599, Key: '1', VersionId: 'v1.4', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
            ],
            "2": [{ ETag: 'etag2', Size: 24599, Key: '2', VersionId: 'v2', IsLatest: true, }],
            "3": [{ ETag: 'etag3', Size: 24599, Key: '3', VersionId: 'v3', IsLatest: true, }],

        };
        const second_bucket_keys = {
            "1": [
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: true, },
                { ETag: 'etag1.4', Size: 24599, Key: '1', VersionId: 'v1.4', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
            ],
            "2": [{ ETag: 'etag2', Size: 24599, Key: '2', VersionId: 'v2', IsLatest: true, }],
            "3": [{ ETag: 'etag3', Size: 24599, Key: '3', VersionId: 'v3', IsLatest: true, }],
        };

        const result = await bucketDiff._process_keys_in_range(ans, second_bucket_keys, second_bucket_cont_token);

        expect(result).toEqual({
            keys_diff_map: {
                "1": [
                    { ETag: 'etag1.6', Size: 89317, Key: '1', VersionId: 'v1.6', IsLatest: true, }
                ],
            },
            keys_contents_left: {},
            keep_listing_second_bucket: false,
        });
    });

    it('case 3: should update on process_non_consecutive_etags', async () => {
        ans.keys_contents_left = {
            "1": [
                { ETag: 'etag1.8', Size: 89317, Key: '1', VersionId: 'v1.8', IsLatest: true, },
                { ETag: 'etag1.7', Size: 89317, Key: '1', VersionId: 'v1.7', IsLatest: false, },
                { ETag: 'etag1.6', Size: 89317, Key: '1', VersionId: 'v1.6', IsLatest: false, },
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: false, },
                { ETag: 'etag1.4', Size: 24599, Key: '1', VersionId: 'v1.4', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: false, },
                { ETag: 'etag1.4', Size: 24599, Key: '1', VersionId: 'v1.4', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
            ],
        };
        const second_bucket_keys = {
            "1": [
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: true, },
                { ETag: 'etag1.4', Size: 24599, Key: '1', VersionId: 'v1.4', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: false, },
                { ETag: 'etag1.6', Size: 89317, Key: '1', VersionId: 'v1.6', IsLatest: false, },
            ],
        };

        const result = await bucketDiff._process_keys_in_range(ans, second_bucket_keys, second_bucket_cont_token);

        expect(result).toEqual({
            keys_diff_map: {
                "1": [
                    { ETag: 'etag1.8', Size: 89317, Key: '1', VersionId: 'v1.8', IsLatest: true, },
                    { ETag: 'etag1.7', Size: 89317, Key: '1', VersionId: 'v1.7', IsLatest: false, },
                    { ETag: 'etag1.6', Size: 89317, Key: '1', VersionId: 'v1.6', IsLatest: false, },
                ],
            },
            keys_contents_left: {},
            keep_listing_second_bucket: false,
        });
    });

    it('case 3: should not update on process_non_consecutive_etags', async () => {
        ans.keys_contents_left = {
            "1": [
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: true, },
                { ETag: 'etag1.4', Size: 24599, Key: '1', VersionId: 'v1.4', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: false, },
                { ETag: 'etag1.4', Size: 24599, Key: '1', VersionId: 'v1.4', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
            ],
        };
        const second_bucket_keys = {
            "1": [
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: true, },
                { ETag: 'etag1.4', Size: 24599, Key: '1', VersionId: 'v1.4', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: false, },
                { ETag: 'etag1.6', Size: 89317, Key: '1', VersionId: 'v1.6', IsLatest: false, },
            ],
        };

        const result = await bucketDiff._process_keys_in_range(ans, second_bucket_keys, second_bucket_cont_token);

        expect(result).toEqual({
            keys_diff_map: {},
            keys_contents_left: {},
            keep_listing_second_bucket: false,
        });
    });

    it('case 3: should update keys_diff_map and keys_contents_left when LastModified in the first bucket is newer', async () => {
        const s3_params = {
            credentials: {
                accessKeyId: 'YOUR_ACCESS_KEY_ID',
                secretAccessKey: 'YOUR_SECRET_ACCESS_KEY',
            },
        };
        bucketDiff = new BucketDiff({
            first_bucket: 'first-bucket',
            second_bucket: 'second-bucket',
            version: true,
            s3_params: s3_params,
            for_replication: true,
            for_deletion: false,
        });

        ans.keys_contents_left = {
            "1": [
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', LastModified: '2023-06-25T10:49:16.000Z', IsLatest: true, },
            ],
        };

        const second_bucket_keys = {
            "1": [
                { ETag: 'etag1', Size: 89317, Key: '1', VersionId: 'v1.5', LastModified: '2023-06-25T10:49:13.000Z', IsLatest: true, },
            ],
        };

        const result = await bucketDiff._process_keys_in_range(ans, second_bucket_keys, second_bucket_cont_token);

        expect(result).toEqual({
            keys_diff_map: {
                "1": [
                    { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', LastModified: '2023-06-25T10:49:16.000Z', IsLatest: true, },
                ],
            },
            keys_contents_left: {},
            keep_listing_second_bucket: false,
        });
    });

    it('case 3: should update only keys_contents_left when LastModified in the second bucket is newer', async () => {
        const s3_params = {
            credentials: {
                accessKeyId: 'YOUR_ACCESS_KEY_ID',
                secretAccessKey: 'YOUR_SECRET_ACCESS_KEY',
            },
        };
        bucketDiff = new BucketDiff({
            first_bucket: 'first-bucket',
            second_bucket: 'second-bucket',
            version: true,
            s3_params: s3_params,
            for_replication: true,
            for_deletion: false,
        });

        ans.keys_contents_left = {
            "1": [
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', LastModified: '2023-06-25T10:49:13.000Z', IsLatest: true, },
            ],
        };

        const second_bucket_keys = {
            "1": [
                { ETag: 'etag1', Size: 89317, Key: '1', VersionId: 'v1.5', LastModified: '2023-06-25T10:49:16.000Z', IsLatest: true, },
            ],
        };

        const result = await bucketDiff._process_keys_in_range(ans, second_bucket_keys, second_bucket_cont_token);

        expect(result).toEqual({
            keys_diff_map: {},
            keys_contents_left: {},
            keep_listing_second_bucket: false,
        });
    });

});

describe('_process_keys_in_range with version for for_deletion enabled', () => {
    let ans;
    let bucketDiff;
    let second_bucket_cont_token;
    beforeEach(() => {
        const s3_params = {
            credentials: {
                accessKeyId: 'YOUR_ACCESS_KEY_ID',
                secretAccessKey: 'YOUR_SECRET_ACCESS_KEY',
            },
        };
        bucketDiff = new BucketDiff({
            first_bucket: 'first-bucket',
            second_bucket: 'second-bucket',
            version: true,
            s3_params: s3_params,
            for_replication: false,
            for_deletion: true,
        });

        ans = {
            keys_diff_map: {},
            keep_listing_second_bucket: false,
        };
        second_bucket_cont_token = '';
    });
    it('case 3: should update keys_diff_map when last modified in first bucket is latest', async () => {
        ans.keys_contents_left = {
            "1": [
                { Key: '1', VersionId: 'v1.3', IsLatest: true, LastModified: '2022-02-29T10:45:00.000Z', },
                { Key: '1', VersionId: 'v1.2', IsLatest: false, LastModified: '2022-02-28T10:45:00.000Z', },
                { Key: '1', VersionId: 'v1.1', IsLatest: false, LastModified: '2022-02-27T10:45:00.000Z', },
            ],
            "2": [{ Key: '2', VersionId: 'v2', IsLatest: true, LastModified: '2022-02-27T10:45:00.000Z', }],
            "3": [{ Key: '3', VersionId: 'v3', IsLatest: true, LastModified: '2022-02-27T10:45:00.000Z', }],
        };
        const second_bucket_keys = {
            "1": [
                { Key: '1', VersionId: 'v1.3', IsLatest: false, LastModified: '2022-02-28T10:45:00.000Z', },
                { Key: '1', VersionId: 'v1.2', IsLatest: false, LastModified: '2022-02-27T10:45:00.000Z', },
                { Key: '1', VersionId: 'v1.1', IsLatest: false, LastModified: '2022-02-26T10:45:00.000Z', },
            ],
            "2": [{ Key: '2', VersionId: 'v2', IsLatest: false, LastModified: '2022-02-27T10:45:00.000Z', }],
        };

        const result = await bucketDiff._process_keys_in_range(ans, second_bucket_keys, second_bucket_cont_token);

        expect(result).toEqual({
            keys_diff_map: {
                "1": [
                    { Key: '1', VersionId: 'v1.3', IsLatest: true, LastModified: '2022-02-29T10:45:00.000Z', },
                    { Key: '1', VersionId: 'v1.2', IsLatest: false, LastModified: '2022-02-28T10:45:00.000Z', },
                    { Key: '1', VersionId: 'v1.1', IsLatest: false, LastModified: '2022-02-27T10:45:00.000Z', },
                ],
                "2": [{ Key: '2', VersionId: 'v2', IsLatest: true, LastModified: '2022-02-27T10:45:00.000Z', }],
                "3": [{ Key: '3', VersionId: 'v3', IsLatest: true, LastModified: '2022-02-27T10:45:00.000Z', }],
            },
            keys_contents_left: {},
            keep_listing_second_bucket: false,
        });
    });
    it('case 3: should not update keys_diff_map when last modified in first bucket is not latest', async () => {
        ans.keys_contents_left = {
            "1": [
                { Key: '1', VersionId: 'v1.3', IsLatest: false, LastModified: '2022-02-28T10:45:00.000Z', },
                { Key: '1', VersionId: 'v1.2', IsLatest: false, LastModified: '2022-02-27T10:45:00.000Z', },
                { Key: '1', VersionId: 'v1.1', IsLatest: false, LastModified: '2022-02-26T10:45:00.000Z', },
            ],
            "2": [{ Key: '2', VersionId: 'v2', IsLatest: false, LastModified: '2022-02-27T10:45:00.000Z', }],
        };
        const second_bucket_keys = {
            "1": [
                { Key: '1', VersionId: 'v1.3', IsLatest: true, LastModified: '2022-02-29T10:45:00.000Z', },
                { Key: '1', VersionId: 'v1.2', IsLatest: false, LastModified: '2022-02-28T10:45:00.000Z', },
                { Key: '1', VersionId: 'v1.1', IsLatest: false, LastModified: '2022-02-27T10:45:00.000Z', },
            ],
            "2": [{ Key: '2', VersionId: 'v2', IsLatest: true, LastModified: '2022-02-27T10:45:00.000Z', }],
        };

        const result = await bucketDiff._process_keys_in_range(ans, second_bucket_keys, second_bucket_cont_token);

        console.log("result: ", result);
        expect(result).toEqual({
            keys_diff_map: {},
            keys_contents_left: {},
            keep_listing_second_bucket: false,
        });
    });
});

describe('_process_keys_in_range without version', () => {
    let ans;
    let bucketDiff;
    let second_bucket_cont_token;
    beforeEach(() => {
        const s3_params = {
            credentials: {
                accessKeyId: 'YOUR_ACCESS_KEY_ID',
                secretAccessKey: 'YOUR_SECRET_ACCESS_KEY',
            },
        };
        bucketDiff = new BucketDiff({
            first_bucket: 'first-bucket',
            second_bucket: 'second-bucket',
            version: false,
            s3_params: s3_params,
            for_replication: false,
            for_deletion: false,
        });
        ans = {
            keys_diff_map: {},
            keep_listing_second_bucket: false,
        };
        second_bucket_cont_token = '';
    });

    it('case 1: should retain ans and return keep_listing_second_bucket true when second_bucket_cont_token exist', async () => {
        ans.keys_contents_left = {
            "3": [{ ETag: "etag3", Key: "3", Size: 300 }],
            "4": [{ ETag: "etag4", Key: "4", Size: 400 }]
        };
        const second_bucket_keys = {
            "1": [{ ETag: "etag1", Key: "1", Size: 100 }],
            "2": [{ ETag: "etag2", Key: "2", Size: 200 }]
        };
        second_bucket_cont_token = 'second_bucket_cont_token';

        const result = await bucketDiff._process_keys_in_range(ans, second_bucket_keys, second_bucket_cont_token);

        expect(result).toEqual({
            keys_diff_map: {},
            keys_contents_left: {
                "3": [{ ETag: "etag3", Key: "3", Size: 300 }],
                "4": [{ ETag: "etag4", Key: "4", Size: 400 }]
            },
            keep_listing_second_bucket: true,
        });
    });

    it('case 1: should replace keys_diff_map and keys_contents_left when second_bucket_cont_token does not exist', async () => {
        ans.keys_diff_map = { "a": [{ ETag: "etag_a", Key: "a", Size: 150 }] };
        ans.keys_contents_left = {
            "3": [{ ETag: "etag3", Key: "3", Size: 300 }],
            "4": [{ ETag: "etag4", Key: "4", Size: 400 }]
        };
        const second_bucket_keys = {
            "1": [{ ETag: "etag1", Key: "1", Size: 100 }],
            "2": [{ ETag: "etag2", Key: "2", Size: 200 }]
        };

        const result = await bucketDiff._process_keys_in_range(ans, second_bucket_keys, second_bucket_cont_token);

        expect(result).toEqual({
            keys_diff_map: {
                "a": [{ ETag: "etag_a", Key: "a", Size: 150 }],
                "3": [{ ETag: "etag3", Key: "3", Size: 300 }],
                "4": [{ ETag: "etag4", Key: "4", Size: 400 }]
            },
            keys_contents_left: {},
            keep_listing_second_bucket: false,
        });
    });

    it('case 2: should replace keys_diff_map and keys_contents_left', async () => {
        ans.keys_contents_left = {
            "1": [{ ETag: "etag1", Key: "1", Size: 100 }],
            "2": [{ ETag: "etag2", Key: "2", Size: 200 }]
        };
        const second_bucket_keys = {
            "3": [{ ETag: "etag3", Key: "3", Size: 300 }],
            "4": [{ ETag: "etag4", Key: "4", Size: 400 }]
        };

        const result = await bucketDiff._process_keys_in_range(ans, second_bucket_keys, second_bucket_cont_token);

        expect(result).toEqual({
            keys_diff_map: {
                "1": [{ ETag: "etag1", Key: "1", Size: 100 }],
                "2": [{ ETag: "etag2", Key: "2", Size: 200 }]
            },
            keys_contents_left: {},
            keep_listing_second_bucket: false,
        });
    });

    it('case 3: should update keys_diff_map and keys_contents_left when the key is in the second bucket but with different etag in non version', async () => {
        ans.keys_contents_left = {
            "2": [{ ETag: "etag2", Key: "2", Size: 200 }],
        };
        const second_bucket_keys = {
            "2": [{ ETag: "etag_2", Key: "2", Size: 200 }],
            "4": [{ ETag: "etag4", Key: "4", Size: 400 }]
        };

        const result = await bucketDiff._process_keys_in_range(ans, second_bucket_keys, second_bucket_cont_token);

        expect(result).toEqual({
            keys_diff_map: { "2": [{ ETag: "etag2", Key: "2", Size: 200 }] },
            keys_contents_left: {},
            keep_listing_second_bucket: false,
        });
    });

    it('case 3: should update keys_diff_map and keys_contents_left when the key is not in the second bucket', async () => {
        ans.keys_contents_left = {
            "2": [{ ETag: "etag2", Key: "2", Size: 200 }],
            "3": [{ ETag: "etag3", Key: "3", Size: 300 }],
        };
        const second_bucket_keys = {
            "2": [{ ETag: "etag2", Key: "2", Size: 200 }],
            "4": [{ ETag: "etag4", Key: "4", Size: 400 }]
        };

        replication_utils.get_object_md = mock_fn2.mockReturnValueOnce('metadata').mockReturnValueOnce('metadata');
        const result = await bucketDiff._process_keys_in_range(ans, second_bucket_keys, second_bucket_cont_token);

        expect(result).toEqual({
            keys_diff_map: { "3": [{ ETag: "etag3", Key: "3", Size: 300 }] },
            keys_contents_left: {},
            keep_listing_second_bucket: false,
        });
    });

    it('case 3: should update keys_diff_map and keys_contents_left when LastModified in the first bucket is newer', async () => {
        const s3_params = {
            credentials: {
                accessKeyId: 'YOUR_ACCESS_KEY_ID',
                secretAccessKey: 'YOUR_SECRET_ACCESS_KEY',
            },
        };
        bucketDiff = new BucketDiff({
            first_bucket: 'first-bucket',
            second_bucket: 'second-bucket',
            version: false,
            s3_params: s3_params,
            for_replication: true,
            for_deletion: false,
        });

        ans.keys_contents_left = { "2": [{ ETag: "etag2", Key: "2", Size: 200, LastModified: '2023-06-25T10:49:16.000Z' }], };
        const second_bucket_keys = { "2": [{ ETag: "etag2.1", Key: "2", Size: 200, LastModified: '2023-06-25T10:49:13.000Z' }], };

        const result = await bucketDiff._process_keys_in_range(ans, second_bucket_keys, second_bucket_cont_token);

        expect(result).toEqual({
            keys_diff_map: { "2": [{ ETag: "etag2", Key: "2", Size: 200, LastModified: '2023-06-25T10:49:16.000Z' }] },
            keys_contents_left: {},
            keep_listing_second_bucket: false,
        });
    });

    it('case 3: should update only keys_contents_left when LastModified in the second bucket is newer', async () => {
        const s3_params = {
            credentials: {
                accessKeyId: 'YOUR_ACCESS_KEY_ID',
                secretAccessKey: 'YOUR_SECRET_ACCESS_KEY',
            },
        };
        bucketDiff = new BucketDiff({
            first_bucket: 'first-bucket',
            second_bucket: 'second-bucket',
            version: false,
            s3_params: s3_params,
            for_replication: true,
            for_deletion: false,
        });

        ans.keys_contents_left = { "2": [{ ETag: "etag2", Key: "2", Size: 200, LastModified: '2023-06-25T10:49:12.000Z' }], };
        const second_bucket_keys = { "2": [{ ETag: "etag2.1", Key: "2", Size: 200, LastModified: '2023-06-25T10:49:13.000Z' }], };

        const result = await bucketDiff._process_keys_in_range(ans, second_bucket_keys, second_bucket_cont_token);

        expect(result).toEqual({
            keys_diff_map: {},
            keys_contents_left: {},
            keep_listing_second_bucket: false,
        });
    });

});

describe('BucketDiff aiding functions', () => {
    describe('_object_grouped_by_key_and_omitted', () => {
        describe('_object_grouped_by_key_and_omitted with version', () => {
            let list;
            let expected;
            let bucketDiff;
            beforeEach(() => {
                const s3_params = {
                    credentials: {
                        accessKeyId: 'YOUR_ACCESS_KEY_ID',
                        secretAccessKey: 'YOUR_SECRET_ACCESS_KEY',
                    },
                };
                bucketDiff = new BucketDiff({
                    first_bucket: 'first-bucket',
                    second_bucket: 'second-bucket',
                    version: true,
                    s3_params: s3_params,
                    for_replication: false,
                    for_deletion: false,
                });
            });

            describe('multiple key names', () => {
                beforeEach(() => {
                    list = {
                        Versions: [
                            { ETag: 'etag1', Size: 24599, Key: '1', VersionId: 'v1.1', IsLatest: true, },
                            { ETag: 'etag1', Size: 89317, Key: '1', VersionId: 'v1.2', IsLatest: false, },
                            { ETag: 'etag1', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
                            { ETag: 'etag2', Size: 24599, Key: '2', VersionId: 'v2', IsLatest: true, },
                            { ETag: 'etag3', Size: 24599, Key: '3', VersionId: 'v3', IsLatest: true, },
                            { ETag: 'etag4', Size: 24599, Key: '4', VersionId: 'v4', IsLatest: true, },
                        ],
                        DeleteMarkers: [],
                    };
                    expected = {
                        "1": [
                            { ETag: 'etag1', Size: 24599, Key: '1', VersionId: 'v1.1', IsLatest: true, },
                            { ETag: 'etag1', Size: 89317, Key: '1', VersionId: 'v1.2', IsLatest: false, },
                            { ETag: 'etag1', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
                        ],
                        "2": [{ ETag: 'etag2', Size: 24599, Key: '2', VersionId: 'v2', IsLatest: true, }],
                        "3": [{ ETag: 'etag3', Size: 24599, Key: '3', VersionId: 'v3', IsLatest: true, }],

                    };
                });
                it('list is not truncated with multiple key names, should return all keys grouped into array by key', async () => {
                    list.IsTruncated = false;
                    expected[4] = [{ ETag: 'etag4', Size: 24599, Key: '4', VersionId: 'v4', IsLatest: true, }];
                    const result = await bucketDiff._object_grouped_by_key_and_omitted(list);
                    expect(result).toEqual(expected);
                });
                it('list is truncated with multiple key names, should omit last key name', async () => {
                    list.IsTruncated = true;
                    const result = await bucketDiff._object_grouped_by_key_and_omitted(list);
                    expect(result).toEqual(expected);
                });
            });

            describe('single key name', () => {
                beforeEach(() => {
                    list = {
                        Versions: [
                            { ETag: 'etag1', Size: 24599, Key: '1', VersionId: 'v1.1', IsLatest: true, },
                            { ETag: 'etag1', Size: 89317, Key: '1', VersionId: 'v1.2', IsLatest: false, },
                            { ETag: 'etag1', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
                        ],
                        DeleteMarkers: [],
                    };
                    expected = {
                        "1": [
                            { ETag: 'etag1', Size: 24599, Key: '1', VersionId: 'v1.1', IsLatest: true, },
                            { ETag: 'etag1', Size: 89317, Key: '1', VersionId: 'v1.2', IsLatest: false, },
                            { ETag: 'etag1', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
                        ],
                    };
                });
                it('list is not truncated with single key name, should return all keys grouped into array by key', async () => {
                    list.IsTruncated = false;
                    const result = await bucketDiff._object_grouped_by_key_and_omitted(list);
                    expect(result).toEqual(expected);
                });
                it('list is truncated with single key name, should return all keys grouped into array by key', async () => {
                    list.IsTruncated = true;
                    const result = await bucketDiff._object_grouped_by_key_and_omitted(list);
                    expect(result).toEqual(expected);
                });
            });
        });

        describe('_object_grouped_by_key_and_omitted without version', () => {
            let list;
            let expected;
            let bucketDiff;
            beforeEach(() => {
                const s3_params = {
                    credentials: {
                        accessKeyId: 'YOUR_ACCESS_KEY_ID',
                        secretAccessKey: 'YOUR_SECRET_ACCESS_KEY',
                    },
                };
                bucketDiff = new BucketDiff({
                    first_bucket: 'first-bucket',
                    second_bucket: 'second-bucket',
                    version: false,
                    s3_params: s3_params,
                    for_replication: false,
                    for_deletion: false,
                });
                list = {
                    Contents: [
                        { Key: '1', ETag: 'etag1', Size: 100 },
                        { Key: '2', ETag: 'etag2', Size: 200 },
                    ],
                };
                expected = {
                    "1": [{ ETag: "etag1", Key: "1", Size: 100 }],
                    "2": [{ ETag: "etag2", Key: "2", Size: 200 }]
                };
            });
            it('list is not truncated, should return all keys grouped into array by key', async () => {
                list.IsTruncated = false;
                const result = await bucketDiff._object_grouped_by_key_and_omitted(list, false);
                expect(result).toEqual(expected);
            });
            it('list is truncated, should return all keys grouped into array by key', async () => {
                list.IsTruncated = true;
                const result = await bucketDiff._object_grouped_by_key_and_omitted(list);
                expect(result).toEqual(expected);
            });
        });
    });

    describe('_get_next_key_marker', () => {
        describe('_get_next_key_marker with version', () => {
            let bucketDiff;
            beforeEach(() => {
                const s3_params = {
                    credentials: {
                        accessKeyId: 'YOUR_ACCESS_KEY_ID',
                        secretAccessKey: 'YOUR_SECRET_ACCESS_KEY',
                    },
                };
                bucketDiff = new BucketDiff({
                    first_bucket: 'first-bucket',
                    second_bucket: 'second-bucket',
                    version: true,
                    s3_params: s3_params,
                    for_replication: false,
                    for_deletion: false,
                });
            });
            it('list is truncated, should return the last key as continuation token', async () => {
                const list_objects_response = { IsTruncated: true };
                const list = {
                    key1: [{ ETag: 'etag1', Size: 100 }],
                    key2: [{ ETag: 'etag2', Size: 200 }]
                };
                const result = await bucketDiff._get_next_key_marker(list_objects_response, list);
                expect(result).toEqual('key2');
            });
            it('list is not truncated, should return empty continuation token', async () => {
                const list_objects_response = { IsTruncated: false };
                const result = await bucketDiff._get_next_key_marker(list_objects_response, {});
                expect(result).toEqual('');
            });
        });
        describe('_get_next_key_marker without version', () => {
            let bucketDiff;
             beforeEach(() => {
                const s3_params = {
                    credentials: {
                        accessKeyId: 'YOUR_ACCESS_KEY_ID',
                        secretAccessKey: 'YOUR_SECRET_ACCESS_KEY',
                    },
                };
                bucketDiff = new BucketDiff({
                    first_bucket: 'first-bucket',
                    second_bucket: 'second-bucket',
                    version: false,
                    s3_params: s3_params,
                    for_replication: false,
                    for_deletion: false,
                });
            });
            it('should return continuation token', async () => {
                const list_objects_response = { NextContinuationToken: 'next-token' };
                const result = await bucketDiff._get_next_key_marker(list_objects_response, {});
                expect(result).toEqual('next-token');
            });
        });
    });

    describe('_get_etag_pos', () => {
        let bucketDiff;
        beforeEach(() => {
            const s3_params = {
                credentials: {
                    accessKeyId: 'YOUR_ACCESS_KEY_ID',
                    secretAccessKey: 'YOUR_SECRET_ACCESS_KEY',
                },
            };
            bucketDiff = new BucketDiff({
                first_bucket: 'first-bucket',
                second_bucket: 'second-bucket',
                version: false,
                s3_params: s3_params,
                for_replication: false,
                for_deletion: false,
            });
        });
        it('should return an array of indexes when ETag exists in second_obj', () => {
            const pos = 1;
            const first_obj = [{ ETag: 'etag1' }, { ETag: 'etag2' }, { ETag: 'etag3' }];
            const second_obj = [{ ETag: 'etag4' }, { ETag: 'etag2' }, { ETag: 'etag3' }, { ETag: 'etag2' }];

            const result = bucketDiff._get_etag_pos(pos, first_obj, second_obj);

            expect(result).toEqual([1, 3]);
        });

        it('should return an empty array when ETag does not exist in second_obj', () => {
            const pos = 2;
            const first_obj = [{ ETag: 'etag1' }, { ETag: 'etag2' }, { ETag: 'etag3' }];
            const second_obj = [{ ETag: 'etag4' }, { ETag: 'etag5' }, { ETag: 'etag6' }];

            const result = bucketDiff._get_etag_pos(pos, first_obj, second_obj);

            expect(result).toEqual([]);
        });

        it('should return an empty array when first_obj is empty', () => {
            const pos = 0;
            const first_obj = [];
            const second_obj = [{ ETag: 'etag1' }, { ETag: 'etag2' }, { ETag: 'etag3' }];

            const result = bucketDiff._get_etag_pos(pos, first_obj, second_obj);

            expect(result).toEqual([]);
        });

        it('should return an empty array when second_obj is empty', () => {
            const pos = 0;
            const first_obj = [{ ETag: 'etag1' }, { ETag: 'etag2' }, { ETag: 'etag3' }];
            const second_obj = [];

            const result = bucketDiff._get_etag_pos(pos, first_obj, second_obj);

            expect(result).toEqual([]);
        });
    });

    describe('_is_same_user_metadata', () => {
        let bucketDiff;
        const pos = 0;
        const cur_first_bucket_key = 'key';
        const first_bucket_curr_obj = {};
        const second_bucket_curr_obj = {};
        beforeEach(() => {
            const s3_params = {
                credentials: {
                    accessKeyId: 'YOUR_ACCESS_KEY_ID',
                    secretAccessKey: 'YOUR_SECRET_ACCESS_KEY',
                },
            };
            bucketDiff = new BucketDiff({
                first_bucket: 'first-bucket',
                second_bucket: 'second-bucket',
                version: false,
                s3_params: s3_params,
                for_replication: false,
                for_deletion: false,
            });

        });

        afterEach(() => {
            mock_fn2.mockRestore();
        });

        it('should return true when metadata is the same', async () => {
            const first_metadata = {
                Metadata: {
                    custom_key: "metadata",
                }
            };
            const second_metadata = {
                Metadata: {
                    custom_key: "metadata",
                }
            };
            mock_fn2.mockRestore();
            replication_utils.get_object_md = mock_fn2.mockReturnValueOnce(first_metadata).mockReturnValueOnce(second_metadata);
            const result = await bucketDiff._is_same_user_metadata(
                pos, cur_first_bucket_key, first_bucket_curr_obj, second_bucket_curr_obj);
            expect(result).toBe(true);
        });

        it('should return true when both metadata are undefined', async () => {
            const first_metadata = { Metadata: {} };
            const second_metadata = { Metadata: {} };
            replication_utils.get_object_md = mock_fn2.mockReturnValueOnce(first_metadata).mockReturnValueOnce(second_metadata);
            const result = await bucketDiff._is_same_user_metadata(
                pos, cur_first_bucket_key, first_bucket_curr_obj, second_bucket_curr_obj);
            expect(result).toBe(true);
        });

        it('should return false when only the first metadata is undefined', async () => {
            const first_metadata = { Metadata: {} };
            const second_metadata = {
                Metadata: {
                    custom_key: "metadata",
                }
            };
            replication_utils.get_object_md = mock_fn2.mockReturnValueOnce(first_metadata).mockReturnValueOnce(second_metadata);
            const result = await bucketDiff._is_same_user_metadata(
                pos, cur_first_bucket_key, first_bucket_curr_obj, second_bucket_curr_obj);
            expect(result).toBe(false);
        });

        it('should return false when only second metadata is undefined', async () => {
            const first_metadata = {
                Metadata: {
                    custom_key: "metadata",
                }
            };
            const second_metadata = { Metadata: {} };
            replication_utils.get_object_md = mock_fn2.mockReturnValueOnce(first_metadata).mockReturnValueOnce(second_metadata);
            const result = await bucketDiff._is_same_user_metadata(
                pos, cur_first_bucket_key, first_bucket_curr_obj, second_bucket_curr_obj);
            expect(result).toBe(false);
        });

        it('should return false when metadata objects have different values', async () => {
            const first_metadata = {
                Metadata: {
                    custom_key: "metadata",
                }
            };
            const second_metadata = {
                Metadata: {
                    custom_key: "metadata2",
                }
            };
            replication_utils.get_object_md = mock_fn2.mockReturnValueOnce(first_metadata).mockReturnValueOnce(second_metadata);
            const result = await bucketDiff._is_same_user_metadata(
                pos, cur_first_bucket_key, first_bucket_curr_obj, second_bucket_curr_obj);
            expect(result).toBe(false);
        });
    });

});

describe('BucketDiff get_keys_diff case 3 with version', () => {
    let bucketDiff;
    let second_bucket_cont_token;
    beforeEach(() => {
        const s3_params = {
            credentials: {
                accessKeyId: 'YOUR_ACCESS_KEY_ID',
                secretAccessKey: 'YOUR_SECRET_ACCESS_KEY',
            },
        };
        bucketDiff = new BucketDiff({
            first_bucket: 'first-bucket',
            second_bucket: 'second-bucket',
            version: true,
            s3_params: s3_params,
            for_replication: false,
            for_deletion: false,
        });
        second_bucket_cont_token = '';
        replication_utils.get_object_md = mock_fn2.mockReturnValueOnce('metadata').mockReturnValueOnce('metadata');
    });

    afterEach(() => {
        mock_fn2.mockRestore();
    });

    it('case 3: etag appear only once in earlier version', async () => {
        const first_bucket_keys = {
            "1": [
                { ETag: 'etag1.1', Size: 24599, Key: '1', VersionId: 'v1.1', IsLatest: true, },
                { ETag: 'etag1.2', Size: 89317, Key: '1', VersionId: 'v1.2', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
            ],
            "2": [{ ETag: 'etag2', Size: 24599, Key: '2', VersionId: 'v2', IsLatest: true, }],
        };
        const second_bucket_keys = {
            "1": [{ ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, }, ],
            "2": [{ ETag: 'etag2', Size: 24599, Key: '2', VersionId: 'v2', IsLatest: true, }],
        };

        const result = await bucketDiff.get_keys_diff(first_bucket_keys, second_bucket_keys, second_bucket_cont_token);
        expect(result.keys_diff_map).toEqual({
            "1": [
                { ETag: 'etag1.1', Size: 24599, Key: '1', VersionId: 'v1.1', IsLatest: true, },
                { ETag: 'etag1.2', Size: 89317, Key: '1', VersionId: 'v1.2', IsLatest: false, }
            ]
        });
        expect(result.keys_contents_left).toEqual({});
        expect(result.keep_listing_second_bucket).toEqual(false);
    });

    it('case 3: etag appear only once in earlier version but metadata is different', async () => {
        const first_bucket_keys = {
            "1": [
                { ETag: 'etag1.1', Size: 24599, Key: '1', VersionId: 'v1.1', IsLatest: true, },
                { ETag: 'etag1.2', Size: 89317, Key: '1', VersionId: 'v1.2', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
            ],
            "2": [{ ETag: 'etag2', Size: 24599, Key: '2', VersionId: 'v2', IsLatest: true, }],
        };
        const second_bucket_keys = {
            "1": [{ ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, }, ],
            "2": [{ ETag: 'etag2', Size: 24599, Key: '2', VersionId: 'v2', IsLatest: true, }],
        };
        mock_fn2.mockRestore();
        const first_metadata = {
            Metadata: {
                custom_key: "metadata",
            }
        };
        const second_metadata = {
            Metadata: {
                custom_key: "metadata2",
            }
        };
        replication_utils.get_object_md = mock_fn2
            .mockReturnValueOnce(first_metadata)
            .mockReturnValueOnce(second_metadata)
            .mockReturnValueOnce(first_metadata)
            .mockReturnValueOnce(second_metadata);
        const result = await bucketDiff.get_keys_diff(first_bucket_keys, second_bucket_keys, second_bucket_cont_token);
        expect(result.keys_diff_map).toEqual({
            "1": [
                { ETag: 'etag1.1', Size: 24599, Key: '1', VersionId: 'v1.1', IsLatest: true, },
                { ETag: 'etag1.2', Size: 89317, Key: '1', VersionId: 'v1.2', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, }
            ],
            "2": [{ ETag: 'etag2', Size: 24599, Key: '2', VersionId: 'v2', IsLatest: true, }]
        });
        expect(result.keys_contents_left).toEqual({});
        expect(result.keep_listing_second_bucket).toEqual(false);
    });

    it('case 3: etag (not in pos 0) appear only once in the latest version', async () => {
        const first_bucket_keys = {
            "1": [
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: true, },
                { ETag: 'etag1.2', Size: 89317, Key: '1', VersionId: 'v1.2', IsLatest: false, },
                { ETag: 'etag1.1', Size: 24599, Key: '1', VersionId: 'v1.1', IsLatest: false, },
            ],
        };
        const second_bucket_keys = {
            "1": [
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: true, },
                { ETag: 'etag1.4', Size: 24599, Key: '1', VersionId: 'v1.4', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
            ],
        };
        const result = await bucketDiff.get_keys_diff(first_bucket_keys, second_bucket_keys, second_bucket_cont_token);
        expect(result.keys_diff_map).toEqual({});
        expect(result.keys_contents_left).toEqual({});
        expect(result.keep_listing_second_bucket).toEqual(false);
    });

    it('case 3: etag (not in pos 0) appear only once in the not in the latest version', async () => {
        const first_bucket_keys = {
            "1": [
                { ETag: 'etag1.6', Size: 89317, Key: '1', VersionId: 'v1.6', IsLatest: true, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
                { ETag: 'etag1.2', Size: 89317, Key: '1', VersionId: 'v1.2', IsLatest: false, },
                { ETag: 'etag1.1', Size: 24599, Key: '1', VersionId: 'v1.1', IsLatest: false, },
            ],
        };
        const second_bucket_keys = {
            "1": [
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: true, },
                { ETag: 'etag1.4', Size: 24599, Key: '1', VersionId: 'v1.4', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
            ],
        };
        const result = await bucketDiff.get_keys_diff(first_bucket_keys, second_bucket_keys, second_bucket_cont_token);
        expect(result.keys_diff_map).toEqual({
            "1": [
                { ETag: 'etag1.6', Size: 89317, Key: '1', VersionId: 'v1.6', IsLatest: true, },
            ]
        });
        expect(result.keys_contents_left).toEqual({});
        expect(result.keep_listing_second_bucket).toEqual(false);
    });

    it('case 3: non of the etag appear in the second bucket', async () => {
        const first_bucket_keys = {
            "1": [
                { ETag: 'etag1.8', Size: 89317, Key: '1', VersionId: 'v1.8', IsLatest: true, },
                { ETag: 'etag1.7', Size: 89317, Key: '1', VersionId: 'v1.7', IsLatest: false, },
                { ETag: 'etag1.6', Size: 89317, Key: '1', VersionId: 'v1.6', IsLatest: false, },
            ],
        };
        const second_bucket_keys = {
            "1": [
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: true, },
                { ETag: 'etag1.4', Size: 24599, Key: '1', VersionId: 'v1.4', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
            ],
        };
        const result = await bucketDiff.get_keys_diff(first_bucket_keys, second_bucket_keys, second_bucket_cont_token);
        expect(result.keys_diff_map).toEqual({
            "1": [
                { ETag: 'etag1.8', Size: 89317, Key: '1', VersionId: 'v1.8', IsLatest: true, },
                { ETag: 'etag1.7', Size: 89317, Key: '1', VersionId: 'v1.7', IsLatest: false, },
                { ETag: 'etag1.6', Size: 89317, Key: '1', VersionId: 'v1.6', IsLatest: false, },
            ],
        });
        expect(result.keys_contents_left).toEqual({});
        expect(result.keep_listing_second_bucket).toEqual(false);
    });

    it('case 3: multiple ETags, only consecutive, latest is latest in the first bucket', async () => {
        const first_bucket_keys = {
            "1": [
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: true, },
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: false, },
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: false, },
                { ETag: 'etag1.4', Size: 24599, Key: '1', VersionId: 'v1.4', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
            ],
        };
        const second_bucket_keys = {
            "1": [
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: true, },
                { ETag: 'etag1.4', Size: 24599, Key: '1', VersionId: 'v1.4', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
            ],
        };
        const result = await bucketDiff.get_keys_diff(first_bucket_keys, second_bucket_keys, second_bucket_cont_token);
        expect(result.keys_diff_map).toEqual({});
        expect(result.keys_contents_left).toEqual({});
        expect(result.keep_listing_second_bucket).toEqual(false);
    });

    it('case 3: multiple ETags, only consecutive, latest is not the latest in the first bucket', async () => {
        const first_bucket_keys = {
            "1": [
                { ETag: 'etag1.6', Size: 89317, Key: '1', VersionId: 'v1.6', IsLatest: true, },
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: false, },
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: false, },
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: false, },
                { ETag: 'etag1.4', Size: 24599, Key: '1', VersionId: 'v1.4', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
            ],
        };
        const second_bucket_keys = {
            "1": [
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: true, },
                { ETag: 'etag1.4', Size: 24599, Key: '1', VersionId: 'v1.4', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
            ],
        };
        const result = await bucketDiff.get_keys_diff(first_bucket_keys, second_bucket_keys, second_bucket_cont_token);
        expect(result.keys_diff_map).toEqual({
            "1": [
                { ETag: 'etag1.6', Size: 89317, Key: '1', VersionId: 'v1.6', IsLatest: true, }
            ],
        });
        expect(result.keys_contents_left).toEqual({});
        expect(result.keep_listing_second_bucket).toEqual(false);
    });

    it('case 3: update on process_non_consecutive_etags', async () => {
        const first_bucket_keys = {
            "1": [
                { ETag: 'etag1.8', Size: 89317, Key: '1', VersionId: 'v1.8', IsLatest: true, },
                { ETag: 'etag1.7', Size: 89317, Key: '1', VersionId: 'v1.7', IsLatest: false, },
                { ETag: 'etag1.6', Size: 89317, Key: '1', VersionId: 'v1.6', IsLatest: false, },
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: false, },
                { ETag: 'etag1.4', Size: 24599, Key: '1', VersionId: 'v1.4', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: false, },
                { ETag: 'etag1.4', Size: 24599, Key: '1', VersionId: 'v1.4', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
            ],
        };
        const second_bucket_keys = {
            "1": [
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: true, },
                { ETag: 'etag1.4', Size: 24599, Key: '1', VersionId: 'v1.4', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: false, },
                { ETag: 'etag1.6', Size: 89317, Key: '1', VersionId: 'v1.6', IsLatest: false, },
            ],
        };
        const result = await bucketDiff.get_keys_diff(first_bucket_keys, second_bucket_keys, second_bucket_cont_token);
        expect(result.keys_diff_map).toEqual({
            "1": [
                { ETag: 'etag1.8', Size: 89317, Key: '1', VersionId: 'v1.8', IsLatest: true, },
                { ETag: 'etag1.7', Size: 89317, Key: '1', VersionId: 'v1.7', IsLatest: false, },
                { ETag: 'etag1.6', Size: 89317, Key: '1', VersionId: 'v1.6', IsLatest: false, },
            ],
        });
        expect(result.keys_contents_left).toEqual({});
        expect(result.keep_listing_second_bucket).toEqual(false);
    });

    it('case 3: do not update on process_non_consecutive_etags', async () => {
        const first_bucket_keys = {
            "1": [
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: true, },
                { ETag: 'etag1.4', Size: 24599, Key: '1', VersionId: 'v1.4', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: false, },
                { ETag: 'etag1.4', Size: 24599, Key: '1', VersionId: 'v1.4', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
            ],
        };
        const second_bucket_keys = {
            "1": [
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: true, },
                { ETag: 'etag1.4', Size: 24599, Key: '1', VersionId: 'v1.4', IsLatest: false, },
                { ETag: 'etag1.3', Size: 89317, Key: '1', VersionId: 'v1.3', IsLatest: false, },
                { ETag: 'etag1.5', Size: 89317, Key: '1', VersionId: 'v1.5', IsLatest: false, },
                { ETag: 'etag1.6', Size: 89317, Key: '1', VersionId: 'v1.6', IsLatest: false, },
            ],
        };
        const result = await bucketDiff.get_keys_diff(first_bucket_keys, second_bucket_keys, second_bucket_cont_token);
        expect(result.keys_diff_map).toEqual({});
        expect(result.keys_contents_left).toEqual({});
        expect(result.keep_listing_second_bucket).toEqual(false);
    });

});

describe('BucketDiff get_keys_diff', () => {
    let bucketDiff;
    let second_bucket_cont_token;
    beforeEach(() => {
        const s3_params = {
            credentials: {
                accessKeyId: 'YOUR_ACCESS_KEY_ID',
                secretAccessKey: 'YOUR_SECRET_ACCESS_KEY',
            },
        };
        bucketDiff = new BucketDiff({
            first_bucket: 'first-bucket',
            second_bucket: 'second-bucket',
            version: false,
            s3_params: s3_params,
            for_replication: false,
            for_deletion: false,
        });
        second_bucket_cont_token = '';
        replication_utils.get_object_md = mock_fn2.mockReturnValueOnce('metadata').mockReturnValueOnce('metadata');
    });

    describe('get_keys_diff _process_keys_out_of_range flow', () => {
        it('second bucket list is empty', async () => {
            const first_bucket_keys = {
                "1": [{ ETag: "etag1", Key: "1", Size: 100 }],
                "2": [{ ETag: "etag2", Key: "2", Size: 200 }]
            };
            const second_bucket_keys = {};
            const result = await bucketDiff.get_keys_diff(first_bucket_keys, second_bucket_keys, second_bucket_cont_token);
            expect(result.keys_diff_map).toEqual({
                "1": [{ ETag: "etag1", Key: "1", Size: 100 }],
                "2": [{ ETag: "etag2", Key: "2", Size: 200 }]
            });
            expect(result.keys_contents_left).toEqual({});
            expect(result.keep_listing_second_bucket).toEqual(false);
        });

        it('all keys in first bucket are lexicographic smaller', async () => {
            const first_bucket_keys = {
                "1": [{ ETag: "etag1", Key: "1", Size: 100 }],
                "2": [{ ETag: "etag2", Key: "2", Size: 200 }]
            };
            const second_bucket_keys = {
                "3": [{ ETag: "etag3", Key: "3", Size: 300 }],
                "4": [{ ETag: "etag4", Key: "4", Size: 400 }]
            };
            const result = await bucketDiff.get_keys_diff(first_bucket_keys, second_bucket_keys, second_bucket_cont_token);
            expect(result.keys_diff_map).toEqual({
                "1": [{ ETag: "etag1", Key: "1", Size: 100 }],
                "2": [{ ETag: "etag2", Key: "2", Size: 200 }]
            });
            expect(result.keys_contents_left).toEqual({});
            expect(result.keep_listing_second_bucket).toEqual(false);
        });
    });

    describe('get_keys_diff _process_keys_in_range flow', () => {
        it('case 1: second_bucket_cont_token exist', async () => {
            const first_bucket_keys = {
                "3": [{ ETag: "etag3", Key: "3", Size: 300 }],
                "4": [{ ETag: "etag4", Key: "4", Size: 400 }]
            };
            const second_bucket_keys = {
                "1": [{ ETag: "etag1", Key: "1", Size: 100 }],
                "2": [{ ETag: "etag2", Key: "2", Size: 200 }]
            };
            second_bucket_cont_token = 'second_bucket_cont_token';
            const result = await bucketDiff.get_keys_diff(first_bucket_keys, second_bucket_keys, second_bucket_cont_token);
            expect(result.keys_diff_map).toEqual({});
            expect(result.keys_contents_left).toEqual({
                "3": [{ ETag: "etag3", Key: "3", Size: 300 }],
                "4": [{ ETag: "etag4", Key: "4", Size: 400 }]
            });
            expect(result.keep_listing_second_bucket).toEqual(true);
        });

        it('case 1: second_bucket_cont_token does not exist', async () => {
            const first_bucket_keys = {
                "3": [{ ETag: "etag3", Key: "3", Size: 300 }],
                "4": [{ ETag: "etag4", Key: "4", Size: 400 }]
            };
            const second_bucket_keys = {
                "1": [{ ETag: "etag1", Key: "1", Size: 100 }],
                "2": [{ ETag: "etag2", Key: "2", Size: 200 }]
            };
            const result = await bucketDiff.get_keys_diff(first_bucket_keys, second_bucket_keys, second_bucket_cont_token);
            expect(result.keys_diff_map).toEqual({
                "3": [{ ETag: "etag3", Key: "3", Size: 300 }],
                "4": [{ ETag: "etag4", Key: "4", Size: 400 }]
            });
            expect(result.keys_contents_left).toEqual({});
            expect(result.keep_listing_second_bucket).toEqual(false);
        });

        it('case 2: replace keys_diff_map and keys_contents_left', async () => {
            const first_bucket_keys = {
                "1": [{ ETag: "etag1", Key: "1", Size: 100 }],
                "2": [{ ETag: "etag2", Key: "2", Size: 200 }]
            };
            const second_bucket_keys = {
                "3": [{ ETag: "etag3", Key: "3", Size: 300 }],
                "4": [{ ETag: "etag4", Key: "4", Size: 400 }]
            };
            const result = await bucketDiff.get_keys_diff(first_bucket_keys, second_bucket_keys, second_bucket_cont_token);
            expect(result.keys_diff_map).toEqual({
                "1": [{ ETag: "etag1", Key: "1", Size: 100 }],
                "2": [{ ETag: "etag2", Key: "2", Size: 200 }]
            });
            expect(result.keys_contents_left).toEqual({});
            expect(result.keep_listing_second_bucket).toEqual(false);
        });

        it('case 3: the key is in the second bucket but with different etag', async () => {
            const first_bucket_keys = {
                "2": [{ ETag: "etag2", Key: "2", Size: 200 }],
            };
            const second_bucket_keys = {
                "2": [{ ETag: "etag_2", Key: "2", Size: 200 }],
                "4": [{ ETag: "etag4", Key: "4", Size: 400 }]
            };
            const result = await bucketDiff.get_keys_diff(first_bucket_keys, second_bucket_keys, second_bucket_cont_token);
            expect(result.keys_diff_map).toEqual({ "2": [{ ETag: "etag2", Key: "2", Size: 200 }] });
            expect(result.keys_contents_left).toEqual({});
            expect(result.keep_listing_second_bucket).toEqual(false);
        });
        it('case 3: when the key is not in the second bucket', async () => {
            const first_bucket_keys = {
                "2": [{ ETag: "etag2", Key: "2", Size: 200 }],
                "3": [{ ETag: "etag3", Key: "3", Size: 300 }],
            };
            const second_bucket_keys = {
                "2": [{ ETag: "etag2", Key: "2", Size: 200 }],
                "4": [{ ETag: "etag4", Key: "4", Size: 400 }]
            };
            const result = await bucketDiff.get_keys_diff(first_bucket_keys, second_bucket_keys, second_bucket_cont_token);
            expect(result.keys_diff_map).toEqual({ "3": [{ ETag: "etag3", Key: "3", Size: 300 }] });
            expect(result.keys_contents_left).toEqual({});
            expect(result.keep_listing_second_bucket).toEqual(false);
        });
    });
});

describe('BucketDiff get_buckets_diff', () => {
    let params;
    let bucketDiff;
    beforeEach(() => {
        const s3_params = {
            credentials: {
                accessKeyId: 'YOUR_ACCESS_KEY_ID',
                secretAccessKey: 'YOUR_SECRET_ACCESS_KEY',
            },
        };
        bucketDiff = new BucketDiff({
            first_bucket: 'first-bucket',
            second_bucket: 'second-bucket',
            version: false,
            s3_params: s3_params,
            for_replication: true,
            for_deletion: false,
        });

        params = {
            prefix: '',
            max_keys: 100,
            version: false,
            current_first_bucket_cont_token: '',
            current_second_bucket_cont_token: '',
        };
        replication_utils.get_object_md = mock_fn2.mockReturnValueOnce('metadata').mockReturnValueOnce('metadata');

    });


    it('update first_bucket_cont_token', async () => {
        // Mocking the _list_objects method to return an empty response
        bucketDiff._list_objects = mock_fn.mockResolvedValue({ NextContinuationToken: 'next-token' });
        const result = await bucketDiff.get_buckets_diff(params);

        expect(result.keys_diff_map).toEqual({});
        expect(result.first_bucket_cont_token).toEqual('next-token');
        expect(result.second_bucket_cont_token).toEqual('');
    });

    it('return when first bucket list is empty', async () => {
        // Mocking the _list_objects method to return an empty response
        bucketDiff._list_objects = mock_fn.mockResolvedValue({});
        const result = await bucketDiff.get_buckets_diff(params);

        expect(result.keys_diff_map).toEqual({});
        expect(result.first_bucket_cont_token).toEqual('');
        expect(result.second_bucket_cont_token).toEqual('');
    });

    it('keep listing second bucket on continuation token', async () => {
        // Mocking the _list_objects for the first bucket call
        mock_fn.mockResolvedValueOnce({
            Contents: [
                { Key: 'key3', Size: 300 },
                { Key: 'key4', Size: 400 }
            ],
            IsTruncated: false,
            NextContinuationToken: '',
        });

        // Mocking the _list_objects for the first response of the second  bucket call
        mock_fn.mockResolvedValueOnce({
                Contents: [
                    { Key: 'key1', Size: 100 },
                    { Key: 'key2', Size: 200 }
                ],
                IsTruncated: true,
                NextContinuationToken: 'next-token'
            })
            // Mocking the _list_objects for the second response of the second  bucket call
            .mockResolvedValueOnce({
                Contents: [
                    { Key: 'key3', Size: 300 }
                ],
                IsTruncated: false,
                NextContinuationToken: '',
            });

        bucketDiff._list_objects = mock_fn;
        const result = await bucketDiff.get_buckets_diff(params);

        expect(result.keys_diff_map).toEqual({ key4: [{ Key: 'key4', Size: 400 }] });
        expect(result.first_bucket_cont_token).toEqual('');
        expect(result.second_bucket_cont_token).toEqual('');
    });

    it('do not iterate when there is no continuation token in the second bucket', async () => {
        // Mocking the _list_objects for the first bucket call
        mock_fn.mockResolvedValueOnce({
            Contents: [
                { Key: 'key3', Size: 300 },
                { Key: 'key4', Size: 400 }
            ],
            IsTruncated: false,
            NextContinuationToken: 'first_token',
        });

        // Mocking the _list_objects for the first response of the second  bucket call
        mock_fn.mockResolvedValueOnce({
                Contents: [
                    { Key: 'key1', Size: 100 },
                    { Key: 'key2', Size: 200 }
                ],
                IsTruncated: true,
                NextContinuationToken: ''
            })
            // should never get here: Mocking the _list_objects for the second response of the second  bucket call
            .mockResolvedValueOnce({
                Contents: [
                    { Key: 'key3', Size: 300 }
                ],
                IsTruncated: false,
                NextContinuationToken: '',
            });

        bucketDiff._list_objects = mock_fn;
        const result = await bucketDiff.get_buckets_diff(params);

        expect(result.keys_diff_map).toEqual({
            key3: [{ Key: 'key3', Size: 300 }],
            key4: [{ Key: 'key4', Size: 400 }]
        });
        expect(result.first_bucket_cont_token).toEqual('first_token');
        expect(result.second_bucket_cont_token).toEqual('');
    });

    it('no diff should be found', async () => {
        // Mocking the _list_objects for the first bucket call
        mock_fn.mockResolvedValueOnce({
            Contents: [
                { Key: 'key3', Size: 300 },
                { Key: 'key4', Size: 400 }
            ],
            IsTruncated: false,
            NextContinuationToken: '',
        });

        // Mocking the _list_objects for the first response of the second bucket call
        mock_fn.mockResolvedValueOnce({
            Contents: [
                { Key: 'key1', Size: 100 },
                { Key: 'key2', Size: 200 }
            ],
            IsTruncated: false,
            NextContinuationToken: 'next-token'
        });

        //this is not needed actually as the jest call will iterate on the to results above
        // We are adding this for better visibility/readability 
        mock_fn.mockResolvedValueOnce({
            Contents: [
                { Key: 'key3', Size: 300 },
                { Key: 'key4', Size: 400 }
            ],
            IsTruncated: false,
            NextContinuationToken: '',
        });

        bucketDiff._list_objects = mock_fn;
        replication_utils.get_object_md = mock_fn2
            .mockResolvedValueOnce('metadata_key3')
            .mockResolvedValueOnce('metadata_key3')
            .mockResolvedValueOnce('metadata_key4')
            .mockResolvedValueOnce('metadata_key4');

        const result = await bucketDiff.get_buckets_diff(params);

        expect(result.keys_diff_map).toEqual({});
        expect(result.first_bucket_cont_token).toEqual('');
        expect(result.second_bucket_cont_token).toEqual('');
    });

    it('lists A again when the destination resume token is empty', async () => {
        // destination: A, B. source: C, D. Each list returns one key.
        const pages = {
            'first-bucket': {
                '': { Contents: [{ Key: 'C' }], IsTruncated: true, NextContinuationToken: 'after-C' },
                'after-C': { Contents: [{ Key: 'D' }], IsTruncated: false },
            },
            'second-bucket': {
                '': { Contents: [{ Key: 'A' }], IsTruncated: true, NextContinuationToken: 'after-A' },
                'after-A': { Contents: [{ Key: 'B' }], IsTruncated: false },
            },
        };
        const destination_lists = [];
        bucketDiff._list_objects = async (bucket, _prefix, _max_keys, continuation_token) => {
            const token = continuation_token || '';
            const page = pages[bucket][token];
            if (bucket === 'second-bucket') destination_lists.push(page.Contents[0].Key);
            return page;
        };

        const first = await bucketDiff.get_buckets_diff(params);
        expect(first.keys_diff_map).toEqual({ C: [{ Key: 'C' }] });
        expect(first.second_bucket_cont_token).toEqual('after-A');

        destination_lists.length = 0;
        const next_source_page = { ...params, current_first_bucket_cont_token: 'after-C' };
        const resumed = await bucketDiff.get_buckets_diff({
            ...next_source_page,
            current_second_bucket_cont_token: first.second_bucket_cont_token,
        });
        const resumed_lists = destination_lists.splice(0);
        const restarted = await bucketDiff.get_buckets_diff({
            ...next_source_page,
            current_second_bucket_cont_token: '',
        });

        expect(resumed.keys_diff_map).toEqual({ D: [{ Key: 'D' }] });
        expect(restarted.keys_diff_map).toEqual(resumed.keys_diff_map);
        expect(resumed_lists).toEqual(['B']);
        expect(destination_lists).toEqual(['A', 'B']);
    });

    it('keeps the token that reached the last destination page', async () => {
        // destination: A, B. source: C, D, E. B is the last destination page.
        const pages = {
            'first-bucket': {
                '': { Contents: [{ Key: 'C' }], IsTruncated: true, NextContinuationToken: 'after-C' },
                'after-C': { Contents: [{ Key: 'D' }], IsTruncated: true, NextContinuationToken: 'after-D' },
                'after-D': { Contents: [{ Key: 'E' }], IsTruncated: false },
            },
            'second-bucket': {
                '': { Contents: [{ Key: 'A' }], IsTruncated: true, NextContinuationToken: 'after-A' },
                'after-A': { Contents: [{ Key: 'B' }], IsTruncated: false },
            },
        };
        const destination_lists = [];
        bucketDiff._list_objects = async (bucket, _prefix, _max_keys, continuation_token) => {
            const token = continuation_token || '';
            const page = pages[bucket][token];
            if (bucket === 'second-bucket') destination_lists.push(page.Contents[0].Key);
            return page;
        };

        const first = await bucketDiff.get_buckets_diff(params);
        expect(first.second_bucket_cont_token).toEqual('after-A');

        destination_lists.length = 0;
        const second = await bucketDiff.get_buckets_diff({
            ...params,
            current_first_bucket_cont_token: 'after-C',
            current_second_bucket_cont_token: first.second_bucket_cont_token,
        });
        expect(second.keys_diff_map).toEqual({ D: [{ Key: 'D' }] });
        expect(second.second_bucket_cont_token).toEqual('after-A');
        expect(destination_lists).toEqual(['B']);

        destination_lists.length = 0;
        const third = await bucketDiff.get_buckets_diff({
            ...params,
            current_first_bucket_cont_token: 'after-D',
            current_second_bucket_cont_token: second.second_bucket_cont_token,
        });
        expect(third.keys_diff_map).toEqual({ E: [{ Key: 'E' }] });
        expect(destination_lists).toEqual(['B']);
    });

    it('copies D again when the resume token starts after D', async () => {
        // destination: A, D, E. source: C, D. Each list returns one key.
        // D is the next source key and it is on the destination page reached in the first scan.
        const pages = {
            'first-bucket': {
                '': { Contents: [{ Key: 'C' }], IsTruncated: true, NextContinuationToken: 'after-C' },
                'after-C': { Contents: [{ Key: 'D', ETag: 'etag-d' }], IsTruncated: false },
            },
            'second-bucket': {
                '': { Contents: [{ Key: 'A' }], IsTruncated: true, NextContinuationToken: 'after-A' },
                'after-A': { Contents: [{ Key: 'D', ETag: 'etag-d' }], IsTruncated: true, NextContinuationToken: 'after-D' },
                'after-D': { Contents: [{ Key: 'E' }], IsTruncated: false },
            },
        };
        const destination_lists = [];
        bucketDiff._list_objects = async (bucket, _prefix, _max_keys, continuation_token) => {
            const token = continuation_token || '';
            const page = pages[bucket][token];
            if (bucket === 'second-bucket') destination_lists.push(page.Contents[0].Key);
            return page;
        };
        mock_fn2.mockReset();
        replication_utils.get_object_md = mock_fn2.mockResolvedValue({ Metadata: { same: 'md' } });

        const first = await bucketDiff.get_buckets_diff(params);
        expect(first.keys_diff_map).toEqual({ C: [{ Key: 'C' }] });
        expect(first.second_bucket_cont_token).toEqual('after-A');

        destination_lists.length = 0;
        const next_source_page = { ...params, current_first_bucket_cont_token: 'after-C' };
        const resumed = await bucketDiff.get_buckets_diff({
            ...next_source_page,
            current_second_bucket_cont_token: first.second_bucket_cont_token,
        });
        const resumed_lists = destination_lists.splice(0);
        const skipped = await bucketDiff.get_buckets_diff({
            ...next_source_page,
            current_second_bucket_cont_token: 'after-D',
        });

        expect(resumed.keys_diff_map).toEqual({});
        expect(resumed_lists).toEqual(['D']);
        expect(skipped.keys_diff_map).toEqual({ D: [{ Key: 'D', ETag: 'etag-d' }] });
        expect(destination_lists).toEqual(['E']);
    });

    it('does not list C again when the destination page ends on the source page', async () => {
        // destination: A, C, D. source: C, D. Each list returns one key.
        const pages = {
            'first-bucket': {
                '': { Contents: [{ Key: 'C', ETag: 'etag-c' }], IsTruncated: true, NextContinuationToken: 'after-C' },
                'after-C': { Contents: [{ Key: 'D', ETag: 'etag-d' }], IsTruncated: false },
            },
            'second-bucket': {
                '': { Contents: [{ Key: 'A' }], IsTruncated: true, NextContinuationToken: 'after-A' },
                'after-A': { Contents: [{ Key: 'C', ETag: 'etag-c' }], IsTruncated: true, NextContinuationToken: 'after-C' },
                'after-C': { Contents: [{ Key: 'D', ETag: 'etag-d' }], IsTruncated: false },
            },
        };
        const destination_lists = [];
        bucketDiff._list_objects = async (bucket, _prefix, _max_keys, continuation_token) => {
            const token = continuation_token || '';
            const page = pages[bucket][token];
            if (bucket === 'second-bucket') destination_lists.push(page.Contents[0].Key);
            return page;
        };
        mock_fn2.mockReset();
        replication_utils.get_object_md = mock_fn2.mockResolvedValue({ Metadata: { same: 'md' } });

        const first = await bucketDiff.get_buckets_diff(params);
        expect(first.keys_diff_map).toEqual({});
        expect(first.second_bucket_cont_token).toEqual('after-C');

        destination_lists.length = 0;
        const resumed = await bucketDiff.get_buckets_diff({
            ...params,
            current_first_bucket_cont_token: 'after-C',
            current_second_bucket_cont_token: first.second_bucket_cont_token,
        });
        expect(resumed.keys_diff_map).toEqual({});
        expect(destination_lists).toEqual(['D']);
    });

    it('relists the destination page when the source boundary falls inside it', async () => {
        // destination: A B | C E | F. source: C D | E. The source page ends on D, inside C E.
        const pages = {
            'first-bucket': {
                '': {
                    Contents: [{ Key: 'C', ETag: 'etag-c' }, { Key: 'D' }],
                    IsTruncated: true,
                    NextContinuationToken: 'after-D',
                },
                'after-D': { Contents: [{ Key: 'E', ETag: 'etag-e' }], IsTruncated: false },
            },
            'second-bucket': {
                '': {
                    Contents: [{ Key: 'A' }, { Key: 'B' }],
                    IsTruncated: true,
                    NextContinuationToken: 'after-B',
                },
                'after-B': {
                    Contents: [{ Key: 'C', ETag: 'etag-c' }, { Key: 'E', ETag: 'etag-e' }],
                    IsTruncated: true,
                    NextContinuationToken: 'after-E',
                },
                'after-E': { Contents: [{ Key: 'F' }], IsTruncated: false },
            },
        };
        const destination_lists = [];
        bucketDiff._list_objects = async (bucket, _prefix, _max_keys, continuation_token) => {
            const token = continuation_token || '';
            const page = pages[bucket][token];
            if (bucket === 'second-bucket') destination_lists.push(page.Contents.map(item => item.Key));
            return page;
        };
        mock_fn2.mockReset();
        replication_utils.get_object_md = mock_fn2.mockResolvedValue({ Metadata: { same: 'md' } });

        const first = await bucketDiff.get_buckets_diff(params);
        expect(first.keys_diff_map).toEqual({ D: [{ Key: 'D' }] });
        expect(first.second_bucket_cont_token).toEqual('after-B');
        expect(destination_lists).toEqual([['A', 'B'], ['C', 'E']]);

        destination_lists.length = 0;
        const resumed = await bucketDiff.get_buckets_diff({
            ...params,
            current_first_bucket_cont_token: 'after-D',
            current_second_bucket_cont_token: first.second_bucket_cont_token,
        });
        const resumed_lists = destination_lists.splice(0);
        const skipped = await bucketDiff.get_buckets_diff({
            ...params,
            current_first_bucket_cont_token: 'after-D',
            current_second_bucket_cont_token: 'after-E',
        });

        expect(resumed.keys_diff_map).toEqual({});
        expect(resumed_lists).toEqual([['C', 'E']]);
        expect(skipped.keys_diff_map).toEqual({ E: [{ Key: 'E', ETag: 'etag-e' }] });
        expect(destination_lists).toEqual([['F']]);
    });

    it('resumes a truncated version list on the last kept key', async () => {
        // Truncated version lists omit the last key. Its key marker is the previous key.
        // source: B C (D omitted) | D. destination: A B (D omitted) | D E | E.
        bucketDiff.version = true;
        const version = Key => ({ Key, ETag: 'etag-' + Key, VersionId: 'v-' + Key, IsLatest: true });
        const pages = {
            'first-bucket': {
                '': {
                    Versions: [version('B'), version('C'), version('D')],
                    IsTruncated: true,
                    NextContinuationToken: 'opaque-source',
                },
                C: { Versions: [version('D')], IsTruncated: false },
            },
            'second-bucket': {
                '': {
                    Versions: [version('A'), version('B'), version('D')],
                    IsTruncated: true,
                    NextContinuationToken: 'opaque-dest',
                },
                B: { Versions: [version('D'), version('E')], IsTruncated: false },
                D: { Versions: [version('E')], IsTruncated: false },
            },
        };
        const destination_lists = [];
        bucketDiff._list_objects = async (bucket, _prefix, _max_keys, continuation_token) => {
            const token = continuation_token || '';
            const page = pages[bucket][token];
            if (bucket === 'second-bucket') destination_lists.push(page.Versions.map(item => item.Key));
            return page;
        };
        mock_fn2.mockReset();
        replication_utils.get_object_md = mock_fn2.mockResolvedValue({ Metadata: { same: 'md' } });

        const first = await bucketDiff.get_buckets_diff(params);
        expect(first.keys_diff_map).toEqual({ C: [version('C')] });
        expect(first.first_bucket_cont_token).toEqual('C');
        expect(first.second_bucket_cont_token).toEqual('B');
        expect(destination_lists).toEqual([['A', 'B', 'D'], ['D', 'E']]);

        destination_lists.length = 0;
        const resumed = await bucketDiff.get_buckets_diff({
            ...params,
            current_first_bucket_cont_token: first.first_bucket_cont_token,
            current_second_bucket_cont_token: first.second_bucket_cont_token,
        });
        const resumed_lists = destination_lists.splice(0);
        const skipped = await bucketDiff.get_buckets_diff({
            ...params,
            current_first_bucket_cont_token: 'C',
            current_second_bucket_cont_token: 'D',
        });

        expect(resumed.keys_diff_map).toEqual({});
        expect(resumed_lists).toEqual([['D', 'E']]);
        expect(skipped.keys_diff_map).toEqual({ D: [version('D')] });
        expect(destination_lists).toEqual([['E']]);
    });

});

// These tests simulate objects that have MORE versions than a single list page (max_keys) can hold.
// S3 lists versions newest-first and the diff paginates by key only (no VersionIdMarker), so:
//   - a single list page returns just the newest max_keys versions of the first key, IsTruncated=true,
//   - the per-object cap on the diff then keeps only the latest REPLICATION_MAX_VERSIONS_PER_OBJECT of them,
//   - the returned continuation token is the key itself, so the next cycle jumps past it (server uses
//     { $gt: key_marker }) and the key's older versions are never listed.
// We assert the diff is always exactly the first (newest) N versions, on every cycle including a fresh one.
describe('BucketDiff get_buckets_diff with objects over the version page size', () => {
    const PAGE = 1000; // max_keys: how many versions a single list page returns
    let params;
    let bucketDiff;
    const original_limit = config.REPLICATION_MAX_VERSIONS_PER_OBJECT;

    // count versions, newest-first: index 0 is the latest (v0), index count-1 is the oldest.
    const make_versions = (key, count) => Array.from({ length: count }, (_unused, i) => (
        { ETag: `${key}-etag-${i}`, Size: 1, Key: key, VersionId: `${key}-v${i}`, IsLatest: i === 0 }
    ));
    // a truncated page holding just the newest PAGE versions of one key, as S3 would return for a huge object
    const truncated_page = key => ({ Versions: make_versions(key, PAGE), DeleteMarkers: [], IsTruncated: true });
    const empty_page = { Versions: [], DeleteMarkers: [], IsTruncated: false };

    beforeEach(() => {
        config.REPLICATION_MAX_VERSIONS_PER_OBJECT = 100;
        bucketDiff = new BucketDiff({
            first_bucket: 'first-bucket',
            second_bucket: 'second-bucket',
            version: true,
            s3_params: { credentials: { accessKeyId: 'YOUR_ACCESS_KEY_ID', secretAccessKey: 'YOUR_SECRET_ACCESS_KEY' } },
            for_replication: true,
            for_deletion: false,
        });
        params = {
            prefix: '',
            max_keys: PAGE,
            version: true,
            current_first_bucket_cont_token: '',
            current_second_bucket_cont_token: '',
        };
    });
    afterEach(() => {
        config.REPLICATION_MAX_VERSIONS_PER_OBJECT = original_limit;
    });

    // asserts the diff for `key` is exactly the newest 100 versions (v0..v99) and nothing older.
    const expect_latest_100 = (keys_diff_map, key) => {
        const kept = keys_diff_map[key];
        expect(kept).toEqual(make_versions(key, PAGE).slice(0, 100));
        expect(kept).toHaveLength(100);
        expect(kept[0].VersionId).toEqual(`${key}-v0`); // the latest version
        expect(kept[99].VersionId).toEqual(`${key}-v99`); // the 100th-newest version
        expect(kept.some(v => v.VersionId === `${key}-v100`)).toBe(false); // the 101st (older) is not replicated
    };

    it('one object with more than a page of versions: diff is only its latest 100', async () => {
        // destination empty, so every source key falls out of range and lands whole in the diff.
        const pages = {
            'first-bucket': { '': truncated_page('big') },
            'second-bucket': { '': empty_page },
        };
        bucketDiff._list_objects = async (bucket, _prefix, _max_keys, token) => pages[bucket][token || ''];

        const result = await bucketDiff.get_buckets_diff(params);

        expect(Object.keys(result.keys_diff_map)).toEqual(['big']);
        expect_latest_100(result.keys_diff_map, 'big');
        // the continuation token is the key, so the next cycle resumes past it (its older versions are skipped).
        expect(result.first_bucket_cont_token).toEqual('big');
    });

    it('several objects each over the page size: each cycle yields that object latest 100', async () => {
        // Each object fills a whole page on its own. The server resumes with { $gt: key_marker }, so after
        // obj1 the next page starts at obj2, etc. We mirror that by keying the next page on the previous key.
        const pages = {
            'first-bucket': {
                '': truncated_page('obj1'),
                obj1: truncated_page('obj2'),
                obj2: truncated_page('obj3'),
                obj3: empty_page,
            },
            'second-bucket': { '': empty_page },
        };
        bucketDiff._list_objects = async (bucket, _prefix, _max_keys, token) => pages[bucket][token || ''];

        let token = '';
        for (const key of ['obj1', 'obj2', 'obj3']) {
            // eslint-disable-next-line no-await-in-loop
            const result = await bucketDiff.get_buckets_diff({ ...params, current_first_bucket_cont_token: token });
            expect(Object.keys(result.keys_diff_map)).toEqual([key]);
            expect_latest_100(result.keys_diff_map, key);
            expect(result.first_bucket_cont_token).toEqual(key);
            token = result.first_bucket_cont_token;
        }
    });

    it('a fresh cycle re-sees the same latest 100, never the older versions', async () => {
        const pages = {
            'first-bucket': { '': truncated_page('big') },
            'second-bucket': { '': empty_page },
        };
        bucketDiff._list_objects = async (bucket, _prefix, _max_keys, token) => pages[bucket][token || ''];

        const first = await bucketDiff.get_buckets_diff(params);
        // restart from scratch (empty tokens) as a new full scan would.
        const restarted = await bucketDiff.get_buckets_diff(params);

        expect_latest_100(first.keys_diff_map, 'big');
        expect(restarted.keys_diff_map).toEqual(first.keys_diff_map);
    });

    it('a fresh cycle is empty when the destination already holds the latest 100', async () => {
        // The destination holds the same latest 100 versions (matching ETags) copied in a previous cycle.
        // The diff matches on the latest ETag (pos 0) with equal metadata, so nothing is re-replicated and
        // no older version is pulled on top of what was already copied.
        const pages = {
            'first-bucket': { '': truncated_page('big') },
            'second-bucket': { '': { Versions: make_versions('big', 100), DeleteMarkers: [], IsTruncated: false } },
        };
        bucketDiff._list_objects = async (bucket, _prefix, _max_keys, token) => pages[bucket][token || ''];
        // identical user metadata on both sides, so the matching-ETag latest version is not a diff.
        replication_utils.get_object_md = jest.fn().mockResolvedValue({ Metadata: { k: 'v' } });

        const result = await bucketDiff.get_buckets_diff(params);

        expect(result.keys_diff_map).toEqual({});
        // the scan still advances past the key.
        expect(result.first_bucket_cont_token).toEqual('big');
    });

    it('does not suppress missing versions when a shared base sits beyond the cap window', async () => {
        // Regression: the cap must apply to the diff, not to the comparison histories. Source has 100 missing
        // versions (newest-first) followed by the shared base A at index 100; the destination has a newer
        // independent write D on top of A. If the cap truncated the source before comparison, A would be gone,
        // the ETag search would miss, the newer-destination fallback would drop the key, and nothing would
        // replicate. With the cap on the diff only, A is still found and the 100 missing versions replicate.
        const missing = Array.from({ length: 100 }, (_unused, i) => (
            { ETag: `m-${i}`, Size: 1, Key: 'k', VersionId: `m-v${i}`, IsLatest: i === 0, LastModified: new Date(2000 + i) }
        ));
        const shared_src = { ETag: 'A', Size: 1, Key: 'k', VersionId: 'A-src', IsLatest: false, LastModified: new Date(1000) };
        const dest = [
            { ETag: 'D', Size: 1, Key: 'k', VersionId: 'D-dst', IsLatest: true, LastModified: new Date(5000) },
            { ETag: 'A', Size: 1, Key: 'k', VersionId: 'A-dst', IsLatest: false, LastModified: new Date(1000) },
        ];
        const pages = {
            'first-bucket': { '': { Versions: [...missing, shared_src], DeleteMarkers: [], IsTruncated: false } },
            'second-bucket': { '': { Versions: dest, DeleteMarkers: [], IsTruncated: false } },
        };
        bucketDiff._list_objects = async (bucket, _prefix, _max_keys, token) => pages[bucket][token || ''];
        // the shared base A has identical user metadata on both sides.
        replication_utils.get_object_md = jest.fn().mockResolvedValue({ Metadata: {} });

        const result = await bucketDiff.get_buckets_diff(params);

        expect(result.keys_diff_map.k).toEqual(missing);
    });
});

describe('BucketDiff prototype-safe keys_diff_map', () => {
    let bucketDiff;

    beforeEach(() => {
        bucketDiff = new BucketDiff({
            first_bucket: 'first-bucket',
            second_bucket: 'second-bucket',
            version: true,
            s3_params: {
                credentials: {
                    accessKeyId: 'YOUR_ACCESS_KEY_ID',
                    secretAccessKey: 'YOUR_SECRET_ACCESS_KEY',
                },
            },
            for_replication: true,
            for_deletion: false,
        });
    });

    it('keeps source-only __proto__ versions when destination has __proto__a', async () => {
        const key = '__proto__';
        const proto_versions = [
            { ETag: 'etag-p1', Size: 10, Key: key, VersionId: 'vp1', IsLatest: true,
                LastModified: '2026-01-02T00:00:00.000Z' },
            { ETag: 'etag-p0', Size: 10, Key: key, VersionId: 'vp0', IsLatest: false,
                LastModified: '2026-01-01T00:00:00.000Z' },
        ];
        // Use computed keys — { __proto__: ... } object literals set the prototype instead.
        const first_bucket_keys = Object.assign(Object.create(null), {
            [key]: proto_versions,
        });
        const second_bucket_keys = Object.assign(Object.create(null), {
            '__proto__a': [
                { ETag: 'etag-pa', Size: 10, Key: '__proto__a', VersionId: 'vpa', IsLatest: true,
                    LastModified: '2026-01-01T00:00:00.000Z' },
            ],
        });

        const result = await bucketDiff.get_keys_diff(first_bucket_keys, second_bucket_keys, '');

        expect(Object.getPrototypeOf(result.keys_diff_map)).toBe(null);
        expect(Object.hasOwn(result.keys_diff_map, key)).toBe(true);
        expect(result.keys_diff_map[key]).toEqual(proto_versions);
        expect(Object.keys(result.keys_diff_map)).toEqual([key]);
    });

    it('preserves __proto__ across get_buckets_diff page merges', async () => {
        const key = '__proto__';
        const proto_versions = [
            { ETag: 'etag-p1', Size: 10, Key: key, VersionId: 'vp1', IsLatest: true,
                LastModified: '2026-01-02T00:00:00.000Z' },
        ];
        jest.spyOn(bucketDiff, 'get_objects')
            .mockResolvedValueOnce({
                bucket_contents_left: Object.assign(Object.create(null), { [key]: proto_versions }),
                bucket_cont_token: '',
            })
            .mockResolvedValueOnce({
                bucket_contents_left: Object.assign(Object.create(null), {
                    '__proto__a': [
                        { ETag: 'etag-pa', Size: 10, Key: '__proto__a', VersionId: 'vpa', IsLatest: true,
                            LastModified: '2026-01-01T00:00:00.000Z' },
                    ],
                }),
                bucket_cont_token: '',
            });

        const diff = await bucketDiff.get_buckets_diff({
            prefix: key,
            max_keys: 1000,
            current_first_bucket_cont_token: '',
            current_second_bucket_cont_token: '',
        });

        expect(Object.hasOwn(diff.keys_diff_map, key)).toBe(true);
        expect(diff.keys_diff_map[key]).toEqual(proto_versions);
    });
});
