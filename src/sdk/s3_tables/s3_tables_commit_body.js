/* Copyright (C) 2026 NooBaa */
'use strict';

const crypto = require('node:crypto');
const errors = require('./s3_tables_errors');

/**
 * The commit request body reader (design §3.6, §8.3).
 *
 * A commit is admitted *before* its body is read: the facade verifies the signature
 * from the headers, and hands the SDK a {@link CommitBody} instead of the bytes. The
 * commit path charges the body's `Content-Length` - or the body limit when there is
 * none - and only then calls `read()`. That ordering is what lets admission bound the
 * buffers a commit holds, so nothing here may read ahead of the call.
 *
 * `read()` enforces three things while it reads, whatever the headers said:
 * - **the size limit** - the body is refused as soon as it passes `max_bytes`, and the
 *   rest is never buffered;
 * - **a deadline** - the commit's reservation is held while the body arrives, so a
 *   client that stalls mid-body would hold it until the endpoint's 300 s
 *   `requestTimeout`. Past the deadline the read fails and stops buffering;
 * - **the payload digest**, when the signature covers it (`x-amz-content-sha256` as hex,
 *   already normalized by the facade). A mismatch fails the read.
 *
 * Every failure rejects, so `admit()` releases the reservation on its way out. A client
 * that disconnects mid-body is released the same way.
 */

/**
 * @typedef {{
 *      content_length?: number,
 *      read: (params: { max_bytes: number, timeout_ms: number }) => Promise<Buffer>,
 * }} CommitBody
 */

/**
 * Parse a `Content-Length` header. Absent is `undefined`; anything that is not a
 * non-negative decimal integer is a malformed request, not a missing length - charging
 * the default for it would accept a body the client lied about.
 * @param {string|string[]|number|undefined} header
 * @returns {number|undefined}
 */
function parse_content_length(header) {
    if (header === undefined || header === null || header === '') return undefined;
    if (typeof header === 'number') {
        if (Number.isSafeInteger(header) && header >= 0) return header;
    } else if (typeof header === 'string' && (/^[0-9]+$/).test(header)) {
        const n = Number(header);
        if (Number.isSafeInteger(n)) return n;
    }
    throw errors.invalid_request(`invalid Content-Length: ${String(header)}`);
}

/**
 * Read a whole request body into one buffer, within a size limit, a deadline and
 * optionally a SHA-256 digest check.
 *
 * @param {import('stream').Readable} stream the request
 * @param {{
 *      max_bytes: number,
 *      timeout_ms: number,
 *      expected_sha256_hex?: string,
 * }} params
 * @returns {Promise<Buffer>}
 */
function read_body(stream, { max_bytes, timeout_ms, expected_sha256_hex }) {
    if (!Number.isSafeInteger(max_bytes) || max_bytes < 0) {
        return Promise.reject(new TypeError(`read_body() requires max_bytes, got ${String(max_bytes)}`));
    }
    if (!Number.isFinite(timeout_ms) || timeout_ms <= 0) {
        return Promise.reject(new TypeError(`read_body() requires a positive timeout_ms, got ${String(timeout_ms)}`));
    }
    return new Promise((resolve, reject) => {
        /** @type {Buffer[]} */
        const chunks = [];
        let size = 0;
        let done = false;
        const hash = expected_sha256_hex ? crypto.createHash('sha256') : null;
        const timer = setTimeout(on_timeout, timeout_ms);
        const listeners = { data: on_data, end: on_end, error: on_error, close: on_close };

        function finish(err, value) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            for (const [event, fn] of Object.entries(listeners)) stream.off(event, fn);
            if (err) {
                // Stop buffering, but leave the socket to the facade: destroying the
                // request here would also kill the response that renders this error.
                // Node discards the rest of the body once the response ends.
                stream.pause();
                reject(err);
            } else {
                resolve(value);
            }
        }
        function on_data(chunk) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            size += buf.length;
            if (size > max_bytes) {
                return finish(errors.invalid_request(
                    `the commit request body exceeds the limit of ${max_bytes} bytes`));
            }
            if (hash) hash.update(buf);
            chunks.push(buf);
        }
        function on_end() {
            if (hash && hash.digest('hex') !== expected_sha256_hex.toLowerCase()) {
                return finish(errors.invalid_request('the request body does not match x-amz-content-sha256',
                    { bad_digest: true }));
            }
            finish(null, Buffer.concat(chunks, size));
        }
        function on_error(err) {
            finish(errors.transient_failure(`reading the commit request body failed: ${err?.message || String(err)}`));
        }
        // 'close' before 'end' is a client that went away
        function on_close() {
            finish(errors.transient_failure('the client closed the connection mid-body'));
        }
        function on_timeout() {
            finish(errors.invalid_request(`the commit request body was not received within ${timeout_ms} ms`,
                { body_timeout: true }));
        }

        for (const [event, fn] of Object.entries(listeners)) stream.on(event, fn);
        // a stream already ended or destroyed emits nothing more
        if (stream.readableEnded) on_end();
        else if (stream.destroyed) on_close();
    });
}

/**
 * Wrap a request stream as a {@link CommitBody} - what a facade passes to the commit
 * path in place of the bytes.
 * @param {import('stream').Readable} stream
 * @param {{ content_length?: string|string[]|number, expected_sha256_hex?: string }} [params]
 * @returns {CommitBody}
 */
function stream_body(stream, params = {}) {
    const content_length = parse_content_length(params.content_length);
    let used = false;
    return {
        content_length,
        read({ max_bytes, timeout_ms }) {
            if (used) return Promise.reject(new TypeError('a commit body can be read once'));
            used = true;
            return read_body(stream, { max_bytes, timeout_ms, expected_sha256_hex: params.expected_sha256_hex });
        },
    };
}

/**
 * A {@link CommitBody} over bytes already in memory - for tests and for internal
 * callers that build the request themselves.
 * @param {Buffer|string} bytes
 * @returns {CommitBody}
 */
function buffer_body(bytes) {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, 'utf8');
    return {
        content_length: buf.length,
        async read({ max_bytes }) {
            if (buf.length > max_bytes) {
                throw errors.invalid_request(`the commit request body exceeds the limit of ${max_bytes} bytes`);
            }
            return buf;
        },
    };
}

// EXPORTS
exports.parse_content_length = parse_content_length;
exports.read_body = read_body;
exports.stream_body = stream_body;
exports.buffer_body = buffer_body;
