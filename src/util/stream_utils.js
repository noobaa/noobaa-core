/* Copyright (C) 2016 NooBaa */
'use strict';

const util = require('util');
const stream = require('stream');

// The largest delay node's timers accept; anything above it silently becomes 1 ms.
const TIMEOUT_MAX = 2 ** 31 - 1;


/**
 * The error used when a writable is closed or destroyed before it could take more data.
 * @param {string} [message]
 */
function new_stream_closed_error(message = 'stream closed before drain') {
    const err = /** @type {NodeJS.ErrnoException} */ (new Error(message));
    err.code = 'STREAM_CLOSED';
    return err;
}

/**
 * Tell whether a writable can no longer deliver data.
 *
 * For an http response this has to look at the socket too. When a client closes the
 * connection gracefully, node ends the server side of the socket (writable=false) before
 * it destroys it, and the response itself is not marked destroyed until the socket closes.
 * A write made in that window is not rejected: node queues the chunk and its callback in
 * the response's outputData, and that queue is never flushed once the socket closes - so
 * the write callback never runs. Callers that release a resource in the write callback,
 * such as a buffer-pool buffer, must check this before writing.
 *
 * A response whose socket currently belongs to an earlier pipelined response is not
 * closed: queueing in outputData is the normal path there.
 *
 * @param {stream.Writable} writable
 * @returns {boolean}
 */
function is_writable_closed(writable) {
    if (writable.destroyed) return true;
    const socket = /** @type {any} */ (writable).socket;
    if (!socket || socket._httpMessage !== writable) return false;
    return Boolean(socket.destroyed || !socket.writable);
}

/**
 * Wait for a writable stream to drain, i.e. for its backpressure to clear.
 *
 * The returned promise settles exactly once:
 *  - resolves on 'drain';
 *  - rejects with the error on 'error', or with signal.reason when options.signal aborts;
 *  - rejects with a STREAM_CLOSED error if the stream is already destroyed or emits
 *    'close' before draining. A closed stream never drains, so without this the caller
 *    waits forever while holding whatever it was about to write;
 *  - rejects with NSFS_GET_DRAIN_TIMEOUT when options.timeout (ms, positive) passes with
 *    no drain, after destroying the stuck stream. Destroying runs the stream's pending
 *    write callbacks, which is how a resource held on behalf of a stalled reader is
 *    released rather than pinned for the life of the connection.
 *
 * events.once(writable, 'drain', { signal }) does not settle on 'close', which is why
 * this is written out by hand.
 *
 * @param {stream.Writable} writable
 * @param {{ signal?: AbortSignal, timeout?: number }} [options]
 * @returns {Promise<void>}
 */
async function wait_drain(writable, options = {}) {
    const { signal, timeout } = options;
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason || new Error('wait_drain: aborted'));
        if (writable.destroyed) return reject(new_stream_closed_error());
        let timer = null;
        const cleanup = () => {
            if (timer) clearTimeout(timer);
            writable.removeListener('drain', on_drain);
            writable.removeListener('error', on_error);
            writable.removeListener('close', on_close);
            signal?.removeEventListener('abort', on_abort);
        };
        function on_drain() { cleanup(); resolve(); }
        function on_error(err) { cleanup(); reject(err); }
        function on_close() { cleanup(); reject(new_stream_closed_error()); }
        function on_abort() { cleanup(); reject(signal.reason || new Error('wait_drain: aborted')); }
        writable.once('drain', on_drain);
        writable.once('error', on_error);
        writable.once('close', on_close);
        signal?.addEventListener('abort', on_abort, { once: true });
        if (!(timeout > 0)) return;
        // node turns any delay over 2^31-1 ms into 1 ms
        const delay = Math.min(timeout, TIMEOUT_MAX);
        timer = setTimeout(() => {
            cleanup();
            const err = /** @type {NodeJS.ErrnoException} */ (
                new Error(`wait_drain: stream did not drain within ${delay}ms`));
            err.code = 'NSFS_GET_DRAIN_TIMEOUT';
            // Destroy with no error argument on purpose: that still runs the pending write
            // callbacks and emits 'close', without emitting 'error' on a response stream
            // where it could go unhandled. The rejection carries the code to the caller.
            writable.destroy();
            reject(err);
        }, delay);
        timer.unref?.();
    });
}

const wait_finished = util.promisify(stream.finished);

// get a stream that performs an operation on the given data and passes through the same data
function get_tap_stream(func) {
    return new stream.Transform({
        transform(data, encoding, callback) {
            func(data, encoding);
            this.push(data);
            callback();
        }
    });

}

const async_pipeline = util.promisify(stream.pipeline);

/**
 * 
 * @param {(stream.Readable | stream.Writable | stream.Duplex)[]} streams 
 * @param {boolean} reuse_last_stream 
 * @returns {Promise<void>}
 */
async function pipeline(streams, reuse_last_stream) {
    if (!streams || !streams.length) throw new Error('Pipeline called without streams');
    if (streams.find(strm => strm.destroyed)) {
        const err = new Error('Pipeline called on destroyed stream');
        for (const strm of streams) {
            if (!strm.destroyed) strm.destroy(err);
        }
        throw err;
    }
    // TODO: Need to follow https://github.com/nodejs/node/issues/40685 and check when Node will merge a fix
    // When we wait for finish on the last transform of the pipeline we are in a deadlock and the waiting for finishing never resolves.
    // By calling .resume() on the last_stream of the pipeline, the stream's data will be fully consumed and the finish will happen
    // we should call resume() only if the last stream of the pipeline won't be reused
    return async_pipeline(streams).then(() => {
        if (!reuse_last_stream) {
            const last_stream = streams[streams.length - 1];
            if (last_stream.readable) last_stream.resume();
        }
    });
}

exports.wait_drain = wait_drain;
exports.wait_finished = wait_finished;
exports.is_writable_closed = is_writable_closed;
exports.new_stream_closed_error = new_stream_closed_error;
exports.get_tap_stream = get_tap_stream;
exports.pipeline = pipeline;
