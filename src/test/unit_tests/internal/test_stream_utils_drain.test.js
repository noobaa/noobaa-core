/* Copyright (C) 2016 NooBaa */
'use strict';

// wait_drain and is_writable_closed underpin the nsfs GET buffer-pool handling:
// read_into_stream releases a pool buffer in the write callback, so it must never
// wait on a stream that will not drain, and must never write into one that will
// not run that callback. See test_nsfs_get_buffer_release.test.js for the loop.

const stream = require('stream');
const assert = require('assert');

const stream_utils = require('../../../util/stream_utils');

/** A writable that accepts nothing, so write() returns false and it stays stuck. */
function stuck_writable() {
    return new stream.Writable({ highWaterMark: 1, write(chunk, enc, cb) { /* never */ } });
}

/** Fill the stream past its high water mark so a drain is actually pending. */
function backed_up() {
    const w = stuck_writable();
    w.write(Buffer.alloc(64));
    return w;
}

const tick = ms => new Promise(res => setTimeout(res, ms));

async function rejection(promise) {
    try {
        await promise;
        return null;
    } catch (err) {
        return err;
    }
}

describe('stream_utils.wait_drain', () => {

    it('resolves when the stream drains', async () => {
        const pending = [];
        const w = new stream.Writable({ highWaterMark: 1, write(c, e, cb) { pending.push(cb); } });
        w.write(Buffer.alloc(64));
        const waiting = stream_utils.wait_drain(w);
        while (pending.length) pending.shift()();
        await waiting;
    });

    it('rejects with STREAM_CLOSED when the stream is already destroyed', async () => {
        const w = backed_up();
        w.destroy();
        const err = await rejection(stream_utils.wait_drain(w));
        assert.strictEqual(err.code, 'STREAM_CLOSED');
    });

    // The case that used to hang: a graceful client close destroys the response
    // without an error, so only 'close' is emitted.
    it('rejects with STREAM_CLOSED when the stream closes before draining', async () => {
        const w = backed_up();
        const waiting = stream_utils.wait_drain(w);
        w.destroy();
        const err = await rejection(waiting);
        assert.strictEqual(err.code, 'STREAM_CLOSED');
    });

    it('rejects with the stream error', async () => {
        const w = backed_up();
        const waiting = stream_utils.wait_drain(w);
        w.destroy(Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
        const err = await rejection(waiting);
        assert.strictEqual(err.code, 'ECONNRESET');
    });

    it('rejects with the abort reason, before and after the wait starts', async () => {
        const already = new AbortController();
        already.abort(new Error('gone'));
        const first = await rejection(
            stream_utils.wait_drain(backed_up(), { signal: already.signal }));
        assert.strictEqual(first.message, 'gone');

        const later = new AbortController();
        const waiting = stream_utils.wait_drain(backed_up(), { signal: later.signal });
        later.abort(new Error('gone later'));
        const second = await rejection(waiting);
        assert.strictEqual(second.message, 'gone later');
    });

    it('with a timeout destroys the stuck stream and rejects', async () => {
        const w = backed_up();
        const err = await rejection(stream_utils.wait_drain(w, { timeout: 100 }));
        assert.strictEqual(err.code, 'NSFS_GET_DRAIN_TIMEOUT');
        // Destroying is the point: it runs the pending write callbacks, which is
        // what releases the buffers a stalled reader is holding.
        assert.strictEqual(w.destroyed, true);
    });

    // node turns a delay over 2^31-1 ms into 1 ms, which would invert the setting:
    // a timeout meant to be lenient would tear down every backed-up response.
    it('clamps a timeout above the node timer limit instead of firing at once', async () => {
        const w = backed_up();
        const waiting = stream_utils.wait_drain(w, { timeout: 30 * 24 * 60 * 60 * 1000 });
        const raced = await Promise.race([
            waiting.catch(err => `rejected:${err.code}`),
            tick(300).then(() => 'still waiting'),
        ]);
        assert.strictEqual(raced, 'still waiting');
        assert.strictEqual(w.destroyed, false);
        w.destroy(); // let the pending wait settle
        await rejection(waiting);
    });

    it('does not time out a stream that drains in time', async () => {
        const pending = [];
        const w = new stream.Writable({ highWaterMark: 1, write(c, e, cb) { pending.push(cb); } });
        w.write(Buffer.alloc(64));
        const waiting = stream_utils.wait_drain(w, { timeout: 2000 });
        await tick(50);
        while (pending.length) pending.shift()();
        await waiting;
        assert.strictEqual(w.destroyed, false);
    });

    // read_into_stream calls wait_drain once per chunk, so a listener or timer
    // left behind would accumulate for the whole response.
    it('leaves no listeners or timers behind when it settles', async () => {
        const pending = [];
        const w = new stream.Writable({ highWaterMark: 1, write(c, e, cb) { pending.push(cb); } });
        for (let i = 0; i < 5; ++i) {
            w.write(Buffer.alloc(64));
            const waiting = stream_utils.wait_drain(w, { timeout: 60000 });
            while (pending.length) pending.shift()();
            await waiting;
        }
        for (const event of ['drain', 'error', 'close']) {
            assert.strictEqual(w.listenerCount(event), 0, `leaked a '${event}' listener`);
        }
    });
});

describe('stream_utils.is_writable_closed', () => {

    const with_socket = socket => {
        const w = new stream.Writable({ write(c, e, cb) { cb(); } });
        /** @type {any} */ (w).socket = socket;
        if (socket) socket._httpMessage = w;
        return w;
    };

    it('is false for a live writable with no socket', () => {
        assert.strictEqual(stream_utils.is_writable_closed(stuck_writable()), false);
    });

    it('is true for a destroyed writable', () => {
        const w = stuck_writable();
        w.destroy();
        assert.strictEqual(stream_utils.is_writable_closed(w), true);
    });

    it('is false while its socket is still writable', () => {
        assert.strictEqual(
            stream_utils.is_writable_closed(with_socket({ writable: true, destroyed: false })),
            false);
    });

    // The leak-2 window: the client sent a FIN, so node ended the server side of
    // the socket, but it is not destroyed and the response is not destroyed either.
    it('is true once its socket stops being writable', () => {
        assert.strictEqual(
            stream_utils.is_writable_closed(with_socket({ writable: false, destroyed: false })),
            true);
    });

    it('is true once its socket is destroyed', () => {
        assert.strictEqual(
            stream_utils.is_writable_closed(with_socket({ writable: false, destroyed: true })),
            true);
    });

    // Under pipelining a response waits with a socket that still belongs to an
    // earlier response. Queueing is normal there and must not look like a close.
    it('is false when the socket belongs to an earlier pipelined response', () => {
        const socket = { writable: false, destroyed: false, _httpMessage: { other: true } };
        const w = new stream.Writable({ write(c, e, cb) { cb(); } });
        /** @type {any} */ (w).socket = socket;
        assert.strictEqual(stream_utils.is_writable_closed(w), false);
    });
});
