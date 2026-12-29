/* Copyright (C) 2026 NooBaa */
'use strict';

const http = require('http');
const { once } = require('events');
const assert = require('assert');

const config = require('../../../../config');
const NamespaceS3 = require('../../../sdk/namespace_s3');
const buffer_utils = require('../../../util/buffer_utils');

const current_body = Buffer.alloc(8192, 'c');
const old_body = Buffer.alloc(8192, 'o');

describe('NamespaceS3 reads', () => {
    let server;
    let ns;
    let requests;

    beforeEach(async () => {
        requests = [];
        server = http.createServer();
        server.on('request', (req, res) => {
            const version_id = new URL(req.url, 'http://localhost').searchParams.get('versionId');
            const { range } = req.headers;
            requests.push({
                version_id,
                range,
                force_evict: req.headers[config.NSFS_GLACIER_FORCE_EVICT_HTTP_HEADER],
            });
            const body = version_id === 'old' ? old_body : current_body;
            res.setHeader('ETag', '"etag"');
            if (range) {
                const [, start, end] = (/bytes=(\d+)-(\d+)/).exec(range).map(Number);
                res.statusCode = 206;
                res.setHeader('Content-Range', `bytes ${start}-${end}/${body.length}`);
                res.setHeader('Content-Length', end - start + 1);
                res.end(body.subarray(start, end + 1));
            } else {
                res.setHeader('Content-Length', body.length);
                res.end(body);
            }
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        assert(address && typeof address === 'object');
        ns = new NamespaceS3({
            namespace_resource_id: 'ns',
            bucket: 'source',
            stats: undefined,
            s3_params: {
                endpoint: `http://127.0.0.1:${address.port}`,
                region: 'us-east-1',
                forcePathStyle: true,
                credentials: { accessKeyId: 'key', secretAccessKey: 'secret' },
            },
        });
    });

    afterEach(async () => {
        ns.s3.destroy();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    });

    it.each([
        ['full', {}, undefined, undefined],
        ['range', { start: 4096, end: 4104 }, 'bytes=4096-4103', undefined],
        ['force-evict', { glacier_force_evict: true }, undefined, 'true'],
    ])('sends the requested version on a %s read', async (name, options, range, force_evict) => {
        const body = await ns.read_object_stream({ bucket: 'source', key: 'key', version_id: 'old', ...options });
        const data = await buffer_utils.read_stream_join(body);
        expect(requests).toEqual([{ version_id: 'old', range, force_evict }]);
        const expected = 'start' in options ? old_body.subarray(options.start, options.end) : old_body;
        expect(data.equals(expected)).toBe(true);
    });

    it('omits the version when reading the current object', async () => {
        const body = await ns.read_object_stream({ bucket: 'source', key: 'key' });
        expect((await buffer_utils.read_stream_join(body)).equals(current_body)).toBe(true);
        expect(requests).toEqual([{ version_id: null, range: undefined, force_evict: undefined }]);
    });
});
