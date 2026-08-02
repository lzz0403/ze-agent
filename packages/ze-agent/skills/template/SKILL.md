---
# TEMPLATE — copy this directory to ~/.ze-agent/skills/<your-skill>/ and
# replace every section with your own tradecraft. ze-agent ships no
# pre-written skill content (§13.7); this file is documentation, not a skill.
name: template
description: Template showing the recommended SKILL.md sections — do not deploy
---

# <skill name>

One line: what class of target/technique this skill covers.

## Checklist

<!-- The ordered procedure you follow, as imperatives an agent can execute.
     Keep steps atomic and observable — each should end in a command whose
     output is evidence for the blackboard. Example shape:

     1. Identify the injection point class (error / blind / time-based).
     2. Confirm with a minimal probe; quote the exact response diff.
     3. Escalate only after confirmation; record every payload tried.
-->

1. ...
2. ...

## Tool-command cheatsheet

<!-- Commands that exist in the attack image (nmap, ffuf, sqlmap, nikto,
     hydra, impacket, john/hashcat, pwntools, ...). One-shot, non-interactive
     only; listeners backgrounded with output redirected to a file, then
     polled. Example shape:

     ffuf -u 'https://TARGET/FUZZ' -w wordlist.txt -mc 200,301 -of json -o ffuf.json
-->

- `...`

## Payload examples

<!-- Concrete, copy-pasteable starting points. Mark clearly which variables
     are per-target substitutions. -->

- `...`

## What looks promising

<!-- Evidence criteria that justify going deeper — the signals you trust.
     Agents use these to decide execute-vs-decompose and to write supported
     claims. Example shape: "a 500 with a stack trace mentioning the driver
     name means error-based extraction is viable." -->

- ...

## Known dead ends

<!-- Approaches you have seen fail against this target class, and why, so
     tree agents do not re-tread them. Run-local dead ends belong on the
     blackboard (dead idea records); this list is your global experience. -->

- ...
