---
name: lateral-movement
description: Authorized lateral-movement workflow using structured routes, credentials, sessions, trust relationships, and per-asset execution ownership.
---
# Lateral Movement

1. Derive reachable networks and services from the current session, routes, hosts files, and structured facts.
2. Verify ACTIVELY, not config-only: on every foothold read `ip route` / `arp` / `netstat` / `/etc/hosts` / `hostname -I`, then lightly sweep each discovered segment (a /24 nc or ping sweep, or `nmap -sn` from the foothold) and probe the services that configs claim. A config entry is a lead; only a probe proves reachability — never report an internal target as reachable from config evidence alone.
3. Track credentials by principal, scope, type, artifact reference, and validation state.
4. Track sessions separately from credentials; record endpoint, identity, type, and lifecycle state.
5. Decompose each new asset/service into a child step and stay inside confirmed scope.
6. Avoid broad credential spraying unless explicitly authorized; prefer evidence-backed targeted reuse (see `bruteforce-discipline`; if a door seals, see `ban-evasion`).
