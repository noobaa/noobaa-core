/* Copyright (C) 2016 NooBaa */
'use strict';

const _ = require('lodash');
const fs = require('fs');
const os = require('os');
const path = require('path');
const stream = require('stream');
const { finished } = require('stream/promises');
const util = require('util');

const dbg = require('../util/debug_module')(__filename);
const config = require('../../config');
const s3_utils = require('../endpoint/s3/s3_utils');
const cloud_utils = require('../util/cloud_utils');
const stream_utils = require('../util/stream_utils');
const blob_translator = require('./blob_translator');
const noobaa_s3_client = require('../sdk/noobaa_s3_client/noobaa_s3_client');
const { S3ClientSDKV2 } = require('../sdk/noobaa_s3_client/noobaa_s3_client_sdkv2');
const checksum_utils = require('../util/checksum_utils');
const RpcError = require('../rpc/rpc_error');
const { PutObjectCommand } = require('@aws-sdk/client-s3');

/**
 * @implements {nb.Namespace}
 */
class NamespaceS3 {

    /**
     * @param {{
     *      namespace_resource_id: any,
     *      s3_params: import("@aws-sdk/client-s3").S3ClientConfig & {
     *          access_mode?: string,
     *          aws_sts_arn?: string,
     *      },
     *      bucket?: string,
     *      stats: import('./endpoint_stats_collector').EndpointStatsCollector,
     * }} args 
     */
    constructor({ namespace_resource_id, s3_params, bucket, stats }) {
        this.namespace_resource_id = namespace_resource_id;
        this.s3_params = s3_params;
        this.access_key = s3_params.credentials?.accessKeyId;
        this.endpoint = s3_params.endpoint;
        // The AWS SDK checks checksums on reads, but it cannot check SHA-512.
        // A metadata read is only the first few KB, so that check would fail.
        // Content-MD5 and the signature SHA-256 are not checked on the way back either.
        const use_sdk_v2 = !config.AWS_SDK_VERSION_3_ENABLED ||
            (s3_params.signatureVersion && s3_params.signatureVersion === 'v2');
        const client_params = use_sdk_v2 ? s3_params : {
            ...s3_params,
            responseChecksumValidation: 'WHEN_REQUIRED',
        };
        this.s3 = noobaa_s3_client.get_s3_client_v3_params(client_params);
        if (!bucket) {
            throw new Error('NamespaceS3: bucket is required');
        }
        this.bucket = String(bucket);
        this.access_mode = s3_params.access_mode;
        this.stats = stats;
    }

    get_write_resource() {
        return this;
    }

    // check if copy can be done server side on AWS.
    // for now we only send copy to AWS if both source and target are using the same access key
    // to aboid ACCESS_DENIED errors. a more complete solution is to always perform the server side copy
    // and fall back to read\write copy if access is denied
    is_server_side_copy(other, other_md, params) {
        return other instanceof NamespaceS3 &&
            this.endpoint === other.endpoint &&
            this.access_key === other.access_key;
    }

    get_bucket() {
        return this.bucket;
    }

    is_readonly_namespace() {
        return this.access_mode === 'READ_ONLY';
    }

    async _prepare_sts_client() {
        if (this.s3_params.aws_sts_arn) {
            const additionalParams = {
                RoleSessionName: 'block_store_operations',
            };
            this.s3 = await cloud_utils.createSTSS3SDKv3Client(this.s3_params, additionalParams);
        }
    }


    /////////////////
    // OBJECT LIST //
    /////////////////

    async list_objects(params, object_sdk) {
        dbg.log0('NamespaceS3.list_objects:', this.bucket, inspect(params));
        await this._prepare_sts_client();

        const res = await this.s3.listObjects({
            Bucket: this.bucket,
            Prefix: params.prefix,
            Delimiter: params.delimiter,
            Marker: params.key_marker,
            MaxKeys: params.limit,
        });

        dbg.log0('NamespaceS3.list_objects:', this.bucket, inspect(params),
            'list', inspect(res));

        return {
            objects: _.map(res.Contents, obj => this._get_s3_object_info(obj, params.bucket)),
            common_prefixes: _.map(res.CommonPrefixes, 'Prefix'),
            is_truncated: res.IsTruncated,
            next_marker: res.NextMarker
        };
    }

    /**
     * _get_object_owner in the future we will return object owner
     * currently not implemented because ACLs are not implemented as well
     */
    _get_object_owner() {
        return undefined;
    }

    async list_uploads(params, object_sdk) {
        dbg.log0('NamespaceS3.list_uploads:', this.bucket, inspect(params));
        await this._prepare_sts_client();

        const res = await this.s3.listMultipartUploads({
            Bucket: this.bucket,
            Prefix: params.prefix,
            Delimiter: params.delimiter,
            KeyMarker: params.key_marker,
            UploadIdMarker: params.upload_id_marker,
            MaxUploads: params.limit,
        });

        dbg.log0('NamespaceS3.list_uploads:', this.bucket, inspect(params),
            'list', inspect(res));

        return {
            objects: _.map(res.Uploads, obj => this._get_s3_object_info(obj, params.bucket)),
            common_prefixes: _.map(res.CommonPrefixes, 'Prefix'),
            is_truncated: res.IsTruncated,
            next_marker: res.NextKeyMarker,
            next_upload_id_marker: res.UploadIdMarker,
        };
    }

    async list_object_versions(params, object_sdk) {
        dbg.log0('NamespaceS3.list_object_versions:', this.bucket, inspect(params));
        await this._prepare_sts_client();

        const res = await this.s3.listObjectVersions({
            Bucket: this.bucket,
            Prefix: params.prefix,
            Delimiter: params.delimiter,
            KeyMarker: params.key_marker,
            VersionIdMarker: params.version_id_marker,
            MaxKeys: params.limit,
        });

        dbg.log0('NamespaceS3.list_object_versions:', this.bucket, inspect(params),
            'list', inspect(res));

        return {
            objects: _.concat(
                _.map(res.Versions, obj => this._get_s3_object_info(obj, params.bucket)),
                _.map(res.DeleteMarkers, obj => this._get_s3_object_info(
                    _.assign(obj, { DeleteMarker: true }), params.bucket))
            ),
            common_prefixes: _.map(res.CommonPrefixes, 'Prefix'),
            is_truncated: res.IsTruncated,
            next_marker: res.NextKeyMarker,
            next_version_id_marker: res.NextVersionIdMarker,
        };
    }


