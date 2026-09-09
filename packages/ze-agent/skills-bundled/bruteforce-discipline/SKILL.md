---
name: bruteforce-discipline
description: Credential-attack discipline for pentest/CTF — brute force as last resort, attempt budgets, rate limiting, and lockout-signal recognition so the campaign never seals its own doors.
---
# Brute-Force Discipline

Credential guessing is the loudest, most fragile attack on the board. One careless hydra run can seal a door for the whole forest (MySQL `max_connect_errors` → ERROR 1129 host block, SSH `MaxAuthTries` + fail2ban, web login throttles, account lockouts). Work so that never happens.

**The engine gates these tools now**: hydra/medusa/ncrack/patator/crowbar, ffuf/wfuzz/gobuster/feroxbuster/dirb/dirsearch, sqlmap, flooding tools, and masscan pause for operator authorization before they execute. Plan for that latency — stage everything else first so the authorized run is the right one, and never retry a denied class against the same target (the gate auto-denies repeats).

## Order of attack — brute force is the LAST resort

1. Config/datasource leaks (app configs, report datasources, backups, git), default credentials, and credential reuse from facts already on the board.
2. Known-vulnerability paths that bypass authentication entirely.
3. Focused guessing: a handful (≤10) of evidence-backed candidates per principal.
4. Only then, a real wordlist run — bounded and slow, per the budget below.

## Budget and rate

- Per service, fix an attempt budget BEFORE starting (MySQL/SSH: ≤20 per principal is typical; web forms: watch the throttle). When the budget is spent, stop and file what you tried.
- Rate-limit: `-t 1` (one thread), 1–5s between attempts with jitter. Parallel full-speed brute force is what trips `max_connect_errors`.
- Prefer SPRAYING (one password across many users) over BRUTING (many passwords against one user): lockout counters usually trip per principal or per connection error, and spraying trips them far slower.

## Lockout-signal recognition — watch every reply

- Auth-failure replies (MySQL 1045, HTTP 401, SSH "Permission denied") are SAFE to keep pacing against.
- The moment the error CLASS changes — MySQL 1129 ("Host blocked"), TCP connect timeouts where a service used to answer, HTTP 403/429, "account locked" — STOP immediately. That is a connection-level or account-level seal, not a wrong password.
- Record the seal on the board as a finding (which door, which signal, when), so siblings don't hammer a sealed door and the forest knows the ground changed.
- Before any large run, spend a few deliberate failures to learn the policy (how many errors before the class changes); size the run to stay under it.

## When a door seals

Do not keep hammering. Switch to `ban-evasion`: route around the block through the application layer, an already-owned host, or a fresh source IP — or wait out expiring bans.
