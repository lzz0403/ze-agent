---
description: "Native Web contest connections, shared budgeting, and coordinator review recovery."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-ctf

English | [中文](README.zh.md)

## Summary

Native DeepSeek Harness Web pages for platform connections and independently addressable CTF contests.

## Table of Contents

- [Use the page](#use-page)
- [Budgets and reviews](#budgets-and-reviews)

<a id="use-page"></a>
## Use the page

Select a registered platform, choose the coordinator workspace, and click **Sync challenges**. The Host adapter reads the current attempt, returns a credential-free preview, and starts or resumes one coordinator plus one attack-expert Session per challenge. No hand-written JSON or manifest path is required.

Hosted platform credentials stay behind the Host boundary. If an adapter declares local connection fields and the Host has no injected values, the page accepts an ephemeral connection for local remote access. The Host retains those values in memory only; responses and generated `.ze-contest-manifest.json` files contain credential-free challenge metadata and contest status.

The platform selector is dynamic: any future discoverable adapter registered with `ctx.zeCtf.registerPlatform()` appears without creating another contest page. CTF² / DASCTF uses manual remote connection fields, with optional competition and stage selection; see the [connection guide](../../../deploy/ctf2/README.md). Changing connection values requires another sync, and discovery failures show the Host diagnostic beside the form.

Starting or loading a contest opens its own native main page, with a platform-named sidebar entry directly below **Contest platform**. Each entry is keyed by the coordinator workspace, so several contests from one platform remain distinct. **Existing contests** and sidebar entries are rebuilt from registered Host workspaces after a browser refresh; this read-only listing does not reconnect platforms or start models.

Contest pages display the queue, shared budgets, coordinator reviews, environment status, target addresses, and operation errors. Resource cleanup remains visible as **Releasing resources** while its scheduling slot is occupied. A contest without a resumed scheduler is labeled **Awaiting resume** and directs the operator back to connection setup. Status reads refresh every five seconds while a page is visible; leaving the page stops its polling. The plugin's Host-validated, browser-synced `refreshIntervalMs` config accepts an integer of at least 1000 milliseconds.

The pages use DSH's native layout, menus, buttons, status primitives, Session navigation, and responsive behavior.

<a id="budgets-and-reviews"></a>
## Budgets and reviews

Open a contest page and load its **Budget and scheduling** settings. Controls include concurrency, phase minutes, initial/minimum/maximum steps, no-progress and deep-review intervals, review timeout/retries/request limits, child quotas, and optional emergency hard caps. **Save and apply** retains spent budgets; parents and children share usage. Defaults are five minutes, three slots, and review after 60 steps, adapting within 40–120.

The concurrency field retains the requested value after saving and reloading. The form separately shows effective concurrency and any platform limit; a lower platform limit does not overwrite the requested value.

Time or step thresholds enter **Reviewing**, retaining the expert and environment until the coordinator continues, pauses, or reassigns. Failures show diagnostics with **Retry review** and **Pause and release** actions; paused questions can request review again. Failed saves retain drafts. See [budgeted scheduling](../../ctf/ctf/README.md#budgeted-scheduling).

## Model Experience

### Contest launch

#### What the model sees

Starting a contest creates one coordinator task with contest metadata and one scoped initial task per challenge. The coordinator receives its normal `contest_status` workflow; platform credentials and browser-only preview state are not model-visible.

#### Token effect

The initial coordinator and challenge tasks add input tokens once. Syncing, previewing, loading, or refreshing the browser page adds no model tokens.

#### KV Cache effect

Stable coordinator and attack-expert role instructions remain reusable prefixes. Contest titles, challenge metadata, and workspace paths vary after those prefixes.

## Known Limitations and Deferred Work

- Manually entered connections must be entered again after the Host restarts.
- Status uses visible-page polling and manual refresh, rather than streamed updates.
- An existing coordinator workspace stays associated with its original contest and platform.

### Dev Note

The Host owns accounting and resource decisions; the browser sends configuration and recovery requests.