    /////////////////
    // OBJECT READ //
    /////////////////

    _set_md_conditions(params, request) {
        if (params.md_conditions) {
            request.IfMatch = params.md_conditions.if_match_etag;
            request.IfNoneMatch = params.md_conditions.if_none_match_etag;
            if (params.md_conditions.if_modified_since) {
                request.IfModifiedSince = new Date(params.md_conditions.if_modified_since);
            }
            if (params.md_conditions.if_unmodified_since) {
                request.IfUnmodifiedSince = new Date(params.md_conditions.if_unmodified_since);
            }
        }
    }

    async read_object_md(params, object_sdk) {
        try {
            dbg.log0('NamespaceS3.read_object_md:', this.bucket, inspect(params));
            await this._prepare_sts_client();

            /** @type {import("@aws-sdk/client-s3").HeadObjectRequest | import("@aws-sdk/client-s3").GetObjectRequest} */
            const request = {
                Bucket: this.bucket,
                Key: params.key,
                PartNumber: params.part_number,
                VersionId: params.version_id,
            };
            // If set, part_number is positive integer from 1 to 10000.
            // Usually part number is not provided and then we read a small "inline" range
            // to reduce the double latency for small objects.
            // can_use_get_inline - we shouldn't use inline get when part number exist or when heading a directory
            // or when the caller requested HeadObject only (e.g. archive restore status checks with use_head_object true).
            const can_use_get_inline = !params.use_head_object && !params.part_number && !request.Key.endsWith('/');
            if (can_use_get_inline) {
                request.Range = `bytes=0-${config.INLINE_MAX_SIZE - 1}`;
            }
            this._set_md_conditions(params, request);
            this._assign_encryption_to_request(params, request);
            let res;
            try {
                if (can_use_get_inline) {
                    res = await this.s3.getObject(request);
                    release_inline_body(res, config.INLINE_MAX_SIZE);
                } else {
                    res = await this.s3.headObject(request);
                }
            } catch (err) {
                noobaa_s3_client.fix_error_object(err); // only relevant when using AWS SDK v3
                // catch invalid range error for objects of size 0 and try head object instead
                // InvalidObjectState: unrestored glacier/archive — GetObject is blocked but HeadObject still returns metadata.
                const http_code = err.$metadata?.httpStatusCode;
                const err_code = err.name || err.code || err.Code;
                const should_fallback_to_head_object = can_use_get_inline && (
                    err_code === 'InvalidRange' || http_code === 416 ||
                    err_code === 'InvalidObjectState'
                );
                if (!should_fallback_to_head_object) {
                    throw err;
                }
                res = await this.s3.headObject({ ...request, Range: undefined });
            }
            dbg.log0('NamespaceS3.read_object_md:', this.bucket, inspect(params), 'metadata', inspect(res.$metadata));
            return this._get_s3_object_info(res, params.bucket, params.part_number);
        } catch (err) {
            noobaa_s3_client.fix_error_object(err); // only relevant when using AWS SDK v3
            this._translate_error_code(params, err);
            dbg.warn('NamespaceS3.read_object_md:', inspect(err));

            // It's totally expected to issue `HeadObject` against an object that doesn't exist
            // this shouldn't be counted as an issue for the namespace store
            const err_code = err.name || err.code || err.Code;
            if (object_sdk && err.rpc_code !== 'NO_SUCH_OBJECT' && err_code !== 'InvalidObjectState') {
                object_sdk.rpc_client.pool.update_issues_report({
                    namespace_resource_id: this.namespace_resource_id,
                    error_code: String(err.code),
                    time: Date.now(),
                });
            }

            throw err;
        }
    }

    async read_object_stream(params, object_sdk) {
        dbg.log0('NamespaceS3.read_object_stream:', this.bucket, inspect(_.omit(params, 'object_md.ns')));
        await this._prepare_sts_client();

        /** @type {import("@aws-sdk/client-s3").HeadObjectRequest & import("@aws-sdk/client-s3").GetObjectRequest | import("@aws-sdk/client-s3").CopyObjectRequest} */
        const request = {
            Bucket: this.bucket,
            Key: params.key,
            Range: params.end ? `bytes=${params.start}-${params.end - 1}` : undefined,
            PartNumber: params.part_number,
            VersionId: params.version_id,
        };
        this._set_md_conditions(params, request);
        this._assign_encryption_to_request(params, request);
        try {
            let obj_out;
            if (params.glacier_force_evict) {
                const extra_headers = {[config.NSFS_GLACIER_FORCE_EVICT_HTTP_HEADER]: 'true' };
                obj_out = await noobaa_s3_client.get_object_with_headers(this.s3, request, extra_headers);
            } else {
                obj_out = await this.s3.getObject(request);
            }
            dbg.log0('NamespaceS3.read_object_stream:',
                        this.bucket,
                        inspect(_.omit(params, 'object_md.ns')),
                    );
            // In v3, non-2xx typically throws; keep this guard harmless.
            if (obj_out.$metadata.httpStatusCode >= 300) throw new Error(`S3 getObject failed with status ${obj_out.$metadata.httpStatusCode}`);
            let count = 1;
            // S3 read_object_md might not return tag count, get TagCount from response
            params.tag_count = obj_out.TagCount;
            const count_stream = stream_utils.get_tap_stream(data => {
                this.stats?.update_namespace_read_stats({
                    namespace_resource_id: this.namespace_resource_id,
                    bucket_name: params.bucket,
                    size: data.length,
                    count
                });
                // clear count for next updates
                count = 0;
            });
            const read_stream = /** @type {import('stream').Readable} */ (obj_out.Body);
            // Bridge errors from source to the returned stream
            read_stream.on('error', err => count_stream.emit('error', err));
            // Return a live stream to be piped by the caller (endpoint)
            return read_stream.pipe(count_stream);
        } catch (err) {
            noobaa_s3_client.fix_error_object(err); // only relevant when using AWS SDK v3
            this._translate_error_code(params, err);
            dbg.warn('NamespaceS3.read_object_stream:', inspect(err));
            throw err;
        }
    }


