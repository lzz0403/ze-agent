---
name: privilege-escalation
description: Authorized Linux/Unix privilege-escalation enumeration and proof workflow after a foothold, with credential hygiene and non-destructive validation.
---
# Privilege Escalation

1. Record current identity, groups, host, kernel, environment, and session type.
2. Enumerate sudo, SUID/SGID, capabilities, services, cron, writable paths, containers, and exposed secrets.
3. Create credential facts with artifact references only; never place raw secrets in shared facts.
4. Validate one escalation primitive at a time and preserve pre/post identity evidence.
5. Publish root/system access only after fresh `id`/equivalent proof.
