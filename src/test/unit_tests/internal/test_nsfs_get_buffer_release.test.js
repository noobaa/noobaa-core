/* Copyright (C) 2016 NooBaa */
'use strict';

// Every buffer FileReader.read_into_stream takes from the pool must come back,
// including when the client goes away mid-response. Two ways it did not:
//
// Leak 1  the loop parked on `await drain_promise` after a write that returned
//         false. wait_drain used events.once(writable, 'drain', { signal }),
//         which settles on 'drain', 'error' or the signal - not on 'close'. A
//         response destroyed without an error emits only 'close', so the await
//         never returned, the finally never ran, and the buffer the loop was
//         holding was gone for the life of the process.
//         Fixed by wait_drain rejecting with STREAM_CLOSED on 'close'.
//
// Leak 2  the response's socket has ended but is not destroyed yet. A write in
//         that window is queued in outputData, which is never flushed once the
//         socket closes, so the write callback that returns the buffer never
//         runs. Fixed by is_writable_closed, checked immediately before the
//         write while buffer_pool_cleanup still owns the buffer.
//
// A client that resets instead of closing gracefully never hit either one: the
// reset raises a socket error, which aborts the signal, and the loop exits
// through its finally. That is what the control cases below pin down.
//
// On how far a client can take you, measured on Node v24 against a live
// endpoint before the fix: Leak 2 reproduced end to end, Leak 1 did not. A
// client that stops reading mid-response, with or without a FIN first, pinned
// two buffers for as long as it stayed connected and got every one back when
// it left - the server saw no event at all in between. Destroy the socket and
// node destroys the request with a ConnResetException, which fires req 'error'
// and aborts the signal. So Leak 1 needed a destroy reaching nothing the abort
// controller listens on, which is why that case destroys the response directly
// rather than through a socket. The hang was real; only its trigger was out of
// a client's reach. Keep the case: the stall below shares the same code path,
// and that one a client reaches easily.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const stream = require('stream');
const assert = require('assert');

const config = require('../../../../config');
const buffer_utils = require('../../../util/buffer_utils');
const native_fs_utils = require('../../../util/native_fs_utils');
const { FileReader } = require('../../../util/file_reader');
const FileWriter = require('../../../util/file_writer');

/**
 * A timer that loses the race cleanly. An uncancelled setTimeout keeps the
 * event loop alive and makes jest warn about open handles.
 * @returns {{ promise: Promise<any>, cancel: () => void }}
 */
function deadline(ms, value) {
    let timer;
    const promise = new Promise(res => { timer = setTimeout(() => res(value), ms); });
    return { promise, cancel: () => clearTimeout(timer) };
}

const BUF_SIZE = 1024 * 1024;
const POOL_BUFFERS = 8;
const FILE_BUFFERS = 6;
const SETTLE_MS = 3000;

const fs_context = {};
let file_path;

beforeAll(() => {
    file_path = path.join(os.tmpdir(), `nsfs_get_buffer_release.${process.pid}.bin`);
    fs.writeFileSync(file_path, Buffer.alloc(BUF_SIZE * FILE_BUFFERS, 'x'));
});

afterAll(() => {
    fs.rmSync(file_path, { force: true });
});

/** A pool small enough that a lost buffer is obvious. */
function make_pool() {
    return new buffer_utils.MultiSizeBuffersPool({
        sorted_buf_sizes: [{ size: BUF_SIZE, sem_size: BUF_SIZE * POOL_BUFFERS, is_default: true }],
        warning_timeout: 0,
        sem_timeout: SETTLE_MS,
        sem_timeout_error_code: 'IO_STREAM_ITEM_TIMEOUT',
    });
}

/** Buffers currently available. The semaphore only grows in the release callback. */
function free_buffers(pool) {
    return pool.default_pool.sem.value / BUF_SIZE;
}

/**
 * Run read_into_stream against target_stream, giving disturb() a chance to
 * interfere once the loop is parked on a drain.
 * @returns {Promise<{ outcome: string, free: number }>}
 */
