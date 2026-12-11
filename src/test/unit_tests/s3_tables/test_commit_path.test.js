/* Copyright (C) 2026 NooBaa */
'use strict';

const crypto = require('node:crypto');
const { CommitWorkerHost } = require('../../../sdk/s3_tables/s3_tables_commit_worker_host');
const commit_path = require('../../../sdk/s3_tables/s3_tables_commit_path');
const { buffer_body } = require('../../../sdk/s3_tables/s3_tables_commit_body');
const errors = require('../../../sdk/s3_tables/s3_tables_errors');
const lossless_json = require('../../../sdk/s3_tables/s3_tables_lossless_json');
const fixtures = require('./s3_tables_fixtures');

const { CommitPath, metadata_file_location, METRIC_COMMIT_CONFLICTS, METRIC_ORPHANED_WRITES,
    METRIC_INTEGRITY_FAILURES } = commit_path;
const { TABLE_ID, TABLE_LOCATION, TABLE_UUID, make_ctx } = fixtures;

const MB = 1024 * 1024;

// ///////////////////////////////////////////////////////////////////////////////////
// an in-memory catalog: one pointer with a real compare-and-swap, and an object store
// ///////////////////////////////////////////////////////////////////////////////////

const md5 = buf => crypto.createHash('md5').update(buf).digest('hex');

/**
 * The catalog the commit path runs against. The swap is the conditional update of
 * story 6b reduced to its contract: match on id and token, or report why not.
 */
/** @returns {any} */
function make_world() {
    const objects = new Map();
    const first_location = fixtures.metadata_file_location(0);
    const first_bytes = Buffer.from(lossless_json.stringify(fixtures.initial_metadata()), 'utf8');
    objects.set(first_location, { bytes: first_bytes, etag: md5(first_bytes) });
    let token_seq = 0;
    const world = {
        objects,
        deleted: false,
        pointer: {
            _id: TABLE_ID,
            version_token: `t${token_seq}`,
            metadata_location: first_location,
            metadata_etag: md5(first_bytes),
            table_uuid: TABLE_UUID,
        },
        swaps: 0,
        store: {
            supports_table_pointer_swap: true,
            async update_table_metadata_location(p) {
                world.swaps += 1;
                if (world.deleted || p.table_id !== world.pointer._id) return { outcome: 'no_such_table' };
                if (p.expected_version_token !== world.pointer.version_token) return { outcome: 'not_swapped' };
                token_seq += 1;
                world.pointer = {
                    ...world.pointer,
                    version_token: `t${token_seq}`,
                    metadata_location: p.metadata_location,
                    metadata_etag: p.metadata_etag,
                };
                return { outcome: 'swapped', version_token: world.pointer.version_token };
            },
        },
        io: {
            async stat(location) {
                const obj = objects.get(location);
                return obj ? { size: obj.bytes.length, etag: obj.etag } : null;
            },
            async read(location, etag) {
                const obj = objects.get(location);
                if (!obj || obj.etag !== etag) throw errors.metadata_integrity('If-Match failed');
                // a copy: the host transfers what it is given to the worker
                return Buffer.from(obj.bytes);
            },
            async write(location, bytes) {
                const copy = Buffer.from(bytes);
                const etag = md5(copy);
                objects.set(location, { bytes: copy, etag });
                return { etag };
            },
        },
        async read_pointer() {
            if (world.deleted) throw errors.table_not_found();
            return { ...world.pointer };
        },
        /** overwrite the current metadata.json over S3, outside the catalog */
        overwrite_current() {
            const obj = objects.get(world.pointer.metadata_location);
            const bytes = Buffer.concat([obj.bytes, Buffer.from(' ')]);
            objects.set(world.pointer.metadata_location, { bytes, etag: md5(bytes) });
        },
        current_metadata() {
            return lossless_json.parse(objects.get(world.pointer.metadata_location).bytes.toString('utf8'));
        },
    };
    return world;
}

function make_metrics() {
    const counts = {};
    return { counts, inc: name => { counts[name] = (counts[name] || 0) + 1; } };
}

/** @type {CommitWorkerHost[]} */
let hosts = [];

function make_host(params) {
    const host = new CommitWorkerHost({ max_parse_bytes: 50 * MB, budget_bytes: 800 * MB, ...params });
    hosts.push(host);
    return host;
}

