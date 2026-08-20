---
name: ban-evasion
description: Routing around IP/connection-level bans in pentest/CTF — application-layer proxy paths, self-unban from an owned host, source-IP rotation, and pivot-source attacks.
---
# Ban Evasion

A connection-level ban (MySQL ERROR 1129 host block, fail2ban DROP, WAF IP block, TCP timeouts where a service used to answer) blocks YOUR source IP on that door — it does not make the target invulnerable. Route around it instead of waiting or hammering.

## 1. Read the ban correctly first

- Auth-level failure (1045 / 401 / "Permission denied") ≠ ban: credentials are wrong, the path is fine.
- Connection-level failure (1129, RST/timeout on a port that answered before, 403/429 from a WAF) = your source IP is sealed on that door. Confirm with one raw-socket probe, record the seal on the board, then move.

## 2. Application-layer proxy paths (strongest — the server's own IP is never on the list)

- Report/datasource modules that connect server-side (e.g. jmreport `dbKey` datasources, SQL-report query endpoints): the app connects from 127.0.0.1, bypassing the external block entirely.
- SSRF primitives, server-side fetchers, admin "test connection" features: same effect, the request originates from the target.
- Any execution you already hold on the host (webshell, RCE, creds on another door): run the client THERE — the ban list does not contain the host itself.

## 3. Self-unban when you hold execution on the target

If you own a shell/RCE on the machine that banned you, undo the ban from inside:

- MySQL `max_connect_errors`: `mysqladmin -h127.0.0.1 -u<user> -p<pass> flush-hosts` (needs a valid admin cred — looted datasource creds usually qualify).
- fail2ban: `fail2ban-client status` → `fail2ban-client set <jail> unbanip <your-ip>`.
- Firewall: list `iptables -L -n` / `nft list ruleset`, remove the rule that drops you.
This is the single most forgotten move: the RCE that the ban pushed you toward is exactly the tool that lifts the ban.

## 4. Source-IP rotation

- Route the attack through proxy pools, cloud functions, or another egress you control; bans are per source IP.
- Try IPv6 when the service dual-stacks — ban tables are frequently IPv4-only.

## 5. Pivot source

Attack the sealed service from an already-owned internal host (its IP isn't on the list) — run the client on the foothold, or relay through it.

## 6. Patience is a valid tactic

Some bans expire (fail2ban bantime, flush on service restart). Record the seal time, schedule ONE re-probe after a cooldown, and spend the wait on open ground — never burn budget polling a sealed door.
