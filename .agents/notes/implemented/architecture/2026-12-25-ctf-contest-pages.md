# Agent Note: CTF contests have workspace-owned navigation

Status: implemented

English | [中文](2026-12-25-ctf-contest-pages.zh.md)

## Problem

A single connection form also displayed one contest's live state. Changing the form hid that state, and refreshing lost the browser's contest selection. This made platform connection failures difficult to distinguish from question scheduling and environment failures.

## Decision

The connection page creates or loads contests. The Host lists credential-free contest summaries from registered coordinator workspaces without activating Sessions. Each workspace identifies one native main page and platform-named sidebar entry. The detail page owns its state reader and refresh lifetime; leaving it releases polling. Connection drafts stay on the connection page and never enter navigation records.

Environment state and cleanup failures appear beside the question. DAS `none` is an absent allocation requiring an explicit start. Deletion acknowledgement is asynchronous; the adapter confirms absence before returning cleanup success, and the scheduler retains occupancy until cleanup settles.

## Alternatives considered

**One changing dashboard.** This couples navigation to editable connection values and makes multiple contests difficult to distinguish.

**Browser-persisted contest credentials.** This extends credential lifetime and is unnecessary for restoring read-only navigation from Host workspace records.

**Releasing a slot after DELETE acknowledgement.** DAS can still count a deleting target against the account quota, so a replacement can fail immediately.

## Consequences

Browser refresh restores navigation and saved state without reconnecting remote platforms or dispatching models. Host restart still requires a manual remote connection before further platform operations. Cleanup failures visibly retain a slot; unrelated practice or competition environments remain under their owners' control.
