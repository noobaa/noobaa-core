/* Copyright (C) 2016 NooBaa */
'use strict';

const _ = require('lodash');
const { BasePrometheusReport } = require('./base_prometheus_report');
const dbg = require('../../../util/debug_module')(__filename);
const js_utils = require('../../../util/js_utils');

// -----------------------------------------
// Report for collecting noobaa core metrics
// Providing an interface to set/update said
// metrics
// -----------------------------------------
const NOOBAA_CORE_METRICS = js_utils.deep_freeze([{
        type: 'Gauge',
        name: 'cloud_types',
        configuration: {
            help: 'Cloud Resource Types in the System',
            labelNames: ['type']
        }
    }, {
        type: 'Gauge',
        name: 'projects_capacity_usage',
        configuration: {
            help: 'Projects Capacity Usage',
            labelNames: ['project']
        }
    }, {
        type: 'Gauge',
        name: 'accounts_usage_read_count',
        configuration: {
            help: 'Accounts Usage Read Count',
            labelNames: ['account']
        }
    }, {
        type: 'Gauge',
        name: 'accounts_usage_write_count',
        configuration: {
            help: 'Accounts Usage Write Count',
            labelNames: ['account']
        }
    }, {
        type: 'Gauge',
        name: 'accounts_usage_logical',
        configuration: {
            help: 'Accounts Usage Logical',
            labelNames: ['account']
        }
    }, {
        type: 'Gauge',
        name: 'bucket_class_capacity_usage',
        configuration: {
            help: 'Bucket Class Capacity Usage',
            labelNames: ['bucket_class']
        }
    }, {
        type: 'Gauge',
        name: 'unhealthy_cloud_types',
        configuration: {
            help: 'Unhealthy Cloud Resource Types in the System',
            labelNames: ['type']
        }
    }, {
        type: 'Gauge',
        name: 'object_histo',
        configuration: {
            help: 'Object Sizes Histogram Across the System',
            labelNames: ['size', 'avg']
        }
    }, {
        type: 'Gauge',
        name: 'providers_bandwidth_write_size_total',
        configuration: {
            help: 'Providers bandwidth write size',
            labelNames: ['type'],
        }
    }, {
        type: 'Gauge',
        name: 'providers_bandwidth_read_size_total',
        configuration: {
            help: 'Providers bandwidth read size',
            labelNames: ['type']
        }
    }, {
        type: 'Gauge',
        name: 'providers_ops_read_count',
        configuration: {
            help: 'Providers number of read operations',
            labelNames: ['type']
        }
    }, {
        type: 'Gauge',
        name: 'providers_ops_write_count',
        configuration: {
            help: 'Providers number of write operations',
            labelNames: ['type']
        }
    }, {
        type: 'Gauge',
        name: 'providers_physical_size',
        configuration: {
            help: 'Providers Physical Stats',
            labelNames: ['type']
        }
    }, {
        type: 'Gauge',
        name: 'providers_logical_size',
        configuration: {
            help: 'Providers Logical Stats',
            labelNames: ['type']
        }
    }, {
        type: 'Gauge',
        name: 'system_capacity',
        generate_default_set: true,
        configuration: {
            help: 'System capacity'
        }
    }, {
        type: 'Gauge',
        name: 'system_info',
        configuration: {
            help: 'System info',
            labelNames: ['system_name', 'system_address']
        }
    }, {
        type: 'Gauge',
        name: 'num_buckets',
        generate_default_set: true,
        configuration: {
            help: 'Object Buckets'
        }
    }, {
        type: 'Gauge',
        name: 'num_namespace_buckets',
        generate_default_set: true,
        configuration: {
            help: 'Namespace Buckets',
        },
    }, {
        type: 'Gauge',
        name: 'total_usage',
        generate_default_set: true,
        configuration: {
            help: 'Total Usage'
        }
    }, {
        type: 'Gauge',
        name: 'accounts_num',
        generate_default_set: true,
        configuration: {
            help: 'Accounts Number'
        }

    }, {
        type: 'Gauge',
        name: 'num_objects',
        generate_default_set: true,
        configuration: {
            help: 'Objects',
        }
    }, {
        type: 'Gauge',
        name: 'num_unhealthy_buckets',
        generate_default_set: true,
        configuration: {
            help: 'Unhealthy Buckets'
        }
    }, {
        type: 'Gauge',
        name: 'num_unhealthy_namespace_buckets',
        generate_default_set: true,
        configuration: {
            help: 'Unhealthy Namespace Buckets',
        },
    }, {
        type: 'Gauge',
        name: 'num_unhealthy_pools',
        generate_default_set: true,
        configuration: {
            help: 'Unhealthy Resource Pools'
        }
    }, {
        type: 'Gauge',
        name: 'num_unhealthy_namespace_resources',
        generate_default_set: true,
        configuration: {
            help: 'Unhealthy Namespace Resources'
        }
    }, {
        type: 'Gauge',
        name: 'num_pools',
        generate_default_set: true,
        configuration: {
            help: 'Resource Pools'
        }
    }, {
        type: 'Gauge',
        name: 'num_namespace_resources',
        generate_default_set: true,
        configuration: {
            help: 'Namespace Resources'
        }
    }, {
        type: 'Gauge',
        name: 'num_unhealthy_bucket_claims',
        generate_default_set: true,
        configuration: {
            help: 'Unhealthy Bucket Claims'
        }
    }, {
        type: 'Gauge',
        name: 'num_buckets_claims',
        generate_default_set: true,
        configuration: {
            help: 'Object Bucket Claims'
        }
    }, {
        type: 'Gauge',
        name: 'num_objects_buckets_claims',
        generate_default_set: true,
        configuration: {
            help: 'Objects On Object Bucket Claims'
        }
    }, {
        type: 'Gauge',
        name: 'reduction_ratio',
        generate_default_set: true,
        configuration: {
            help: 'Object Efficiency Ratio'
        }
    }, {
        type: 'Gauge',
        name: 'object_savings_logical_size',
        generate_default_set: true,
        configuration: {
            help: 'Object Savings Logical'
        }
    }, {
        type: 'Gauge',
        name: 'object_savings_physical_size',
        generate_default_set: true,
        configuration: {
            help: 'Object Savings Physical'
        }
    }, {
        type: 'Gauge',
        name: 'rebuild_progress',
        generate_default_set: true,
        configuration: {
            help: 'Rebuild Progress'
        }
    }, {
        type: 'Gauge',
        name: 'rebuild_time',
        generate_default_set: true,
        configuration: {
            help: 'Rebuild Time'
        }
    }, {
        type: 'Gauge',
        name: 'bucket_status',
        configuration: {
            help: 'Bucket Health',
            labelNames: ['bucket_name', 'bucket_mode']
        }
    },
    {
        type: 'Gauge',
        name: 'namespace_bucket_status',
        configuration: {
            help: 'Namespace Bucket Health',
            labelNames: ['bucket_name', 'bucket_mode'],
        },
    }, {
        type: 'Gauge',
        name: 'bucket_tagging',
        configuration: {
            help: 'Bucket Tagging',
            labelNames: ['bucket_name', 'tagging']
        }
    },
    {
        type: 'Gauge',
        name: 'namespace_bucket_tagging',
        configuration: {
            help: 'Namespace Bucket Tagging',
            labelNames: ['bucket_name', 'tagging']
        }
    }, {
        type: 'Gauge',
        name: 'bucket_capacity',
        configuration: {
            help: 'Bucket Capacity Percent',
            labelNames: ['bucket_name']
        }
    }, {
        type: 'Gauge',
        name: 'backing_store_low_capacity',
        configuration: {
            help: 'Backing Store Low Capacity Status (0=normal, 1=low capacity)',
            labelNames: ['backing_store_name']
        }
    }, {
        type: 'Gauge',
        name: 'bucket_size_quota',
        configuration: {
            help: 'Bucket Size Quota Percent',
            labelNames: ['bucket_name']
        }
    }, {
        type: 'Gauge',
        name: 'bucket_quantity_quota',
        configuration: {
            help: 'Bucket Quantity Quota Percent',
            labelNames: ['bucket_name']
        }
    }, {
        type: 'Gauge',
        name: 'bucket_object_count',
        configuration: {
            help: 'Current Number of Objects per Bucket',
            labelNames: ['bucket_name']
        }
    }, {
        type: 'Gauge',
        name: 'bucket_max_objects_quota',
        configuration: {
            help: 'Bucket Maximum Objects Quota',
            labelNames: ['bucket_name']
        }
    }, {
        type: 'Gauge',
        name: 'bucket_max_bytes_quota',
        configuration: {
            help: 'Bucket Maximum Bytes Quota',
            labelNames: ['bucket_name']
        }
    }, {
        type: 'Gauge',
        name: 'resource_status',
        configuration: {
            help: 'Resource Health',
            labelNames: ['resource_name']
        }
    }, {
        type: 'Gauge',
        name: 'namespace_resource_status',
        configuration: {
            help: 'Namespace Resource Health',
            labelNames: ['namespace_resource_name']
        }
    }, {
        type: 'Gauge',
        name: 'system_links',
        configuration: {
            help: 'System Links',
            labelNames: ['resources', 'buckets', 'dashboard']
        }
    }, {
        type: 'Gauge',
        name: 'health_status',
        generate_default_set: true,
        configuration: {
            help: 'Health status'
        }
    }, {
        type: 'Gauge',
        name: 'odf_health_status',
        generate_default_set: true,
        configuration: {
            help: 'Health status'
        }
    }, {
        type: 'Gauge',
        name: 'replication_status',
        configuration: {
            help: 'Replication status',
            labelNames: ['replication_id', 'bucket_name',
                'last_cycle_rule_id', 'last_cycle_src_cont_token'
            ]
        }
    }, {
        type: 'Gauge',
        name: 'replication_last_cycle_writes_size',
        configuration: {
            help: 'Number of bytes replicated by replication_id in last replication cycle',
            labelNames: ['replication_id']
        }
    },
    {
        type: 'Gauge',
        name: 'replication_last_cycle_writes_num',
        configuration: {
            help: 'Number of objects replicated by replication_id in last replication cycle',
            labelNames: ['replication_id']
        }
    },
    {
        type: 'Gauge',
        name: 'replication_last_cycle_error_writes_size',
        configuration: {
            help: 'Number of error bytes replication_id in last replication cycle',
            labelNames: ['replication_id']
        }
    }, {
        type: 'Gauge',
        name: 'replication_last_cycle_error_writes_num',
        configuration: {
            help: 'Number of error objects replication_id in last replication cycle',
            labelNames: ['replication_id']
        }
    }, {
        type: 'Gauge',
        name: 'bucket_last_cycle_total_objects_num',
        configuration: {
            help: 'Total number of objects scanned per bucket in last replication cycle',
            labelNames: ['bucket_name']
        }
    }, {
        type: 'Gauge',
        name: 'bucket_last_cycle_replicated_objects_num',
        configuration: {
            help: 'Number of objects replicated per bucket in last replication cycle',
            labelNames: ['bucket_name']
        }
    }, {
        type: 'Gauge',
        name: 'bucket_last_cycle_error_objects_num',
        configuration: {
            help: 'Number of objects failed to replicate per bucket in last replication cycle',
            labelNames: ['bucket_name']
        }
    }, {
        type: 'Gauge',
        name: 'bucket_used_bytes',
        configuration: {
            help: 'Object Bucket Used Bytes',
            labelNames: ['bucket_name']
        }
    },
    {
        type: 'Gauge',
        name: 'replication_target_status',
        configuration: {
            help: 'Replication target bucket reachability status (1=reachable, 0=unreachable)',
            labelNames: ['replication_id', 'source_bucket', 'target_bucket']
        }
    }
]);

