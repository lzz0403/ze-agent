---
description: "Add Ze Agent CTF orchestration and an attack-expert preset to the native DSH Web application."
kind: "package-bundle"
---

# @deepseek-ai/dsh-ze-ctf

English | [中文](README.zh.md)

## Summary

This additive bundle is the Ze Agent profile layer over `dsh-base` and `dsh-web-app`. It mounts `@deepseek-ai/dsh-ctf`, declares `ze-attack-expert`, and selects that preset for new Sessions. It does not ship a custom Client bundle or replace any native DSH screen.

## Table of Contents

- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Model Experience

### Ze profile composition

#### What the model sees

Nothing directly. The `ze-attack-expert` preset and `@deepseek-ai/dsh-ctf` package own their model-visible persona, role instructions, and tool schemas.

#### Token effect

Zero direct tokens from this bundle; its composed preset and service account for their own context.

#### KV Cache effect

The selected preset keeps a stable persona and tool prefix for each created Agent; later bundle edits apply only to newly created or resumed compositions according to the preset registry lifecycle.

## Known Limitations and Deferred Work

- **The bundle expects the Web profile beneath it** — applying it without `dsh-base` and `dsh-web-app` leaves required Host services unavailable and activation fails visibly.

### Dev Note

Keep this bundle additive. CTF business behavior belongs to `@deepseek-ai/dsh-ctf`; native UI behavior remains owned by upstream DSH packages.
