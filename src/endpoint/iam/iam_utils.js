/* Copyright (C) 2024 NooBaa */
'use strict';

const _ = require('lodash');
const s3_utils = require('../s3/s3_utils');
const { IamError } = require('./iam_errors');
const { AWS_IAM_PATH_REGEXP, AWS_IAM_LIST_MARKER, AWS_IAM_ACCESS_KEY_INPUT_REGEXP, AWS_POLICY_NAME_REGEXP,
    AWS_POLICY_DOCUMENT_REGEXP, AWS_POLICY_SID_REGEXP, AWS_ROLE_NAME_REGEXP, AWS_ROLE_DESCRIPTION_REGEXP,
    AWS_OIDC_PROVIDER_ARN_REGEXP, AWS_LDAP_PROVIDER_ARN_REGEXP
} = require('../../util/string_utils');
const iam_constants = require('./iam_constants');
const { RpcError } = require('../../rpc');
const validation_utils = require('../../util/validation_utils');
const dbg = require('../../util/debug_module')(__filename);
const access_policy_utils = require('../../util/access_policy_utils');
const config = require('../../../config');
const SensitiveString = require('../../util/sensitive_string');

/**
 * format_iam_xml_date return the date without milliseconds
 * @param {any} input
 */
function format_iam_xml_date(input) {
    const date_iso = s3_utils.format_s3_xml_date(input);
    const date_iso_no_millis = date_iso.replace(/\.\d+/, ""); // remove the milliseconds part
    return date_iso_no_millis;
}

/**
 * create_arn_for_root creates the AWS ARN for root account user
 * see: https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_identifiers.html#identifiers-arns
 * @param {string} account_id (the root user account id)
 */
function create_arn_for_root(account_id) {
    return `arn:aws:iam::${account_id}:root`;

}

/**
 * _create_arn_for_iam_entity creates the AWS ARN for IAM user/role
 * @param {string} account_id
 * @param {'user'|'role'} entity_type
 * @param {string} entity_name
 * @param {string} iam_path
 */
function _create_arn_for_iam_entity(account_id, entity_type, entity_name, iam_path) {
    const basic_structure = `arn:aws:iam::${account_id}:${entity_type}`;
    if (entity_name === undefined) return `${basic_structure}/`;
    if (check_iam_path_was_set(iam_path)) {
        return `${basic_structure}${iam_path}${entity_name}`;
    }
    return `${basic_structure}/${entity_name}`;
}

/**
 * create_arn_for_user creates the AWS ARN for user
 * see: https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_identifiers.html#identifiers-arns
 * @param {string} account_id (the root user account id)
 * @param {string} username
 * @param {string} iam_path
 */
function create_arn_for_user(account_id, username, iam_path) {
    return _create_arn_for_iam_entity(account_id, 'user', username, iam_path);
}

/**
 * create_arn_for_role creates the AWS ARN for role
 * see: https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_identifiers.html#identifiers-arns
 * @param {string} account_id
 * @param {string} role_name
 * @param {string} iam_path
 */
function create_arn_for_role(account_id, role_name, iam_path) {
    return _create_arn_for_iam_entity(account_id, 'role', role_name, iam_path);
}

/**
 * parse_role_arn extracts account id and role name from a role ARN
 * @param {string} role_arn
 * @returns {{account_id?: string, role_name?: string, error?: string}}
 */
function parse_role_arn(role_arn) {
    if (!role_arn) return { error: 'MISSING_ROLE_ARN' };
    const account_id = role_arn.split(':')[4];
    const role_name = role_arn.slice(role_arn.lastIndexOf('/') + 1);
    if (!account_id || !role_name) return { error: 'INVALID_ROLE_ARN' };
    return { account_id, role_name };
}

/**
 * resolve_iam_role_by_arn resolves IAM role entity from a role ARN via iam_roles_cache
 * @param {string} role_arn
 * @param {nb.BucketSpace} bucketspace
 * @returns {Promise<{iam_role?: object, account_id?: string, role_name?: string, error?: string}>}
 */
async function resolve_iam_role_by_arn(role_arn, bucketspace) {
    const parsed = parse_role_arn(role_arn);
    if (parsed.error) return { error: parsed.error };

    const { account_id, role_name } = parsed;
    if (!bucketspace) {
        return { error: 'NO_SUCH_ENTITY', account_id, role_name };
    }
    try {
        // Lazy-load to avoid pulling object_sdk (and namespace_cache) into server paths
        // that only need ARN helpers from this module .
        const { iam_roles_cache } = require('../../sdk/object_sdk');
        const iam_role = await iam_roles_cache.get_with_cache({
            bucketspace,
            role_name,
            owner_account_id: String(account_id),
        });
        if (!iam_role) return { error: 'NO_SUCH_ROLE', account_id, role_name };
        return { iam_role, account_id, role_name };
    } catch (err) {
        if (err.rpc_code === 'NO_SUCH_ENTITY' || err.rpc_code === 'NO_SUCH_ROLE') {
            return { error: 'NO_SUCH_ROLE', account_id, role_name };
        }
        throw err;
    }
}

/**
 * get_action_message_title returns the full action name
 * @param {string} action (The action name as it is in AccountSpace)
 */
function get_action_message_title(action) {
    return `${iam_constants.IAM_SERVICE_SMALL_LETTERS}:${iam_constants.ACTION_MESSAGE_TITLE_MAP[action]}`;
}

/**
 * check_iam_path_was_set return true if the iam_path was set
 * @param {string} iam_path
 */
function check_iam_path_was_set(iam_path) {
    return iam_path && iam_path !== iam_constants.IAM_DEFAULT_PATH;
}

/**
 * create_detailed_message_for_iam_user_access returns a detailed message with details needed for user who
 * tried to perform S3 operation
 *  - resource_arn is only relevant for operations related to a bucket
 * @param {object} user_account
 * @param {string|string[]} method
 * @param {string} resource_arn
 * @param {string} [principal_arn]
 */
function create_detailed_message_for_iam_user_access(user_account, method, resource_arn, principal_arn) {
    const owner_account_id = get_owner_account_id(user_account);
    const arn_for_requesting_account = principal_arn || create_arn_for_user(owner_account_id,
        user_account.name.unwrap(), user_account.iam_path);
    const full_action_name = Array.isArray(method) && method.length > 1 ? method[1] : method; // special case for get_object_attributes

    const message_start = `User: ${arn_for_requesting_account} is not authorized to perform: ${full_action_name} `;
    const message_resource = `on resource: ${resource_arn} `;
    const message_end = `because no identity-based policy allows the ${full_action_name} action`;

    let message_with_details;
    if (full_action_name === 's3:ListAllMyBuckets' || full_action_name === 's3vectors:ListVectorBuckets') {
        message_with_details = message_start + message_end;
    } else {
        message_with_details = message_start + message_resource + message_end;
    }
    return message_with_details;
}

/**
 * parse_max_items converts the input to the needed type
 * assuming that we've got only sting type
 * @param {any} input_max_items
 */
