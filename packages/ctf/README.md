---
description: "CTF competition discovery, shared challenge workspaces, and review-driven scheduling."
kind: "package-group"
---

# ctf/ — competition orchestration

English | [中文](README.zh.md)

## Summary

Run authorized competitions through platform adapters with a coordinator and one expert per active challenge. Each expert and its descendants share the challenge workspace and review budget. Native DSH services retain Sessions, tools, and subagent lifecycle.

## Table of Contents

- [Packages](#packages)
- [Related documentation](#related-documentation)
- [Dev Note](#dev-note)

<a id="packages"></a>
## Packages

| Package | Role | ctx key |
| --- | --- | --- |
| [ctf/](ctf/README.md) | Platform adapters, budget queue, and coordinator reviews | `ctx.zeCtf` |

<a id="related-documentation"></a>
## Related documentation

- [CTF subsystem](../../docs/subsystems/ctf.md) describes ownership and recovery boundaries.
- [Native contest page](../client/ui-ctf/README.md) exposes connections, settings, and recovery.

<a id="dev-note"></a>
## Dev Note

[Review budget decision](../../.agents/notes/implemented/architecture/2026-12-25-ctf-review-budgets.md).