class NooBaaCoreReport extends BasePrometheusReport {
    constructor() {
        super();

        this._metrics = null;

        if (this.enabled) {
            this._metrics = {};
            for (const m of NOOBAA_CORE_METRICS) {
                if (!m.type && !this.prom_client[m.type]) {
                    dbg.warn(`noobaa_core_report - Metric ${m.name} has an unknown type`);
                    continue;
                }
                if (m.generate_default_set) continue;
                this._metrics[m.name] = new this.prom_client[m.type]({
                    name: this.get_prefixed_name(m.name),
                    registers: [this.register],
                    ...m.configuration,
                });
            }
        }

        // It is important to move the name into a local var
        // in order to prevent the closure from capturing the entire
        // metric definition
        for (const { generate_default_set, name, type, configuration } of NOOBAA_CORE_METRICS) {
            if (generate_default_set) {
                // Create a lazy setter that instantiates the gauge on first use.
                this[`set_${name}`] = data => {
                    if (!this._metrics) return;
                    if (!this._metrics[name]) {
                        this._metrics[name] = new this.prom_client[type]({
                            name: this.get_prefixed_name(name),
                            registers: [this.register],
                            ...configuration,
                        });
                    }
                    this._metrics[name].set(data);
                };
            }
        }
    }

    set_cloud_types(types) {
        if (!this._metrics) return;

        this._metrics.cloud_types.set({ type: 'AWS' }, types.pool_target.amazon);
        this._metrics.cloud_types.set({ type: 'Azure' }, types.pool_target.azure);
        this._metrics.cloud_types.set({ type: 'GCP' }, types.pool_target.gcp);
        this._metrics.cloud_types.set({ type: 'Kubernetes' }, types.pool_target.kubernetes);
        // TODO: Fill this up when we will know how to recognize
        // this._metrics.cloud_types.set({ type: 'Ceph' }, types.pool_target.ceph);
        this._metrics.cloud_types.set({ type: 'S3_Compatible' }, types.pool_target.s3_comp);
    }

