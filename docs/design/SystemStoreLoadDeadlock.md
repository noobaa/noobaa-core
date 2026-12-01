# System Store Load Deadlock — Endpoint Hangs While Reporting Ready

| | |
|---|---|
| **Issue** | [DFBUGS-12607](https://redhat.atlassian.net/browse/DFBUGS-12607) |
| **Backports** | DFBUGS-13047 (odf-4.20.z), DFBUGS-13048 (odf-4.21.z), DFBUGS-13045 (odf-4.22.z), DFBUGS-13046 (odf-5.0.z) |
| **Status** | Proposed |
| **Applies to** | NooBaa Containerized (Kubernetes). Not relevant for NooBaa Non Containerized (NC), which does not use `system_store`. |

## Introduction

A single `noobaa-endpoint` pod can stop serving S3 traffic **indefinitely** while continuing to
report `ready=true` to Kubernetes. Traffic keeps being routed to it, and every request hangs or
fails. The only recovery is a manual pod restart.

This has now been observed twice at the same customer:

- **Original incident** — one of eight endpoints served zero successful S3 operations for
  **7 days 5 hours** (Oct 23 09:08 → Oct 30 14:27), causing HTTP 502/504 for the Harbor registry.
- **Second incident** — a different cluster, pod `noobaa-endpoint-cb8fbd755-jm7t7`. Wedged for
  **4 days 6 hours** and *still wedged* when the must-gather was captured. This one produced a
  complete log record of the trigger, which the first did not.

This document uses the second incident as the evidence base, states the root cause, and proposes
the fix.

## Background

### How endpoints refresh their configuration

Endpoints keep an in-memory copy of the system configuration (buckets, accounts, pools, policies)
in `system_store`. It is refreshed lazily, driven by incoming requests rather than a timer.

`system_store.refresh()` ([`system_store.js:431`](../../src/server/system_services/system_store.js))
has three tiers, based on how long it has been since the last successful load (`since_load`):

| `since_load` | Behaviour |
|---|---|
| `< START_REFRESH_THRESHOLD` (10 min) | Return cached data immediately. |
| `10 min … 60 min` | Log a warning, kick off a **background** load (`this.load().catch(_.noop)`), return **stale** data. |
| `> FORCE_REFRESH_THRESHOLD` (60 min) | Log a warning and **`return this.load()`** — block the caller until the load completes. |

`refresh()` is registered as RPC middleware ([`server_rpc.js:32`](../../src/server/server_rpc.js)),
so it runs on **every** request. Once the third tier is reached and loads are not completing,
every S3 request blocks forever.

### How loads are serialised

`load()` runs its body inside a single-permit semaphore,
`this._load_serial` ([`system_store.js:383`](../../src/server/system_services/system_store.js)):

```js
this._load_serial = new semaphore.Semaphore(1, { warning_timeout: this.START_REFRESH_THRESHOLD });
```

Serialisation is deliberate — a load must not overlap a `make_changes`. But the semaphore has
**no `work_timeout`**: if the work inside never settles, the permit is never released and every
subsequent load queues behind it permanently.

### How endpoints reach the database

With the default `SYSTEM_STORE_SOURCE=DB` ([`config.js:351`](../../config.js)), endpoints read
`system_store` straight from PostgreSQL. The connection pool is created at
[`postgres_client.js:2041`](../../src/util/postgres_client.js):

```js
pool.instance = new Pool({
    ...new_pool_params,
    max: pool.size,
    connectionTimeoutMillis: config.POSTGRES_CONNECTION_TIMEOUT_MS,  // 10s
});
```

`connectionTimeoutMillis` bounds only **acquiring** a connection. There is no TCP keepalive, no
client-side `query_timeout`, and no server-side `statement_timeout`. **A query that has been sent
on an established connection has no time bound at all.**

## The incident

Pod `noobaa-endpoint-cb8fbd755-jm7t7`, IP `10.128.0.76` (the address the HAProxy router logged
504s against). Limits 2Gi / 2 CPU, guaranteed QoS. `restartCount: 0`, `lastState: {}`,
`ready: true` — never restarted, never OOM-killed, never failed a probe.

### Timeline (UTC)

| Time | Event |
|---|---|
| Nov 26 09:36:48 | First DB failure: `timeout exceeded when trying to connect`, `took [10001.2+0.8=10002.1]` — the 10s pool acquire timeout |
| Nov 26 **09:37:50** | **Last successful `system_store` load** |
| Nov 26 09:47:50 | First `START_REFRESH_THRESHOLD` warning; background load starts and never returns |
| Nov 26 09:54:27 – 10:38:04 | PostgreSQL primary logs **10×** `could not receive data from client: Connection timed out` / `reset by peer`, `user=noobaa` |
| Nov 26 **10:37:51** | First `FORCE_REFRESH_THRESHOLD` warning — exactly 60 min after the last good load. Endpoint now blocks every request |
| Nov 26 10:39:28 | Last S3 operation ever completes |
| Nov 26 10:41:11 | Last DB error: `read ETIMEDOUT`, errno `-110` |
| Nov 30 05:55 | `ContainerMemUsageHigh` at 95.4% — **4 days 20 hours after the hang began** |
| Nov 30 16:36 | Must-gather captured. Still wedged. |

`since_load` is strictly monotonic across the whole log — it never resets once:
`600,175 ms → 370,739,672 ms` (**4 d 6 h**), across **11,688** `FORCE_REFRESH` warnings.

### The database was healthy

Both `noobaa-db-pg-cluster` pods: `restartCount: 0`, running since Nov 19, no failover.
Checkpoints and restartpoints proceed normally throughout the window. This was **connection-level
loss only**, not a database outage.

Critically, PostgreSQL *detected and reaped* its dead peers (the 10 `could not receive data from
client` entries). The Node client never did. That asymmetry is the defect.

### Only one of eight endpoints was affected

All eight endpoints shared the same database and the same network event. Four hit DB errors.
Seven recovered on their own:

| Pod | `FORCE_REFRESH` warnings | Max `since_load` | DB errors |
|---|---|---|---|
| **jm7t7** | **11,688** | **370,739,672 ms (4 d 6 h)** | 16 |
| 6fsm4 | 0 | 666,077 ms | 7 |
| lnk8q | 0 | 658,685 ms | 7 |
| lptrb | 0 | 600,054 ms | 3 |
| 599sd, rrkjj, wq4rr, xsgxb | 0 | ~600–659k ms | 0 |

The seven healthy endpoints crossed the 10-minute mark once and reloaded successfully. Only
`jm7t7` lost the race. **This is why the bug is not reproducible on demand** — it needs a
connection to die in a narrow window, while that specific connection is carrying the
`system_store` load query.

## Root cause

1. A transient network fault breaks TCP connections between the endpoint and the DB pod.
2. The `system_store` load holds `_load_serial` and issues a query on a connection that is
   silently dead.
3. The query never settles — no TCP keepalive, no `query_timeout`, no `statement_timeout`.
4. `_load_serial` is never released. Every later load queues behind it forever.
5. After 60 minutes `refresh()` escalates to blocking, so every S3 request queues too.
6. The TCP readiness probe on port 6001 still accepts connections, so Kubernetes keeps routing
   traffic to a pod that can never answer.

### Why that one query never returned

Other queries in the same window *did* eventually fail or complete — the slowest took
**901,530 ms** (~15 min), which closely matches the Linux `tcp_retries2` retransmission budget.
Those connections had unacknowledged **outbound** data, so the kernel retransmitted, gave up, and
surfaced `ETIMEDOUT`.

The stuck query had already been fully sent and was purely **waiting to read a response**. With
nothing queued for retransmission the kernel has no timer to expire, so the socket waits forever.
TCP keepalive is the only mechanism that detects a dead peer in that state — and it is disabled.

> This step is a reconstruction, not something the logs state directly. It is consistent with
> every observation and is the only mechanism found that distinguishes the stuck query from the
> ones that recovered at ~901 s. The fix does not depend on it being exactly right: layer 2 bounds
> the critical section regardless of what blocks inside it.

The stuck query never appears in `QUERY_LOG` because `log_query` is only called *after* a query
completes ([`postgres_client.js:271`](../../src/util/postgres_client.js)). Its absence is the
signature of a query that never settled.

### Memory exhaustion is a symptom, not a cause

The memory alert fired **4 days 20 hours after** the hang began, so causation can only run one
way. While wedged, the endpoint kept accepting traffic it could never serve — 333 aborted
requests accumulating steadily (29/66/81/63/94 per day, Nov 26→30), and one request held open
with keep-alive whitespace for 290 intervals (~72 minutes).

The pod was never OOM-killed at 99% of its 2Gi limit. Raising the limit would only delay the
alert — and would make an automatic OOM restart (which would at least clear the hang) *less*
likely.

## Proposed fix

Four layers. Layers 1 and 2 are independently sufficient to prevent the permanent hang; both are
proposed because the precise blocking call is inferred rather than observed.

### Layer 0 — `Semaphore.surround` must await the race (prerequisite)

`surround()` and `surround_count()` currently return the `Promise.race` without awaiting it:

```js
return this._work_timeout ? Promise.race([func(), this._work_cap()]) : await func();
```

In an `async` function, `return promise` inside `try/finally` runs the `finally` — and therefore
`release()` — **immediately**, before the work settles. Whenever `work_timeout` is set the permit
is handed to the next waiter as soon as the work *starts*, so mutual exclusion is lost entirely.

There are no production users of `work_timeout` today, so this is currently latent — but layer 2
introduces the first one. **Without this fix, layer 2 would silently remove serialisation of
`system_store` loads instead of bounding them.** The existing `work_timeout` test does not catch
it, because the race still rejects with the right error either way; only concurrency reveals it.

```js
return this._work_timeout ? await Promise.race([func(), this._work_cap()]) : await func();
```

*Status: implemented, with two regression tests asserting `max_concurrent === 1`.*

### Layer 1 — Give DB connections and queries a time bound

[`postgres_client.js:2041`](../../src/util/postgres_client.js):

```js
pool.instance = new Pool({
    ...new_pool_params,
    max: pool.size,
    connectionTimeoutMillis: config.POSTGRES_CONNECTION_TIMEOUT_MS,
    keepAlive: true,
    keepAliveInitialDelayMillis: config.POSTGRES_TCP_KEEPALIVE_DELAY_MS,
    query_timeout: config.POSTGRES_QUERY_TIMEOUT_MS,
});
```

- **`keepAlive`** is the one that addresses the observed failure — the only way to detect a dead
  peer while purely waiting to read. Detection takes roughly the idle delay plus the OS probe
  budget (`tcp_keepalive_intvl × tcp_keepalive_probes`, ~11 min by default).
- **`query_timeout`** is the client-side backstop: no query can await unbounded regardless of
  socket state.

Both are supported by `pg` 8.23.1 (the pinned version).

#### Exempting legitimately long statements

`query_timeout` is pool-wide, and some statements routinely outrun any sane value — `VACUUM
(VERBOSE, ANALYZE)` and `CREATE INDEX` on a populated table. Those call sites pass an explicit
override via a new `options` argument on `single_query()`:

```js
await context.single_query(`VACUUM (VERBOSE, ANALYZE) ${context.name}`, undefined, undefined, false,
    { query_timeout: config.POSTGRES_MAINTENANCE_QUERY_TIMEOUT_MS });
```

Note that pg resolves the value as `config.query_timeout || connectionParameters.query_timeout`,
so a falsy per-query value (including `0`) falls back to the pool-wide setting and **cannot** be
used to disable the timeout. The override must be a large number, not zero.

#### What `query_timeout` does *not* do

`query_timeout` rejects the caller's promise. It does **not** cancel the statement on the server,
and for a non-pipelined query it does not destroy the connection either — `pg` only calls
`connection.stream.destroy()` in its `this.pipeline` branch
([`pg/lib/client.js:703-731`](../../node_modules/pg/lib/client.js)), and this client does not
pipeline. The timed-out query therefore keeps running on the server, and the pool client stays
checked out until the server replies or keepalive tears the socket down.

That is acceptable here because keepalive bounds the worst case, but it has two consequences
worth knowing:

- A query timeout does not immediately return capacity to the pool.
- A server-side `statement_timeout` is **not** redundant with `query_timeout`. It was left out of
  this change because it applies equally to `VACUUM` and index builds and cannot be overridden
  per-query as cleanly, but it remains the only option that actually cancels server-side work.
  Worth revisiting if pool exhaustion during a DB stall turns out to matter.

### Layer 2 — Bound the `system_store` critical section

[`system_store.js:383`](../../src/server/system_services/system_store.js):

```js
this._load_serial = new semaphore.Semaphore(1, {
    warning_timeout: this.START_REFRESH_THRESHOLD,
    work_timeout: config.SYSTEM_STORE_LOAD_TIMEOUT_MS,
    work_timeout_error_code: 'SYSTEM_STORE_LOAD_TIMEOUT',
});
```

This is the structural guard. It releases the permit no matter **what** blocks inside `load()` —
PostgreSQL, the RPC path to core, or anything added later. A failing load then surfaces as an
error the caller can retry, instead of a permanent hang. Requires layer 0.

### Layer 3 — Do not queue a new load every 10 seconds

[`system_store.js:441`](../../src/server/system_services/system_store.js) fires a fresh background
load on every request in the middle tier, with no in-flight guard. This produced the 11,688 queued
loads. Hold a single in-flight promise and reuse it:

```js
if (!this._background_load) {
    this._background_load = this.load()
        .catch(_.noop)
        .finally(() => { this._background_load = undefined; });
}
return this.data;
```

This is hygiene rather than a fix for the hang, but it removes unbounded queue growth and the
associated memory and log churn.

## Configuration

| Config | Default | Notes |
|---|---|---|
| `POSTGRES_TCP_KEEPALIVE_DELAY_MS` | 30 s | Idle time before the first keepalive probe. `0` is *not* "off" — it leaves `TCP_KEEPIDLE` at the OS default, typically 2 h. |
| `POSTGRES_QUERY_TIMEOUT_MS` | 10 min | Client-side query bound, pool-wide. `0` disables. |
| `POSTGRES_MAINTENANCE_QUERY_TIMEOUT_MS` | 6 h | Override for `VACUUM` / `CREATE INDEX`. Must stay non-zero — pg resolves a per-query timeout as `query.query_timeout \|\| pool.query_timeout`, so `0` silently inherits the pool cap instead of lifting it. |
| `SYSTEM_STORE_LOAD_TIMEOUT_MS` | 10 min | `work_timeout` for `_load_serial`. `0` removes the cap, and with it the deadlock guard. |

These are plain `config.js` values, matching the surrounding `POSTGRES_*` entries
(`POSTGRES_CONNECTION_TIMEOUT_MS`, `POSTGRES_LOCK_TIMEOUT_MS`), none of which define a dedicated
environment variable. Override any of them at runtime with the generic mechanism —
`CONFIG_JS_<NAME>=<value>` (`config.js:1678`), which parses with `Number()` and therefore accepts
`0`, and logs every override it applies.

### Open question: how aggressive should `query_timeout` be?

`query_timeout` applies **pool-wide**, and the logs contain a legitimate query that completed at
901 s. `vacuumAndAnalyze` can also run long. Set it too tight and healthy queries start being
killed under load; set it too loose and the endpoint stays unusable for that long.

The proposed 10-minute pool-wide default is deliberately conservative, with layer 2 doing the
tighter bounding for `system_store` specifically. This should be reviewed against the production
query profile before merge, and may warrant a separate, shorter timeout for the `md` pool.

## Behaviour after the fix

| | Before | After |
|---|---|---|
| Dead DB socket | Query waits forever | Keepalive or `query_timeout` fails it within minutes |
| Stuck load | `_load_serial` held forever | `work_timeout` releases the permit |
| Requests after 60 min | Block indefinitely | Fail fast with a retryable error; recover on the next successful load |
| Queued loads | One per request, unbounded | At most one in flight |
| Recovery | Manual pod restart | Automatic once the network recovers |

## Testing

1. **Unit — semaphore (done).** Two regression tests assert `max_concurrent === 1` for `surround`
   and `surround_count` with `work_timeout` set. Verified to fail without layer 0
   (`allowed 3 concurrent workers`) and pass with it.
2. **Unit — `refresh()` in-flight guard.** Assert that N concurrent `refresh()` calls in the
   middle tier produce exactly one `load()`.
3. **Unit — load timeout.** Stub a `load()` that never settles; assert the permit is released
   after `SYSTEM_STORE_LOAD_TIMEOUT_MS` and that a subsequent load can proceed.
4. **Integration — wedged load.** On a local cluster, `SIGSTOP` the PostgreSQL backend serving the
   endpoint's `system_store` query (do *not* pause the pod — CNPG restarts it and postgres shuts
   down cleanly). Confirm that before the fix `since_load` grows without bound, and after the fix
   the load fails and recovers.
