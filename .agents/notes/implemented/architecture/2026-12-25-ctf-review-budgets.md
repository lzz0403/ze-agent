# Agent Note: CTF budget thresholds request coordinator review

Status: implemented

English | [中文](2026-12-25-ctf-review-budgets.zh.md)

## Problem

Fast tool loops exhausted fixed call allowances before useful investigation. Slow tool operations exhausted time with few steps. Treating either threshold as failure discarded useful environments, while giving an expert unlimited extensions based on its own claims offered no independent judgment.

## Decision

The [Host scheduler](../../../../packages/ctf/ctf/src/scheduler.ts) owns durable shared accounting and admission. Thresholds freeze new steps and create a serialized review lease. The coordinator owns the evidence-based continue, pause, or reassign decision through the [review broker](../../../../packages/ctf/ctf/src/coordinator-review.ts). Only the owning coordinator and current lease may decide. Compact reports and bounded reported-file excerpts supply evidence without copying expert histories.

Review waiting does not consume question active time. Early step review retains remaining phase time; expired windows receive another configured phase after approval. Parents and children share wall time and native steps; provider attempts remain separate diagnostics. Review failure retains resources and occupancy until retry or explicit operator release. Explicit emergency caps remain optional.

After verified completion, durable scheduler state prevents new execution steps. Shared owner-stop events cancel background work before settlement checks and environment release. Completion retains visible Sessions instead of conflating execution shutdown with Workspace archival.

## Alternatives considered

- Fixed request caps stop fast loops too early and measure retries rather than useful work.
- Expert-only extensions have no independent assessment of remaining work.
- Closing environments before review destroys the state needed to assess continuation.
- Reading the full expert transcript increases context costs; bounded evidence keeps review input focused.

## Consequences

A failed review can occupy a slot until an operator intervenes, so diagnostics and recovery actions are required. Evidence novelty is only a heuristic, not proof of semantic progress. Durable version 2 journals preserve cumulative use across reassignment and migrate legacy requests without inventing historical steps. Native compaction still owns conversation length; review policy alone does not cap token cost.