afterEach(async () => {
    const to_stop = hosts;
    hosts = [];
    await Promise.all(to_stop.map(h => h.stop()));
});

function set_property(value, requirements = []) {
    return JSON.stringify({ requirements, updates: [{ action: 'set-properties', updates: { owner: String(value) } }] });
}

function make_path(world, overrides = {}) {
    const metrics = make_metrics();
    const path = new CommitPath({
        host: overrides.host || make_host(),
        store: overrides.store || world.store,
        io: overrides.io || world.io,
        metrics,
    });
    return { path, metrics };
}

function commit(path, world, body, extra = {}) {
    return path.commit({
        table_key: 'bucket/ns/table',
        read_pointer: () => world.read_pointer(),
        build_ctx: () => make_ctx(),
        body: typeof body === 'string' ? buffer_body(body) : body,
        ...extra,
    });
}

async function expect_code(promise, code) {
    await expect(promise).rejects.toMatchObject({ code });
}

// ///////////////////////////////////////////////////////////////////////////////////

describe('commit path - the happy path', () => {

    it('writes a new metadata.json, swaps the pointer and returns the bytes it wrote', async () => {
        const world = make_world();
        const { path } = make_path(world);
        const before = world.pointer;
        const res = await commit(path, world, set_property('alice'));

        expect(res.metadata_location).toMatch(new RegExp(`^${TABLE_LOCATION}/metadata/00001-[0-9a-f-]{36}\\.metadata\\.json$`));
        expect(world.pointer.metadata_location).toBe(res.metadata_location);
        expect(world.pointer.version_token).toBe(res.version_token);
        expect(res.version_token).not.toBe(before.version_token);
        expect(world.objects.get(res.metadata_location).bytes.equals(res.metadata_bytes)).toBe(true);
        expect(res.metadata_etag).toBe(world.pointer.metadata_etag);

        const md = world.current_metadata();
        expect(md.properties.owner).toBe('alice');
        expect(md['metadata-log'].map(e => e['metadata-file'])).toEqual([before.metadata_location]);
    });

    it('chains commits: each one starts from the document the previous one wrote', async () => {
        const world = make_world();
        const { path } = make_path(world);
        for (let i = 0; i < 3; ++i) await commit(path, world, set_property(i));
        const md = world.current_metadata();
        expect(md.properties.owner).toBe('2');
        expect(md['metadata-log']).toHaveLength(3);
        expect(world.pointer.metadata_location).toMatch(/\/metadata\/00003-/);
    });

    it('charges the document and the body, before reading either', async () => {
        const world = make_world();
        const host = make_host();
        const admit = jest.spyOn(host, 'admit');
        const { path } = make_path(world, { host });
        const body = set_property('x');
        await commit(path, world, body);
        const doc_size = world.objects.get(fixtures.metadata_file_location(0)).bytes.length;
        expect(admit).toHaveBeenCalledTimes(1);
        expect(admit.mock.calls[0][0]).toBe(doc_size + Buffer.byteLength(body));
    });

    it('charges the body limit for a body with no Content-Length', async () => {
        const world = make_world();
        const host = make_host();
        const admit = jest.spyOn(host, 'admit');
        const { path } = make_path(world, { host });
        const inner = buffer_body(set_property('x'));
        await commit(path, world, { read: inner.read });
        const doc_size = world.objects.get(fixtures.metadata_file_location(0)).bytes.length;
        expect(admit.mock.calls[0][0]).toBe(doc_size + host.max_commit_bytes);
    });
});