async function read_into(target_stream, pool, disturb) {
    return native_fs_utils.use_file({
        fs_context,
        bucket_path: file_path,
        open_path: file_path,
        scope: async file => {
            const stat = await file.stat(fs_context);
            const reader = new FileReader({
                fs_context,
                file,
                file_path,
                stat,
                start: 0,
                end: Infinity,
                signal: new AbortController().signal,
                multi_buffer_pool: pool,
                highWaterMark: BUF_SIZE,
            });
            const done = reader.read_into_stream(target_stream).then(
                () => 'resolved',
                err => `rejected:${err.code || err.message}`);
            if (disturb) await disturb();
            const hung = deadline(SETTLE_MS, 'never settled');
            const outcome = await Promise.race([done, hung.promise]);
            hung.cancel();
            // One more turn for any write callbacks to hand their buffers back.
            await new Promise(res => setTimeout(res, 200));
            return { outcome, free: free_buffers(pool) };
        },
    });
}

/**
 * A response that stops accepting data: write() returns false and the callback
 * does not run until the stream is destroyed.
 *
 * Destroying runs the outstanding callbacks with ERR_STREAM_DESTROYED, which is
 * what a real socket does - the buffer in an unflushed write does come back.
 * The buffer at risk is the one the read loop is holding while it waits.
 */
function stuck_writable() {
    const pending = [];
    return new stream.Writable({
        highWaterMark: 1,
        write(chunk, enc, cb) { pending.push(cb); },
        destroy(err, cb) {
            const reason = err || Object.assign(
                new Error('stream destroyed'), { code: 'ERR_STREAM_DESTROYED' });
            while (pending.length) pending.shift()(reason);
            cb(err);
        },
    });
}

/** Wait until the loop has taken a buffer and parked on the drain. */
const parked = () => new Promise(res => setTimeout(res, 300));