function parse_max_items(input_max_items) {
    if (input_max_items === undefined) return;
    const input_type = 'number';
    const parameter_name = 'MaxItems';
    const value_as_number = Number(input_max_items);
    if (Number.isNaN(value_as_number)) {
        const message_with_details = `1 validation error detected: Value ${input_max_items} at ` +
            `'${parameter_name}' failed to satisfy constraint: Member must be ${input_type}`;
        const { code, http_code, type } = IamError.ValidationError;
        throw new IamError({ code, message: message_with_details, http_code, type });
    }
    return value_as_number;
}

/**
 * validate_params will call the equivalent function (for example: user, access key, tagging, etc.)
 * Note: The order of conditions matters - check 'tag' before 'user' to avoid misrouting
 * @param {string} action
 * @param {object} params
 */
function validate_params(action, params) {
    if (action.includes('tag')) {
        validate_tagging_params(action, params);
    } else if (action.includes('policy') || action.includes('policies')) {
        validate_policy_params(action, params);
    } else if (action.includes('user')) {
        validate_user_params(action, params);
    } else if (action.includes('access_key')) {
        validate_access_keys_params(action, params);
    } else if (action.includes('role')) {
        validate_role_params(action, params);
    } else {
        throw new RpcError('INTERNAL_ERROR', `${action} is not supported`);
    }
}

/**
 * validate_user_params will call the aquivalent function for each action in user API
 * @param {string} action
 * @param {object} params
 */
function validate_user_params(action, params) {
    switch (action) {
        case iam_constants.IAM_ACTIONS.CREATE_USER:
            validate_create_user(params);
            break;
        case iam_constants.IAM_ACTIONS.GET_USER:
            validate_get_user(params);
            break;
        case iam_constants.IAM_ACTIONS.UPDATE_USER:
            validate_update_user(params);
            break;
        case iam_constants.IAM_ACTIONS.DELETE_USER:
            validate_delete_user(params);
            break;
        case iam_constants.IAM_ACTIONS.LIST_USERS:
            validate_list_users(params);
            break;
        default:
            throw new RpcError('INTERNAL_ERROR', `${action} is not supported`);
    }
}

/**
 *  validate_access_keys_params will call the aquivalent function for each action in access key API
 * @param {string} action
 * @param {object} params
 */
function validate_access_keys_params(action, params) {
    switch (action) {
        case iam_constants.IAM_ACTIONS.CREATE_ACCESS_KEY:
            validate_create_access_key(params);
            break;
        case iam_constants.IAM_ACTIONS.GET_ACCESS_KEY_LAST_USED:
            validate_get_access_key_last_used(params);
            break;
        case iam_constants.IAM_ACTIONS.UPDATE_ACCESS_KEY:
            validate_update_access_key(params);
            break;
        case iam_constants.IAM_ACTIONS.DELETE_ACCESS_KEY:
            validate_delete_access_key(params);
            break;
        case iam_constants.IAM_ACTIONS.LIST_ACCESS_KEYS:
            validate_list_access_keys(params);
            break;
        default:
            throw new RpcError('INTERNAL_ERROR', `${action} is not supported`);
    }
}

/**
 * validate_tagging_params will call the equivalent function for each action in tagging API
 * @param {string} action
 * @param {object} params
 */
function validate_tagging_params(action, params) {
    switch (action) {
        case iam_constants.IAM_ACTIONS.TAG_USER:
            validate_tag_user_params(params);
            break;
        case iam_constants.IAM_ACTIONS.UNTAG_USER:
            validate_untag_user_params(params);
            break;
        case iam_constants.IAM_ACTIONS.LIST_USER_TAGS:
            validate_list_user_tags_params(params);
            break;
        default:
            throw new RpcError('INTERNAL_ERROR', `${action} is not supported`);
    }
}

/**
 * validate_policy_params will call the equivalent function for each action in user and role policy APIs
 * @param {string} action
 * @param {object} params
 */
function validate_policy_params(action, params) {
    switch (action) {
        case iam_constants.IAM_ACTIONS.PUT_USER_POLICY:
            validate_put_user_policy(params);
            break;
        case iam_constants.IAM_ACTIONS.GET_USER_POLICY:
            validate_get_user_policy(params);
            break;
        case iam_constants.IAM_ACTIONS.DELETE_USER_POLICY:
            validate_delete_user_policy(params);
            break;
        case iam_constants.IAM_ACTIONS.LIST_USER_POLICIES:
            validate_list_user_policies(params);
            break;
        case iam_constants.IAM_ACTIONS.PUT_ROLE_POLICY:
            validate_put_role_policy(params);
            break;
        case iam_constants.IAM_ACTIONS.GET_ROLE_POLICY:
            validate_get_role_policy(params);
            break;
        case iam_constants.IAM_ACTIONS.DELETE_ROLE_POLICY:
            validate_delete_role_policy(params);
            break;
        case iam_constants.IAM_ACTIONS.LIST_ROLE_POLICIES:
            validate_list_role_policies(params);
            break;
        case iam_constants.IAM_ACTIONS.UPDATE_ASSUME_ROLE_POLICY:
            validate_update_assume_role_policy(params);
            break;
        default:
            throw new RpcError('INTERNAL_ERROR', `${action} is not supported`);
    }
}

/**
 * validate_role_params will call the equivalent function for each action in role API
 * @param {string} action
 * @param {object} params
 */
function validate_role_params(action, params) {
    switch (action) {
        case iam_constants.IAM_ACTIONS.CREATE_ROLE:
            validate_create_role(params);
            break;
        case iam_constants.IAM_ACTIONS.GET_ROLE:
            validate_get_role(params);
            break;
        case iam_constants.IAM_ACTIONS.UPDATE_ROLE:
            validate_update_role(params);
            break;
        case iam_constants.IAM_ACTIONS.DELETE_ROLE:
            validate_delete_role(params);
            break;
        case iam_constants.IAM_ACTIONS.LIST_ROLES:
            validate_list_roles(params);
            break;
        default:
            throw new RpcError('INTERNAL_ERROR', `${action} is not supported`);
    }
}

/**
 * check_required_username checks if the username was set
 * @param {object} params
 */
function check_required_username(params) {
    check_required_key(params.username, 'user-name');
}

/**
 * check_required_access_key_id checks if the access key id was set
 * @param {object} params
 */
function check_required_access_key_id(params) {
    check_required_key(params.access_key, 'access-key-id');
}

/**
 * check_required_status checks if the status was set
 * @param {object} params
 */
function check_required_status(params) {
    check_required_key(params.status, 'status');
}

/**
 * check_required_policy_name checks if the policy name was set
 * @param {object} params
 */
function check_required_policy_name(params) {
    check_required_key(params.policy_name, 'policy-name');
}

/**
 * check_required_policy_document checks if the policy document was set
 * @param {object} params
 */
function check_required_policy_document(params) {
    check_required_key(params.policy_document, 'policy-document');
}

/**
 * check_required_role_name checks if the role name was set
 * @param {object} params
 */