describe('commit path - §7.2 error semantics (test 5, SDK level)', () => {

    it('refuses a store without a conditional swap', async () => {
        const world = make_world();
        const { path } = make_path(world, { store: { ...world.store, supports_table_pointer_swap: false } });
        await expect_code(commit(path, world, set_property('x')), 'UnsupportedOperation');
    });

    it('a missing table is TableNotFound', async () => {
        const world = make_world();
        world.deleted = true;
        const { path } = make_path(world);
        await expect_code(commit(path, world, set_property('x')), 'TableNotFound');
    });

    it('a table with no metadata yet is not reachable by a declarative commit', async () => {
        const world = make_world();
        world.pointer = /** @type {any} */ ({ _id: TABLE_ID, version_token: 't0' });
        const { path } = make_path(world);
        await expect_code(commit(path, world, set_property('x')), 'TableNotFound');
    });

    it('a Content-Length over the limit is refused before admission', async () => {
        const world = make_world();
        const host = make_host();
        const admit = jest.spyOn(host, 'admit');
        const { path } = make_path(world, { host });
        await expect_code(commit(path, world, { content_length: host.max_commit_bytes + 1, read: jest.fn() }),
            'InvalidRequest');
        expect(admit).not.toHaveBeenCalled();
    });

    it('a malformed body is InvalidRequest, and nothing is written', async () => {
        const world = make_world();
        const { path } = make_path(world);
        await expect_code(commit(path, world, '{not json'), 'InvalidRequest');
        expect(world.objects.size).toBe(1);
        expect(world.swaps).toBe(0);
    });

    it('an unknown update action is UnsupportedOperation', async () => {
        const world = make_world();
        const { path } = make_path(world);
        await expect_code(commit(path, world, JSON.stringify({ requirements: [], updates: [{ action: 'no-such' }] })),
            'UnsupportedOperation');
    });

    it('a false requirement is RequirementFailed, and nothing is written', async () => {
        const world = make_world();
        const { path } = make_path(world);
        const reqs = [{ type: 'assert-table-uuid', uuid: '00000000-0000-4000-8000-000000000000' }];
        await expect_code(commit(path, world, set_property('x', reqs)), 'RequirementFailed');
        expect(world.objects.size).toBe(1);
        expect(world.swaps).toBe(0);
    });

    it('a body read that fails is TransientFailure', async () => {
        const world = make_world();
        const { path } = make_path(world);
        const body = { content_length: 10, read: async () => { throw new Error('socket hang up'); } };
        await expect_code(commit(path, world, body), 'TransientFailure');
    });

    it('a worker failure is TransientFailure', async () => {
        const world = make_world();
        const host = make_host();
        jest.spyOn(host, 'transform').mockRejectedValue(new Error('worker exited'));
        const { path } = make_path(world, { host });
        await expect_code(commit(path, world, set_property('x')), 'TransientFailure');
        expect(world.swaps).toBe(0);
    });

    it('a failed metadata write is TransientFailure, and the pointer does not move', async () => {
        const world = make_world();
        const before = world.pointer;
        const io = { ...world.io, write: async () => { throw new Error('PUT failed'); } };
        const { path } = make_path(world, { io });
        await expect_code(commit(path, world, set_property('x')), 'TransientFailure');
        expect(world.pointer).toEqual(before);
        expect(world.swaps).toBe(0);
    });

    it('a lost swap is CommitConflict, and counts a conflict and an orphan', async () => {
        const world = make_world();
        const store = { ...world.store, update_table_metadata_location: async () => ({ outcome: 'not_swapped' }) };
        const { path, metrics } = make_path(world, { store });
        const err = await commit(path, world, set_property('x')).catch(e => e);
        expect(err.code).toBe('CommitConflict');
        expect(world.objects.has(err.details.orphaned_metadata_location)).toBe(true);
        expect(metrics.counts[METRIC_COMMIT_CONFLICTS]).toBe(1);
        expect(metrics.counts[METRIC_ORPHANED_WRITES]).toBe(1);
    });

    it('a swap on a table deleted meanwhile is TableNotFound, and counts an orphan', async () => {
        const world = make_world();
        const store = { ...world.store, update_table_metadata_location: async () => ({ outcome: 'no_such_table' }) };
        const { path, metrics } = make_path(world, { store });
        await expect_code(commit(path, world, set_property('x')), 'TableNotFound');
        expect(metrics.counts[METRIC_ORPHANED_WRITES]).toBe(1);
        expect(metrics.counts[METRIC_COMMIT_CONFLICTS]).toBeUndefined();
    });

    it('a swap whose outcome was not observed is CommitStateUnknown - the only such case', async () => {
        const world = make_world();
        const store = { ...world.store, update_table_metadata_location: async () => { throw new Error('ETIMEDOUT'); } };
        const { path } = make_path(world, { store });
        await expect_code(commit(path, world, set_property('x')), 'CommitStateUnknown');
    });

    it('a swap reply outside the three outcomes is CommitStateUnknown', async () => {
        const world = make_world();
        const store = { ...world.store, update_table_metadata_location: async () => ({ outcome: 'maybe' }) };
        const { path } = make_path(world, { store });
        await expect_code(commit(path, world, set_property('x')), 'CommitStateUnknown');
    });

    it('an admission refusal is Throttled', async () => {
        const world = make_world();
        const host = make_host({ buffer_budget_bytes: 1024 });
        const { path } = make_path(world, { host });
        await expect_code(commit(path, world, set_property('x')), 'Throttled');
    });

    it('a stat that returns a non-number size is TransientFailure, never a string charge', async () => {
        const world = make_world();
        const io = { ...world.io, stat: async () => ({ size: '100', etag: world.pointer.metadata_etag }) };
        const { path } = make_path(world, { io });
        await expect_code(commit(path, world, set_property('x')), 'TransientFailure');
    });
});

