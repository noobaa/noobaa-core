/* Copyright (C) 2016 NooBaa */
'use strict';

jest.mock('../../../util/debug_module', () => () => ({
    set_module_level: () => undefined,
    log0: () => undefined,
    log1: () => undefined,
    log2: () => undefined,
    warn: () => undefined,
    error: () => undefined,
}));

jest.mock('../../../server/system_services/system_store', () => ({
    get_instance: () => ({
        data: { pools: [] },
        new_system_store_id: jest.fn(),
    }),
}));

jest.mock('../../../server/notifications/dispatcher', () => ({
    instance: () => ({
        activity: jest.fn(),
    }),
}));

jest.mock('../../../server/node_services/nodes_client', () => ({
    instance: () => ({}),
}));

jest.mock('../../../server/node_services/node_allocator', () => ({}));

const mongodb = require('mongodb');
const SensitiveString = require('../../../util/sensitive_string');
const { get_tier_info } = require('../../../server/system_services/tier_server');

function make_tier(spread_pools) {
    return {
        name: new SensitiveString('tier-1'),
        data_placement: 'SPREAD',
        storage_class: undefined,
        chunk_config: {
            chunk_coder_config: { replicas: 1 },
        },
        mirrors: [{
            _id: new mongodb.ObjectId(),
            spread_pools,
        }],
    };
}

function assert_schema_pool_names(names) {
    expect(Array.isArray(names)).toBe(true);
    for (const name of names) {
        expect(name).not.toBeUndefined();
        expect(name).not.toBeNull();
    }
}

describe('get_tier_info dangling spread_pools', () => {

    it('keeps resolved pool names', () => {
        const pool = {
            _id: new mongodb.ObjectId(),
            name: new SensitiveString('aws-store'),
        };
        const info = get_tier_info(make_tier([pool]));
        expect(info.attached_pools).toEqual([pool.name]);
        expect(info.mirror_groups[0].pools).toEqual([pool.name]);
        assert_schema_pool_names(info.attached_pools);
        assert_schema_pool_names(info.mirror_groups[0].pools);
    });

    it('omits null spread_pools entries', () => {
        const info = get_tier_info(make_tier([null]));
        expect(info.attached_pools).toEqual([]);
        expect(info.mirror_groups[0].pools).toEqual([]);
        assert_schema_pool_names(info.attached_pools);
        assert_schema_pool_names(info.mirror_groups[0].pools);
    });

    it('omits unresolved ObjectId spread_pools entries', () => {
        const info = get_tier_info(make_tier([new mongodb.ObjectId()]));
        expect(info.attached_pools).toEqual([]);
        expect(info.mirror_groups[0].pools).toEqual([]);
        assert_schema_pool_names(info.attached_pools);
        assert_schema_pool_names(info.mirror_groups[0].pools);
    });

    it('keeps live pools and omits holes in the same mirror', () => {
        const pool = {
            _id: new mongodb.ObjectId(),
            name: new SensitiveString('gcp-store'),
        };
        const info = get_tier_info(make_tier([pool, null, new mongodb.ObjectId()]));
        expect(info.attached_pools).toEqual([pool.name]);
        expect(info.mirror_groups[0].pools).toEqual([pool.name]);
        assert_schema_pool_names(info.attached_pools);
        assert_schema_pool_names(info.mirror_groups[0].pools);
    });
});
