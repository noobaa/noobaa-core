/* Copyright (C) 2026 NooBaa */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const mocha = require('mocha');
const assert = require('assert');
const _ = require('lodash');
const { default: Ajv } = require('ajv');
const NamespaceFS = require('../../../sdk/namespace_fs');
const object_api = require('../../../api/object_api');
const schema_utils = require('../../../util/schema_utils');
const checksum_utils = require('../../../util/checksum_utils');
const buffer_utils = require('../../../util/buffer_utils');

function sha512_b64(data) {
    return crypto.createHash('sha512').update(data).digest('base64');
}

function dummy_object_sdk() {
    return {
        requesting_account: {
            force_md5_etag: false,
            nsfs_account_config: {
                uid: process.getuid(),
                gid: process.getgid(),
            },
        },
        abort_controller: new AbortController(),
        throw_if_aborted() {
            if (this.abort_controller.signal.aborted) throw new Error('request aborted signal');
        },
        read_bucket_full_info() {
            return {};
        },
    };
}

const bucket = 'sha512-bucket';

function open_sha512_ns() {
    // macOS /var is a symlink. The boundary check compares real paths.
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nsfs-sha512-')));
    const ns = new NamespaceFS({
        bucket_path: path.join(root, bucket),
        bucket_id: 'sha512-bucket-id',
        namespace_resource_id: undefined,
        access_mode: undefined,
        versioning: 'DISABLED',
        force_md5_etag: false,
        stats: undefined,
    });
    fs.mkdirSync(ns.bucket_path);
    return { root, ns, object_sdk: dummy_object_sdk() };
}

