/* Copyright (C) 2026 NooBaa */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const stream = require('stream');
const mocha = require('mocha');
const assert = require('assert');
const NamespaceS3 = require('../../../sdk/namespace_s3');
const { S3ClientSDKV2 } = require('../../../sdk/noobaa_s3_client/noobaa_s3_client_sdkv2');
const list_parts = require('../../../endpoint/s3/ops/s3_get_object_uploadId');
const put_part = require('../../../endpoint/s3/ops/s3_put_object_uploadId');
const buffer_utils = require('../../../util/buffer_utils');
const checksum_utils = require('../../../util/checksum_utils');

function sha512_b64(data) {
    return crypto.createHash('sha512').update(data).digest('base64');
}

async function read_stream(body) {
    const chunks = [];
    for await (const chunk of body) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
}

function namespace_with(s3) {
    const ns = new NamespaceS3({
        namespace_resource_id: 'ns1',
        bucket: 'target',
        stats: undefined,
        s3_params: {
            endpoint: 'http://127.0.0.1:9',
            credentials: { accessKeyId: 'key', secretAccessKey: 'secret' },
            region: 'us-east-1',
        },
    });
    ns.s3 = s3;
    return ns;
}

mocha.describe('namespace_s3 SHA-512', function() {

    mocha.it('does not send a checksum on CopyObject', async function() {
        let request;
        const ns = namespace_with({
            async copyObject(req) {
                request = req;
                return {
                    CopyObjectResult: {
                        ETag: '"etag"',
                        ChecksumSHA512: 'copied-digest',
                        ChecksumType: 'COMPOSITE',
                    },
                };
            },
        });
        const composite = checksum_utils.build_composite_checksum('SHA512', [sha512_b64('part')]);
        const res = await ns.upload_object({
            bucket: 'target',
            key: 'dest',
            copy_source: { bucket: 'source', key: 'src' },
            checksum_params: {
                checksum_algorithm: 'SHA512',
                checksum_value: composite,
                checksum_type: 'COMPOSITE',
            },
        }, {});
        assert.strictEqual(request.ChecksumAlgorithm, undefined);
        assert.strictEqual(request.ChecksumSHA512, undefined);
        assert.strictEqual(res.checksum_params.checksum_value, 'copied-digest');
        assert.strictEqual(res.checksum_params.checksum_type, 'COMPOSITE');
    });

    mocha.it('does not send a checksum on UploadPartCopy', async function() {
        let request;
        const ns = namespace_with({
            async uploadPartCopy(req) {
                request = req;
                return {
                    CopyPartResult: {
                        ETag: '"etag"',
                        ChecksumSHA512: 'part-digest',
                    },
                };
            },
        });
        const res = await ns.upload_multipart({
            bucket: 'target',
            key: 'dest',
            obj_id: 'upload-1',
            num: 1,
            copy_source: { bucket: 'source', key: 'src' },
            checksum_params: {
                checksum_algorithm: 'SHA512',
                checksum_value: sha512_b64('whole-object'),
                checksum_type: 'FULL_OBJECT',
            },
        }, {});
        assert.strictEqual(request.ChecksumAlgorithm, undefined);
        assert.strictEqual(request.ChecksumSHA512, undefined);
        assert.strictEqual(res.checksum_params.checksum_value, 'part-digest');
    });

    mocha.it('returns the part SHA-512 from UploadPartCopy', async function() {
        const headers = {};
        const http_res = {
            setHeader(name, value) {
                headers[name] = value;
            },
        };
        const reply = await put_part.handler({
            headers: { 'x-amz-copy-source': '/source/obj' },
            query: { uploadId: 'upload-1', partNumber: '1' },
            params: { bucket: 'bucket', key: 'key' },
            object_sdk: {
                async upload_multipart() {
                    return {
                        etag: 'abc',
                        create_time: new Date('2020-01-01T00:00:00.000Z'),
                        checksum_params: {
                            checksum_algorithm: 'SHA512',
                            checksum_value: 'part-digest',
                            checksum_type: 'FULL_OBJECT',
                        },
                    };
                },
            },
        }, http_res);
        assert.strictEqual(reply.CopyPartResult.ETag, '"abc"');
        assert.strictEqual(reply.CopyPartResult.ChecksumSHA512, 'part-digest');
        assert.strictEqual(reply.CopyPartResult.ChecksumType, 'FULL_OBJECT');
        assert.strictEqual(headers.ETag, '"abc"');
    });

    mocha.it('sends a full object SHA-512 on PutObject', async function() {
        const data = Buffer.from('put-body');
        const digest = sha512_b64(data);
        let request;
        let sends = 0;
        const ns = namespace_with({
            async send(cmd) {
                sends += 1;
                request = cmd.input;
                await read_stream(cmd.input.Body);
                return { ETag: '"etag"', ChecksumSHA512: digest };
            },
        });
        const res = await ns.upload_object({
            bucket: 'target',
            key: 'obj',
            size: data.length,
            source_stream: buffer_utils.buffer_to_read_stream(data),
            checksum_params: {
                checksum_algorithm: 'SHA512',
                checksum_value: digest,
            },
        }, {});
        assert.strictEqual(sends, 1);
        assert.strictEqual(request.ChecksumAlgorithm, 'SHA512');
        assert.strictEqual(request.ChecksumSHA512, digest);
        assert.strictEqual(res.checksum_params.checksum_value, digest);
        assert.strictEqual(res.checksum_params.checksum_type, 'FULL_OBJECT');
    });

    mocha.it('rejects a header SHA-512 before the target stores the object', async function() {
        const data = Buffer.from('put-body');
        const wrong = sha512_b64('wrong');
        for (const send of ['upload_object', 'upload_multipart']) {
            let sent = false;
            const deleted = [];
            const ns = namespace_with({
                async send() {
                    sent = true;
                    return { ETag: '"etag"' };
                },
                async uploadPart() {
                    sent = true;
                    return { ETag: '"etag"' };
                },
                async deleteObject(req) {
                    deleted.push(req);
                },
            });
            const params = {
                bucket: 'target',
                key: 'obj',
                size: data.length,
                source_stream: buffer_utils.buffer_to_read_stream(data),
                checksum_params: {
                    checksum_algorithm: 'SHA512',
                    checksum_value: wrong,
                },
            };
            if (send === 'upload_multipart') {
                params.obj_id = 'upload-1';
                params.num = 1;
            }
            await assert.rejects(
                ns[send](params, {}),
                err => err.rpc_code === 'BAD_DIGEST_CHECKSUM',
            );
            assert.strictEqual(sent, false);
            assert.deepStrictEqual(deleted, []);
        }
    });

    mocha.it('does not send a composite value on PutObject', async function() {
        const data = Buffer.from('put-body');
        let request;
        const ns = namespace_with({
            async send(cmd) {
                request = cmd.input;
                await read_stream(cmd.input.Body);
                return { ETag: '"etag"' };
            },
        });
        const composite = checksum_utils.build_composite_checksum('SHA512', [sha512_b64('part')]);
        const res = await ns.upload_object({
            bucket: 'target',
            key: 'obj',
            size: data.length,
            source_stream: buffer_utils.buffer_to_read_stream(data),
            checksum_params: {
                checksum_algorithm: 'SHA512',
                checksum_value: composite,
                checksum_type: 'COMPOSITE',
            },
        }, {});
        assert.strictEqual(request.ChecksumAlgorithm, undefined);
        assert.strictEqual(request.ChecksumSHA512, undefined);
        assert.strictEqual(res.checksum_params, undefined);
    });

    mocha.it('checks a chunked SHA-512 declared only by x-amz-trailer', async function() {
        const data = Buffer.from('put-body');
        const parsed = checksum_utils.parse_checksum_params({
            chunked_content: true,
            headers: { 'x-amz-trailer': 'x-amz-checksum-sha512' },
        });
        parsed._chunked_decoder = {
            get_trailers: () => ['x-amz-checksum-sha512:' + sha512_b64('wrong')],
        };
        for (const send of ['upload_object', 'upload_multipart']) {
            let sent = false;
            const ns = namespace_with({
                async send() {
                    sent = true;
                    return { ETag: '"etag"' };
                },
                async uploadPart() {
                    sent = true;
                    return { ETag: '"etag"' };
                },
            });
            const params = {
                bucket: 'target',
                key: 'obj',
                size: data.length,
                source_stream: buffer_utils.buffer_to_read_stream(data),
                checksum_params: parsed,
            };
            if (send === 'upload_multipart') {
                params.obj_id = 'upload-1';
                params.num = 1;
            }
            await assert.rejects(
                ns[send](params, {}),
                err => err.rpc_code === 'BAD_DIGEST_CHECKSUM',
            );
            assert.strictEqual(sent, false);
        }
    });

    mocha.it('rejects a missing required SHA-512 trailer before the target write', async function() {
        const data = Buffer.from('put-body');
        const parsed = checksum_utils.parse_checksum_params({
            chunked_content: true,
            headers: { 'x-amz-trailer': 'x-amz-checksum-sha512' },
        });
        for (const trailers of [[], ['x-amz-checksum-sha512:']]) {
            for (const send of ['upload_object', 'upload_multipart']) {
                let sent = false;
                const ns = namespace_with({
                    async send() {
                        sent = true;
                        return { ETag: '"etag"' };
                    },
                    async uploadPart() {
                        sent = true;
                        return { ETag: '"etag"' };
                    },
                });
                const params = {
                    bucket: 'target',
                    key: 'obj',
                    size: data.length,
                    source_stream: buffer_utils.buffer_to_read_stream(data),
                    checksum_params: {
                        ...parsed,
                        _chunked_decoder: { get_trailers: () => trailers },
                    },
                };
                if (send === 'upload_multipart') {
                    params.obj_id = 'upload-1';
                    params.num = 1;
                }
                await assert.rejects(
                    ns[send](params, {}),
                    err => err.rpc_code === 'INVALID_REQUEST',
                );
                assert.strictEqual(sent, false);
            }
        }
    });

    mocha.it('rejects a trailing SHA-512 before the target stores the object', async function() {
        const data = Buffer.from('put-body');
        let sent = false;
        const deleted = [];
        const ns = namespace_with({
            async send() {
                sent = true;
                return { ETag: '"etag"', VersionId: 'v1' };
            },
            async deleteObject(req) {
                deleted.push(req);
            },
        });
        await assert.rejects(
            ns.upload_object({
                bucket: 'target',
                key: 'obj',
                size: data.length,
                source_stream: buffer_utils.buffer_to_read_stream(data),
                checksum_params: {
                    checksum_algorithm: 'SHA512',
                    _chunked_decoder: {
                        get_trailers: () => ['x-amz-checksum-sha512:' + sha512_b64('wrong')],
                    },
                },
            }, {}),
            err => err.rpc_code === 'BAD_DIGEST_CHECKSUM',
        );
        assert.strictEqual(sent, false);
        assert.deepStrictEqual(deleted, []);
    });

    mocha.it('sends a matching trailing SHA-512 after the body is checked', async function() {
        const data = Buffer.from('put-body');
        const digest = sha512_b64(data);
        let request;
        const ns = namespace_with({
            async send(cmd) {
                request = cmd.input;
                await read_stream(cmd.input.Body);
                return { ETag: '"etag"', ChecksumSHA512: digest };
            },
        });
        const res = await ns.upload_object({
            bucket: 'target',
            key: 'obj',
            size: data.length,
            source_stream: buffer_utils.buffer_to_read_stream(data),
            checksum_params: {
                checksum_algorithm: 'SHA512',
                _chunked_decoder: {
                    get_trailers: () => ['x-amz-checksum-sha512:' + digest],
                },
            },
        }, {});
        assert.strictEqual(request.ChecksumAlgorithm, 'SHA512');
        assert.strictEqual(request.ChecksumSHA512, digest);
        assert.strictEqual(res.checksum_params.checksum_value, digest);
    });

});

