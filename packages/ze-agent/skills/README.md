# ze-agent skills — the user's tradecraft library

Skills are **your own** reusable tradecraft. ze-agent ships only this format
guide and the commented `template/SKILL.md` — it never ships pre-written
skill content (architecture doc §13.7).

The three knowledge layers are kept strictly separate:

- **prompts** = behavior rules (how agents act),
- **the blackboard** = case facts (what this run observed),
- **skills** = reusable tradecraft (how you, the author, attack a class of
  target). Write them once, reuse them across runs.

## Where skills live

Put your library at `~/.ze-agent/skills/` — one directory per skill, each
containing a `SKILL.md`:

```text
~/.ze-agent/skills/
  web-sqli/SKILL.md
  web-sqli/payloads.txt          # attachments live beside SKILL.md
  ad-kerberoast/SKILL.md
```

The intake discovers this directory at the start of every run and lists what
it found. Nothing is injected into prompts up front: the system prompt shows
only each skill's `name` + `description` (progressive disclosure), and an
agent pulls a full body on demand with the `load_skill(name)` tool. Unloaded
skills cost no context.

## Format (pi-native)

```markdown
---
name: web-sqli            # must match the directory name exactly
description: When and why to use this skill — this line is what agents see
disable-model-invocation: false   # optional; true hides it from listings
---

Body: your checklist, cheatsheet, payload examples, criteria, dead ends.
```

Rules enforced by the loader:

- `name`: lowercase `a-z`, `0-9`, hyphens; max 64 chars; must equal the
  parent directory name.
- `description`: required, max 1024 chars. Write it as a routing hint —
  agents decide whether to load the body from this line alone.
- Attachments (wordlists, cheatsheets) sit next to `SKILL.md` and are
  referenced **relative to the skill directory**.

## What to put in the body

The template (`template/SKILL.md`) walks through the recommended sections:

1. **Checklist** — the ordered procedure you actually follow.
2. **Tool-command cheatsheet** — commands that exist in the attack image
   (nmap, ffuf, sqlmap, nikto, hydra, impacket, john/hashcat, pwntools, …).
   Agents run them via `bash`; one-shot and non-interactive only.
3. **Payload examples** — concrete, copy-pasteable starting points.
4. **What looks promising** — evidence criteria that justify going deeper.
5. **Known dead ends** — approaches you have seen fail, so tree agents do
   not re-tread them (the blackboard's dead-idea list covers run-local dead
   ends; this section covers your global ones).

Keep bodies focused: a skill is loaded into an agent's context whole, so
prefer several small skills over one monolith.