5. **Regression.** Full `system_store` and `postgres_client` suites, to confirm the new timeouts do
   not break long-running operations such as `vacuumAndAnalyze`.

## Out of scope

### HTTP readiness probe

The customer's original request was for the readiness probe to detect this state. The current
probe is a TCP check on port 6001 and cannot see an application-level hang.

A meaningful `/_/health` endpoint would require changes in `noobaa-operator` as well, and the
position taken on the ticket is that *"readiness reflects the ability to serve requests; a failure
to serve a specific type of request is not a valid reason to impact readiness."*

It is worth recording that in this incident the pod reported `ready=true` for 4 days 6 hours while
serving **zero** requests — the distinction between "a specific type of request" and "all
requests" is the relevant one. Tracking separately; the fixes above remove the need for it in this
scenario by preventing the hang.

### Endpoint memory accounting

The must-gather contains no metrics, and parked requests alone do not obviously account for the
full 2Gi. A heap snapshot from a wedged pod would settle what dominates retention. Not required
for this fix — the hang precedes the memory growth by four days.

## Alternatives considered

| Alternative | Why not |
|---|---|
| Raise the endpoint memory limit | Treats a symptom that appears four days into the hang. Does not touch the lock, and makes an OOM restart less likely. |
| Shorten `FORCE_REFRESH_THRESHOLD` | Makes the endpoint block *sooner*, not less. Worsens the outcome. |
| Serve stale data indefinitely instead of blocking | Unbounded staleness risks acting on revoked credentials and deleted buckets. The blocking tier exists for a reason. |
| Rely on `connectionTimeoutMillis` alone | Already present, and already firing in these logs. It bounds acquiring a connection, never a query in flight. |
| Liveness probe that restarts on a stuck load | Masks the bug with a restart loop and drops in-flight requests across all workers. Worth revisiting only as defence in depth. |