mocha.describe('namespace_fs SHA-512', function() {
    let root;
    let ns;
    let object_sdk;

    mocha.beforeEach(function() {
        ({ root, ns, object_sdk } = open_sha512_ns());
    });

    mocha.afterEach(function() {
        fs.rmSync(root, { recursive: true, force: true });
    });

    mocha.it('stores a matching SHA-512 digest', async function() {
        const data = Buffer.from('hello-sha512');
        const digest = sha512_b64(data);
        const upload_res = await ns.upload_object({
            bucket,
            key: 'plain',
            source_stream: buffer_utils.buffer_to_read_stream(data),
            checksum_params: {
                checksum_algorithm: 'SHA512',
                checksum_value: digest,
            },
        }, object_sdk);
        assert.strictEqual(upload_res.checksum_params.checksum_value, digest);
        assert.strictEqual(upload_res.checksum_params.checksum_type, 'FULL_OBJECT');

        const md = await ns.read_object_md({ bucket, key: 'plain' }, object_sdk);
        assert.strictEqual(md.checksum_algorithm, 'SHA512');
        assert.strictEqual(md.checksum_value, digest);
        assert.strictEqual(md.checksum_type, 'FULL_OBJECT');
        assert.strictEqual(md.checksum.ChecksumSHA512, digest);
        assert.strictEqual(md.checksum.ChecksumType, 'FULL_OBJECT');
    });

    mocha.it('rejects a SHA-512 digest that does not match', async function() {
        const data = Buffer.from('hello-sha512');
        await assert.rejects(
            ns.upload_object({
                bucket,
                key: 'bad',
                source_stream: buffer_utils.buffer_to_read_stream(data),
                checksum_params: {
                    checksum_algorithm: 'SHA512',
                    checksum_value: sha512_b64('other'),
                },
            }, object_sdk),
            err => err.rpc_code === 'BAD_DIGEST_CHECKSUM',
        );
    });

    mocha.it('keeps a composite checksum on a full copy', async function() {
        const data = Buffer.from('copied-bytes');
        const composite = checksum_utils.build_composite_checksum('SHA512', [sha512_b64('part-a')]);
        const upload_res = await ns.upload_object({
            bucket,
            key: 'copied',
            source_stream: buffer_utils.buffer_to_read_stream(data),
            checksum_params: {
                checksum_algorithm: 'SHA512',
                checksum_value: composite,
                checksum_type: 'COMPOSITE',
            },
        }, object_sdk);
        assert.strictEqual(upload_res.checksum_params.checksum_value, composite);
        assert.strictEqual(upload_res.checksum_params.checksum_type, 'COMPOSITE');

        const md = await ns.read_object_md({ bucket, key: 'copied' }, object_sdk);
        assert.strictEqual(md.checksum_value, composite);
        assert.strictEqual(md.checksum_type, 'COMPOSITE');
    });

    mocha.it('stores a composite of the part digests', async function() {
        const parts = [Buffer.from('aaaa'), Buffer.from('bbbb')];
        const create_res = await ns.create_object_upload({
            bucket,
            key: 'multi',
            checksum_params: { checksum_algorithm: 'SHA512' },
        }, object_sdk);
        const multiparts = [];
        for (let i = 0; i < parts.length; ++i) {
            const part_res = await ns.upload_multipart({
                obj_id: create_res.obj_id,
                bucket,
                key: 'multi',
                num: i + 1,
                size: parts[i].length,
                source_stream: buffer_utils.buffer_to_read_stream(parts[i]),
            }, object_sdk);
            assert.strictEqual(part_res.checksum_params.checksum_value, sha512_b64(parts[i]));
            assert.strictEqual(part_res.checksum_params.checksum_type, undefined);
            multiparts.push({
                num: i + 1,
                etag: part_res.etag,
                checksum_value: part_res.checksum_params.checksum_value,
            });
        }
        const listed = await ns.list_multiparts({
            obj_id: create_res.obj_id,
            bucket,
            key: 'multi',
        }, object_sdk);
        assert.deepStrictEqual(
            listed.multiparts.map(part => part.checksum_value).sort(),
            parts.map(sha512_b64).sort(),
        );
        const names = fs.readdirSync(ns._mpu_path({ obj_id: create_res.obj_id }));
        assert.strictEqual(names.some(name => name.startsWith('incoming-')), false);
        const complete_res = await ns.complete_object_upload({
            obj_id: create_res.obj_id,
            bucket,
            key: 'multi',
            multiparts,
        }, object_sdk);
        const expected = checksum_utils.build_composite_checksum('SHA512', parts.map(sha512_b64));
        assert.strictEqual(complete_res.checksum_params.checksum_value, expected);
        assert.strictEqual(complete_res.checksum_params.checksum_type, 'COMPOSITE');

        const md = await ns.read_object_md({ bucket, key: 'multi' }, object_sdk);
        assert.strictEqual(md.checksum_value, expected);
        assert.strictEqual(md.checksum_type, 'COMPOSITE');
    });

    mocha.it('hashes a copied part instead of keeping the source composite', async function() {
        const part = Buffer.from('copied-part');
        const source_composite = checksum_utils.build_composite_checksum('SHA512', [sha512_b64('source-object')]);
        const create_res = await ns.create_object_upload({
            bucket,
            key: 'part-copy',
            checksum_params: { checksum_algorithm: 'SHA512' },
        }, object_sdk);
        const part_res = await ns.upload_multipart({
            obj_id: create_res.obj_id,
            bucket,
            key: 'part-copy',
            num: 1,
            size: part.length,
            source_stream: buffer_utils.buffer_to_read_stream(part),
            checksum_params: {
                checksum_algorithm: 'SHA512',
                checksum_value: source_composite,
                checksum_type: 'COMPOSITE',
            },
        }, object_sdk);
        assert.strictEqual(part_res.checksum_params.checksum_value, sha512_b64(part));
        assert.strictEqual(part_res.checksum_params.checksum_type, undefined);
    });

    mocha.it('replaces a directory checksum on a linked copy and leaves the source file unchanged', async function() {
        const old_body = Buffer.from('directory-old');
        const new_body = Buffer.from('directory-new-bytes');
        const old_digest = sha512_b64(old_body);
        const new_digest = sha512_b64(new_body);
        await ns.upload_object({
            bucket,
            key: 'folder/',
            size: old_body.length,
            source_stream: buffer_utils.buffer_to_read_stream(old_body),
            xattr: { keep: 'yes' },
            checksum_params: {
                checksum_algorithm: 'SHA512',
                checksum_value: old_digest,
                checksum_type: 'FULL_OBJECT',
            },
        }, object_sdk);
        await ns.upload_object({
            bucket,
            key: 'source-file',
            size: new_body.length,
            source_stream: buffer_utils.buffer_to_read_stream(new_body),
            checksum_params: {
                checksum_algorithm: 'SHA512',
                checksum_value: new_digest,
                checksum_type: 'FULL_OBJECT',
            },
        }, object_sdk);

        await ns.upload_object({
            bucket,
            key: 'folder/',
            copy_source: { bucket, key: 'source-file' },
            xattr_copy: true,
            size: new_body.length,
            checksum_params: {
                checksum_algorithm: 'SHA512',
                checksum_value: new_digest,
                checksum_type: 'FULL_OBJECT',
            },
        }, object_sdk);

        const dir_md = await ns.read_object_md({ bucket, key: 'folder/' }, object_sdk);
        assert.strictEqual(dir_md.size, new_body.length);
        assert.strictEqual(dir_md.checksum_value, new_digest);
        assert.strictEqual(dir_md.checksum_type, 'FULL_OBJECT');
        assert.strictEqual(dir_md.xattr.keep, 'yes');
        const source_md = await ns.read_object_md({ bucket, key: 'source-file' }, object_sdk);
        assert.strictEqual(source_md.checksum_value, new_digest);
        assert.strictEqual(source_md.size, new_body.length);
    });

    mocha.it('drops a directory checksum when the linked source has none', async function() {
        const old_body = Buffer.from('directory-old');
        const new_body = Buffer.from('plain-source');
        await ns.upload_object({
            bucket,
            key: 'folder/',
            size: old_body.length,
            source_stream: buffer_utils.buffer_to_read_stream(old_body),
            xattr: { keep: 'yes' },
            checksum_params: {
                checksum_algorithm: 'SHA512',
                checksum_value: sha512_b64(old_body),
                checksum_type: 'FULL_OBJECT',
            },
        }, object_sdk);
        await ns.upload_object({
            bucket,
            key: 'plain-source',
            size: new_body.length,
            source_stream: buffer_utils.buffer_to_read_stream(new_body),
        }, object_sdk);

        await ns.upload_object({
            bucket,
            key: 'folder/',
            copy_source: { bucket, key: 'plain-source' },
            xattr_copy: true,
            size: new_body.length,
        }, object_sdk);

        const dir_md = await ns.read_object_md({ bucket, key: 'folder/' }, object_sdk);
        assert.strictEqual(dir_md.size, new_body.length);
        assert.strictEqual(dir_md.checksum_value, undefined);
        assert.strictEqual(dir_md.xattr.keep, 'yes');
        const source_md = await ns.read_object_md({ bucket, key: 'plain-source' }, object_sdk);
        assert.strictEqual(source_md.checksum_value, undefined);
    });

    mocha.it('keeps the checksum on an ordinary linked file copy', async function() {
        const body = Buffer.from('linked-file');
        const digest = sha512_b64(body);
        await ns.upload_object({
            bucket,
            key: 'file-a',
            size: body.length,
            source_stream: buffer_utils.buffer_to_read_stream(body),
            checksum_params: {
                checksum_algorithm: 'SHA512',
                checksum_value: digest,
                checksum_type: 'FULL_OBJECT',
            },
        }, object_sdk);
        await ns.upload_object({
            bucket,
            key: 'file-b',
            copy_source: { bucket, key: 'file-a' },
            xattr_copy: true,
            size: body.length,
        }, object_sdk);
        const copied = await ns.read_object_md({ bucket, key: 'file-b' }, object_sdk);
        const source = await ns.read_object_md({ bucket, key: 'file-a' }, object_sdk);
        assert.strictEqual(copied.checksum_value, digest);
        assert.strictEqual(source.checksum_value, digest);
    });

    mocha.it('drops a part checksum when the replacement has none', async function() {
        const first = Buffer.from('aaaa');
        const second = Buffer.from('bbbb');
        const create_res = await ns.create_object_upload({
            bucket,
            key: 'part-clear',
        }, object_sdk);
        await ns.upload_multipart({
            obj_id: create_res.obj_id,
            bucket,
            key: 'part-clear',
            num: 1,
            size: first.length,
            source_stream: buffer_utils.buffer_to_read_stream(first),
            checksum_params: {
                checksum_algorithm: 'SHA512',
                checksum_value: sha512_b64(first),
            },
        }, object_sdk);
        const replaced = await ns.upload_multipart({
            obj_id: create_res.obj_id,
            bucket,
            key: 'part-clear',
            num: 1,
            size: second.length,
            source_stream: buffer_utils.buffer_to_read_stream(second),
        }, object_sdk);
        assert.strictEqual(replaced.checksum_params, undefined);
        const listed = await ns.list_multiparts({
            obj_id: create_res.obj_id,
            bucket,
            key: 'part-clear',
        }, object_sdk);
        assert.strictEqual(listed.multiparts.length, 1);
        assert.strictEqual(listed.multiparts[0].checksum_value, undefined);
    });

    mocha.it('rejects a complete that omits the part SHA-512', async function() {
        const part = Buffer.from('aaaa');
        const create_res = await ns.create_object_upload({
            bucket,
            key: 'complete-missing',
            checksum_params: { checksum_algorithm: 'SHA512' },
        }, object_sdk);
        const part_res = await ns.upload_multipart({
            obj_id: create_res.obj_id,
            bucket,
            key: 'complete-missing',
            num: 1,
            size: part.length,
            source_stream: buffer_utils.buffer_to_read_stream(part),
        }, object_sdk);
        await assert.rejects(
            ns.complete_object_upload({
                obj_id: create_res.obj_id,
                bucket,
                key: 'complete-missing',
                multiparts: [{ num: 1, etag: part_res.etag }],
            }, object_sdk),
            err => err.rpc_code === 'INVALID_REQUEST',
        );
    });

    mocha.it('rejects a complete part checksum that does not match the stored digest', async function() {
        const part = Buffer.from('aaaa');
        const create_res = await ns.create_object_upload({
            bucket,
            key: 'complete-mismatch',
            checksum_params: { checksum_algorithm: 'SHA512' },
        }, object_sdk);
        const part_res = await ns.upload_multipart({
            obj_id: create_res.obj_id,
            bucket,
            key: 'complete-mismatch',
            num: 1,
            size: part.length,
            source_stream: buffer_utils.buffer_to_read_stream(part),
        }, object_sdk);
        await assert.rejects(
            ns.complete_object_upload({
                obj_id: create_res.obj_id,
                bucket,
                key: 'complete-mismatch',
                multiparts: [{ num: 1, etag: part_res.etag, checksum_value: sha512_b64('nope') }],
            }, object_sdk),
            err => err.rpc_code === 'BAD_DIGEST_CHECKSUM',
        );
    });

    mocha.it('drops a directory checksum when a fallback copy has none', async function() {
        const body = Buffer.from('directory-old');
        await ns.upload_object({
            bucket,
            key: 'folder/',
            size: body.length,
            source_stream: buffer_utils.buffer_to_read_stream(body),
            checksum_params: {
                checksum_algorithm: 'SHA512',
                checksum_value: sha512_b64(body),
                checksum_type: 'FULL_OBJECT',
            },
        }, object_sdk);
        await ns._assign_dir_content_to_xattr(
            ns.prepare_fs_context(object_sdk),
            {},
            { key: 'folder/', size: 3 },
            true,
            'FALLBACK',
            {},
        );
        const md = await ns.read_object_md({ bucket, key: 'folder/' }, object_sdk);
        assert.strictEqual(md.size, 3);
        assert.strictEqual(md.checksum_value, undefined);
    });
});