    ///////////////////
    // OBJECT UPLOAD //
    ///////////////////

    async upload_object(params, object_sdk) {
        dbg.log0('NamespaceS3.upload_object:', this.bucket, inspect(params));
        await this._prepare_sts_client();

        let res;
        let date;
        let checksum_params;
        const Tagging = params.tagging && params.tagging.map(tag => tag.key + '=' + tag.value).join('&');
        if (params.copy_source) {
            const { copy_source, copy_source_range } = s3_utils.format_copy_source(params.copy_source);
            if (copy_source_range) {
                // note that CopySourceRange is only supported by s3.uploadPartCopy()
                throw new Error('NamespaceS3.upload_object: CopySourceRange not supported by s3.copyObject()');
            }

            /** @type {import("@aws-sdk/client-s3").CopyObjectRequest} */
            const request = {
                Bucket: this.bucket,
                Key: params.key,
                CopySource: copy_source,
                ContentType: params.content_type,
                StorageClass: params.storage_class,
                Metadata: params.xattr,
                MetadataDirective: params.xattr_copy ? 'COPY' : 'REPLACE',
                Tagging,
                TaggingDirective: params.tagging_copy ? 'COPY' : 'REPLACE',
            };

            this._assign_encryption_to_request(params, request);

            try {
                res = await this.s3.copyObject(request);
            } catch (err) {
                noobaa_s3_client.fix_error_object(err);
                this._translate_error_code(params, err);
                throw err;
            }
            // Do not send a checksum on copy. The file bytes never pass through the proxy.
            checksum_params = checksum_params_from_s3(res);
        } else {
            const prepared = await read_sha512_trailer_body(
                params.source_stream, params.checksum_params, params.size);
            try {
                let count = 1;
                const count_stream = stream_utils.get_tap_stream(data => {
                    this.stats?.update_namespace_write_stats({
                        namespace_resource_id: this.namespace_resource_id,
                        bucket_name: params.bucket,
                        size: data.length,
                        count
                    });
                    // clear count for next updates
                    count = 0;
                });

                /** @type {import("@aws-sdk/client-s3").PutObjectRequest} */
                const request = {
                    Bucket: this.bucket,
                    Key: params.key,
                    Body: pipe_staged_upload(prepared, count_stream),
                    ContentLength: params.size,
                    ContentType: params.content_type,
                    ContentMD5: params.md5_b64,
                    StorageClass: params.storage_class,
                    Metadata: params.xattr,
                    Tagging,
                    ...checksum_request_fields(prepared.checksum_params),
                };
                this._assign_encryption_to_request(params, request);
                try {
                    const cmd = new PutObjectCommand(request);
                    // Capture Date header on this command only
                    cmd.middlewareStack.add(
                        (next, context) => async args => {
                            const result = await next(args);
                            const hdrs = result?.response?.headers || {};
                            if (hdrs.date) date = new Date(hdrs.date);
                            return result;
                        }, {
                            step: "deserialize",
                            name: "saveDateMiddleware" }
                    );
                    res = await this.s3.send(cmd);
                } catch (err) {
                    noobaa_s3_client.fix_error_object(err); // only relevant when using AWS SDK v3
                    dbg.error(`upload_object: Object upload failed for bucket ${this.bucket} and 
                        key : ${params.key}, with erro : `, err);
                    object_sdk.rpc_client.pool.update_issues_report({
                        namespace_resource_id: this.namespace_resource_id,
                        error_code: String(err.code),
                        time: Date.now(),
                    });
                    this._translate_error_code(params, err);
                    throw err;
                }
            } finally {
                if (prepared.cleanup) await prepared.cleanup();
            }
            // The caller's checksum was checked before this write. Do not check it again.
            checksum_params = sha512_upload_result(prepared.checksum_params, res);
        }
        dbg.log0('NamespaceS3.upload_object:', this.bucket, inspect(params), 'res', inspect(res), 'Date', date);
        const etag = s3_utils.parse_etag(res.ETag || res.CopyObjectResult?.ETag);
        return {
            etag,
            version_id: res.VersionId || res.CopyObjectResult?.VersionId,
            last_modified_time: date,
            checksum_params,
        };
    }

    ////////////////////////
    // BLOCK BLOB UPLOADS //
    ////////////////////////

    upload_blob_block(params, object_sdk) {
        return blob_translator.upload_blob_block(params, object_sdk);
    }

    commit_blob_block_list(params, object_sdk) {
        return blob_translator.commit_blob_block_list(params, object_sdk);
    }

    get_blob_block_lists(params, object_sdk) {
        return blob_translator.get_blob_block_lists(params, object_sdk);
    }

    /////////////////////////////
    // OBJECT MULTIPART UPLOAD //
    /////////////////////////////