describe('nsfs GET buffer release', () => {

    it('returns every buffer after a full read', async () => {
        const pool = make_pool();
        const sink = new stream.Writable({ write(c, e, cb) { cb(); } });
        const { outcome, free } = await read_into(sink, pool);
        expect(outcome).toBe('resolved');
        expect(free).toBe(POOL_BUFFERS);
    });

    // The control. A reset shows up as an error, which is the one thing
    // wait_drain does settle on, so this path has always returned its buffers.
    it('returns every buffer when the response is destroyed WITH an error', async () => {
        const pool = make_pool();
        const target = stuck_writable();
        const { outcome, free } = await read_into(target, pool, async () => {
            await parked();
            target.destroy(Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
        });
        assert.notStrictEqual(outcome, 'never settled',
            'read_into_stream must not hang when the response errors');
        expect(free).toBe(POOL_BUFFERS);
    });

    // Leak 1. Destroying without an error is what a graceful client close looks
    // like: 'close' fires, 'error' does not, and the abort signal stays live.
    it('returns every buffer when the response is destroyed WITHOUT an error', async () => {
        const pool = make_pool();
        const target = stuck_writable();
        const { outcome, free } = await read_into(target, pool, async () => {
            await parked();
            target.destroy();
        });
        assert.strictEqual(outcome, 'rejected:STREAM_CLOSED',
            'read_into_stream must not hang on await drain_promise: a destroyed ' +
            'response emits close, and wait_drain has to settle on that too');
        expect(free).toBe(POOL_BUFFERS);
    });

    // The stall, which is what a client can actually cause: a reader that stops
    // reading but stays connected. Nothing is lost, but two buffers per reader
    // are pinned for as long as it sits there, and enough of them empty the
    // pool. With the timeout off the loop is still waiting when we look.
    it('holds its buffers while a connected reader never drains', async () => {
        const pool = make_pool();
        const target = stuck_writable();
        const { outcome, free } = await read_into(target, pool);
        expect(outcome).toBe('never settled');
        expect(free).toBe(POOL_BUFFERS - 2);
        // Only ending the connection gets them back.
        target.destroy();
        await parked();
        expect(free_buffers(pool)).toBe(POOL_BUFFERS);
    });

    // NSFS_GET_DRAIN_TIMEOUT bounds that stall. Because the
    // timer restarts per chunk, so any value also caps the slowest client the
    // endpoint will serve.
    it('with NSFS_GET_DRAIN_TIMEOUT tears down a stalled reader and returns its buffers', async () => {
        const previous = config.NSFS_GET_DRAIN_TIMEOUT;
        config.NSFS_GET_DRAIN_TIMEOUT = 300;
        try {
            const pool = make_pool();
            const target = stuck_writable();
            const { outcome, free } = await read_into(target, pool);
            assert.strictEqual(outcome, 'rejected:NSFS_GET_DRAIN_TIMEOUT',
                'a reader that never drains must be cut off, not waited on forever');
            expect(target.destroyed).toBe(true);
            expect(free).toBe(POOL_BUFFERS);
        } finally {
            config.NSFS_GET_DRAIN_TIMEOUT = previous;
        }
    });

    // FileWriter is the server-side copy target. It must NOT be subjected to the
    // network drain timeout, even when disk writes back up.
    it('does not apply drain timeout to FileWriter target streams', async () => {
        const previous = config.NSFS_GET_DRAIN_TIMEOUT;
        config.NSFS_GET_DRAIN_TIMEOUT = 100;
        try {
            const pool = make_pool();
            let writes = 0;
            const target = new FileWriter({
                target_file: {
                    writev: async () => {
                        writes += 1;
                        await new Promise(res => setTimeout(res, 250));
                    },
                },
                fs_context,
            });
            const { outcome } = await read_into(target, pool);
            expect(outcome).toBe('resolved');
            expect(target.destroyed).toBe(false);
            expect(writes).toBeGreaterThan(0);
            target.end();
            await stream.promises.finished(target);
            await new Promise(res => setTimeout(res, 200));
            expect(free_buffers(pool)).toBe(POOL_BUFFERS);
        } finally {
            config.NSFS_GET_DRAIN_TIMEOUT = previous;
        }
    });

    it('returns every buffer when response is destroyed without error mid-stream', async () => {
        const pool = make_pool();
        let chunks = 0;
        const pending = [];
        const target = new stream.Writable({
            highWaterMark: 1,
            write(chunk, enc, cb) {
                chunks += 1;
                if (chunks <= 2) {
                    cb();
                } else {
                    pending.push(cb);
                }
            },
            destroy(err, cb) {
                const reason = err || Object.assign(
                    new Error('stream destroyed'), { code: 'ERR_STREAM_DESTROYED' });
                while (pending.length) pending.shift()(reason);
                cb(err);
            },
        });
        const { outcome, free } = await read_into(target, pool, async () => {
            await parked();
            target.destroy();
        });
        assert.strictEqual(outcome, 'rejected:STREAM_CLOSED');
        expect(free).toBe(POOL_BUFFERS);
    });

    it('returns every buffer when file.read throws an I/O error', async () => {
        const pool = make_pool();
        const sink = new stream.Writable({ write(c, e, cb) { cb(); } });
        const res = await native_fs_utils.use_file({
            fs_context,
            bucket_path: file_path,
            open_path: file_path,
            scope: async file => {
                const stat = await file.stat(fs_context);
                let reads = 0;
                const failing_file = {
                    read: async (fsc, buf, offset, length, pos) => {
                        reads += 1;
                        if (reads >= 2) {
                            const err = new Error('simulated disk I/O error');
                            err.code = 'EIO';
                            throw err;
                        }
                        return file.read(fsc, buf, offset, length, pos);
                    },
                };
                const reader = new FileReader({
                    fs_context,
                    file: failing_file,
                    file_path,
                    stat,
                    start: 0,
                    end: Infinity,
                    signal: new AbortController().signal,
                    multi_buffer_pool: pool,
                    highWaterMark: BUF_SIZE,
                });
                const done = reader.read_into_stream(sink).then(
                    () => 'resolved',
                    err => `rejected:${err.code || err.message}`);
                const outcome = await done;
                await new Promise(r => setTimeout(r, 200));
                return { outcome, free: free_buffers(pool) };
            },
        });
        expect(res.outcome).toBe('rejected:EIO');
        expect(res.free).toBe(POOL_BUFFERS);
    });
});

// Leak 2, against a real HTTP server because the state it needs is one only
// Node's http layer produces: the client has closed gracefully, so the socket
// is no longer writable, but it is not destroyed yet and the response is still
// live. OutgoingMessage._writeRaw queues a write made in that window onto
// res.outputData, which is never flushed once the socket closes, so the write
// callback that returns the buffer never runs.
//
// Reaching the window needs data already stuck in the socket. With nothing
// pending, Node finishes closing on the FIN and there is no window at all.

/**
 * Serve one request, hold the response until its socket has ended but is not
 * destroyed, then hand it to body(res). Resolves to body's value, or to
 * { skipped: true } if Node never gave us the window.
 */
async function with_closing_response(body) {
    const server = http.createServer();
    /** @type {net.Socket} */
    let sock;
    try {
        await new Promise(res => server.listen(0, '127.0.0.1', res));
        const port = /** @type {net.AddressInfo} */ (server.address()).port;

        const served = new Promise(resolve => {
            server.on('request', async (req, res) => {
                // Stuff the socket so the close cannot complete promptly.
                res.writeHead(200, { 'Content-Length': '999999999' });
                res.write(Buffer.alloc(16 * 1024 * 1024));
                let waited = 0;
                while (res.socket && res.socket.writable && !res.socket.destroyed && waited < 4000) {
                    await new Promise(r => setTimeout(r, 20));
                    waited += 20;
                }
                if (!res.socket || res.socket.destroyed || res.socket.writable) {
                    resolve({ skipped: true });
                    return;
                }
                resolve(await body(res));
            });
        });

        sock = net.connect(port, '127.0.0.1');
        await new Promise(res => sock.on('connect', res));
        sock.write(`GET /x HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
        sock.on('error', () => undefined);
        // Never read, so the server's send buffer fills and its write stalls.
        sock.pause();
        // end() is a half-close: a FIN, not a reset. A reset would raise a
        // socket error, which aborts the signal and does not leak.
        const finer = setTimeout(() => sock.end(), 300);
        const gave_up = deadline(12000, { skipped: true });
        const result = /** @type {any} */ (await Promise.race([served, gave_up.promise]));
        gave_up.cancel();
        clearTimeout(finer);
        return result;
    } finally {
        if (sock) sock.destroy();
        // The handler holds a socket open on purpose, so close() alone hangs.
        server.closeAllConnections();
        await new Promise(res => server.close(res));
    }
}

describe('nsfs GET buffer release - response whose socket is closing', () => {

    it('queues the write and never runs its callback', async () => {
        const result = await with_closing_response(async res => {
            let called = false;
            res.write(Buffer.alloc(1024), null, () => { called = true; });
            await new Promise(r => setTimeout(r, 1000));
            return { called };
        });
        if (result.skipped) {
            console.warn('ended-but-not-destroyed window not reached; nothing asserted');
            return;
        }
        assert.strictEqual(result.called, false,
            'premise changed: Node now runs the callback for a write queued into ' +
            'a closing socket, so Leak 2 would no longer lose that buffer');
    }, 30000);

    // The leak itself: read_into_stream writing into that response. This is
    // what a request that waited in the pool queue while its client left does
    // on its very first write.
    it('returns every buffer when read_into_stream writes into it', async () => {
        const pool = make_pool();
        const result = await with_closing_response(
            async res => read_into(res, pool));
        if (result.skipped) {
            console.warn('ended-but-not-destroyed window not reached; nothing asserted');
            return;
        }
        assert.strictEqual(result.outcome, 'rejected:STREAM_CLOSED',
            'read_into_stream must refuse to write into a closing socket: that ' +
            'write is queued and no drain, error or abort ever follows');
        expect(result.free).toBe(POOL_BUFFERS);
    }, 30000);
});
