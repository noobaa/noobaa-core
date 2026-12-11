/* Copyright (C) 2026 NooBaa */
/* eslint max-lines-per-function: ['error', 700] */

'use strict';

const config = require('../../../../config');
const CONSTANTS = require('../../../common/constants');
const SensitiveString = require('../../../util/sensitive_string');
const system_utils = require('../../../server/utils/system_utils');
const { MDStore } = require('../../../server/object_services/md_store');
const object_server = require('../../../server/object_services/object_server');

describe('object_server - delete_multiple_objects', () => {

    let mock_req;
    let mdstore_instance_stub;
    let delete_objects_by_keys_stub;
    let alloc_object_version_seq_stub;
    let alloc_next_n_object_version_seq_stub;

    beforeEach(() => {
        mdstore_instance_stub = {
            delete_objects_by_keys: jest.fn(),
            alloc_object_version_seq: jest.fn(),
            alloc_next_n_object_version_seq: jest.fn(),
            make_md_id: jest.fn(),
            get_object_version_id: jest.fn().mockReturnValue('v123')
        };

        jest.spyOn(MDStore, 'instance').mockReturnValue(mdstore_instance_stub);

        jest.spyOn(system_utils, 'system_in_maintenance').mockReturnValue(false);

        delete_objects_by_keys_stub = mdstore_instance_stub.delete_objects_by_keys;

        alloc_object_version_seq_stub = mdstore_instance_stub.alloc_object_version_seq;

        alloc_next_n_object_version_seq_stub = mdstore_instance_stub.alloc_next_n_object_version_seq;

        mock_req = {
            system: {
                _id: 'system_id_123',
                buckets_by_name: {
                    'test-bucket': {
                        _id: 'bucket_id_123',
                        name: 'test-bucket',
                        versioning: CONSTANTS.S3.VERSIONING.DISABLED
                    }
                }
            },
            rpc_params: {
                bucket: new SensitiveString('test-bucket'),
                objects: []
            },
            bucket: null
        };
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    describe('Non-versioned bucket (VERSIONING.DISABLED)', () => {

        test('should successfully delete multiple objects', async () => {
            const objects = [
                { key: 'file1.txt' },
                { key: 'file2.txt' },
                { key: 'file3.txt' }
            ];

            mock_req.rpc_params.objects = objects;

            const deleted_objs = [
                { data: { key: 'file1.txt', _id: 'obj1' } },
                { data: { key: 'file2.txt', _id: 'obj2' } },
                { data: { key: 'file3.txt', _id: 'obj3' } }
            ];

            delete_objects_by_keys_stub.mockResolvedValue(deleted_objs);

            alloc_next_n_object_version_seq_stub
                .mockResolvedValue({
                    start: 1,
                    end: 3
                });

            const results = await object_server.delete_multiple_objects(mock_req);

            expect(results).toHaveLength(3);

            expect(results[0]).toHaveProperty('seq');
            expect(results[1]).toHaveProperty('seq');
            expect(results[2]).toHaveProperty('seq');

            expect(delete_objects_by_keys_stub).toHaveBeenCalledTimes(1);
        });

        test('should handle duplicate keys in request', async () => {
            const objects = [
                { key: 'file1.txt' },
                { key: 'file1.txt' },
                { key: 'file2.txt' }
            ];

            mock_req.rpc_params.objects = objects;

            const deleted_objs = [
                { data: { key: 'file1.txt', _id: 'obj1' } },
                { data: { key: 'file2.txt', _id: 'obj2' } }
            ];

            delete_objects_by_keys_stub.mockResolvedValue(deleted_objs);

            alloc_next_n_object_version_seq_stub
                .mockResolvedValue({
                    start: 1,
                    end: 3
                });

            const results = await object_server.delete_multiple_objects(mock_req);

            expect(results).toHaveLength(3);

            expect(results[0]).toHaveProperty('seq');
            expect(results[1]).toHaveProperty('seq');
            expect(results[2]).toHaveProperty('seq');
        });

        test('should filter out non-null version_id for non-versioned bucket', async () => {
            const objects = [
                { key: 'file1.txt', version_id: 'v123' },
                { key: 'file2.txt' },
                { key: 'file3.txt', version_id: CONSTANTS.S3.VERSION_NULL }
            ];

            mock_req.rpc_params.objects = objects;

            const deleted_objs = [
                { data: { key: 'file2.txt', _id: 'obj2' } },
                { data: { key: 'file3.txt', _id: 'obj3' } }
            ];

            delete_objects_by_keys_stub.mockResolvedValue(deleted_objs);

            alloc_next_n_object_version_seq_stub
                .mockResolvedValue({
                    start: 1,
                    end: 2
                });

            alloc_object_version_seq_stub.mockResolvedValue(100);

            const results = await object_server.delete_multiple_objects(mock_req);

            expect(results).toHaveLength(3);

            expect(results[0]).toHaveProperty('seq');
            expect(results[1]).toHaveProperty('seq');
            expect(results[2]).toHaveProperty('seq');
        });

        test('should handle objects not found in DB', async () => {
            const objects = [
                { key: 'file1.txt' },
                { key: 'file2.txt' },
                { key: 'file3.txt' }
            ];

            mock_req.rpc_params.objects = objects;

            const deleted_objs = [
                { data: { key: 'file1.txt', _id: 'obj1' } },
                { data: { key: 'file3.txt', _id: 'obj3' } }
            ];

            delete_objects_by_keys_stub.mockResolvedValue(deleted_objs);

            alloc_next_n_object_version_seq_stub
                .mockResolvedValue({
                    start: 1,
                    end: 2
                });

            alloc_object_version_seq_stub.mockResolvedValue(100);

            const results = await object_server.delete_multiple_objects(mock_req);

            expect(results).toHaveLength(3);

            expect(results[0]).toHaveProperty('seq');
            expect(results[1]).toHaveProperty('seq');
            expect(results[2]).toHaveProperty('seq');

            expect(alloc_object_version_seq_stub).toHaveBeenCalledTimes(1);
        });

        test('should handle batch processing for large number of objects', async () => {
            const batch_size =
                config.DELETE_OBJECTS_BATCH_SIZE || 100;

            const num_objects =
                batch_size * 2 + 50;

            const objects = Array.from(
                { length: num_objects },
                (_, i) => ({
                    key: `file${i}.txt`
                })
            );

            mock_req.rpc_params.objects = objects;

            const deleted_objs = objects.map((obj, i) => ({
                data: {
                    key: obj.key,
                    _id: `obj${i}`
                }
            }));

            delete_objects_by_keys_stub
                .mockResolvedValueOnce(
                    deleted_objs.slice(0, batch_size)
                )
                .mockResolvedValueOnce(
                    deleted_objs.slice(
                        batch_size,
                        batch_size * 2
                    )
                )
                .mockResolvedValueOnce(
                    deleted_objs.slice(batch_size * 2)
                );

            alloc_next_n_object_version_seq_stub
                .mockResolvedValue({
                    start: 1,
                    end: num_objects
                });

            const results = await object_server.delete_multiple_objects(mock_req);

            expect(results).toHaveLength(num_objects);

            expect(delete_objects_by_keys_stub).toHaveBeenCalledTimes(3);
        });

        test('should handle errors during delete and return InternalError', async () => {
            const objects = [
                { key: 'file1.txt' },
                { key: 'file2.txt' }
            ];

            mock_req.rpc_params.objects = objects;

            delete_objects_by_keys_stub
                .mockRejectedValue(
                    new Error('Database connection failed')
                );

            const results = await object_server.delete_multiple_objects(mock_req);

            expect(results).toHaveLength(2);

            expect(results[0]).toHaveProperty(
                'err_code',
                'InternalError'
            );

            expect(results[0]).toHaveProperty(
                'err_message',
                'Database connection failed'
            );

            expect(results[1]).toHaveProperty(
                'err_code',
                'InternalError'
            );
        });

        test('should handle empty objects array', async () => {
            mock_req.rpc_params.objects = [];

            const results =
                await object_server.delete_multiple_objects(mock_req);

            expect(results).toHaveLength(0);

            expect(delete_objects_by_keys_stub).not.toHaveBeenCalled();
        });
    });
});

describe('object_server - update_bulk_delete_results', () => {

    let mdstore_instance_stub;
    let alloc_next_n_object_version_seq_stub;
    let alloc_object_version_seq_stub;

    beforeEach(() => {
        mdstore_instance_stub = {
            alloc_next_n_object_version_seq: jest.fn(),
            alloc_object_version_seq: jest.fn(),
            get_object_version_id: jest.fn()
                .mockReturnValue('v123')
        };

        jest.spyOn(MDStore, 'instance')
            .mockReturnValue(mdstore_instance_stub);

        jest.spyOn(system_utils, 'system_in_maintenance')
            .mockReturnValue(false);

        alloc_next_n_object_version_seq_stub = mdstore_instance_stub.alloc_next_n_object_version_seq;

        alloc_object_version_seq_stub = mdstore_instance_stub.alloc_object_version_seq;
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('should update results with sequential version numbers', async () => {

        const objects = [
            { data: { key: 'file1.txt', _id: 'obj1' } },
            { data: { key: 'file2.txt', _id: 'obj2' } },
            { data: { key: 'file3.txt', _id: 'obj3' } }
        ];

        const object_index_map = {
            'file1.txt': [0],
            'file2.txt': [1],
            'file3.txt': [2]
        };

        const results = new Array(3);

        alloc_next_n_object_version_seq_stub
            .mockResolvedValue({
                start: 100,
                end: 102
            });

        await object_server.__testing
            .update_bulk_delete_results(
                objects,
                object_index_map,
                results,
                3
            );

        expect(results[0]).toHaveProperty('seq', 100);

        expect(results[0])
            .toHaveProperty(
                'deleted_version_id',
                'v123'
            );

        expect(results[1]).toHaveProperty('seq', 101);

        expect(results[2]).toHaveProperty('seq', 102);

        expect(alloc_next_n_object_version_seq_stub).toHaveBeenCalledTimes(1);

        expect(alloc_next_n_object_version_seq_stub).toHaveBeenCalledWith(3);
    });

    test('should handle duplicate keys with multiple indices', async () => {
        const objects = [
            { data: { key: 'file1.txt', _id: 'obj1' } }
        ];

        const object_index_map = {
            'file1.txt': [0, 1, 2]
        };

        const results = new Array(3);

        alloc_next_n_object_version_seq_stub
            .mockResolvedValue({
                start: 100,
                end: 102
            });

        await object_server.__testing
            .update_bulk_delete_results(
                objects,
                object_index_map,
                results,
                3
            );

        expect(results[0]).toHaveProperty('seq', 100);

        expect(results[1]).toHaveProperty('seq', 101);

        expect(results[2]).toHaveProperty('seq', 102);

        expect(results[0])
            .toHaveProperty(
                'deleted_version_id',
                'v123'
            );

        expect(results[1])
            .toHaveProperty(
                'deleted_version_id',
                'v123'
            );

        expect(results[2])
            .toHaveProperty(
                'deleted_version_id',
                'v123'
            );
    });

    test('should allocate individual seq when exceeding allocated range', async () => {
        const objects = [
            { data: { key: 'file1.txt', _id: 'obj1' } },
            { data: { key: 'file2.txt', _id: 'obj2' } }
        ];

        const object_index_map = {
            'file1.txt': [0],
            'file2.txt': [1]
        };

        const results = new Array(2);

        alloc_next_n_object_version_seq_stub
            .mockResolvedValue({
                start: 100,
                end: 100
            });

        alloc_object_version_seq_stub.mockResolvedValue(200);

        await object_server.__testing
            .update_bulk_delete_results(
                objects,
                object_index_map,
                results,
                2
            );

        expect(results[0]).toHaveProperty('seq', 100);

        expect(results[1]).toHaveProperty('seq', 200);

        expect(alloc_object_version_seq_stub).toHaveBeenCalledTimes(1);
    });

    test('should handle empty objects array', async () => {
        await object_server.__testing
            .update_bulk_delete_results(
                [],
                {},
                [],
                0
            );

        expect(alloc_next_n_object_version_seq_stub).not.toHaveBeenCalled();

        expect(alloc_object_version_seq_stub).not.toHaveBeenCalled();
    });

    test('should handle objects with delete_marker flag', async () => {
        const objects = [
            {
                data: {
                    key: 'file1.txt',
                    _id: 'obj1',
                    delete_marker: true
                }
            }
        ];

        const object_index_map = {
            'file1.txt': [0]
        };

        const results = new Array(1);

        alloc_next_n_object_version_seq_stub
            .mockResolvedValue({
                start: 100,
                end: 100
            });

        await object_server.__testing
            .update_bulk_delete_results(
                objects,
                object_index_map,
                results,
                1
            );

        expect(results[0]).toHaveProperty('seq', 100);

        expect(results[0])
            .toHaveProperty(
                'deleted_delete_marker',
                true
            );
    });

    test('should process multiple objects with mixed indices', async () => {
        const objects = [
            { data: { key: 'file1.txt', _id: 'obj1' } },
            { data: { key: 'file2.txt', _id: 'obj2' } }
        ];

        const object_index_map = {
            'file1.txt': [0, 2],
            'file2.txt': [1, 3]
        };

        const results = new Array(4);

        alloc_next_n_object_version_seq_stub
            .mockResolvedValue({
                start: 100,
                end: 103
            });

        await object_server.__testing
            .update_bulk_delete_results(
                objects,
                object_index_map,
                results,
                4
            );

        expect(results[0]).toHaveProperty('seq', 100);

        expect(results[1]).toHaveProperty('seq', 102);

        expect(results[2]).toHaveProperty('seq', 101);

        expect(results[3]).toHaveProperty('seq', 103);
    });
});

describe('object_server - abort_object_upload', () => {
    const obj_id = '507f1f77bcf86cd799439011';
    let md;

    beforeEach(() => {
        md = {
            is_valid_md_id: jest.fn().mockReturnValue(true),
            make_md_id: jest.fn(id => id),
            find_object_by_id: jest.fn(),
            delete_object_by_id: jest.fn().mockResolvedValue(undefined),
            delete_object_and_multiparts_by_id: jest.fn().mockResolvedValue(undefined),
        };
        jest.spyOn(MDStore, 'instance').mockReturnValue(md);
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    function make_req(bucket_quota) {
        return {
            system: {
                _id: 'system-id',
                buckets_by_name: {
                    'test-bucket': {
                        _id: 'bucket-id',
                        quota: bucket_quota,
                    },
                },
            },
            rpc_params: {
                bucket: new SensitiveString('test-bucket'),
                key: 'obj',
                obj_id,
            },
        };
    }

    function upload(triggers) {
        return {
            _id: obj_id,
            system: 'system-id',
            bucket: 'bucket-id',
            key: 'obj',
            upload_started: obj_id,
            triggers,
        };
    }

    test('releases multiparts when the upload is tagged for quota after the bucket leaves strict mode', async () => {
        md.find_object_by_id.mockResolvedValue(upload(['quota']));

        await object_server.abort_object_upload(make_req(undefined));

        expect(md.delete_object_and_multiparts_by_id).toHaveBeenCalledWith(obj_id);
        expect(md.delete_object_by_id).not.toHaveBeenCalled();
    });

    test('leaves multipart cleanup for later when the upload has no quota tag', async () => {
        md.find_object_by_id.mockResolvedValue(upload(undefined));

        await object_server.abort_object_upload(make_req({
            mode: 'strict',
            size: { value: 1, unit: 'G' },
        }));

        expect(md.delete_object_by_id).toHaveBeenCalledWith(obj_id);
        expect(md.delete_object_and_multiparts_by_id).not.toHaveBeenCalled();
    });
});

describe('object_server._is_object_locked', () => {
    const { _is_object_locked } = object_server.__testing;
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const past = new Date(Date.now() - 24 * 60 * 60 * 1000);

    test('returns false when lock_settings are missing', () => {
        expect(_is_object_locked({})).toBe(false);
        expect(_is_object_locked({ lock_settings: {} })).toBe(false);
    });

    test('returns true for legal hold ON', () => {
        expect(_is_object_locked({
            lock_settings: { legal_hold: { status: 'ON' } },
        })).toBe(true);
    });

    test('returns false for legal hold OFF', () => {
        expect(_is_object_locked({
            lock_settings: { legal_hold: { status: 'OFF' } },
        })).toBe(false);
    });

    test('returns true for active COMPLIANCE retention', () => {
        expect(_is_object_locked({
            lock_settings: {
                retention: { mode: 'COMPLIANCE', retain_until_date: future },
            },
        })).toBe(true);
    });

    test('returns true for active GOVERNANCE retention without bypass', () => {
        expect(_is_object_locked({
            lock_settings: {
                retention: { mode: 'GOVERNANCE', retain_until_date: future },
            },
        })).toBe(true);
    });

    test('returns false for active GOVERNANCE retention with bypass', () => {
        // bypass_governance is an options flag for this helper (not object MD).
        // Real authorization of the Bypass header is done at the S3 endpoint.
        expect(_is_object_locked({
            lock_settings: {
                retention: { mode: 'GOVERNANCE', retain_until_date: future },
            },
        }, { bypass_governance: true })).toBe(false);
    });

    test('returns false when retention has expired', () => {
        expect(_is_object_locked({
            lock_settings: {
                retention: { mode: 'COMPLIANCE', retain_until_date: past },
            },
        })).toBe(false);
        expect(_is_object_locked({
            lock_settings: {
                retention: { mode: 'GOVERNANCE', retain_until_date: past },
            },
        })).toBe(false);
    });

    test('returns false when retain_until_date equals now', () => {
        const now = new Date('2026-08-03T12:00:00.000Z');
        expect(_is_object_locked({
            lock_settings: {
                retention: { mode: 'COMPLIANCE', retain_until_date: now },
            },
        }, { now })).toBe(false);
    });

    test('returns true for future retention with unrecognized mode (fail closed)', () => {
        expect(_is_object_locked({
            lock_settings: {
                retention: { mode: 'UNKNOWN', retain_until_date: future },
            },
        })).toBe(true);
    });
});