mocha.describe('complete_object_upload part checksum schema', function() {
    mocha.it('accepts checksum_value on a complete part', function() {
        const items = _.cloneDeep(
            object_api.methods.complete_object_upload.params.properties.multiparts.items);
        schema_utils.strictify(items, { additionalProperties: false });
        const validate = new Ajv({ allErrors: true }).compile(items);
        assert.strictEqual(validate({ num: 1, etag: 'abc', checksum_value: sha512_b64('aaaa') }), true);
        assert.strictEqual(validate({ num: 1, etag: 'abc' }), true);
        assert.strictEqual(validate({ num: 1, etag: 'abc', other: 'no' }), false);
    });
});

mocha.describe('namespace_fs SHA-512 part replacement', function() {
    let root;
    let ns;
    let object_sdk;

    mocha.beforeEach(function() {
        ({ root, ns, object_sdk } = open_sha512_ns());
    });

    mocha.afterEach(function() {
        fs.rmSync(root, { recursive: true, force: true });
    });

    mocha.it('keeps the previous part when the replacement SHA-512 does not match', async function() {
        const first = Buffer.from('aaaa');
        const replacement = Buffer.from('bbbb');
        const create_res = await ns.create_object_upload({
            bucket,
            key: 'replace-part',
            checksum_params: { checksum_algorithm: 'SHA512' },
        }, object_sdk);
        const first_res = await ns.upload_multipart({
            obj_id: create_res.obj_id,
            bucket,
            key: 'replace-part',
            num: 1,
            size: first.length,
            source_stream: buffer_utils.buffer_to_read_stream(first),
            checksum_params: {
                checksum_algorithm: 'SHA512',
                checksum_value: sha512_b64(first),
            },
        }, object_sdk);
        await assert.rejects(
            ns.upload_multipart({
                obj_id: create_res.obj_id,
                bucket,
                key: 'replace-part',
                num: 1,
                size: replacement.length,
                source_stream: buffer_utils.buffer_to_read_stream(replacement),
                checksum_params: {
                    checksum_algorithm: 'SHA512',
                    checksum_value: sha512_b64('other'),
                },
            }, object_sdk),
            err => err.rpc_code === 'BAD_DIGEST_CHECKSUM',
        );
        const listed = await ns.list_multiparts({
            obj_id: create_res.obj_id,
            bucket,
            key: 'replace-part',
        }, object_sdk);
        assert.strictEqual(listed.multiparts.length, 1);
        assert.strictEqual(listed.multiparts[0].etag, first_res.etag);
        assert.strictEqual(listed.multiparts[0].checksum_value, sha512_b64(first));
        const names = fs.readdirSync(ns._mpu_path({ obj_id: create_res.obj_id }));
        assert.strictEqual(names.some(name => name.startsWith('incoming-')), false);
        const complete_res = await ns.complete_object_upload({
            obj_id: create_res.obj_id,
            bucket,
            key: 'replace-part',
            multiparts: [{ num: 1, etag: first_res.etag, checksum_value: sha512_b64(first) }],
        }, object_sdk);
        assert.strictEqual(
            complete_res.checksum_params.checksum_value,
            checksum_utils.build_composite_checksum('SHA512', [sha512_b64(first)]),
        );
        const read_res = buffer_utils.write_stream();
        await ns.read_object_stream({ bucket, key: 'replace-part' }, object_sdk, read_res);
        assert.deepStrictEqual(read_res.join(), first);
    });

    mocha.it('replaces a part when the new SHA-512 matches', async function() {
        const first = Buffer.from('aaaa');
        const replacement = Buffer.from('bbbb');
        const create_res = await ns.create_object_upload({
            bucket,
            key: 'replace-ok',
            checksum_params: { checksum_algorithm: 'SHA512' },
        }, object_sdk);
        await ns.upload_multipart({
            obj_id: create_res.obj_id,
            bucket,
            key: 'replace-ok',
            num: 1,
            size: first.length,
            source_stream: buffer_utils.buffer_to_read_stream(first),
            checksum_params: {
                checksum_algorithm: 'SHA512',
                checksum_value: sha512_b64(first),
            },
        }, object_sdk);
        const replaced = await ns.upload_multipart({
            obj_id: create_res.obj_id,
            bucket,
            key: 'replace-ok',
            num: 1,
            size: replacement.length,
            source_stream: buffer_utils.buffer_to_read_stream(replacement),
            checksum_params: {
                checksum_algorithm: 'SHA512',
                checksum_value: sha512_b64(replacement),
            },
        }, object_sdk);
        const listed = await ns.list_multiparts({
            obj_id: create_res.obj_id,
            bucket,
            key: 'replace-ok',
        }, object_sdk);
        assert.strictEqual(listed.multiparts.length, 1);
        assert.strictEqual(listed.multiparts[0].etag, replaced.etag);
        assert.strictEqual(listed.multiparts[0].checksum_value, sha512_b64(replacement));
        const complete_res = await ns.complete_object_upload({
            obj_id: create_res.obj_id,
            bucket,
            key: 'replace-ok',
            multiparts: [{ num: 1, etag: replaced.etag, checksum_value: sha512_b64(replacement) }],
        }, object_sdk);
        assert.strictEqual(
            complete_res.checksum_params.checksum_value,
            checksum_utils.build_composite_checksum('SHA512', [sha512_b64(replacement)]),
        );
        const read_res = buffer_utils.write_stream();
        await ns.read_object_stream({ bucket, key: 'replace-ok' }, object_sdk, read_res);
        assert.deepStrictEqual(read_res.join(), replacement);
    });

    mocha.it('keeps the previous part when the replacement MD5 does not match', async function() {
        ns.force_md5_etag = true;
        const body = Buffer.from('abcd');
        const replacement = Buffer.from('wxyz');
        const create_res = await ns.create_object_upload({
            bucket,
            key: 'replace-md5',
        }, object_sdk);
        const first_res = await ns.upload_multipart({
            obj_id: create_res.obj_id,
            bucket,
            key: 'replace-md5',
            num: 1,
            size: body.length,
            source_stream: buffer_utils.buffer_to_read_stream(body),
            md5_b64: crypto.createHash('md5').update(body).digest('base64'),
        }, object_sdk);
        await assert.rejects(
            ns.upload_multipart({
                obj_id: create_res.obj_id,
                bucket,
                key: 'replace-md5',
                num: 1,
                size: replacement.length,
                source_stream: buffer_utils.buffer_to_read_stream(replacement),
                md5_b64: crypto.createHash('md5').update('other').digest('base64'),
            }, object_sdk),
            err => err.code === 'BadDigest',
        );
        const listed = await ns.list_multiparts({
            obj_id: create_res.obj_id,
            bucket,
            key: 'replace-md5',
        }, object_sdk);
        assert.strictEqual(listed.multiparts.length, 1);
        assert.strictEqual(listed.multiparts[0].etag, first_res.etag);
        await ns.complete_object_upload({
            obj_id: create_res.obj_id,
            bucket,
            key: 'replace-md5',
            multiparts: [{ num: 1, etag: first_res.etag }],
        }, object_sdk);
        const read_res = buffer_utils.write_stream();
        await ns.read_object_stream({ bucket, key: 'replace-md5' }, object_sdk, read_res);
        assert.deepStrictEqual(read_res.join(), body);
    });
});