mocha.describe('namespace_s3 SHA-512 multipart', function() {

    mocha.it('returns SHA-512 from ListParts when the target part has one', async function() {
        const ns = namespace_with({
            async listParts() {
                return {
                    IsTruncated: false,
                    Parts: [
                        { PartNumber: 1, Size: 4, ETag: '"aaa"', LastModified: new Date(0), ChecksumSHA512: 'digest-1' },
                        { PartNumber: 2, Size: 4, ETag: '"bbb"', LastModified: new Date(0) },
                    ],
                };
            },
        });
        const res = await ns.list_multiparts({
            bucket: 'target',
            key: 'obj',
            obj_id: 'upload-1',
        }, {});
        assert.strictEqual(res.multiparts[0].checksum_value, 'digest-1');
        assert.strictEqual(res.multiparts[1].checksum_value, undefined);
    });

    mocha.it('puts ChecksumSHA512 on the ListParts part that has a digest', async function() {
        const reply = await list_parts.handler({
            query: { uploadId: 'upload-1' },
            params: { bucket: 'bucket', key: 'key' },
            object_sdk: {
                async list_multiparts() {
                    return {
                        is_truncated: false,
                        multiparts: [
                            { num: 1, size: 4, etag: 'aaa', last_modified: new Date(0), checksum_value: 'digest-1' },
                            { num: 2, size: 4, etag: 'bbb', last_modified: new Date(0) },
                        ],
                    };
                },
            },
        });
        const parts = reply.ListPartsResult[1].map(item => item.Part);
        assert.strictEqual(parts[0].ChecksumSHA512, 'digest-1');
        assert.strictEqual(parts[1].ChecksumSHA512, undefined);
    });

    mocha.it('sends each part SHA-512 on complete', async function() {
        let request;
        let listed = false;
        const ns = namespace_with({
            async listParts() {
                listed = true;
                return { Parts: [] };
            },
            async completeMultipartUpload(req) {
                request = req;
                return { ETag: '"etag"', ChecksumSHA512: 'composite', ChecksumType: 'COMPOSITE' };
            },
        });
        const res = await ns.complete_object_upload({
            bucket: 'target',
            key: 'obj',
            obj_id: 'upload-1',
            multiparts: [
                { num: 1, etag: 'aaa', checksum_value: 'digest-1' },
                { num: 2, etag: 'bbb', checksum_value: 'digest-2' },
            ],
        }, {});
        assert.strictEqual(listed, false);
        assert.deepStrictEqual(request.MultipartUpload.Parts, [
            { PartNumber: 1, ETag: '"aaa"', ChecksumSHA512: 'digest-1' },
            { PartNumber: 2, ETag: '"bbb"', ChecksumSHA512: 'digest-2' },
        ]);
        assert.strictEqual(res.checksum_params.checksum_value, 'composite');
        assert.strictEqual(res.checksum_params.checksum_type, 'COMPOSITE');
    });

    mocha.it('completes an ordinary upload when ListParts is denied', async function() {
        let request;
        const ns = namespace_with({
            async listParts() {
                const err = new Error('denied');
                err.code = 'AccessDenied';
                throw err;
            },
            async completeMultipartUpload(req) {
                request = req;
                return { ETag: '"etag"' };
            },
        });
        const res = await ns.complete_object_upload({
            bucket: 'target',
            key: 'obj',
            obj_id: 'upload-1',
            multiparts: [
                { num: 1, etag: 'aaa' },
                { num: 2, etag: 'bbb' },
            ],
        }, {});
        assert.deepStrictEqual(request.MultipartUpload.Parts, [
            { PartNumber: 1, ETag: '"aaa"' },
            { PartNumber: 2, ETag: '"bbb"' },
        ]);
        assert.strictEqual(res.etag, 'etag');
        assert.strictEqual(res.checksum_params, undefined);
    });

    mocha.it('fills a missing part SHA-512 from the target before complete', async function() {
        let request;
        const ns = namespace_with({
            async listParts() {
                return {
                    IsTruncated: false,
                    Parts: [
                        { PartNumber: 1, ChecksumSHA512: 'digest-1' },
                        { PartNumber: 2 },
                    ],
                };
            },
            async completeMultipartUpload(req) {
                request = req;
                return { ETag: '"etag"', ChecksumSHA512: 'composite', ChecksumType: 'COMPOSITE' };
            },
        });
        await ns.complete_object_upload({
            bucket: 'target',
            key: 'obj',
            obj_id: 'upload-1',
            multiparts: [
                { num: 1, etag: 'aaa' },
                { num: 2, etag: 'bbb', checksum_value: 'from-client' },
            ],
        }, {});
        assert.deepStrictEqual(request.MultipartUpload.Parts, [
            { PartNumber: 1, ETag: '"aaa"', ChecksumSHA512: 'digest-1' },
            { PartNumber: 2, ETag: '"bbb"', ChecksumSHA512: 'from-client' },
        ]);
    });

    mocha.it('rejects SHA-512 UploadPart on an SDK v2 client before the upload', async function() {
        const data = Buffer.from('part');
        let uploaded = false;
        const ns = namespace_with({
            async uploadPart() {
                uploaded = true;
                return { ETag: '"etag"' };
            },
        });
        Object.setPrototypeOf(ns.s3, S3ClientSDKV2.prototype);
        await assert.rejects(
            ns.upload_multipart({
                bucket: 'target',
                key: 'obj',
                obj_id: 'upload-1',
                num: 1,
                size: data.length,
                source_stream: buffer_utils.buffer_to_read_stream(data),
                checksum_params: {
                    checksum_algorithm: 'SHA512',
                    checksum_value: sha512_b64(data),
                },
            }, {}),
            err => err.rpc_code === 'NOT_IMPLEMENTED',
        );
        assert.strictEqual(uploaded, false);
    });

    mocha.it('rejects a SHA-512 body larger than 5 GiB before staging', async function() {
        let uploaded = false;
        const ns = namespace_with({
            async uploadPart() {
                uploaded = true;
                return { ETag: '"etag"' };
            },
        });
        await assert.rejects(
            ns.upload_multipart({
                bucket: 'target',
                key: 'obj',
                obj_id: 'upload-1',
                num: 1,
                size: (5 * 1024 * 1024 * 1024) + 1,
                source_stream: buffer_utils.buffer_to_read_stream(Buffer.from('part')),
                checksum_params: { checksum_algorithm: 'SHA512' },
            }, {}),
            err => err.rpc_code === 'ENTITY_TOO_LARGE',
        );
        assert.strictEqual(uploaded, false);
    });

    mocha.it('rejects a SHA-512 body when the temp directory is too small', async function() {
        const data = Buffer.from('part');
        let uploaded = false;
        const ns = namespace_with({
            async uploadPart() {
                uploaded = true;
                return { ETag: '"etag"' };
            },
        });
        const statfs = fs.promises.statfs;
        fs.promises.statfs = async () => ({ bsize: 1, bavail: data.length - 1 });
        try {
            await assert.rejects(
                ns.upload_multipart({
                    bucket: 'target',
                    key: 'obj',
                    obj_id: 'upload-1',
                    num: 1,
                    size: data.length,
                    source_stream: buffer_utils.buffer_to_read_stream(data),
                    checksum_params: {
                        checksum_algorithm: 'SHA512',
                        checksum_value: sha512_b64(data),
                    },
                }, {}),
                err => err.rpc_code === 'INVALID_REQUEST',
            );
        } finally {
            fs.promises.statfs = statfs;
        }
        assert.strictEqual(uploaded, false);
    });

    mocha.it('uploads a non SHA-512 part on an SDK v2 client', async function() {
        const data = Buffer.from('part');
        let uploaded = false;
        const ns = namespace_with({
            async uploadPart() {
                uploaded = true;
                return { ETag: '"etag"' };
            },
        });
        Object.setPrototypeOf(ns.s3, S3ClientSDKV2.prototype);
        const res = await ns.upload_multipart({
            bucket: 'target',
            key: 'obj',
            obj_id: 'upload-1',
            num: 1,
            size: data.length,
            source_stream: buffer_utils.buffer_to_read_stream(data),
            checksum_params: { checksum_algorithm: 'CRC32' },
        }, {});
        assert.strictEqual(uploaded, true);
        assert.strictEqual(res.etag, 'etag');
    });

    mocha.it('rejects a trailing SHA-512 on UploadPart before the part is stored', async function() {
        const data = Buffer.from('part-body');
        let uploaded = false;
        const ns = namespace_with({
            async uploadPart() {
                uploaded = true;
                return { ETag: '"etag"' };
            },
        });
        await assert.rejects(
            ns.upload_multipart({
                bucket: 'target',
                key: 'obj',
                obj_id: 'upload-1',
                num: 2,
                size: data.length,
                source_stream: buffer_utils.buffer_to_read_stream(data),
                checksum_params: {
                    checksum_algorithm: 'SHA512',
                    _chunked_decoder: {
                        get_trailers: () => ['x-amz-checksum-sha512:' + sha512_b64('wrong')],
                    },
                },
            }, {}),
            err => err.rpc_code === 'BAD_DIGEST_CHECKSUM',
        );
        assert.strictEqual(uploaded, false);
    });

    mocha.it('fills an ETag-only SHA-512 complete from ListParts', async function() {
        let request;
        const ns = namespace_with({
            async listParts() {
                return {
                    IsTruncated: false,
                    Parts: [
                        { PartNumber: 1, ChecksumSHA512: 'digest-1' },
                        { PartNumber: 2, ChecksumSHA512: 'digest-2' },
                    ],
                };
            },
            async completeMultipartUpload(req) {
                request = req;
                return { ETag: '"etag"', ChecksumSHA512: 'composite', ChecksumType: 'COMPOSITE' };
            },
        });
        await ns.complete_object_upload({
            bucket: 'target',
            key: 'obj',
            obj_id: 'upload-1',
            multiparts: [
                { num: 1, etag: 'aaa' },
                { num: 2, etag: 'bbb' },
            ],
        }, {});
        assert.deepStrictEqual(request.MultipartUpload.Parts, [
            { PartNumber: 1, ETag: '"aaa"', ChecksumSHA512: 'digest-1' },
            { PartNumber: 2, ETag: '"bbb"', ChecksumSHA512: 'digest-2' },
        ]);
    });
});

