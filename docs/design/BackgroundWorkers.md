## Background Workers Separation

### Table of Contents

* [Introduction](#introduction)
* [Goals](#goals)
* [In Scope](#in-scope)
* [Out of Scope](#out-of-scope)
* [Feature Technical Details](#feature-technical-details)
* [Affected Components](#affected-components)
* [Limitations](#limitations)
* [Dependencies](#dependencies)
* [Effort Estimation](#effort-estimation)

---

## Introduction

Today the `noobaa-core` pod holds three responsibilities:

1. **Web server** — Configuration, stats, node monitor, mapper, management and object-metadata APIs.
2. **Hosted agents** — Service-based BackingStores.
3. **Background workers** — Replication, lifecycle expiry and transition, Objects reclaimer, stats, DB cleaner, scrubber, and more.

* All these processes are running via supervisord.
---
### Motivation
* Several of those BG workers are heavy on DB or I/O. They compete for CPU and memory with each other and with the web-server and hosted agents processes.

* Each BG worker is a named singleton: it processes one batch of work per cycle, then sleeps. That can be scaled vertically, but not horizontally, so expiry, transition, replication, or a bulk delete of millions of objects cannot gain throughput by adding replicas.

* Some past customer cases showed latency on some heavy BG workers, such as Replication, DB cleaner etc.

---

## Goals

The primary goal of this epic is to take the background workers process out of `noobaa-core-0` pod and run it on a separate pod with configurable dedicated resources.
Heavy BG workers flows such as lifecycle, replication, and DB cleaner no longer compete with the main noobaa-core process for CPU and memory. 
That split is also the prerequisite for later horizontal-scale.


---

## Goals


The second goal is to introduce a **producer-consumer** pattern on one BG worker first: 
the **producer** discovers work, the **consumer** executes it, and **consumer can scale**. Other workers can be moved to the same pattern later, once that first split is proven.

---

## In Scope

**New Deployments/Pods**
* A new StatefulSet `NooBaa-BG-Workers` (producer pod) runs the BG scanner workers and other singletons.
* A new Deployment `NooBaa-BG-Executors` (consumer pod) runs the executor for replication and other split workers.
* Both deployments have independent resource configuration via CRD fields.

**New Service**
* A new BG workers service for pod-pod communication.

**NooBaa CR Additions**
* Resources and other settings of the BG-Workers/BG-Workers-executer can be configured via NooBaa CR.

---

## In Scope

**BG Workers Internals**
* Some BG workers such as scrubber, stats-aggregator and others that must communicate with noobaa-core or other components will adapt a pod-pod communication instead of communicating via localhost.

**Metrics**
* A new BG ServiceMonitor should scrape the BG worker pods.

---

## In Scope

* Split the Replication Scanner and Log-based Replication BG workers into producer (scan/discover), and consumer (execute) pattern.
* Other BG Workers move to the new producer pod but are not split in the first phase.

---

## Out of Scope

* Moving **hosted agents** out of core.
* Kubernetes **HPA / auto-scale** of BG pods.
* Apply sharded discovery on the **producer**. The option to scale will be available on future versions.
* Lifecycle Transition, DB Cleaner, Objects Reclaimer, and other BG workers will be separated to a producer-consumer on future versions.

---

## Feature Technical Details

### Current state

![h:420](./images/noobaa-core-current-processes.png)

---
## Feature Technical Details

### Current state

* Web-server and BG-workers are already separate **processes** but they share one **pod** and compete over the CPU and memory resources. 

* Each BG worker is a Singleton, while batch size, cycle delay and other configurations are configurable, horizontal scaling is not available with the current implementation.

* As for today, a user can't increase the CPU/memory resources of a specific BG worker therefore, heavy BG workers are not progressing as expected.

---

**Proposed Architecture** —


![h:420](./images/bg_workers_split_proposed_solution.png)

---

**BG Workers Internals**

* First phase Producer-Consumer split - Replication Scanner and Log-based Replication.

* BG-workers that can be divided to Producer-Consumer in future versions -
  * Lifecycle (Transition), Scrubber, Mirror Writer, Objects Reclaimer.

* Singleton BG Workers - Other BG workers are currently not evaluated to be divided, therefore they stay as singleton loops on the producer side.

---

**BG Workers Pods Scale**

**BG-Workers (Replication Scanner Producer and other BG workers)** - 
  * **Vertical Scale** - CPU and memory are configured via `bgWorkersResources` CRD field, independently of core resources.
  * **Horizontal Scale - Out of Scope** - means sharded discovery (bucket, rule, key etc). On this version, we keep a **single** BG-Workers replica. Scaling later depends on sharding the BG worker scanners.

---

**BG-Executors (Consumer)** -
* **Executor Mode -** Each executor pod must run with `BG_WORKERS_MODE=executor` environment variable. Without this, pods default to `default` mode and run singleton background workers instead of draining the task queue.
* **Horizontal Scale -** N competing replicas. Each replica claims a unit of work and executes it according to the task type.
  **Task Recovery:** Recovery behavior depends on `REPLICATION_QUEUE_RETRY_LIMIT` (default: 0):
    - When `REPLICATION_QUEUE_RETRY_LIMIT = 0` (default): Failed tasks are nacked (rejected), and the next scan cycle will rediscover and re-enqueue them. No retry on the queue.
    - When `REPLICATION_QUEUE_RETRY_LIMIT > 0`: Failed tasks are re-enqueued on the queue itself for immediate retry.
    - For versioned replication (`sync_versions` tasks), on retry the scanner returns without copying (`src/server/bg_services/replication_scanner.js:326-329`), so the claimed task is acknowledged and not recovered via queue. A later scan cycle must rediscover missing versions.
  To enable consumer scaling for Replication, the operator must configure `REPLICATION_QUEUE_TYPE` to a queue-backed value (default is `none`, which executes on the producer).
  Replica count is configurable via `bgExecutors.replicas` CRD field (default: 1).
* **Vertical scale -** CPU and memory are configured via `bgExecutorsResources` CRD field.
---


### NooBaa CRD Configuration

The operator supports configuring BG workers and executors via the following CRD fields:

```yaml
spec:
  bgWorkersResources:        # (optional) Resource limits for bg-workers pod
    requests:
      cpu: "250m"
      memory: 1Gi
    limits:
      cpu: "1"
      memory: 3Gi
  bgWorkersPriorityClassName: # (optional) Priority class for bg-workers pod
  bgExecutorsResources:       # (optional) Resource limits for bg-executors Deployment
    requests:
      cpu: "250m"
      memory: 1Gi
    limits:
      cpu: "1"
      memory: 3Gi
  bgExecutorsPriorityClassName: # (optional) Priority class for bg-executors Deployment
  bgExecutors:                 # (optional) Configures the bg-executors Deployment
    replicas: 1               # Number of executor replicas (default: 1)
```

---

## Resources

After Background workers are removed from core, NooBaa-core resources can be reduced. The new Background worker pods receive dedicated CPU and memory.


### Updating Resources vs Performance Profiles

Explicit CRD fields like `bgWorkersResources`, `bgExecutorsResources`, and `coreResources` take precedence over the default performance profile.

---

<!-- _footer: "" -->

### Performance profiles changes


| Component | Profile | Request | Limit |
|---|---|---|---|
| Core | `default` | 400m CPU, 1Gi | 1 CPU, 4Gi |
| BG-Workers | `default` | 250m CPU, 1Gi | 1 CPU, 3Gi |
| BG-Executors | `default` | 250m CPU, 1Gi | 1 CPU, 3Gi |

---

## Traffic

### Inbound 

Some NooBaa paths need to **call into BG on demand**.
For instance, NooBaa endpoint (object map paths) and NooBaa-Core (nodes monitor rebuilds) calls the Scrubber BG worker (`build_chunks`) when chunks must be rebuilt during reads/writes or node recovery.

They need a stable address: a dedicated noobaa-bg-worker Service (`noobaa-bg-worker:8445`).

**Configuration requirement:** The operator must set the `BG_ADDR` environment variable on both endpoint and core pods to route these on-demand calls to the BG Service address. Without this, the RPC routing defaults to localhost, which will not reach the remote BG pod. Example: `BG_ADDR=wss://<noobaa-name>-bg-workers:8445` (note the `wss://` protocol prefix is required).

---

## Traffic

### Outbound

BG workers also reaches out to -

- **Postgres**
- **NooBaa-Core**
- **Hosted agents**
- **S3 / cloud**

When BG lived in the core pod, many of those calls used **localhost**. Off-pod, the operator must give the bg-workers pod the same kind of addresses endpoints already get (`MGMT_ADDR`, `MD_ADDR`, `HOSTED_AGENTS_ADDR`, DB secrets).

---

## Metrics

Background workers metrics are exposed per process over HTTPS on dedicated ports with TLS requirements.
In the split architecture:
- **Producer (BG-Workers) metrics** — Publishes aggregated replication metrics (scanning, copies, errors, bucket status). Executors report their progress back to the producer via RPC (`replication.update_replication_metrics`), and the producer aggregates these metrics centrally to ensure consistent reporting whether replication runs inline (no-queue) or split across executors (queue).
- **Consumer (BG-Executors) metrics** — Executor processes expose local metrics but do not publish replication totals; they report raw progress to the producer.

Once BG runs in a separate pod, a new dedicated BG ServiceMonitor must scrape metrics from the producer pod at the designated metrics endpoint.

---

## Affected Components

* NooBaa-Core
* NooBaa-Operator

New Components - 
* NooBaa-BG-Workers (StatefulSet)
* NooBaa-BG-Executors (Deployment)

---

## Limitations

* The `noobaa-core` pod remains highly available. Client-facing paths continue to run on core.

* Only the producer loses high availability. This version deploys a single producer replica, and the producer is not on the client request path. While the producer is unavailable, discovery and the singleton background workers are paused. Most client traffic is not affected; however, writes that require the room-making path in chunk allocation may fail if the Scrubber (which runs on the producer) is unavailable, as allocation awaits `build_chunks` through the on-demand Scrubber RPC at `noobaa-bg-worker:8445`.

---

## Dependencies

-

---

## Effort Estimation

XL