    async create_object_upload(params, object_sdk) {
        dbg.log0('NamespaceS3.create_object_upload:', this.bucket, inspect(params));
        await this._prepare_sts_client();

        const Tagging = params.tagging && params.tagging.map(tag => tag.key + '=' + tag.value).join('&');
        const checksum_fields = checksum_multipart_create_fields(params.checksum_params);
        // SDK v2 cannot send ChecksumType. A SHA-512 multipart upload needs that field.
        reject_sha512_on_sdk_v2(this.s3, checksum_fields);
        /** @type {import("@aws-sdk/client-s3").CreateMultipartUploadRequest} */
        const request = {
            Bucket: this.bucket,
            Key: params.key,
            ContentType: params.content_type,
            StorageClass: params.storage_class,
            Metadata: params.xattr,
            Tagging,
            ...checksum_fields,
        };
        this._assign_encryption_to_request(params, request);
        const res = await this.s3.createMultipartUpload(request);

        dbg.log0('NamespaceS3.create_object_upload:', this.bucket, inspect(params), 'res', inspect(res));
        return { obj_id: res.UploadId };
    }

    async upload_multipart(params, object_sdk) {
        dbg.log0('NamespaceS3.upload_multipart:', this.bucket, inspect(params));
        await this._prepare_sts_client();

        let res;
        let etag;
        let checksum_params;
        if (params.copy_source) {
            const { copy_source, copy_source_range } = s3_utils.format_copy_source(params.copy_source);

            /** @type {import("@aws-sdk/client-s3").UploadPartCopyRequest} */
            const request = {
                Bucket: this.bucket,
                Key: params.key,
                UploadId: params.obj_id,
                PartNumber: params.num,
                CopySource: copy_source,
                CopySourceRange: copy_source_range,
            };

            this._assign_encryption_to_request(params, request);

            try {
                res = await this.s3.uploadPartCopy(request);
            } catch (err) {
                noobaa_s3_client.fix_error_object(err);
                this._translate_error_code(params, err);
                throw err;
            }
            dbg.log0('NamespaceS3.upload_multipart uploadPartCopy:', this.bucket, inspect(params), 'res', inspect(res));
            etag = s3_utils.parse_etag(res.CopyPartResult.ETag);
            checksum_params = checksum_params_from_s3(res);
        } else {
            // SDK v2 cannot send ChecksumSHA512. Stop here, before the part is saved to temp disk.
            reject_sha512_on_sdk_v2(this.s3, checksum_request_fields(params.checksum_params));
            const prepared = await read_sha512_trailer_body(
                params.source_stream, params.checksum_params, params.size);
            try {
                let count = 1;
                const count_stream = stream_utils.get_tap_stream(data => {
                    this.stats?.update_namespace_write_stats({
                        namespace_resource_id: this.namespace_resource_id,
                        size: data.length,
                        count
                    });
                    // clear count for next updates
                    count = 0;
                });

                /** @type {import("@aws-sdk/client-s3").UploadPartRequest} */
                const request = {
                    Bucket: this.bucket,
                    Key: params.key,
                    UploadId: params.obj_id,
                    PartNumber: params.num,
                    Body: pipe_staged_upload(prepared, count_stream),
                    ContentMD5: params.md5_b64,
                    ContentLength: params.size,
                    ...checksum_request_fields(prepared.checksum_params),
                };

                this._assign_encryption_to_request(params, request);
                try {
                    res = await this.s3.uploadPart(request);
                } catch (err) {
                    noobaa_s3_client.fix_error_object(err); // only relevant when using AWS SDK v3
                    object_sdk.rpc_client.pool.update_issues_report({
                        namespace_resource_id: this.namespace_resource_id,
                        error_code: String(err.code),
                        time: Date.now(),
                    });
                    this._translate_error_code(params, err);
                    throw err;
                }
            } finally {
                if (prepared.cleanup) await prepared.cleanup();
            }
            dbg.log0('NamespaceS3.upload_multipart uploadPart:', this.bucket, inspect(params), 'res', inspect(res));
            etag = s3_utils.parse_etag(res.ETag);
            checksum_params = sha512_upload_result(prepared.checksum_params, res);
        }
        return {
            etag,
            checksum_params,
        };
    }

    async list_multiparts(params, object_sdk) {
        dbg.log0('NamespaceS3.list_multiparts:', this.bucket, inspect(params));
        await this._prepare_sts_client();
        /** @type {import("@aws-sdk/client-s3").ListPartsRequest} */
        const req = {
            Bucket: this.bucket,
            Key: params.key,
            UploadId: params.obj_id,
            MaxParts: params.max,
            PartNumberMarker: params.num_marker?.toString(),
        };
        const res = await this.s3.listParts(req);
        dbg.log0('NamespaceS3.list_multiparts:', this.bucket, inspect(params), 'res', inspect(res));
        return {
            is_truncated: res.IsTruncated,
            next_num_marker: res.NextPartNumberMarker,
            multiparts: _.map(res.Parts, p => ({
                num: p.PartNumber,
                size: p.Size,
                etag: s3_utils.parse_etag(p.ETag),
                last_modified: p.LastModified,
                ...(p.ChecksumSHA512 && { checksum_value: p.ChecksumSHA512 }),
            }))
        };
    }

    async complete_object_upload(params, object_sdk) {
        dbg.log0('NamespaceS3.complete_object_upload:', this.bucket, inspect(params));
        await this._prepare_sts_client();

        try {
            // Complete does not say whether this upload used SHA-512.
            // A part with no checksum may still have one stored on the target, so look it up.
            // ListParts can be denied. If no part sent a checksum, complete with ETags only.
            const any_checksum = params.multiparts.some(p => p.checksum_value);
            let part_checksums;
            if (params.multiparts.some(p => !p.checksum_value)) {
                try {
                    part_checksums = await this._sha512_checksums_for_complete(params);
                } catch (err) {
                    // Some parts have a checksum and some do not. Those gaps need ListParts.
                    // If no part has a checksum, complete anyway.
                    if (any_checksum) throw err;
                    dbg.warn('NamespaceS3.complete_object_upload checksum ListParts failed', err);
                }
            }
            const res = await this.s3.completeMultipartUpload({
                Bucket: this.bucket,
                Key: params.key,
                UploadId: params.obj_id,
                MultipartUpload: {
                    Parts: _.map(params.multiparts, p => {
                        const checksum_value = p.checksum_value || part_checksums?.get(p.num);
                        return {
                            PartNumber: p.num,
                            ETag: `"${p.etag}"`,
                            ...(checksum_value && { ChecksumSHA512: checksum_value }),
                        };
                    })
                }
            });

            dbg.log0('NamespaceS3.complete_object_upload:', this.bucket, inspect(params), 'res', inspect(res));
            const etag = s3_utils.parse_etag(res.ETag);
            return { etag, version_id: res.VersionId, checksum_params: checksum_params_from_s3(res) };
        } catch (err) {
            this._translate_error_code(params, err);
            dbg.warn('NamespaceS3.complete_object_upload:', inspect(err));
            throw err;
        }
    }