describe('commit path - metadata integrity (test 18)', () => {

    it('a current metadata.json overwritten over S3 fails the commit, counts it, and commits nothing', async () => {
        const world = make_world();
        world.overwrite_current();
        const before = world.pointer;
        const host = make_host();
        const admit = jest.spyOn(host, 'admit');
        const { path, metrics } = make_path(world, { host });
        await expect_code(commit(path, world, set_property('x')), 'MetadataIntegrity');
        expect(metrics.counts[METRIC_INTEGRITY_FAILURES]).toBe(1);
        expect(world.pointer).toEqual(before);
        expect(world.objects.size).toBe(1);
        // refused on the stat, before it waits for the budget
        expect(admit).not.toHaveBeenCalled();
    });

    it('an overwrite between the stat and the read is caught by If-Match', async () => {
        const world = make_world();
        const io = {
            ...world.io,
            read: async (location, etag) => {
                world.overwrite_current();
                return world.io.read(location, etag);
            },
        };
        const { path, metrics } = make_path(world, { io });
        await expect_code(commit(path, world, set_property('x')), 'MetadataIntegrity');
        expect(metrics.counts[METRIC_INTEGRITY_FAILURES]).toBe(1);
        expect(world.swaps).toBe(0);
    });

    it('a missing current metadata.json is MetadataIntegrity', async () => {
        const world = make_world();
        world.objects.clear();
        const { path } = make_path(world);
        await expect_code(commit(path, world, set_property('x')), 'MetadataIntegrity');
    });
});

