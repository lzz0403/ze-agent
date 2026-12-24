---
kind: upgrade-guide
description: "CTF contests replace fixed call allowances with shared time and step reviews and version 2 scheduler journals."
---

# CTF contests review time and step thresholds

English | [中文](guide.zh.md)

## Change

Contest mode defaults to three question slots and a five-minute window. Time, steps, idle experts, and missing progress request coordinator review instead of automatic shutdown. The coordinator explicitly continues, pauses, or reassigns; continuation retains the expert and environment. An expired window gains another five minutes, while an early step review retains remaining time. Parents and children share usage. The initial interval is 60 steps, adapting within 40–120. Thirty minutes requests deep review without unconditional replacement.

Scheduler journals now use version 2, adding shared step counts and durable review leases. Status consumers must accept `reviewing` and `review_failed` alongside `paused` and `pending`. A failed review retains resources and offers retry or explicit release in the native contest page. Optional budget responses expose steps, review thresholds, remaining time, and review diagnostics. Emergency request and cumulative-time caps default to zero (disabled).

Connected platform quotas still cap concurrency, including Web UI changes. Discovery-completed questions spend no new model calls. Existing workspaces remain bound to their contest identity. Standalone question mode is unchanged.

## Migration

1. Stop the old Host and retain its DSH home and contest workspace. Never run two Hosts against one contest workspace. Version 1 journals migrate on load, preserving requests, elapsed time, lineage, and reports. Historical steps cannot be reconstructed and start at zero. New journals cannot be downgraded to version 1.
2. Load **Budget and scheduling** on the contest page and save the intended review policy. Legacy saved policies migrate to review defaults without inheriting their fixed request caps. Explicitly set emergency caps again if required. Remove `ZE_CTF_INITIAL_CALLS`, `ZE_CTF_EXTENSION_CALLS`, `ZE_CTF_MAX_EXTENSIONS`, and `ZE_CTF_MAX_REASSIGNMENTS`; use the [new variables](../../../../packages/ctf/ctf/README.md#budgeted-scheduling). Remove old explicit cap variables to use the new zero defaults.
3. Update clients for review statuses and the expanded budget response. Phase and active-time controls use minutes; review cooldown and timeout use seconds. Raising limits retains spent usage.
4. Confirm `ze-ctf scheduler` logs distinguish steps from requests. At a threshold, verify review precedes release and continuation keeps the expert. For `review_failed`, inspect the diagnostic and choose **Retry review** or **Pause and release**. Restarted questions request review before resuming; repeating contest startup does not refill budgets.