    async abort_object_upload(params, object_sdk) {
        dbg.log0('NamespaceS3.abort_object_upload:', this.bucket, inspect(params));
        await this._prepare_sts_client();

        try {
            const res = await this.s3.abortMultipartUpload({
                Bucket: this.bucket,
                Key: params.key,
                UploadId: params.obj_id,
            });
            dbg.log0('NamespaceS3.abort_object_upload:', this.bucket, inspect(params), 'res', inspect(res));
        } catch (err) {
            this._translate_error_code(params, err);
            dbg.warn('NamespaceS3.abort_object_upload:', inspect(err));
            throw err;
        }
    }

    ////////////////////
    // OBJECT TAGGING //
    ////////////////////

    async put_object_tagging(params, object_sdk) {
        dbg.log0('NamespaceS3.put_object_tagging:', this.bucket, inspect(params));
        await this._prepare_sts_client();

        const TagSet = params.tagging.map(tag => ({
            Key: tag.key,
            Value: tag.value
        }));

        const res = await this.s3.putObjectTagging({
            Bucket: this.bucket,
            Key: params.key,
            VersionId: params.version_id,
            Tagging: { TagSet }
        });

        dbg.log0('NamespaceS3.put_object_tagging:', this.bucket, inspect(params), 'res', inspect(res));

        return {
            version_id: res.VersionId
        };
    }

    async delete_object_tagging(params, object_sdk) {
        dbg.log0('NamespaceS3.delete_object_tagging:', this.bucket, inspect(params));
        await this._prepare_sts_client();

        const res = await this.s3.deleteObjectTagging({
            Bucket: this.bucket,
            Key: params.key,
            VersionId: params.version_id
        });

        dbg.log0('NamespaceS3.delete_object_tagging:', this.bucket, inspect(params), 'res', inspect(res));

        return {
            version_id: res.VersionId
        };
    }

    async get_object_tagging(params, object_sdk) {
        dbg.log0('NamespaceS3.get_object_tagging:', this.bucket, inspect(params));
        await this._prepare_sts_client();

        const res = await this.s3.getObjectTagging({
            Bucket: this.bucket,
            Key: params.key,
            VersionId: params.version_id
        });

        dbg.log0('NamespaceS3.get_object_tagging:', this.bucket, inspect(params), 'res', inspect(res));

        const TagSet = res.TagSet.map(tag => ({
            key: tag.Key,
            value: tag.Value
        }));

        return {
            version_id: res.VersionId,
            tagging: TagSet
        };
    }

    //////////
    // ACLs //
    //////////

    async get_object_acl(params, object_sdk) {
        dbg.log0('NamespaceS3.get_object_acl:', this.bucket, inspect(params));
        await this._prepare_sts_client();

        const res = await this.s3.getObjectAcl({
            Bucket: this.bucket,
            Key: params.key,
            VersionId: params.version_id
        });

        dbg.log0('NamespaceS3.get_object_acl:', this.bucket, inspect(params), 'res', inspect(res));

        return {
            owner: res.Owner,
            access_control_list: res.Grants
        };
    }

    async put_object_acl(params, object_sdk) {
        dbg.log0('NamespaceS3.put_object_acl:', this.bucket, inspect(params));
        await this._prepare_sts_client();

        const res = await this.s3.putObjectAcl({
            Bucket: this.bucket,
            Key: params.key,
            VersionId: params.version_id,
            ACL: params.acl
        });

        dbg.log0('NamespaceS3.put_object_acl:', this.bucket, inspect(params), 'res', inspect(res));
    }

    ///////////////////
    // OBJECT DELETE //
    ///////////////////

    async delete_object(params, object_sdk) {
        dbg.log0('NamespaceS3.delete_object:', this.bucket, inspect(params));
        await this._prepare_sts_client();

        const res = await this.s3.deleteObject({
            Bucket: this.bucket,
            Key: params.key,
            VersionId: params.version_id,
        });

        dbg.log0('NamespaceS3.delete_object:',
            this.bucket,
            inspect(params),
            'res', inspect(res)
        );

        if (params.version_id) {
            return {
                deleted_delete_marker: res.DeleteMarker
            };
        } else {
            return {
                created_version_id: res.VersionId,
                created_delete_marker: res.DeleteMarker
            };
        }
    }

    async delete_multiple_objects(params, object_sdk) {
        dbg.log0('NamespaceS3.delete_multiple_objects:', this.bucket, inspect(params));
        await this._prepare_sts_client();

        const res = await this.s3.deleteObjects({
            Bucket: this.bucket,
            Delete: {
                Objects: _.map(params.objects, obj => ({
                    Key: obj.key,
                    VersionId: obj.version_id,
                }))
            }
        });

        dbg.log0('NamespaceS3.delete_multiple_objects:',
            this.bucket,
            inspect(params),
            'res', inspect(res)
        );

        return _.map(params.objects, obj => {
            const deleted = _.find(res.Deleted, del_rec =>
                (del_rec.VersionId === obj.version_id && del_rec.Key === obj.key)
            );
            if (deleted) {
                if (deleted.VersionId) {
                    return {
                        deleted_version_id: deleted.DeleteMarkerVersionId,
                        deleted_delete_marker: deleted.DeleteMarker,
                    };
                } else {
                    return {
                        created_version_id: deleted.DeleteMarkerVersionId,
                        created_delete_marker: deleted.DeleteMarker,
                    };
                }
            } else {
                const error = _.find(res.Errors, err_rec =>
                    (err_rec.VersionId === obj.version_id && err_rec.Key === obj.key)
                );
                return {
                    err_code: error.Code,
                    err_message: error.Message,
                };
            }
        });
    }


