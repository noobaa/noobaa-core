/* Copyright (C) 2016 NooBaa */
'use strict';

/**
 *
 * AUTH API
 *
 * client (currently web client) talking to the web server to authenticate
 *
 */
module.exports = {

    $id: 'auth_api',

    methods: {

        create_k8s_auth: {
            doc: 'Authenticate a k8s account using an OAuth grant code and return an access token.',
            method: 'POST',
            params: {
                type: 'object',
                required: ['grant_code'],
                properties: {
                    grant_code: {
                        type: 'string'
                    }
                }
            },
            reply: {
                type: 'object',
                required: ['token', 'info'],
                properties: {
                    token: {
                        type: 'string',
                    },
                    info: {
                        $ref: '#/definitions/auth_info'
                    }
                }
            },
            auth: {
                account: false,
                system: false,
                anonymous: true,
            }
        },

        read_auth: {
            doc: 'Get info about the authenticated token.',
            method: 'GET',
            reply: {
                $ref: '#/definitions/auth_info'
            },
            auth: {
                account: false,
                system: false,
                anonymous: true,
            }
        }

    },

    definitions: {
        auth_info: {
            type: 'object',
            // required: [],
            properties: {
                account: {
                    type: 'object',
                    required: ['name', 'email'],
                    properties: {
                        name: { $ref: 'common_api#/definitions/account_name' },
                        email: { $ref: 'common_api#/definitions/email' },
                        is_support: {
                            type: 'boolean',
                        },
                        must_change_password: {
                            type: 'boolean'
                        },
                    },
                },
                system: {
                    type: 'object',
                    required: ['name'],
                    properties: {
                        name: {
                            type: 'string',
                        },
                    }
                },
                authorized_by: {
                    type: 'string',
                    enum: [
                        'noobaa',
                        'k8s'
                    ]
                },
                role: {
                    type: 'string',
                },
                extra: {
                    type: 'object',
                    additionalProperties: true,
                    properties: {}
                },
            }
        },
    },
};