    set_unhealthy_cloud_types(types) {
        if (!this._metrics) return;

        this._metrics.unhealthy_cloud_types.set({ type: 'AWS' }, types.unhealthy_pool_target.amazon_unhealthy);
        this._metrics.unhealthy_cloud_types.set({ type: 'Azure' }, types.unhealthy_pool_target.azure_unhealthy);
        this._metrics.unhealthy_cloud_types.set({ type: 'GCP' }, types.unhealthy_pool_target.gcp_unhealthy);
        this._metrics.unhealthy_cloud_types.set({ type: 'Kubernetes' }, types.unhealthy_pool_target.kubernetes_unhealthy);
        // TODO: Fill this up when we will know how to recognize
        // this._metrics.unhealthy_cloud_types.set({ type: 'Ceph' }, types.unhealthy_pool_target.ceph_unhealthy);
        this._metrics.unhealthy_cloud_types.set({ type: 'S3_Compatible' }, types.unhealthy_pool_target.s3_comp_unhealthy);
    }

    set_bucket_class_capacity_usage(usage_info) {
        if (!this._metrics) return;

        this._metrics.bucket_class_capacity_usage.reset();
        for (const [bucket_class, value] of Object.entries(usage_info)) {
            this._metrics.bucket_class_capacity_usage.set({ bucket_class }, value);
        }
    }