    ///////////////////
    //  OBJECT LOCK  //
    ///////////////////

    async get_object_legal_hold() {
        throw new Error('TODO');
    }
    async put_object_legal_hold() {
        throw new Error('TODO');
    }
    async get_object_retention() {
        throw new Error('TODO');
    }
    async put_object_retention() {
        throw new Error('TODO');
    }

    ///////////////////
    //      ULS      //
    ///////////////////

    async create_uls() {
        throw new Error('TODO');
    }
    async delete_uls() {
        throw new Error('TODO');
    }

    ////////////////////
    // OBJECT RESTORE //
    ////////////////////

    async restore_object(params, object_sdk) {
        dbg.log0('NamespaceS3.restore_object:', this.bucket, inspect(params));
        await this._prepare_sts_client();
        try {
            await this.s3.restoreObject({
                Bucket: this.bucket,
                Key: params.key,
                VersionId: params.version_id,
                RestoreRequest: {
                    Days: params.days,
                },
            });
            return { accepted: true };
        } catch (err) {
            noobaa_s3_client.fix_error_object(err); // only relevant when using AWS SDK v3
            this._translate_error_code(params, err);
            dbg.warn('NamespaceS3.restore_object:', inspect(err));
            throw err;
        }
    }

    //////////////////////////
    //  OBJECT ATTRIBUTES   //
    //////////////////////////

    async get_object_attributes(params, object_sdk) {
        dbg.log0('NamespaceS3.get_object_attributes:', this.bucket, inspect(params));
        await this._prepare_sts_client();

        /** @type {import("@aws-sdk/client-s3").GetObjectAttributesRequest} */
        const request = {
            Bucket: this.bucket,
            Key: params.key,
            VersionId: params.version_id,
            ObjectAttributes: params.attributes,
        };
        this._set_md_conditions(params, request);
        this._assign_encryption_to_request(params, request);
        try {
            const res = await this.s3.getObjectAttributes(request);
            dbg.log0('NamespaceS3.get_object_attributes:', this.bucket, inspect(params), 'res', inspect(res));
            return this._get_s3_object_info(res, params.bucket);
        } catch (err) {
            noobaa_s3_client.fix_error_object(err); // only relevant when using AWS SDK v3
            this._translate_error_code(params, err);
            dbg.warn('NamespaceS3.get_object_attributes:', inspect(err));
            // It's totally expected to issue `HeadObject` against an object that doesn't exist
            // this shouldn't be counted as an issue for the namespace store
            if (err.rpc_code !== 'NO_SUCH_OBJECT') {
                object_sdk.rpc_client.pool.update_issues_report({
                    namespace_resource_id: this.namespace_resource_id,
                    error_code: String(err.code),
                    time: Date.now(),
                });
            }
            throw err;
        }
    }

    ///////////////
    // INTERNALS //
    ///////////////

    /**
     * 
     * @param {Omit<Partial<
     *   import("@aws-sdk/client-s3")._Object &
     *   import("@aws-sdk/client-s3").ObjectVersion &
     *   import("@aws-sdk/client-s3").DeleteMarkerEntry &
     *   import("@aws-sdk/client-s3").MultipartUpload &
     *   import("@aws-sdk/client-s3").GetObjectOutput &
     *   import("@aws-sdk/client-s3").GetObjectAttributesOutput
     * >, 'ChecksumAlgorithm'>} res 
     * @param {string} bucket 
     * @param {number} [part_number]
     * @returns {nb.ObjectInfo}
     */
    _get_s3_object_info(res, bucket, part_number) {
        const etag = s3_utils.parse_etag(res.ETag);
        const xattr = _.extend(res.Metadata, {
            'noobaa-namespace-s3-bucket': this.bucket,
        });
        const ranges = res.ContentRange ? Number(res.ContentRange.split('/')[1]) : 0;
        const size = ranges || res.ContentLength || res.Size || res.ObjectSize || 0;
        const last_modified_time = res.LastModified ? res.LastModified.getTime() : Date.now();
        return {
            obj_id: res.UploadId || etag,
            bucket: bucket,
            key: res.Key,
            size,
            etag,
            create_time: last_modified_time,
            last_modified_time,
            version_id: res.VersionId,
            is_latest: res.IsLatest,
            delete_marker: res.DeleteMarker,
            content_type: res.ContentType,
            storage_class: s3_utils.parse_storage_class(res.StorageClass),
            xattr,
            tag_count: res.TagCount,
            first_range_data: Buffer.isBuffer(res.Body) ? res.Body : undefined,
            num_multiparts: res.PartsCount,
            content_range: res.ContentRange,
            content_length: part_number ? res.ContentLength : size,
            encryption: undefined,
            lock_settings: undefined,
            md5_b64: undefined,
            num_parts: undefined,
            sha256_b64: undefined,
            stats: undefined,
            tagging: undefined,
            object_owner: this._get_object_owner(),
            // Do not fill in a SHA-512 from a proxy read. The metadata read is a short range,
            // and a multipart checksum is not the hash of the file.
            // Content-MD5 and the signature SHA-256 are left empty for the same reason.
            checksum: res.Checksum,
            // @ts-ignore // See note in GetObjectAttributesParts in file nb.d.ts
            object_parts: res.ObjectParts,
            restore_status: s3_utils.parse_s3_restore_field(res.Restore),
        };
    }

