# Replication Scanner–Executor Model — design

Status: design index. This document lists the topics of the scanner/executor split
for scan-based bucket replication. Each topic will be written as its own section or
file under `docs/design/replication/`.

Audience: NooBaa maintainers working on bucket replication.

The generic background-task machinery — the `default`/master vs `executor`
process roles and the work queue (enqueue / dequeue, message-queue backend) — is
**not** replication-specific and is out of scope here; it belongs in a general
bg-workers / task-queue design. This document covers only the replication-specific
topics built on top of it.

## Topics

1. Overview and goals — _to be written._
2. Replication scanner — _to be written._
3. Log replication — [log-replication-scanner-executor.md](log-replication-scanner-executor.md).
4. Copy path and RPC routing (local S3 endpoint, `fcall`) — _to be written._
5. Metrics — [replication-metrics.md](replication-metrics.md).
6. Configuration — _to be written._
7. Example — _to be written._