    set_projects_capacity_usage(usage_info) {
        if (!this._metrics) return;

        this._metrics.projects_capacity_usage.reset();
        for (const [project, value] of Object.entries(usage_info)) {
            this._metrics.projects_capacity_usage.set({ project }, value);
        }
    }

    set_accounts_io_usage(accounts_info) {
        if (!this._metrics) return;

        this._metrics.accounts_usage_logical.reset();
        this._metrics.accounts_usage_read_count.reset();
        this._metrics.accounts_usage_write_count.reset();
        accounts_info.accounts.forEach(account_info => {
            const { account, read_count, write_count, read_write_bytes } = account_info;
            this._metrics.accounts_usage_logical.set({ account }, read_write_bytes);
            this._metrics.accounts_usage_read_count.set({ account }, read_count);
            this._metrics.accounts_usage_write_count.set({ account }, write_count);
        });
    }

    set_object_sizes(sizes) {
        if (!this._metrics) return;

        for (const bin of sizes) {
            if (!_.isEmpty(bin.bins)) {
                for (const cur of bin.bins) {
                    this._metrics.object_histo.set({ size: cur.label, avg: cur.avg }, cur.count, new Date());
                }
            }
        }
    }

    set_providers_bandwidth(type, write_size, read_size) {
        if (!this._metrics) return;

        this._metrics.providers_bandwidth_read_size_total.set({ type }, read_size);
        this._metrics.providers_bandwidth_write_size_total.set({ type }, write_size);
    }

    set_providers_ops(type, write_num, read_num) {
        if (!this._metrics) return;

        this._metrics.providers_ops_read_count.set({ type }, read_num);
        this._metrics.providers_ops_write_count.set({ type }, write_num);
    }

    set_providers_physical_logical(providers_stats) {
        if (!this._metrics) return;

        for (const [type, value] of Object.entries(providers_stats)) {
            const { logical_size, physical_size } = value;
            this._metrics.providers_physical_size.set({ type }, physical_size);
            this._metrics.providers_logical_size.set({ type }, logical_size);
        }
    }

    set_system_info(info) {
        if (!this._metrics) return;

        this._metrics.system_info.reset();
        this._metrics.system_info.set({ system_name: info.name, system_address: info.address }, Date.now());
    }

    set_system_links(links) {
        if (!this._metrics) return;

        this._metrics.system_links.reset();
        this._metrics.system_links.set({ resources: links.resources, buckets: links.buckets, dashboard: links.dashboard }, Date.now());
    }

