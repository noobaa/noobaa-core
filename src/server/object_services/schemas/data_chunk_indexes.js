/* Copyright (C) 2016 NooBaa */
'use strict';

module.exports = [{
        postgres: true,
        fields: {
            _id: -1,
        },
        options: {
            // iterate_all_chunks
            name: 'id_desc',
            partialFilterExpression: {
                deleted: null,
            }
        }
    },
    {
        fields: {
            dedup_key: 1,
            system: 1,
            bucket: 1
        },
        options: {
            unique: false,
            partialFilterExpression: {
                dedup_key: { $exists: true }
            }
        }
    },
    {
        fields: {
            tier: 1,
            tier_lru: -1,
        },
        options: {
            name: 'tiering_index',
            unique: false,
            partialFilterExpression: {
                deleted: null,
                tier: { $exists: true },
                tier_lru: { $exists: true },
            }
        }
    },
    {
        // find_chunks_pending_delete() - the reclaimer's chunk sweep runs on every
        // cycle, so it must never scan the live chunks. This partial index holds
        // only the chunks actually queued for deletion, which is a tiny fraction
        // of the table, and is ordered by the stamp so the sweep drains a backlog
        // oldest-first.
        fields: {
            pending_delete: 1,
        },
        options: {
            unique: false,
            name: 'pending_delete',
            partialFilterExpression: {
                pending_delete: { $exists: true },
                deleted: null,
            }
        }
    },
    {
        // aggregate_chunks_by_delete_dates()
        fields: {
            deleted: 1,
        },
        options: {
            unique: false,
            name: "aggregate_by_delete_dates",
            partialFilterExpression: {
                deleted: { $exists: true }
            }
        }
    }
];