function check_required_role_name(params) {
    check_required_key(params.role_name, iam_constants.IAM_ROLE_PARAMETER_NAME.ROLE_NAME);
}

/**
 * check_required_assume_role_policy_document checks if the assume role policy document was set
 * @param {object} params
 */
function check_required_assume_role_policy_document(params) {
    check_required_key(params.assume_role_policy_document,
        iam_constants.IAM_ROLE_PARAMETER_NAME.ASSUME_ROLE_POLICY_DOCUMENT);
}

/**
 * check_required_key checks if a required key was set
 * @param {any} value
 * @param {string} parameter_name
 */
function check_required_key(value, parameter_name) {
    if (value === undefined) {
        const message_with_details = `the following arguments are required: --${parameter_name}`; // copied from AWS CLI
        const { code, http_code, type } = IamError.ValidationError;
        throw new IamError({ code, message: message_with_details, http_code, type });
    }
}

/**
 * validate_create_user checks the params for create_user action
 * @param {object} params
 */
function validate_create_user(params) {
    try {
        check_required_username(params);
        validation_utils.validate_username(params.username, iam_constants.IAM_PARAMETER_NAME.USERNAME);
        validate_iam_path(params.iam_path, iam_constants.IAM_PARAMETER_NAME.IAM_PATH);
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_get_user checks the params for get_user action
 * @param {object} params
 */
function validate_get_user(params) {
    try {
        validation_utils.validate_username(params.username, iam_constants.IAM_PARAMETER_NAME.USERNAME);
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_update_user checks the params for update_user action
 * @param {object} params
 */
function validate_update_user(params) {
    try {
        check_required_username(params);
        validation_utils.validate_username(params.username, iam_constants.IAM_PARAMETER_NAME.USERNAME);
        validation_utils.validate_username(params.new_username, iam_constants.IAM_PARAMETER_NAME.NEW_USERNAME);
        validate_iam_path(params.new_iam_path, iam_constants.IAM_PARAMETER_NAME.NEW_IAM_PATH);
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_delete_user checks the params for delete_user action
 * @param {object} params
 */
function validate_delete_user(params) {
    try {
        check_required_username(params);
        validation_utils.validate_username(params.username, iam_constants.IAM_PARAMETER_NAME.USERNAME);
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_list_users checks the params for list_users action
 * @param {object} params
 */
function validate_list_users(params) {
    try {
        validate_marker(params.marker);
        validate_max_items(params.max_items);
        validate_iam_path(params.iam_path_prefix, iam_constants.IAM_PARAMETER_NAME.IAM_PATH_PREFIX);
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_create_access_key checks the params for create_access_key action
 * @param {object} params
 */
function validate_create_access_key(params) {
    try {
        validation_utils.validate_username(params.username, iam_constants.IAM_PARAMETER_NAME.USERNAME);
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_get_access_key_last_used checks the params for get_access_key_last_used action
 * @param {object} params
 */
function validate_get_access_key_last_used(params) {
    try {
        check_required_access_key_id(params);
        validate_access_key_id(params.access_key);
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_update_access_key checks the params for update_access_key action
 * @param {object} params
 */
function validate_update_access_key(params) {
    try {
        check_required_access_key_id(params);
        check_required_status(params);
        validate_access_key_id(params.access_key);
        validate_status(params.status);
        validation_utils.validate_username(params.username, iam_constants.IAM_PARAMETER_NAME.USERNAME);
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_delete_access_key checks the params for delete_access_key action
 * @param {object} params
 */
function validate_delete_access_key(params) {
    try {
        check_required_access_key_id(params);
        validate_access_key_id(params.access_key);
        validation_utils.validate_username(params.username, iam_constants.IAM_PARAMETER_NAME.USERNAME);
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_list_access_keys checks the params for list_access_keys action
 * @param {object} params
 */
function validate_list_access_keys(params) {
    try {
        validate_marker(params.marker);
        validate_max_items(params.max_items);
        validation_utils.validate_username(params.username, iam_constants.IAM_PARAMETER_NAME.USERNAME);
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_put_user_policy checks the params for put_user_policy action
 * @param {object} params
 */
function validate_put_user_policy(params) {
    try {
        check_required_username(params);
        validation_utils.validate_username(params.username, iam_constants.IAM_PARAMETER_NAME.USERNAME);
        check_required_policy_name(params);
        validate_policy_name(params.policy_name, iam_constants.IAM_PARAMETER_NAME.POLICY_NAME);
        check_required_policy_document(params);
        validate_policy_document(params.policy_document, iam_constants.IAM_PARAMETER_NAME.POLICY_DOCUMENT);
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_get_user_policy checks the params for get_user_policy action
 * @param {object} params
 */
function validate_get_user_policy(params) {
    try {
        check_required_username(params);
        validation_utils.validate_username(params.username, iam_constants.IAM_PARAMETER_NAME.USERNAME);
        check_required_policy_name(params);
        validate_policy_name(params.policy_name, iam_constants.IAM_PARAMETER_NAME.POLICY_NAME);
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_delete_user_policy checks the params for delete_user_policy action
 * @param {object} params
 */
function validate_delete_user_policy(params) {
    try {
        check_required_username(params);
        validation_utils.validate_username(params.username, iam_constants.IAM_PARAMETER_NAME.USERNAME);
        check_required_policy_name(params);
        validate_policy_name(params.policy_name, iam_constants.IAM_PARAMETER_NAME.POLICY_NAME);
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_list_user_policies checks the params for list_user_policies action
 * @param {object} params
 */
function validate_list_user_policies(params) {
    try {
        validate_marker(params.marker);
        validate_max_items(params.max_items);
        check_required_username(params);
        validation_utils.validate_username(params.username, iam_constants.IAM_PARAMETER_NAME.USERNAME);
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_create_role checks the params for create_role action
 * @param {object} params
 */
function validate_create_role(params) {
    try {
        check_required_role_name(params);
        check_required_assume_role_policy_document(params);
        validate_role_name(params.role_name, iam_constants.IAM_ROLE_PARAMETER_NAME.ROLE_NAME);
        validate_iam_path(params.iam_path, iam_constants.IAM_ROLE_PARAMETER_NAME.IAM_PATH);
        validate_role_description(params.description);
        validate_assume_role_policy_document(params.assume_role_policy_document,
            iam_constants.IAM_ROLE_PARAMETER_NAME.ASSUME_ROLE_POLICY_DOCUMENT);
        validate_max_session_duration(params.max_session_duration);
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_get_role checks the params for get_role action
 * @param {object} params
 */
function validate_get_role(params) {
    try {
        check_required_role_name(params);
        validate_role_name(params.role_name, iam_constants.IAM_ROLE_PARAMETER_NAME.ROLE_NAME);
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_update_role checks the params for update_role action
 * @param {object} params
 */
function validate_update_role(params) {
    try {
        check_required_role_name(params);
        validate_role_name(params.role_name, iam_constants.IAM_ROLE_PARAMETER_NAME.ROLE_NAME);
        validate_role_description(params.description);
        validate_max_session_duration(params.max_session_duration);
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_delete_role checks the params for delete_role action
 * @param {object} params
 */
function validate_delete_role(params) {
    try {
        check_required_role_name(params);
        validate_role_name(params.role_name, iam_constants.IAM_ROLE_PARAMETER_NAME.ROLE_NAME);
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_list_roles checks the params for list_roles action
 * @param {object} params
 */
function validate_list_roles(params) {
    try {
        validate_marker(params.marker);
        validate_max_items(params.max_items);
        validate_iam_path(params.iam_path_prefix, iam_constants.IAM_ROLE_PARAMETER_NAME.IAM_PATH_PREFIX);
    } catch (err) {
        translate_rpc_error(err);
    }
}

 /**
 * validate_put_role_policy checks the params for put_role_policy action
 * @param {object} params
 */
function validate_put_role_policy(params) {
    try {
        check_required_role_name(params);
        validate_role_name(params.role_name, iam_constants.IAM_ROLE_PARAMETER_NAME.ROLE_NAME);
        check_required_policy_name(params);
        validate_policy_name(params.policy_name, iam_constants.IAM_ROLE_PARAMETER_NAME.POLICY_NAME);
        check_required_policy_document(params);
        validate_policy_document(params.policy_document, iam_constants.IAM_ROLE_PARAMETER_NAME.POLICY_DOCUMENT);
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_delete_role_policy checks the params for delete_role_policy action
 * @param {object} params
 */
function validate_delete_role_policy(params) {
    try {
        check_required_role_name(params);
        validate_role_name(params.role_name, iam_constants.IAM_ROLE_PARAMETER_NAME.ROLE_NAME);
        check_required_policy_name(params);
        validate_policy_name(params.policy_name, iam_constants.IAM_ROLE_PARAMETER_NAME.POLICY_NAME);
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_get_role_policy checks the params for get_role_policy action
 * @param {object} params
 */
function validate_get_role_policy(params) {
    try {
        check_required_role_name(params);
        validate_role_name(params.role_name, iam_constants.IAM_ROLE_PARAMETER_NAME.ROLE_NAME);
        check_required_policy_name(params);
        validate_policy_name(params.policy_name, iam_constants.IAM_ROLE_PARAMETER_NAME.POLICY_NAME);
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_list_role_policies checks the params for list_role_policies action
 * @param {object} params
 */
function validate_list_role_policies(params) {
    try {
        validate_marker(params.marker);
        validate_max_items(params.max_items);
        check_required_role_name(params);
        validate_role_name(params.role_name, iam_constants.IAM_ROLE_PARAMETER_NAME.ROLE_NAME);
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_update_assume_role_policy checks the params for update_assume_role_policy action
 * @param {object} params
 */
function validate_update_assume_role_policy(params) {
    try {
        check_required_role_name(params);
        validate_role_name(params.role_name, iam_constants.IAM_ROLE_PARAMETER_NAME.ROLE_NAME);
        check_required_policy_document(params);
        validate_assume_role_policy_document(params.policy_document, iam_constants.IAM_ROLE_PARAMETER_NAME.POLICY_DOCUMENT);
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_iam_path will validate:
 * 1. type
 * 2. length
 * 3. regex (from AWS docs)
 * @param {string} input_path
 * @param {string} parameter_name
 */
function validate_iam_path(input_path, parameter_name = iam_constants.IAM_PARAMETER_NAME.IAM_PATH) {
    try {
        if (input_path === undefined) return;
        // type check
        validation_utils._type_check_input('string', input_path, parameter_name);
        // length check
        const min_length = 1;
        const max_length = 512;
        validation_utils._length_check_input(min_length, max_length, input_path, parameter_name);
        // regex check
        const valid_aws_path = input_path.startsWith('/') && input_path.endsWith('/') && AWS_IAM_PATH_REGEXP.test(input_path);
        if (!valid_aws_path) {
            const message_with_details = `The specified value for ${_.lowerFirst(parameter_name)} is invalid. ` +
                `It must begin and end with / and contain only alphanumeric characters and/or / characters.`;
            const { code, http_code, type } = IamError.ValidationError;
            throw new IamError({ code, message: message_with_details, http_code, type });
        }
        return true;
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_marker will validate:
 * 1. type
 * 2. length
 * 3. regex (from AWS docs)
 * @param {string} input_marker
 */
function validate_marker(input_marker) {
    try {
        const parameter_name = 'Marker';
        if (input_marker === undefined) return;
        // type check
        validation_utils._type_check_input('string', input_marker, parameter_name);
        // length check
        const min_length = 1;
        validation_utils._length_min_check_input(min_length, input_marker, parameter_name);
        // regex check
        const valid_marker = AWS_IAM_LIST_MARKER.test(input_marker);
        if (!valid_marker) {
            const message_with_details = `The specified value for ${_.lowerFirst(parameter_name)} is invalid. `;
            const { code, http_code, type } = IamError.ValidationError;
            throw new IamError({ code, message: message_with_details, http_code, type });
        }
        return true;
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_max_items will validate:
 * 1. type
 *    (note: in the flow the type is validated when parse the value)
 * 2. length
 * @param {number} input_max_items
 */
function validate_max_items(input_max_items) {
    const parameter_name = 'MaxItems';
    if (input_max_items === undefined) return;
    // type check
    validation_utils._type_check_input('number', input_max_items, parameter_name);
    // value check
    const min_value = 1;
    const max_value = 1000;
    if (input_max_items < min_value) {
        // using AWS CLI there is not actual validation for this (can even send zero and negative value)
        const message_with_details = `Invalid value for parameter ${_.lowerFirst(parameter_name)}, ` +
            `value: ${input_max_items}, valid min: ${min_value}`;
        const { code, http_code, type } = IamError.ValidationError;
        throw new IamError({ code, message: message_with_details, http_code, type });
    }
    if (input_max_items > max_value) {
        // using AWS CLI there is not actual validation for this (can send 2000 value)
        const message_with_details = `Invalid value for parameter ${parameter_name}, ` +
            `value: ${input_max_items}, valid max: ${min_value}`;
        const { code, http_code, type } = IamError.ValidationError;
        throw new IamError({ code, message: message_with_details, http_code, type });
    }
    return true;
}

/**
 * validate_access_key_id will validate:
 * 1. type
 * 2. length
 * 3. regex (from AWS docs)
 * @param {string} input_access_key_id
 */
function validate_access_key_id(input_access_key_id) {
    try {
        const parameter_name = 'AccessKeyId';
        if (input_access_key_id === undefined) return;
        // type check
        validation_utils._type_check_input('string', input_access_key_id, parameter_name);
        // length check
        const min_length = 16;
        const max_length = 128;
        validation_utils._length_check_input(min_length, max_length, input_access_key_id, parameter_name);
        // regex check
        const valid_access_key_id = AWS_IAM_ACCESS_KEY_INPUT_REGEXP.test(input_access_key_id);
        if (!valid_access_key_id) {
            const message_with_details = `The specified value for ${_.lowerFirst(parameter_name)} is invalid. ` +
                `It must contain only alphanumeric characters`;
            const { code, http_code, type } = IamError.ValidationError;
            throw new IamError({ code, message: message_with_details, http_code, type });
        }
        return true;
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_status will validate:
 * the the input is only from the defined enum
 * @param {string} input_status
 */
function validate_status(input_status) {
    const parameter_name = 'Status';
    if (input_status === undefined) return;
    if (input_status !== iam_constants.ACCESS_KEY_STATUS_ENUM.ACTIVE &&
        input_status !== iam_constants.ACCESS_KEY_STATUS_ENUM.INACTIVE) {
        const message_with_details = `Value ${input_status} at '${parameter_name}' ` +
            `failed to satisfy constraint: Member must satisfy enum value set: ` +
            `[${iam_constants.ACCESS_KEY_STATUS_ENUM.ACTIVE}, ${iam_constants.ACCESS_KEY_STATUS_ENUM.INACTIVE}]`;
        const { code, http_code, type } = IamError.ValidationError;
        throw new IamError({ code, message: message_with_details, http_code, type });
    }
    return true;
}

/**
 * validate_policy_document will validate:
 * 1. type
 * 2. length
 * 3. regex (from AWS docs)
 * 4. valid JSON (like we do in bucket policy)
 * 5. structure - basic (currently - only that we don't have Principal NotPrincipal)
 * @param {string} input_policy_document
 * @param {string} parameter_name
 */
function validate_policy_document(input_policy_document, parameter_name = iam_constants.IAM_PARAMETER_NAME.POLICY_DOCUMENT) {
    try {
        if (input_policy_document === undefined) return;
        // syntax + JSON validation
        const policy_document = _validate_policy_document_syntax(input_policy_document, parameter_name);
        _validate_policy_document_iam_structure(policy_document);
        return true;
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_assume_role_policy_document validates policy document syntax for role trust policy input
 * @param {string} input_policy_document
 * @param {string} parameter_name
 */
function validate_assume_role_policy_document(
    input_policy_document,
    parameter_name = iam_constants.IAM_ROLE_PARAMETER_NAME.ASSUME_ROLE_POLICY_DOCUMENT
) {
    try {
        if (input_policy_document === undefined) return;
        const policy_document = _validate_policy_document_syntax(input_policy_document, parameter_name);
        _validate_assume_role_policy_document_iam_structure(policy_document);
        return true;
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_max_session_duration validates max session duration for role
 * @param {number} max_session_duration
 */
function validate_max_session_duration(max_session_duration) {
    if (max_session_duration === undefined) return;
    const parameter_name = iam_constants.IAM_ROLE_PARAMETER_NAME.MAX_SESSION_DURATION;
    validation_utils._type_check_input('number', max_session_duration, parameter_name);
    const message_with_details = `1 validation error detected: Value ${max_session_duration} at ` +
        `'${parameter_name}' failed to satisfy constraint: ` +
        'Member must have value between 3600 and 43200';
    if (!Number.isInteger(max_session_duration)) {
        const { code, http_code, type } = IamError.ValidationError;
        throw new IamError({ code, message: message_with_details, http_code, type });
    }
    try {
        validation_utils._length_check_input(3600, 43200, max_session_duration, parameter_name);
    } catch (err) {
        const { code, http_code, type } = IamError.ValidationError;
        throw new IamError({ code, message: message_with_details, http_code, type });
    }
}

/**
 * validate_role_description validates role description according to AWS rules
 * @param {string} description
 * @param {string} parameter_name
 */
function validate_role_description(description, parameter_name = iam_constants.IAM_ROLE_PARAMETER_NAME.DESCRIPTION) {
    try {
        if (description === undefined) return;
        validation_utils._type_check_input('string', description, parameter_name);
        validation_utils._length_max_check_input(1000, description, parameter_name);
        if (!AWS_ROLE_DESCRIPTION_REGEXP.test(description)) {
            const message_with_details = `The specified value for ${_.lowerFirst(parameter_name)} is invalid.`;
            const { code, http_code, type } = IamError.ValidationError;
            throw new IamError({ code, message: message_with_details, http_code, type });
        }
        return true;
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_role_name validates role name according to AWS naming rules
 * @param {string} input_role_name
 * @param {string} parameter_name
 */
function validate_role_name(input_role_name, parameter_name = iam_constants.IAM_ROLE_PARAMETER_NAME.ROLE_NAME) {
    try {
        if (input_role_name === undefined) return;
        // type check
        validation_utils._type_check_input('string', input_role_name, parameter_name);
        // length check
        const min_length = 1;
        const max_length = 64;
        validation_utils._length_check_input(min_length, max_length, input_role_name, parameter_name);
        // regex check
        const is_valid_role_name = AWS_ROLE_NAME_REGEXP.test(input_role_name);
        if (!is_valid_role_name) {
            const message_with_details = `The specified value for ${_.lowerFirst(parameter_name)} is invalid. ` +
                `It must contain only alphanumeric characters and/or the following: +=,.@_-`;
            const { code, http_code, type } = IamError.ValidationError;
            throw new IamError({ code, message: message_with_details, http_code, type });
        }
        return true;
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_policy_name will validate:
 * 1. type
 * 2. length
 * 3. regex (from AWS docs)
 * @param {string} input_policy_name
 * @param {string} parameter_name
 */
function validate_policy_name(input_policy_name, parameter_name = iam_constants.IAM_PARAMETER_NAME.POLICY_NAME) {
    try {
        if (input_policy_name === undefined) return;
        // type check
        validation_utils._type_check_input('string', input_policy_name, parameter_name);
        // length check
        const min_length = 1;
        const max_length = 128;
        validation_utils._length_check_input(min_length, max_length, input_policy_name, parameter_name);
        // regex check
        const is_valid_policy_name = AWS_POLICY_NAME_REGEXP.test(input_policy_name);
        if (!is_valid_policy_name) {
            const message_with_details = `The specified value for ${_.lowerFirst(parameter_name)} is invalid. ` +
                `It must contain only alphanumeric characters and/or the following: +=,.@_-`;
            const { code, http_code, type } = IamError.ValidationError;
            throw new IamError({ code, message: message_with_details, http_code, type });
        }
        return true;
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * _validate_policy_document_syntax validates type/length/regex and JSON syntax for policy documents
 * @param {string} input_policy_document
 * @param {string} parameter_name
 * @returns {object}
 */
function _validate_policy_document_syntax(input_policy_document, parameter_name) {
    validation_utils._type_check_input('string', input_policy_document, parameter_name);
    const min_length = 1;
    const max_length = iam_constants.AWS_LIMIT_CHARS_POLICY_DOCUMENT;
    try {
        validation_utils._length_check_input(min_length, max_length, input_policy_document, parameter_name);
    } catch (err) {
        throw_malformed_policy_document_error('Syntax errors in policy.');
    }
    const is_valid_policy_document = AWS_POLICY_DOCUMENT_REGEXP.test(input_policy_document);
    if (!is_valid_policy_document) {
        throw_malformed_policy_document_error('Syntax errors in policy.');
    }
    return _validate_json_policy_document(input_policy_document);
}

/**
 * _validate_json_policy_document will validate that the policy document is valid JSON
 * @param {string} input_policy_document
 */
function _validate_json_policy_document(input_policy_document) {
    try {
        return JSON.parse(input_policy_document);
    } catch (error) {
        throw_malformed_policy_document_error('Syntax errors in policy.');
    }
}

/**
 * The function will validate the policy document basic structure
 * 1. validate version
 * 2. validate Statement is array and iterable
 * 3. validate Statement IDs (SID) are unique
 * 4. validate Principal NotPrincipal is not present in every Statement
 * @param {object} policy_document
 */

function _validate_policy_document_iam_structure(policy_document) {
    // validate version
    if (policy_document.Version !== '2012-10-17' && policy_document.Version !== '2008-10-17') {
        throw_malformed_policy_document_error('Syntax errors in policy.');
    }
    // as we check this before the schema check - here we ensure that we have the Statement as array and it is iterable
    if (!policy_document.Statement || !Array.isArray(policy_document.Statement)) {
        throw_malformed_policy_document_error('Syntax errors in policy.');
    }
    // validation inside the Statement array
    const statement_ids = new Set();
    for (const statement of policy_document.Statement) {
        if (statement.Sid) {
            _statement_id_is_valid(statement.Sid, statement_ids);
        }
        const statement_principal = statement.Principal || statement.NotPrincipal;
        if (statement_principal) {
            throw_malformed_policy_document_error('Policy document should not specify a principal.');
        }
    }
}

/**
 * _validate_assume_role_policy_document_iam_structure validates the structural correctness of an
 * assume-role trust policy document (which is allowed to have Principal / NotPrincipal).
 *
 * Specifically:
 *  - Version must be '2012-10-17' or '2008-10-17'.
 *  - Statement must be a non-empty array.
 *  - Principal.Federated entries, when present, must conform to the OIDC-provider or LDAP-provider ARN format:
 *      - OIDC ARN: arn:aws:iam::<12-digit-account-id>:oidc-provider/<provider-url> or arn:aws:iam:::oidc-provider/<provider-url>
 *      - LDAP ARN: arn:aws:iam::<account-id?>:ldap-provider/<host>[:port]
 *
 * @param {object} policy_document - parsed trust policy JSON
 */
function _validate_assume_role_policy_document_iam_structure(policy_document) {
    // validate version
    if (policy_document.Version !== '2012-10-17' && policy_document.Version !== '2008-10-17') {
        throw_malformed_policy_document_error('Syntax errors in policy.');
    }
    // ensure Statement is a non-empty array
    if (!policy_document.Statement || !Array.isArray(policy_document.Statement) || policy_document.Statement.length === 0) {
        throw_malformed_policy_document_error('Syntax errors in policy.');
    }
    // validate inside the Statement array
    const statement_ids = new Set();
    for (const statement of policy_document.Statement) {
        if (statement.Sid) {
            _statement_id_is_valid(statement.Sid, statement_ids);
        }
        const statement_principal = statement.Principal || statement.NotPrincipal;
        if (!statement_principal) continue;

        // Validate Principal.Federated ARN format when present
        const federated = statement_principal.Federated;
        if (federated !== undefined) {
            const entries = Array.isArray(federated) ? federated : [federated];
            for (const entry of entries) {
                const is_oidc = typeof entry === 'string' && AWS_OIDC_PROVIDER_ARN_REGEXP.test(entry);
                const is_ldap = typeof entry === 'string' && AWS_LDAP_PROVIDER_ARN_REGEXP.test(entry);
                if (!is_oidc && !is_ldap) {
                    throw_malformed_policy_document_error(
                        'Invalid Federated principal. ' +
                        'Expected format: arn:aws:iam::<12-digit-account-id>:oidc-provider/<provider-url> ' +
                        'or arn:aws:iam::<account-id>:ldap-provider/<host>[:port] '
                    );
                }
            }
        }
    }
}

/**
 * The function will validate the statement ID
 * 1. regex check
 * 2. check unique in the JSON policy document
 * @param {string} statement_id
 * @param {Set<string>} statement_ids
 */
function _statement_id_is_valid(statement_id, statement_ids) {
    // regex check
    const valid_sid = AWS_POLICY_SID_REGEXP.test(statement_id);
    if (!valid_sid) {
        throw_malformed_policy_document_error('Statement IDs (SID) must be alpha-numeric. ' +
            'Check that your input satisfies the regular expression [0-9A-Za-z]*');
    }
    // check unique in the JSON policy document
    if (statement_ids.has(statement_id)) {
        throw_malformed_policy_document_error('Statement IDs (SID) in a single policy must be unique.');
    }
    statement_ids.add(statement_id);
}
/**
 * translate_rpc_error is used to translate the RPC error in-place
 * @param {{ rpc_code: string; message: string; }} err
 */
function translate_rpc_error(err) {
    if (err.rpc_code === 'VALIDATION_ERROR') {
        const { code, http_code, type } = IamError.ValidationError;
        throw new IamError({ code, message: err.message, http_code, type });
    }
    if (err.rpc_code === 'INVALID_INPUT') {
        const { code, http_code, type } = IamError.InvalidInput;
        throw new IamError({ code, message: err.message, http_code, type });
    }
    throw err;
}

/**
 * throw_malformed_policy_document_error throws MalformedPolicyDocument IAM error
 * @param {string} [message_with_details]
 */
function throw_malformed_policy_document_error(message_with_details = 'Syntax errors in policy') {
    const { code, http_code, type } = IamError.MalformedPolicyDocument;
    throw new IamError({ code, message: message_with_details, http_code, type });
}

/**
 * parse_indexed_members parses indexed array members
 * generic parser for AWS-style indexed request parameters
 * @param {object} body - request body
 * @param {string} base_key - the base key pattern (e.g., 'tags_member_{index}_key)
 * @param {Function} [mapper] - optional function to convert each item
 */
function parse_indexed_members(body, base_key, mapper) {
    try {
        const result = [];
        let index = 1;
        let check_key = base_key.replace('{index}', String(index));

        while (body[check_key] !== undefined) {
            result.push(mapper ? mapper(body, index) : body[check_key]);
            index += 1;
            check_key = base_key.replace('{index}', String(index));
        }
        return result;
    } catch (err) {
        throw new RpcError('INVALID_INPUT', `Error parsing request parameters: ${err.message}`);
    }
}

/**
 * parse_tags_from_request_body parses tags from request body
 * converts AWS encoded indexed members to array of tag objects
 * example input: { tags_member_1_key: 'env', tags_member_1_value: 'prod', tags_member_2_key: 'team', tags_member_2_value: 'backend' }
 * example output: [{ key: 'env', value: 'prod' }, { key: 'team', value: 'backend' }]
 * @param {object} body - request body
 * @returns {Array<{key: string, value: string}>} array of tag objects
 */
function parse_tags_from_request_body(body) {
    return parse_indexed_members(
        body,
        'tags_member_{index}_key',
        (req_body, index) => ({
            key: req_body[`tags_member_${index}_key`],
            value: req_body[`tags_member_${index}_value`] || ''
        })
    );
}

/**
 * parse_tag_keys_from_request_body parses tag keys from request body
 * converts AWS encoded indexed members to array
 * example input: { tag_keys_member_1: 'env', tag_keys_member_2: 'team' }
 * example output: ['env', 'team']
 * @param {object} body - request body
 * @returns {Array<string>} array of tag keys
 */
function parse_tag_keys_from_request_body(body) {
    return parse_indexed_members(body, 'tag_keys_member_{index}');
}

/**
 * validate_tag_user_params checks the params for tag_user action
 * @param {object} params
 */
function validate_tag_user_params(params) {
    try {
        check_required_username(params);
        validation_utils.validate_username(params.username, iam_constants.IAM_PARAMETER_NAME.USERNAME);
        validation_utils.validate_iam_tags(params.tags);
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_untag_user_params checks the params for untag_user action
 * @param {object} params
 */
function validate_untag_user_params(params) {
    try {
        check_required_username(params);
        validation_utils.validate_username(params.username, iam_constants.IAM_PARAMETER_NAME.USERNAME);
        validation_utils.validate_iam_tag_keys(params.tag_keys);
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * validate_list_user_tags_params checks the params for list_user_tags action
 * @param {object} params
 */
function validate_list_user_tags_params(params) {
    try {
        check_required_username(params);
        validation_utils.validate_username(params.username, iam_constants.IAM_PARAMETER_NAME.USERNAME);
        validate_marker(params.marker);
        validate_max_items(params.max_items);
    } catch (err) {
        translate_rpc_error(err);
    }
}

/**
 * get_owner_account_id return owner account id
 * @param {object} user_account
 */
function get_owner_account_id(user_account) {
    let owner_account_id;
    if (typeof user_account.owner === 'object') {
        owner_account_id = String(user_account.owner._id);
    } else {
        owner_account_id = user_account.owner;
    }
    return owner_account_id;
}

/**
 * @param {object} req - http request
 * @param {String} bucket_name
 * @param {String} service - Either s3 or vectors
 * @returns resource arn for requested resource - either * if no bucket, with bucket, or with bucket and key
 */
function _get_resource_arn_from_req(req, bucket_name, service) {
    if (!bucket_name) return "*"; // special case for list all buckets in an account
    const key = req.params?.key;
    let resource_arn = `arn:aws:${service}:::${bucket_name}`;
    if (key) {
        resource_arn += `/${key}`;
    }
    return resource_arn;
}

/**
 * _get_assumed_role_session_info detects assumed-role session from the session token without resolving the role
 * @param {object} req
 * @returns {{is_assumed_role_session: boolean, assumed_role_arn?: string}}
 */
function _get_assumed_role_session_info(req) {
    const session_token = req.session_token;
    const is_assumed_role_session = Boolean(
        session_token?.assumed_role_access_key && session_token?.assumed_role_arn
    );
    return {
        is_assumed_role_session,
        assumed_role_arn: is_assumed_role_session ? session_token.assumed_role_arn : undefined,
    };
}

/**
 * _get_identity_policies collects identity-based policies for an IAM user or assumed-role session
 * resolves the IAM role only when authorizing an assumed-role session
 * @param {object} account
 * @param {boolean} is_iam_user
 * @param {string} [assumed_role_arn]
 * @param {nb.BucketSpace} [bucketspace]
 * @returns {Promise<object[]|null>} policies, or null if assumed role could not be resolved
 */
async function _get_identity_policies(account, is_iam_user, assumed_role_arn, bucketspace) {
    if (is_iam_user) {
        return account.iam_inline_policies || [];
    }
    const resolved_role = await resolve_iam_role_by_arn(assumed_role_arn, bucketspace);
    if (!resolved_role?.iam_role) return null;
    return resolved_role.iam_role.iam_role_policies || [];
}

/**
 * authorize_request_iam_policy_impl evaluates IAM inline policies for IAM users and assumed-role sessions on the requested action/resource
 * @param {object} req - http request
 * @param {Function} method - s3 method to authorize policy for
 * @param {String} bucket_name
 * @param {String} service - Either s3 or s3vectors, default is s3.
 * @param {string[]} [extra_methods] extra S3 actions from headers (Bypass / lock-on-upload)
 * @returns {Promise<undefined|{permission: 'ALLOW'|'DENY'|'IMPLICIT_DENY', account: object, resource_arn: string, principal_arn?: string, invalid_assumed_role_session?: boolean}>}
 */
async function authorize_request_iam_policy_impl(req, method, bucket_name, service = 's3', extra_methods = []) {
    const auth_token = req.object_sdk.get_auth_token();
    const is_anonymous = !(auth_token && auth_token.access_key);
    if (is_anonymous) return;

    const account = req.object_sdk.requesting_account;
    const { is_assumed_role_session, assumed_role_arn } = _get_assumed_role_session_info(req);
    const resource_arn = _get_resource_arn_from_req(req, bucket_name, service);

    let iam_policies;
    if (is_assumed_role_session) {
        const bucketspace = req.object_sdk?._get_bucketspace();
        iam_policies = await _get_identity_policies(account, false, assumed_role_arn, bucketspace);
        if (iam_policies === null) {
            dbg.error('authorize_request_iam_policy_impl: failed to resolve IAM role for assumed session token');
            return {
                permission: 'IMPLICIT_DENY',
                invalid_assumed_role_session: true,
                account,
                resource_arn,
                principal_arn: assumed_role_arn,
            };
        }
    }

    const permission = await evaluate_iam_inline_policy_permission({
        account, method, resource_arn, req, iam_policies, extra_methods
    });
    if (!permission) return;

    return {
        permission,
        account,
        resource_arn,
        // Assumed-role sessions: put the role ARN in AccessDenied via 'principal_arn' field
        // without this, the message builds a user ARN from requesting_account
        // (the role owner, loaded via assumed_role_access_key)
        principal_arn: assumed_role_arn,
    };
}

/**
 * evaluate_iam_inline_policy_permission evaluates IAM inline policies for IAM users and assumed-role sessions
 * @param {object} params
 * @param {object} params.account
 * @param {string|string[]} params.method
 * @param {string} params.resource_arn
 * @param {object} [params.req]
 * @param {object[]|null} [params.iam_policies] preloaded policies; fetched from account/req when omitted
 * @param {string[]} [params.extra_methods] extra S3 actions evaluated separately (IAM Allow is OR across documents)
 * @returns {Promise<'ALLOW'|'DENY'|'IMPLICIT_DENY'|undefined>}
 */
async function evaluate_iam_inline_policy_permission({ account, method, resource_arn, req, iam_policies, extra_methods = [] } = {}) {
    const is_iam_user = account.owner !== undefined;
    const { is_assumed_role_session, assumed_role_arn } = req ?
        _get_assumed_role_session_info(req) : { is_assumed_role_session: false };
    if (!is_iam_user && !is_assumed_role_session) return;

    const iam_identity = is_iam_user ? 'user' : 'role';
    if (iam_policies === undefined) {
        const bucketspace = req?.object_sdk?._get_bucketspace();
        iam_policies = await _get_identity_policies(account, is_iam_user, assumed_role_arn, bucketspace);
    }
    if (iam_policies === null) {
        dbg.error('evaluate_iam_inline_policy_permission: failed to resolve IAM role for assumed session token');
        return 'IMPLICIT_DENY';
    }
    if (iam_policies.length === 0) {
        // NC opt-out: allow IAM users with no inline policies when configured
        if (is_iam_user && config.NC_DISABLE_IAM_USER_POLICY_ENFORCEMENT && req?.object_sdk?.nsfs_config_root) {
            dbg.log2('evaluate_iam_inline_policy_permission: user',
                'has no inline policies configured - skipped (NC_DISABLE_IAM_USER_POLICY_ENFORCEMENT)');
            return;
        }
        dbg.log2('evaluate_iam_inline_policy_permission:', iam_identity, 'has no inline policies configured');
        return 'IMPLICIT_DENY';
    }

    const permission = await _evaluate_iam_policies_for_action(iam_policies, method, resource_arn, req, iam_identity);
    const method_arr = Array.isArray(method) ? method : [method];
    const extra_arr = extra_methods.filter(extra_method => !method_arr.includes(extra_method));
    if (!extra_arr.length) return permission;
    if (permission === 'DENY') return 'DENY';

    const extra_permissions = [];
    for (const extra of extra_arr) {
        extra_permissions.push(await _evaluate_iam_policies_for_action(iam_policies, extra, resource_arn, req, iam_identity));
    }
    if (extra_permissions.some(p => p === 'DENY')) return 'DENY';
    if (permission === 'ALLOW' && extra_permissions.every(p => p === 'ALLOW')) return 'ALLOW';
    return 'IMPLICIT_DENY';
}

/**
 * Evaluate IAM policy documents for one action.
 * Any explicit Deny wins. Allow if at least one document allows.
 */
async function _evaluate_iam_policies_for_action(iam_policies, method, resource_arn, req, iam_identity) {
    const permission_results = await Promise.all(iam_policies.map(iam_policy =>
        access_policy_utils.has_access_policy_permission(
            iam_policy.policy_document, undefined, method, resource_arn, req,
            { should_pass_principal: false }
        )
    ));
    let has_allow_permission = false;
    for (const permission of permission_results) {
        if (permission === 'DENY') {
            dbg.error('evaluate_iam_inline_policy_permission:', iam_identity, 'has explicit DENY inline policy');
            return 'DENY';
        }
        if (permission === 'ALLOW') {
            has_allow_permission = true;
        }
    }
    if (has_allow_permission) return 'ALLOW';
    dbg.log2('evaluate_iam_inline_policy_permission:', iam_identity, 'has inline policies but none matched the method/resource');
    return 'IMPLICIT_DENY';
}

/**
 * is_same_account_as_bucket_owner checks if the requesting account belongs to the bucket owner account
 * @param {object} params
 * @param {object} params.requesting_account
 * @param {string|undefined} params.bucket_owner_id
 * @param {{ id?: string }} [params.owner_account]
 * @param {boolean} params.is_nc_deployment
 * @param {boolean} params.is_owner
 * @returns {boolean}
 */
function is_same_account_as_bucket_owner({ requesting_account, bucket_owner_id, owner_account, is_nc_deployment, is_owner}) {
    if (is_owner) return true;
    if (requesting_account.owner !== undefined) {
        const owner_account_to_compare = is_nc_deployment ? (owner_account && owner_account.id) : bucket_owner_id;
        return get_owner_account_id(requesting_account) === String(owner_account_to_compare);
    }
    if (owner_account && owner_account.id === requesting_account._id) return true;
    return false;
}

/**
 * Root callers are counted on their own name.
 * An IAM user is counted as `${owner_name}.${iam_user_name}`.
 * `account.owner` is the owner account id. The owner name is loaded from account_id_cache by that id.
 * @param {Object} account
 * @param {Object} [config_fs]
 * @returns {Promise<string>}
 */
async function account_name_for_iam_stats(account, config_fs) {
    // lazy require to avoid a circular dependency with accountspace_fs (which requires this module)
    // and to avoid loading config_fs/db_client for every consumer of iam_utils
    const { account_id_cache } = require('../../sdk/accountspace_fs');
    const own_name = account.name instanceof SensitiveString ? account.name.unwrap() : account.name;
    if (!account.owner || !config_fs) return own_name;
    const owner_id = String(account.owner);
    try {
        const owner = await account_id_cache.get_with_cache({
            _id: owner_id,
            show_secrets: false,
            decrypt_secret_key: false,
            config_fs,
        });
        const owner_name = owner?.name instanceof SensitiveString ? owner.name.unwrap() : owner?.name;
        if (!owner_name) return own_name;
        return `${owner_name}.${own_name}`;
    } catch (err) {
        dbg.error('call_op_and_update_stats: could not resolve owner account name', err);
        return own_name;
    }
}

// EXPORTS
exports.format_iam_xml_date = format_iam_xml_date;
exports.create_arn_for_user = create_arn_for_user;
exports.create_arn_for_root = create_arn_for_root;
exports.create_arn_for_role = create_arn_for_role;
exports.get_action_message_title = get_action_message_title;
exports.check_iam_path_was_set = check_iam_path_was_set;
exports.parse_max_items = parse_max_items;
exports.validate_params = validate_params;
exports.validate_iam_path = validate_iam_path;
exports.validate_marker = validate_marker;
exports.validate_access_key_id = validate_access_key_id;
exports.validate_status = validate_status;
exports.validate_policy_name = validate_policy_name;
exports.validate_policy_document = validate_policy_document;
exports.parse_indexed_members = parse_indexed_members;
exports.parse_tags_from_request_body = parse_tags_from_request_body;
exports.parse_tag_keys_from_request_body = parse_tag_keys_from_request_body;
exports.validate_tag_user_params = validate_tag_user_params;
exports.validate_untag_user_params = validate_untag_user_params;
exports.validate_list_user_tags_params = validate_list_user_tags_params;
exports.get_owner_account_id = get_owner_account_id;
exports.parse_role_arn = parse_role_arn;
exports.resolve_iam_role_by_arn = resolve_iam_role_by_arn;
exports.throw_malformed_policy_document_error = throw_malformed_policy_document_error;
exports.create_detailed_message_for_iam_user_access = create_detailed_message_for_iam_user_access;
exports.authorize_request_iam_policy_impl = authorize_request_iam_policy_impl;
exports.evaluate_iam_inline_policy_permission = evaluate_iam_inline_policy_permission;
exports.is_same_account_as_bucket_owner = is_same_account_as_bucket_owner;
exports.account_name_for_iam_stats = account_name_for_iam_stats;