    set_bucket_status(buckets_info) {
        if (!this._metrics) return;

        this._metrics.bucket_status.reset();
        this._metrics.bucket_size_quota.reset();
        this._metrics.bucket_quantity_quota.reset();
        this._metrics.bucket_capacity.reset();
        this._metrics.bucket_tagging.reset();
        this._metrics.bucket_used_bytes.reset();
        this._metrics.bucket_object_count.reset();
        this._metrics.bucket_max_objects_quota.reset();
        this._metrics.bucket_max_bytes_quota.reset();
        buckets_info.forEach(bucket_info => {
            const bucket_labels = { bucket_name: bucket_info.bucket_name, bucket_mode: bucket_info.mode };
            const bucket_tagging_labels = { bucket_name: bucket_info.bucket_name };
            if (bucket_info.tagging && bucket_info.tagging.length) {
                const tagging = bucket_info.tagging.map(tag => `{ ${tag.key} : ${tag.value} }`);
                this._metrics.bucket_tagging.set({ ...bucket_tagging_labels, tagging }, Date.now());
            }
            this._metrics.bucket_status.set(bucket_labels, Number(bucket_info.is_healthy));
            this._metrics.bucket_size_quota.set({ bucket_name: bucket_info.bucket_name }, Math.min(100, bucket_info.quota_size_percent));
            this._metrics.bucket_quantity_quota.set({ bucket_name: bucket_info.bucket_name }, bucket_info.quota_quantity_percent);
            this._metrics.bucket_capacity.set({ bucket_name: bucket_info.bucket_name }, bucket_info.capacity_percent);
            this._metrics.bucket_used_bytes.set({ bucket_name: bucket_info.bucket_name }, bucket_info.bucket_used_bytes);
            this._metrics.bucket_object_count.set({ bucket_name: bucket_info.bucket_name }, bucket_info.object_count || 0);
            this._metrics.bucket_max_objects_quota.set({ bucket_name: bucket_info.bucket_name }, bucket_info.quota_max_objects || 0);
            this._metrics.bucket_max_bytes_quota.set({ bucket_name: bucket_info.bucket_name }, bucket_info.quota_max_bytes || 0);
        });
    }

    set_namespace_bucket_status(buckets_info) {
        if (!this._metrics) return;
        this._metrics.namespace_bucket_status.reset();
        this._metrics.namespace_bucket_tagging.reset();
        buckets_info.forEach(bucket_info => {
            const bucket_labels = { bucket_name: bucket_info.bucket_name, bucket_mode: bucket_info.mode };
            const bucket_tagging_labels = { bucket_name: bucket_info.bucket_name };
            if (bucket_info.tagging && bucket_info.tagging.length) {
                const tagging = bucket_info.tagging.map(tag => `{ ${tag.key} : ${tag.value} }`);
                this._metrics.namespace_bucket_tagging.set({ ...bucket_tagging_labels, tagging }, Date.now());
            }
            this._metrics.namespace_bucket_status.set(bucket_labels, Number(bucket_info.is_healthy));
        });
    }

    set_resource_status(resources_info) {
        if (!this._metrics) return;

        this._metrics.resource_status.reset();
        this._metrics.backing_store_low_capacity.reset();
        resources_info.forEach(resource_info => {
            this._metrics.resource_status.set({ resource_name: resource_info.resource_name }, Number(resource_info.is_healthy));
            this._metrics.backing_store_low_capacity.set(
                { backing_store_name: resource_info.resource_name },
                Number(resource_info.is_low_capacity));
        });
    }

    set_namespace_resource_status(namespace_resources_info) {
        if (!this._metrics) return;

        this._metrics.namespace_resource_status.reset();
        namespace_resources_info.forEach(namespace_resource_info => {
            this._metrics.namespace_resource_status.set({ namespace_resource_name: namespace_resource_info.namespace_resource_name },
                Number(namespace_resource_info.is_healthy));
        });
    }

    update_providers_bandwidth(type, write_size, read_size) {
        if (!this._metrics) return;

        this._metrics.providers_bandwidth_read_size_total.inc({ type }, read_size);
        this._metrics.providers_bandwidth_write_size_total.inc({ type }, write_size);
    }

    update_providers_ops(type, write_num, read_num) {
        if (!this._metrics) return;

        this._metrics.providers_ops_read_count.inc({ type }, read_num);
        this._metrics.providers_ops_write_count.inc({ type }, write_num);
    }