describe('commit path - crashes and races', () => {

    it('a crash between the metadata write and the swap leaves the table at the previous version (test 4)', async () => {
        const world = make_world();
        const before = { ...world.pointer };
        // the process dies after the write: the swap is never issued
        const store = { ...world.store, update_table_metadata_location: () => new Promise(() => { /* never */ }) };
        const { path } = make_path(world, { store });
        commit(path, world, set_property('lost')).catch(() => { /* the process is gone */ });
        await new Promise(resolve => {
            const timer = setInterval(() => {
                if (world.objects.size === 2) {
                    clearInterval(timer);
                    resolve();
                }
            }, 5);
        });
        expect(world.pointer).toEqual(before);
        // and a fresh process commits on top of the previous version
        const { path: next } = make_path(world);
        await commit(next, world, set_property('next'));
        const md = world.current_metadata();
        expect(md.properties.owner).toBe('next');
        expect(md['metadata-log'].map(e => e['metadata-file'])).toEqual([before.metadata_location]);
    });

    it('same-fork commits to one table run one at a time, and the second sees the first', async () => {
        const world = make_world();
        const { path, metrics } = make_path(world);
        const results = await Promise.allSettled([0, 1, 2, 3].map(i => commit(path, world, set_property(i))));
        expect(results.every(r => r.status === 'fulfilled')).toBe(true);
        expect(world.swaps).toBe(4);
        expect(metrics.counts[METRIC_COMMIT_CONFLICTS]).toBeUndefined();
        expect(world.current_metadata()['metadata-log']).toHaveLength(4);
    });

    it('N forks racing over M rounds give exactly one success per round, and every retry lands (test 2)', async () => {
        const world = make_world();
        const host = make_host();
        const N = 3;
        const M = 5;
        // every fork reads the same pointer before any of them swaps
        let gate;
        const io = {
            ...world.io,
            write: async (location, bytes) => {
                await gate;
                return world.io.write(location, bytes);
            },
        };
        // separate CommitPath instances: no shared lock, as in separate forks
        const racing = Array.from({ length: N }, () => new CommitPath({ host, store: world.store, io }));
        let committed = 0;
        for (let round = 0; round < M; ++round) {
            let open;
            gate = new Promise(resolve => { open = resolve; });
            const all = racing.map((p, i) => commit(p, world, set_property(`r${round}f${i}`)));
            setTimeout(open, 20);
            const results = await Promise.allSettled(all);
            const wins = results.filter(r => r.status === 'fulfilled');
            const losses = results.filter(r => r.status === 'rejected');
            expect(wins).toHaveLength(1);
            expect(losses.every(r => r.reason.code === 'CommitConflict')).toBe(true);
            committed += 1;
            // the losers reload and retry, one at a time
            gate = Promise.resolve();
            for (const loss of losses) {
                expect(loss.reason.code).toBe('CommitConflict');
                await commit(racing[0], world, set_property(`retry${round}`));
                committed += 1;
            }
        }
        expect(world.current_metadata()['metadata-log'].length).toBe(committed);
        expect(committed).toBe(N * M);
    });

    it('a pointer that moved to a larger document while waiting is a CommitConflict', async () => {
        const world = make_world();
        const host = make_host();
        const { path } = make_path(world, { host });
        const other = make_path(world, { host }).path;
        let first = true;
        const read_pointer = async () => {
            // between the first read and the re-read, another fork commits
            if (!first) return world.read_pointer();
            first = false;
            const p = await world.read_pointer();
            await commit(other, world, JSON.stringify({ requirements: [], updates: [{ action: 'remove-properties', removals: ['nope'] }] }));
            return p;
        };
        // the other fork's document gained a metadata-log entry, so it is larger than
        // the one this commit was charged for
        await expect_code(commit(path, world, set_property('x'), { read_pointer }), 'CommitConflict');
    });

    it('a pointer that moved to a smaller document while waiting proceeds on the new one', async () => {
        const world = make_world();
        const { path } = make_path(world);
        // first read: a pointer to a padded copy of the document; re-read: the real one
        const real = world.pointer;
        const padded = Buffer.concat([world.objects.get(real.metadata_location).bytes, Buffer.alloc(64, ' ')]);
        const padded_location = fixtures.metadata_file_location(1);
        world.objects.set(padded_location, { bytes: padded, etag: md5(padded) });
        let calls = 0;
        const read_pointer = async () => {
            calls += 1;
            if (calls === 1) return { ...real, version_token: 'old', metadata_location: padded_location, metadata_etag: md5(padded) };
            return { ...world.pointer };
        };
        const res = await commit(path, world, set_property('y'), { read_pointer });
        expect(world.pointer.metadata_location).toBe(res.metadata_location);
        expect(world.current_metadata()['metadata-log'].map(e => e['metadata-file'])).toEqual([real.metadata_location]);
    });

    it('a commit queued too long behind others on the same table is Throttled', async () => {
        const world = make_world();
        /** @type {(value?: any) => void} */
        let release = () => undefined;
        const blocked = new Promise(resolve => { release = resolve; });
        const host = {
            max_commit_bytes: MB,
            admission_timeout_ms: 50,
            admit: async (bytes, fn) => fn(),
            transform: async () => {
                await blocked;
                throw new Error('stop');
            },
        };
        const { path } = make_path(world, { host });
        const first = commit(path, world, set_property('a')).catch(e => e);
        await expect_code(commit(path, world, set_property('b')), 'Throttled');
        release();
        expect((await first).code).toBe('TransientFailure');
    });
});

describe('commit path - metadata_file_location', () => {

    it('names a five-digit version and a fresh uuid under metadata/', () => {
        const a = metadata_file_location(TABLE_LOCATION, 7);
        const b = metadata_file_location(TABLE_LOCATION, 7);
        expect(a).toMatch(new RegExp(`^${TABLE_LOCATION}/metadata/00007-[0-9a-f-]{36}\\.metadata\\.json$`));
        expect(a).not.toBe(b);
    });

    it('refuses a version that is not a count', () => {
        expect(() => metadata_file_location(TABLE_LOCATION, -1)).toThrow(TypeError);
        expect(() => metadata_file_location(TABLE_LOCATION, 1.5)).toThrow(TypeError);
    });
});