    _translate_error_code(params, err) {
        const err_code = err.name || err.code || err.Code;
        if (err_code === 'NoSuchKey') err.rpc_code = 'NO_SUCH_OBJECT';
        else if (err_code === 'NotFound') err.rpc_code = 'NO_SUCH_OBJECT';
        else if (err_code === 'InvalidRange') err.rpc_code = 'INVALID_RANGE';
        else if (err_code === 'RestoreAlreadyInProgress') err.rpc_code = 'RESTORE_ALREADY_IN_PROGRESS';
        else if (err_code === 'InvalidPart') err.rpc_code = 'INVALID_PART';
        else if (err_code === 'InvalidPartOrder') err.rpc_code = 'INVALID_PART_ORDER';
        else if (err_code === 'NoSuchUpload') err.rpc_code = 'NO_SUCH_UPLOAD';
        else if (err_code === 'BadDigest') err.rpc_code = 'BAD_DIGEST_CHECKSUM';
        else if (err_code === 'InvalidDigest' || err_code === 'InvalidChecksumDigest') err.rpc_code = 'INVALID_DIGEST';
        else if (params.md_conditions) {
            const md_conditions = params.md_conditions;
            if (err_code === 'PreconditionFailed') {
                if (md_conditions.if_match_etag) err.rpc_code = 'IF_MATCH_ETAG';
                else if (md_conditions.if_unmodified_since) err.rpc_code = 'IF_UNMODIFIED_SINCE';
            } else if (err_code === 'NotModified') {
                if (md_conditions.if_modified_since) err.rpc_code = 'IF_MODIFIED_SINCE';
                else if (md_conditions.if_none_match_etag) err.rpc_code = 'IF_NONE_MATCH_ETAG';
            }
        }
    }

    /** 
     * @param {Partial<{
     *   ServerSideEncryption: AWS.S3.ServerSideEncryption,
     *   SSEKMSKeyId: AWS.S3.SSEKMSKeyId,
     *   SSECustomerKey: AWS.S3.SSECustomerKey,
     *   SSECustomerAlgorithm: AWS.S3.SSECustomerAlgorithm,
     *   CopySourceSSECustomerKey: AWS.S3.CopySourceSSECustomerKey,
     *   CopySourceSSECustomerAlgorithm: AWS.S3.CopySourceSSECustomerAlgorithm,
     *  }>} request
     */
    _assign_encryption_to_request(params, request) {
        if (params.copy_source && params.copy_source.encryption) {
            const { algorithm, key_b64 } = params.copy_source.encryption;
            request.CopySourceSSECustomerAlgorithm = algorithm;
            // TODO: There is a bug in the AWS S3 JS SDK that he encodes to base64 once again
            // This will generate an error of non correct key, this is why we decode and send as ascii string
            // Also the key_md5_b64 will be populated by the SDK.
            request.CopySourceSSECustomerKey = Buffer.from(key_b64, 'base64').toString('ascii');
        }

        if (params.encryption) {
            // TODO: How should we pass the context ('x-amz-server-side-encryption-context' var context_b64) if at all?
            const { algorithm, key_b64, kms_key_id } = params.encryption;
            if (key_b64) {
                request.SSECustomerAlgorithm = algorithm;
                // TODO: There is a bug in the AWS S3 JS SDK that he encodes to base64 once again
                // This will generate an error of non correct key, this is why we decode and send as ascii string
                // Also the key_md5_b64 will be populated by the SDK.
                request.SSECustomerKey = Buffer.from(key_b64, 'base64').toString('ascii');
            } else {
                request.ServerSideEncryption = algorithm;
                request.SSEKMSKeyId = kms_key_id;
            }
        }
    }

    /** SHA-512 of each part already stored on the target. AWS wants those values again on complete. */
    async _sha512_checksums_for_complete(params) {
        const by_num = new Map();
        let part_number_marker;
        do {
            const res = await this.s3.listParts({
                Bucket: this.bucket,
                Key: params.key,
                UploadId: params.obj_id,
                PartNumberMarker: part_number_marker,
            });
            for (const part of res.Parts || []) {
                if (part.ChecksumSHA512) by_num.set(part.PartNumber, part.ChecksumSHA512);
            }
            part_number_marker = res.IsTruncated ? String(res.NextPartNumberMarker) : undefined;
        } while (part_number_marker);
        return by_num;
    }

}

// Temp space for one PutObject or UploadPart body, not the finished multipart object.
// S3 allows 5 GiB for that one body, and the temp disk must have room for it.
const SHA512_STAGE_MAX_BYTES = 5 * 1024 * 1024 * 1024;

/**
 * Check the caller's SHA-512 before writing to the target.
 * A header checksum is checked while the body is read. A trailer is checked after the body.
 * On a mismatch, nothing is written to the target.
 * The body is first written to a file under the temp directory, then read back for the upload.
 * That file is deleted when the target write finishes, or immediately if the check fails.
 * A composite checksum, or any algorithm other than SHA-512, is not copied to a temp file.
 * @param {import('stream').Readable} source_stream
 * @param {object} [checksum_params]
 * @param {number} [size] Body size. This is how much temp space the file needs.
 */
async function read_sha512_trailer_body(source_stream, checksum_params, size) {
    const pending = checksum_params?.checksum_algorithm === 'SHA512' &&
        checksum_params.checksum_type !== checksum_utils.CHECKSUM_TYPE.COMPOSITE;
    if (!pending) return { body: source_stream, checksum_params };
    await assert_sha512_stage_capacity(size);

    const hasher = checksum_utils.create_checksum_hasher('SHA512');
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'nb-sha512-'));
    const file = path.join(dir, 'body');
    let staged_body;
    const cleanup = async () => {
        await close_staged_body(staged_body);
        await fs.promises.rm(dir, { recursive: true, force: true });
    };
    try {
        await stream_utils.pipeline([
            source_stream,
            sha512_stage_counter(hasher, size),
            fs.createWriteStream(file),
        ]);
        const verified = checksum_utils.sha512_checksum_params(hasher.digest('base64'), checksum_params);
        staged_body = fs.createReadStream(file);
        return {
            body: staged_body,
            checksum_params: {
                ...checksum_params,
                checksum_value: verified.checksum_value,
                checksum_type: verified.checksum_type,
            },
            cleanup,
        };
    } catch (err) {
        await cleanup();
        throw err;
    }
}