    // accumulate=false sets each gauge to the given value (a new cycle resets the series);
    // accumulate=true increments by the given value (chunks of the same cycle add up).
    set_replication_status(repl_info, accumulate = false) {
        if (!this._metrics) return;
        const replication_id = repl_info.replication_id;
        const bucket_name = repl_info.bucket_name;
        delete this._metrics.replication_status.hashMap[String(repl_info.replication_id)];
        this._metrics.replication_status.set(_.omit(repl_info, ['last_cycle_writes_size',
            'last_cycle_writes_num', 'last_cycle_error_writes_size', 'last_cycle_error_writes_num',
            'bucket_last_cycle_total_objects_num', 'bucket_last_cycle_replicated_objects_num',
            'bucket_last_cycle_error_objects_num'
        ]), Date.now());

        this._apply_replication_metric(this._metrics.replication_last_cycle_writes_size,
            { replication_id }, String(replication_id), repl_info.last_cycle_writes_size, accumulate);
        this._apply_replication_metric(this._metrics.replication_last_cycle_writes_num,
            { replication_id }, String(replication_id), repl_info.last_cycle_writes_num, accumulate);
        this._apply_replication_metric(this._metrics.replication_last_cycle_error_writes_size,
            { replication_id }, String(replication_id), repl_info.last_cycle_error_writes_size, accumulate);
        this._apply_replication_metric(this._metrics.replication_last_cycle_error_writes_num,
            { replication_id }, String(replication_id), repl_info.last_cycle_error_writes_num, accumulate);

        this._apply_replication_metric(this._metrics.bucket_last_cycle_total_objects_num,
            { bucket_name }, String(bucket_name), repl_info.bucket_last_cycle_total_objects_num, accumulate);
        this._apply_replication_metric(this._metrics.bucket_last_cycle_replicated_objects_num,
            { bucket_name }, String(bucket_name), repl_info.bucket_last_cycle_replicated_objects_num, accumulate);
        this._apply_replication_metric(this._metrics.bucket_last_cycle_error_objects_num,
            { bucket_name }, String(bucket_name), repl_info.bucket_last_cycle_error_objects_num, accumulate);
    }

    /**
     * inc the metric by value when accumulating within a cycle, otherwise reset the series to value.
     * @param {any} metric
     * @param {object} labels
     * @param {string} hash_key
     * @param {number} value
     * @param {boolean} accumulate
     */
    _apply_replication_metric(metric, labels, hash_key, value, accumulate) {
        const v = Number(value) || 0;
        if (accumulate) {
            metric.inc(labels, v);
        } else {
            delete metric.hashMap[hash_key];
            metric.set(labels, v);
        }
    }

    /**
     * Record a replication cycle that failed before a diff could be computed (target unreachable): zero the
     * writes for the policy and its bucket and bump the error counters.
     * @param {string} bucket_name unwrapped bucket name.
     * @param {string} replication_id
     * @param {string} rule_id
     * @param {number} total total objects in the bucket, published as the cycle's object count.
     * @returns {void}
     */
    set_replication_failed_status(bucket_name, replication_id, rule_id, total) {
        if (!this._metrics) return;
        // per replication_id metrics
        delete this._metrics.replication_status.hashMap[String(replication_id)];
        this._metrics.replication_status.set({ last_cycle_rule_id: rule_id, bucket_name, replication_id }, Date.now());
        this._metrics.replication_last_cycle_writes_size.set({ replication_id }, 0);
        this._metrics.replication_last_cycle_writes_num.set({ replication_id }, 0);
        this._metrics.replication_last_cycle_error_writes_size.set({ replication_id }, 0);
        this._metrics.replication_last_cycle_error_writes_num.inc({ replication_id }, 1);
        // per bucket metrics
        this._metrics.bucket_last_cycle_total_objects_num.set({ bucket_name }, total);
        this._metrics.bucket_last_cycle_replicated_objects_num.set({ bucket_name }, 0);
        this._metrics.bucket_last_cycle_error_objects_num.inc({ bucket_name }, 1);
    }

    set_replication_target_status(replication_id, source_bucket, target_bucket, is_reachable) {
        if (!this._metrics) return;
        this._metrics.replication_target_status.set({ replication_id, source_bucket, target_bucket }, Number(is_reachable));
    }

    clear_replication_target_status_by_replication_id(replication_id) {
        const gauge_hash_map = this._metrics?.replication_target_status?.hashMap;
        if (!gauge_hash_map) return;

        const id = String(replication_id);
        for (const key of Object.keys(gauge_hash_map)) {
            const entry = gauge_hash_map[key];
            if (entry?.labels?.replication_id === id) delete gauge_hash_map[key];
        }
    }

}

exports.NooBaaCoreReport = NooBaaCoreReport;
