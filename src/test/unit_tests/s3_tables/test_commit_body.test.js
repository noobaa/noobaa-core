/* Copyright (C) 2026 NooBaa */
'use strict';

const crypto = require('node:crypto');
const { PassThrough } = require('node:stream');
const commit_body = require('../../../sdk/s3_tables/s3_tables_commit_body');

const { parse_content_length, read_body, stream_body, buffer_body } = commit_body;

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

describe('commit body - Content-Length', () => {

    it('parses a decimal header and a number', () => {
        expect(parse_content_length('123')).toBe(123);
        expect(parse_content_length(0)).toBe(0);
    });

    it('treats an absent header as no length', () => {
        expect(parse_content_length(undefined)).toBeUndefined();
        expect(parse_content_length('')).toBeUndefined();
    });

    it.each([['-1'], ['1.5'], ['12abc'], [['1', '2']], [-3], [Number.MAX_VALUE]])(
        'refuses a malformed header %p as InvalidRequest', header => {
            let err;
            try {
                parse_content_length(header);
            } catch (e) {
                err = e;
            }
            expect(err?.code).toBe('InvalidRequest');
        });
});

describe('commit body - read_body', () => {

    it('reads the whole body', async () => {
        const s = new PassThrough();
        const p = read_body(s, { max_bytes: 100, timeout_ms: 1000 });
        s.write('hello ');
        s.end('world');
        expect((await p).toString()).toBe('hello world');
    });

    it('refuses a body over the limit while reading, and stops reading', async () => {
        const s = new PassThrough();
        const p = read_body(s, { max_bytes: 8, timeout_ms: 1000 });
        s.write('0123456789');
        await expect(p).rejects.toMatchObject({ code: 'InvalidRequest' });
        expect(s.isPaused()).toBe(true);
    });

    it('refuses a client that stalls mid-body once the deadline passes', async () => {
        const s = new PassThrough();
        const p = read_body(s, { max_bytes: 100, timeout_ms: 50 });
        s.write('partial');
        await expect(p).rejects.toMatchObject({ code: 'InvalidRequest', details: { body_timeout: true } });
    });

    it('fails as TransientFailure when the client disconnects mid-body', async () => {
        const s = new PassThrough();
        const p = read_body(s, { max_bytes: 100, timeout_ms: 1000 });
        s.write('partial');
        s.destroy();
        await expect(p).rejects.toMatchObject({ code: 'TransientFailure' });
    });

    it('fails as TransientFailure on a stream error', async () => {
        const s = new PassThrough();
        const p = read_body(s, { max_bytes: 100, timeout_ms: 1000 });
        s.destroy(new Error('ECONNRESET'));
        await expect(p).rejects.toMatchObject({ code: 'TransientFailure' });
    });

    it('accepts a body that matches the signed digest', async () => {
        const s = new PassThrough();
        const body = Buffer.from('{"updates":[]}');
        const p = read_body(s, { max_bytes: 100, timeout_ms: 1000, expected_sha256_hex: sha256(body).toUpperCase() });
        s.end(body);
        expect((await p).equals(body)).toBe(true);
    });

    it('refuses a body that does not match the signed digest', async () => {
        const s = new PassThrough();
        const p = read_body(s, { max_bytes: 100, timeout_ms: 1000, expected_sha256_hex: sha256(Buffer.from('other')) });
        s.end('{"updates":[]}');
        await expect(p).rejects.toMatchObject({ code: 'InvalidRequest', details: { bad_digest: true } });
    });

    it('refuses a missing limit or deadline as a programming error', async () => {
        await expect(read_body(new PassThrough(), { max_bytes: undefined, timeout_ms: 10 })).rejects.toThrow(TypeError);
        await expect(read_body(new PassThrough(), { max_bytes: 10, timeout_ms: 0 })).rejects.toThrow(TypeError);
    });
});

describe('commit body - wrappers', () => {

    it('stream_body carries the Content-Length and reads once', async () => {
        const s = new PassThrough();
        const body = stream_body(s, { content_length: '3' });
        expect(body.content_length).toBe(3);
        const p = body.read({ max_bytes: 10, timeout_ms: 1000 });
        s.end('abc');
        expect((await p).toString()).toBe('abc');
        await expect(body.read({ max_bytes: 10, timeout_ms: 1000 })).rejects.toThrow(TypeError);
    });

    it('stream_body does not read before read() is called', () => {
        const s = new PassThrough();
        stream_body(s, {});
        s.write('x');
        expect(s.readableLength).toBe(1);
    });

    it('buffer_body enforces the limit', async () => {
        const body = buffer_body('abcdef');
        expect(body.content_length).toBe(6);
        await expect(body.read({ max_bytes: 3, timeout_ms: 1 })).rejects.toMatchObject({ code: 'InvalidRequest' });
        expect((await body.read({ max_bytes: 6, timeout_ms: 1 })).toString()).toBe('abcdef');
    });
});