mocha.describe('namespace_s3 SHA-512 read', function() {

    mocha.it('does not return SHA-512 from a proxy read', async function() {
        const ns = namespace_with({
            async getObject() {
                return {
                    ETag: '"etag"',
                    ContentLength: 4,
                    ChecksumSHA512: sha512_b64('body'),
                    ChecksumType: 'FULL_OBJECT',
                    Body: Buffer.from('body'),
                };
            },
        });
        const info = await ns.read_object_md({ bucket: 'target', key: 'obj' }, {});
        assert.strictEqual(info.checksum_algorithm, undefined);
        assert.strictEqual(info.checksum_value, undefined);
        assert.strictEqual(info.checksum_type, undefined);
        assert.strictEqual(info.md5_b64, undefined);
        assert.strictEqual(info.sha256_b64, undefined);
    });

    mocha.it('does not ask the SDK to validate response checksums', async function() {
        const ns = new NamespaceS3({
            namespace_resource_id: 'ns1',
            bucket: 'target',
            stats: undefined,
            s3_params: {
                endpoint: 'http://127.0.0.1:9',
                credentials: { accessKeyId: 'key', secretAccessKey: 'secret' },
                region: 'us-east-1',
            },
        });
        const mode = await ns.s3.config.responseChecksumValidation();
        assert.strictEqual(mode, 'WHEN_REQUIRED');
    });

    mocha.it('rejects SHA-512 CreateMultipartUpload on an SDK v2 client', async function() {
        let created = false;
        const ns = namespace_with({
            async createMultipartUpload() {
                created = true;
                return { UploadId: 'upload-1' };
            },
        });
        Object.setPrototypeOf(ns.s3, S3ClientSDKV2.prototype);
        await assert.rejects(
            ns.create_object_upload({
                bucket: 'target',
                key: 'obj',
                checksum_params: { checksum_algorithm: 'SHA512' },
            }, {}),
            err => err.rpc_code === 'NOT_IMPLEMENTED',
        );
        assert.strictEqual(created, false);
    });
});

