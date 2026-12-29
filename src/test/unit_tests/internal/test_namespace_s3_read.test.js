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
    let sockets;
    let respond;
    let drain_timeout_ms;

    beforeEach(async () => {
        drain_timeout_ms = config.NAMESPACE_S3_INLINE_DRAIN_TIMEOUT_MS;
        requests = [];
        sockets = [];
        server = http.createServer((req, res) => {
            const version_id = new URL(req.url, 'http://localhost').searchParams.get('versionId');
            const { range } = req.headers;
            requests.push({
                version_id,
                range,
                force_evict: req.headers[config.NSFS_GLACIER_FORCE_EVICT_HTTP_HEADER],
            });
            res.setHeader('ETag', '"etag"');
            respond(req, res, version_id === 'old' ? old_body : current_body);
        });
        server.on('connection', socket => sockets.push(socket));
        respond = (req, res, body) => {
            const { range } = req.headers;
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
        };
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
        config.NAMESPACE_S3_INLINE_DRAIN_TIMEOUT_MS = drain_timeout_ms;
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

    async function wait_for_socket_close() {
        expect(sockets).toHaveLength(1);
        const [socket] = sockets;
        if (!socket.destroyed) await once(socket, 'close', { signal: AbortSignal.timeout(1500) });
    }

    it('reuses connections across inline metadata reads', async () => {
        for (let i = 0; i < 20; ++i) {
            const md = await ns.read_object_md({ bucket: 'source', key: 'key' });
            expect(md.size).toBe(current_body.length);
            expect(md.first_range_data).toBeUndefined();
        }
        expect(requests).toHaveLength(20);
        expect(sockets.length).toBeLessThanOrEqual(3);
    });

    it.each([true, false])('closes an oversized response that ignored Range (Content-Length set: %s)', async with_length => {
        respond = (req, res) => {
            if (with_length) {
                res.setHeader('Content-Length', current_body.length);
                res.flushHeaders();
            } else {
                res.write(current_body);
            }
        };
        const md = await ns.read_object_md({ bucket: 'source', key: 'key' });
        expect(md.size).toBe(with_length ? current_body.length : 0);
        expect(md.first_range_data).toBeUndefined();
        await wait_for_socket_close();
    });

    function stall_inline_reply(req, res) {
        res.statusCode = 206;
        res.setHeader('Content-Range', 'bytes 0-4095/8192');
        res.setHeader('Content-Length', 4096);
        res.write('partial body');
    }

    it('returns metadata before timing out a stalled inline body', async () => {
        config.NAMESPACE_S3_INLINE_DRAIN_TIMEOUT_MS = 100;
        respond = stall_inline_reply;
        const md = await ns.read_object_md({ bucket: 'source', key: 'key' });
        expect(md.size).toBe(current_body.length);
        expect(md.first_range_data).toBeUndefined();
        expect(sockets[0].destroyed).toBe(false);
        await wait_for_socket_close();
    });

    it('handles a truncated inline body after returning metadata', async () => {
        /** @type {http.ServerResponse} */
        let response;
        respond = (req, res) => {
            response = res;
            stall_inline_reply(req, res);
        };
        const md = await ns.read_object_md({ bucket: 'source', key: 'key' });
        expect(md.size).toBe(current_body.length);
        assert(response);
        response.destroy();
        await wait_for_socket_close();
    });

    it('releases the inline body even if metadata processing throws', async () => {
        config.NAMESPACE_S3_INLINE_DRAIN_TIMEOUT_MS = 100;
        respond = stall_inline_reply;
        jest.spyOn(ns, '_get_s3_object_info').mockImplementationOnce(() => {
            throw new Error('metadata processing failed');
        });
        await expect(ns.read_object_md({ bucket: 'source', key: 'key' })).rejects.toThrow('metadata processing failed');
        await wait_for_socket_close();
    });

    it('falls back to HEAD for an empty object', async () => {
        respond = (req, res) => {
            if (req.method === 'GET') {
                res.statusCode = 416;
                res.end('<Error><Code>InvalidRange</Code></Error>');
            } else {
                res.setHeader('Content-Length', 0);
                res.end();
            }
        };
        const md = await ns.read_object_md({ bucket: 'source', key: 'key' });
        expect(md.size).toBe(0);
        expect(requests.map(req => req.range)).toEqual([`bytes=0-${config.INLINE_MAX_SIZE - 1}`, undefined]);
    });

    it('keeps an SDK v2 Buffer as inline data', async () => {
        const body = current_body.subarray(0, config.INLINE_MAX_SIZE);
        jest.spyOn(ns.s3, 'getObject').mockResolvedValue({ Body: body, ContentLength: body.length });
        const md = await ns.read_object_md({ bucket: 'source', key: 'key' });
        expect(md.first_range_data).toBe(body);
    });
});
