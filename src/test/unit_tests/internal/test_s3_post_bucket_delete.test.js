/* Copyright (C) 2026 NooBaa */
'use strict';

process.env.DISABLE_INIT_RANDOM_SEED = 'true';

jest.mock('../../../util/debug_module', () => () => ({
    log0: jest.fn(),
    log1: jest.fn(),
    log2: jest.fn(),
    log3: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
}));

const post_bucket_delete = require('../../../endpoint/s3/ops/s3_post_bucket_delete');

/**
 * XML body parsers leave Quiet as string arrays (e.g. ['false'], ['true']).
 * @param {{ Quiet?: string, objects?: { Key: string }[], delete_results?: object[] }} opts
 */
function make_req({ Quiet, objects = [{ Key: 'a.txt' }, { Key: 'b.txt' }], delete_results } = {}) {
    const delete_body = {
        Object: objects.map(o => ({ Key: [o.Key] })),
    };
    if (Quiet !== undefined) {
        delete_body.Quiet = [Quiet];
    }
    const results = delete_results || objects.map(() => ({}));
    return {
        params: { bucket: 'test-bucket' },
        headers: {},
        body: { Delete: delete_body },
        object_sdk: {
            delete_multiple_objects: jest.fn().mockResolvedValue(results),
        },
    };
}

describe('s3_post_bucket_delete Quiet mode', () => {
    it('includes Deleted entries when Quiet is the XML string "false"', async () => {
        // Regression: treating Quiet?.[0] as truthy made 'false' suppress Deleted
        const req = make_req({ Quiet: 'false' });
        const reply = await post_bucket_delete.handler(req);

        expect(reply.DeleteResult).toHaveLength(2);
        expect(reply.DeleteResult.map(e => e.Deleted?.Key)).toEqual(['a.txt', 'b.txt']);
        expect(reply.DeleteResult.every(e => e._delete_outcome === 'deleted')).toBe(true);
        expect(reply.DeleteResult.every(e => e.Error === undefined)).toBe(true);
    });

    it('includes Deleted entries when Quiet is omitted', async () => {
        const req = make_req();
        const reply = await post_bucket_delete.handler(req);

        expect(reply.DeleteResult.map(e => e.Deleted?.Key)).toEqual(['a.txt', 'b.txt']);
    });

    it('omits Deleted entries when Quiet is the XML string "true"', async () => {
        const req = make_req({ Quiet: 'true' });
        const reply = await post_bucket_delete.handler(req);

        expect(reply.DeleteResult).toHaveLength(2);
        expect(reply.DeleteResult.every(e => e.Deleted === undefined)).toBe(true);
        expect(reply.DeleteResult.map(e => e._deleted?.Key)).toEqual(['a.txt', 'b.txt']);
        expect(reply.DeleteResult.every(e => e._delete_outcome === 'deleted')).toBe(true);
    });

    it('still returns Error entries in Quiet mode', async () => {
        const req = make_req({
            Quiet: 'true',
            objects: [{ Key: 'ok.txt' }, { Key: 'bad.txt' }],
            delete_results: [
                {},
                { err_code: 'NO_SUCH_KEY', err_message: 'not found' },
            ],
        });
        const reply = await post_bucket_delete.handler(req);

        expect(reply.DeleteResult[0].Deleted).toBeUndefined();
        expect(reply.DeleteResult[0]._deleted?.Key).toBe('ok.txt');
        expect(reply.DeleteResult[1].Error?.Key).toBe('bad.txt');
        expect(reply.DeleteResult[1]._delete_outcome).toBe('error');
    });
});