// The caller can declare a size smaller than the bytes we receive. Stop at the smaller of the two.
function sha512_stage_counter(hasher, size) {
    const limit = Number.isInteger(size) && size >= 0 ?
        Math.min(size, SHA512_STAGE_MAX_BYTES) :
        SHA512_STAGE_MAX_BYTES;
    let received = 0;
    return new stream.Transform({
        transform(data, encoding, callback) {
            received += data.length;
            if (received > limit) {
                callback(new RpcError('ENTITY_TOO_LARGE',
                    'The SHA-512 body is larger than the declared size or the 5 GiB staging limit.'));
                return;
            }
            hasher.update(data);
            callback(null, data);
        },
    });
}

// pipe() does not fail the upload when the temp file cannot be read.
// The S3 client does not listen on this body. It listens on the request it pipes the body into.
// A reader that is already listening on this body still gets the error.
function pipe_staged_upload(prepared, count_stream) {
    if (!prepared.cleanup) return prepared.body.pipe(count_stream);
    const dests = [];
    let read_error;
    const fail = err => {
        read_error = err;
        if (dests.length) {
            for (const dest of dests) {
                if (!dest.destroyed) dest.destroy(err);
            }
            return;
        }
        if (count_stream.listenerCount('error') > 0) count_stream.emit('error', err);
    };
    prepared.body.on('error', fail);
    const pipe = count_stream.pipe.bind(count_stream);
    count_stream.pipe = (dest, opts) => {
        dests.push(dest);
        if (read_error && !dest.destroyed) dest.destroy(read_error);
        return pipe(dest, opts);
    };
    return prepared.body.pipe(count_stream);
}

// Deleting the temp directory does not free the file while this stream still has it open.
async function close_staged_body(body) {
    if (!body || body.closed) return;
    const done = finished(body);
    body.destroy();
    await done.catch(() => undefined);
}

async function assert_sha512_stage_capacity(size) {
    if (!Number.isInteger(size) || size < 0) return;
    if (size > SHA512_STAGE_MAX_BYTES) {
        throw new RpcError('ENTITY_TOO_LARGE',
            'A SHA-512 upload stages one body in the temp directory, and that body cannot exceed 5 GiB.');
    }
    const stat = await fs.promises.statfs(os.tmpdir());
    if ((stat.bsize * stat.bavail) < size) {
        throw new RpcError('INVALID_REQUEST',
            'The temp directory does not have enough free space to stage this SHA-512 upload.');
    }
}

function reject_sha512_on_sdk_v2(s3, fields) {
    if (s3 instanceof S3ClientSDKV2 && Object.keys(fields).length) {
        throw new RpcError('NOT_IMPLEMENTED',
            'SHA-512 is not supported by the S3 client selected for this namespace.');
    }
}

/** Fields for one SHA-512 body. A composite checksum is not the hash of this body, so it is not sent. */
function checksum_request_fields(checksum_params) {
    if (checksum_params?.checksum_algorithm !== 'SHA512') return {};
    if (checksum_params.checksum_type === checksum_utils.CHECKSUM_TYPE.COMPOSITE) return {};
    const fields = { ChecksumAlgorithm: 'SHA512' };
    if (checksum_params.checksum_value) fields.ChecksumSHA512 = checksum_params.checksum_value;
    return fields;
}

/** The checksum was checked before the write. A composite was not hashed here, so use the target's reply. */
function sha512_upload_result(checksum_params, res) {
    if (checksum_params?.checksum_algorithm === 'SHA512' &&
            checksum_params.checksum_value &&
            checksum_params.checksum_type !== checksum_utils.CHECKSUM_TYPE.COMPOSITE) {
        return {
            checksum_algorithm: 'SHA512',
            checksum_value: checksum_params.checksum_value,
            checksum_type: checksum_params.checksum_type,
        };
    }
    return checksum_params_from_s3(res);
}

/** Fields for CreateMultipartUpload. The part checksums are combined later, so the type is COMPOSITE. */
function checksum_multipart_create_fields(checksum_params) {
    if (checksum_params?.checksum_algorithm !== 'SHA512') return {};
    return { ChecksumAlgorithm: 'SHA512', ChecksumType: 'COMPOSITE' };
}

/** SHA-512 from a target reply. It may be on the object, inside Checksum, or on a copy result. */
function checksum_params_from_s3(res) {
    if (!res) return undefined;
    const nested = res.Checksum || {};
    const copy = res.CopyObjectResult || res.CopyPartResult || {};
    const checksum_value = res.ChecksumSHA512 || nested.ChecksumSHA512 || copy.ChecksumSHA512;
    if (!checksum_value) return undefined;
    return {
        checksum_algorithm: 'SHA512',
        checksum_value,
        checksum_type: res.ChecksumType || nested.ChecksumType || copy.ChecksumType,
    };
}

/**
 * @param {{ Body?: unknown, ContentLength?: number }} res
 * @param {number} max_size
 */
function release_inline_body(res, max_size) {
    const body = res.Body;
    if (!(body instanceof stream.Readable)) return;
    body.on('error', err => dbg.log1('NamespaceS3: inline body error', err.message));
    if (body.destroyed) return;
    if (res.ContentLength > max_size) {
        body.destroy();
        return;
    }

    const timer = setTimeout(() => body.destroy(), config.NAMESPACE_S3_INLINE_DRAIN_TIMEOUT_MS);
    body.once('close', () => clearTimeout(timer));
    let size = 0;
    body.on('data', chunk => {
        size += chunk.length;
        if (size > max_size) body.destroy();
    });
}

function inspect(x) {
    return util.inspect(_.omit(x, 'source_stream'), true, 5, true);
}

module.exports = NamespaceS3;
