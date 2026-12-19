/* Copyright (C) 2016 NooBaa */
'use strict';

const url = require('url');

const server_rpc = require('./server_rpc');
const db_client = require('../util/db_client');

async function register_rpc() {
    db_client.instance().connect();

    server_rpc.register_object_services();
    server_rpc.register_common_services();

    const u = url.parse(server_rpc.rpc.router.md);
    // MD is published via the s3 Service (md-https :8444), so present the S3
    // serving cert whose SANs match s3.<ns>.svc — not the MGMT cert.
    await server_rpc.rpc.start_http_server({
        port: u.port,
        protocol: u.protocol,
        logging: true,
        cert_service: 'S3',
    });

    server_rpc.rpc.router.md = 'fcall://fcall';
    return server_rpc.rpc;
}

/**
 * Serve the object (md) API in-process for a host that already registered common services and owns the db
 * connection and system store (the bg executor's local S3 endpoint). Only the object service is added and md
 * is routed to fcall, so there is no md http server here (unlike register_rpc, which also serves md to the
 * cluster). The executor's md calls then run in this process instead of going to an endpoint pod.
 * @returns {void}
 */
function register_rpc_by_executor() {
    server_rpc.register_object_services();
    server_rpc.rpc.router.md = 'fcall://fcall';
}

exports.register_rpc = register_rpc;
exports.register_rpc_by_executor = register_rpc_by_executor;
