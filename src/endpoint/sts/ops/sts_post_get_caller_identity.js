/* Copyright (C) 2026 NooBaa */
'use strict';

const dbg = require('../../../util/debug_module')(__filename);
const { StsError } = require('../sts_errors');
const { CONTENT_TYPE_APP_FORM_URLENCODED } = require('../../../util/http_utils');

/**
 * https://docs.aws.amazon.com/STS/latest/APIReference/API_GetCallerIdentity.html
 */
async function get_caller_identity(req) {
    dbg.log1('get_caller_identity body: ', req.body);
    let caller_identity;
    try {
        caller_identity = await req.sts_sdk.get_caller_identity(req);
    } catch (err) {
        dbg.error('get_caller_identity failed', err);
        if (err.rpc_code === 'ACCESS_DENIED' || err.rpc_code === 'NO_SUCH_ROLE') {
            throw new StsError(StsError.AccessDeniedException);
        }
        if (err.rpc_code === 'INVALID_CLIENT_TOKEN_ID') {
            throw new StsError(StsError.InvalidClientTokenId);
        }
        throw new StsError(StsError.InternalFailure);
    }
    return {
        GetCallerIdentityResponse: {
            GetCallerIdentityResult: {
                Arn: caller_identity.arn,
                UserId: caller_identity.user_id,
                Account: caller_identity.account
            }
        }
    };
}

module.exports = {
    handler: get_caller_identity,
    body: {
        type: CONTENT_TYPE_APP_FORM_URLENCODED,
    },
    reply: {
        type: 'xml',
    },
};