mocha.describe('namespace_s3 SHA-512 staging', function() {

    mocha.it('stops when the staged body is larger than the declared size', async function() {
        const data = Buffer.from('abcdef');
        let uploaded = false;
        const ns = namespace_with({
            async uploadPart() {
                uploaded = true;
                return { ETag: '"etag"' };
            },
        });
        const tmp_before = new Set(await fs.promises.readdir(os.tmpdir()));
        await assert.rejects(
            ns.upload_multipart({
                bucket: 'target',
                key: 'obj',
                obj_id: 'upload-1',
                num: 1,
                size: 1,
                source_stream: buffer_utils.buffer_to_read_stream(data),
                checksum_params: { checksum_algorithm: 'SHA512' },
            }, {}),
            err => err.rpc_code === 'ENTITY_TOO_LARGE',
        );
        assert.strictEqual(uploaded, false);
        const leftover = (await fs.promises.readdir(os.tmpdir())).filter(name =>
            name.startsWith('nb-sha512-') && !tmp_before.has(name));
        assert.deepStrictEqual(leftover, []);
    });

    mocha.it('fails the upload when the staged file cannot be read', async function() {
        const data = Buffer.from('put-body');
        const digest = sha512_b64(data);
        const original = fs.createReadStream;
        fs.createReadStream = function(...args) {
            const readable = original.apply(this, args);
            readable._read = function() {
                this.destroy(Object.assign(new Error('temp read failed'), { code: 'EIO' }));
            };
            return readable;
        };
        let reports = 0;
        const object_sdk = {
            rpc_client: { pool: { update_issues_report() { reports += 1; } } },
        };
        const tmp_before = new Set(await fs.promises.readdir(os.tmpdir()));
        try {
            for (const op of ['upload_object', 'upload_multipart']) {
                const ns = namespace_with({
                    async send(cmd) {
                        await read_until_upload_fails(cmd.input.Body);
                        return { ETag: '"etag"' };
                    },
                    async uploadPart(req) {
                        await read_until_upload_fails(req.Body);
                        return { ETag: '"etag"' };
                    },
                });
                const params = {
                    bucket: 'target',
                    key: 'obj',
                    size: data.length,
                    source_stream: buffer_utils.buffer_to_read_stream(data),
                    checksum_params: {
                        checksum_algorithm: 'SHA512',
                        checksum_value: digest,
                    },
                };
                if (op === 'upload_multipart') {
                    params.obj_id = 'upload-1';
                    params.num = 1;
                }
                await assert.rejects(
                    ns[op](params, object_sdk),
                    err => err.code === 'EIO',
                );
            }
            assert.strictEqual(reports, 2);
        } finally {
            fs.createReadStream = original;
        }
        const leftover = (await fs.promises.readdir(os.tmpdir())).filter(name =>
            name.startsWith('nb-sha512-') && !tmp_before.has(name));
        assert.deepStrictEqual(leftover, []);
    });

    mocha.it('removes the temp file when request setup fails after staging', async function() {
        const data = Buffer.from('put-body');
        const original = fs.createReadStream;
        fs.createReadStream = function(...args) {
            const readable = original.apply(this, args);
            readable.pipe = function() {
                const err = new Error('pipe failed');
                err.code = 'EPIPE';
                throw err;
            };
            return readable;
        };
        const tmp_before = new Set(await fs.promises.readdir(os.tmpdir()));
        try {
            for (const op of ['upload_object', 'upload_multipart']) {
                const ns = namespace_with({
                    async send() {
                        throw new Error('send should not run');
                    },
                    async uploadPart() {
                        throw new Error('uploadPart should not run');
                    },
                });
                const params = {
                    bucket: 'target',
                    key: 'obj',
                    size: data.length,
                    source_stream: buffer_utils.buffer_to_read_stream(data),
                    checksum_params: {
                        checksum_algorithm: 'SHA512',
                        checksum_value: sha512_b64(data),
                    },
                };
                if (op === 'upload_multipart') {
                    params.obj_id = 'upload-1';
                    params.num = 1;
                }
                await assert.rejects(ns[op](params, {}), err => err.code === 'EPIPE');
            }
        } finally {
            fs.createReadStream = original;
        }
        const leftover = (await fs.promises.readdir(os.tmpdir())).filter(name =>
            name.startsWith('nb-sha512-') && !tmp_before.has(name));
        assert.deepStrictEqual(leftover, []);
    });
});

// The S3 client pipes the upload body into the request. A temp-file error has to fail that request.
function read_until_upload_fails(body) {
    const dest = new stream.PassThrough();
    const done = new Promise((resolve, reject) => {
        dest.on('error', reject);
        dest.on('finish', resolve);
    });
    body.pipe(dest);
    return done;
}
