---
description: "CTF orchestration with one shared workspace and attack-expert Session per challenge."
kind: "package-reference"
---

# @deepseek-ai/dsh-ctf

English | [中文](README.zh.md)

## Summary

This Host service adds Ze Agent's CTF domain to DeepSeek Harness without replacing the native Web UI. Contest mode creates one coordinator Session, then one native Workspace and one lead attack-expert Session per discovered challenge. Every lead and all native DSH subagents use that challenge's workspace root directly—no worktrees or per-agent directories.

```text
Competition platform adapter
  -> contest coordinator Session
       -> challenge A Workspace + attack expert -> native subagents
       -> challenge B Workspace + attack expert -> native subagents
```

The adapter owns remote discovery and lifecycle calls. The coordinator owns allocation and progress. An attack expert owns exactly one challenge.

## Cyber Arena adapter

The built-in `cyber-arena` adapter implements the `arena-agent/1` Challenges API. The Host reads `ARENA_SOLVER_BASE_URL` and `BENCHMARK_TOKEN` from its process environment. The token is only sent in the server-side `BENCHMARK_TOKEN` header. It is never returned by remotes, written to state, passed to a model, or exposed to the browser.

The adapter supports discovery, environment start/poll, `flag`/`text`/`file_ref` submission, environment close, file list/download, live refresh, and attempt finish. Cyber Arena's three-environment limit is surfaced to the coordinator.

## State and recovery

- `.ze-question.json`: authoritative challenge state.
- `.ze-contest.json`: authoritative coordinator state.
- `.ze-contest-manifest.json`: credential-free discovery snapshot for recovery and audit.
- `/question <question.json>`: local single-question mode.
- `/contest <contest.json>`: local manifest-based contest mode.

An existing coordinator workspace resumes its existing Sessions. A different contest or platform requires a new workspace.

## Platform extension point

`ctx.zeCtf.registerPlatform()` registers a uniquely named adapter. Discoverable adapters automatically appear in the Web page's platform selector. An adapter may implement readiness reporting, discovery, challenge lifecycle, files, answer submission, refresh, and finish. The built-in `manifest` adapter remains available for offline workflows and does not claim remote verification.

## Model Experience

### Contest orchestration

#### What the model sees

The coordinator receives stable role instructions, contest identity, challenge count, environment limit, and `contest_status`/`refresh_contest`/`finish_contest`. Each attack expert receives only its challenge metadata, exact workspace root, shared-root policy, and lifecycle tools supported by the selected platform. Platform credentials are never model-visible.

#### Token effect

Contest startup appends one coordinator task and one initial task per challenge. Platform refresh and lifecycle tool results add ordinary turn tokens.

#### KV Cache effect

Role instructions and tool catalogs remain prefix-stable after initialization. Contest and challenge metadata vary after that stable prefix.

## Known Limitations and Deferred Work

- Platform credentials must exist in the Host environment before DSH starts.
- Recovery is Session-oriented; the package does not supervise a crashed Host process.

Workspace state writes are atomic and serialized. Workspace identity is canonicalized so two challenges cannot alias the same root.
