---
name: lateral-movement
description: Authorized lateral-movement workflow using structured routes, credentials, sessions, trust relationships, and per-asset execution ownership.
---
# Lateral Movement

1. Derive reachable networks and services from the current session, routes, hosts files, and structured facts.
2. Track credentials by principal, scope, type, artifact reference, and validation state.
3. Track sessions separately from credentials; record endpoint, identity, type, and lifecycle state.
4. Decompose each new asset/service into a child step and stay inside confirmed scope.
5. Avoid broad credential spraying unless explicitly authorized; prefer evidence-backed targeted reuse.
