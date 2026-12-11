# ze-agent Dev4

Dev4 uses one durable workspace and one attack-expert coordinator for every question. The expert creates focused subagents when needed. Every agent in a question runs directly from the same question root.

## Architecture

```text
Solve mode ───────────────┐
                         ├─ QuestionManager ─ QuestionUnit ─ Attack expert ─ Subagents
Contest platform ─ Coordinator ┘                    └─ one shared workspace root
```

The contest coordinator discovers questions, starts one `QuestionUnit` per question, limits question-level concurrency, aggregates status, and submits verified flags. It does not schedule work inside a question.

The complete component, lifecycle, persistence, concurrency, and recovery design is in [docs/architecture.md](docs/architecture.md).

## Run

```powershell
$env:DEEPSEEK_API_KEY = "..."
$env:DEEPSEEK_BASE_URL = "https://api.deepseek.com"
$env:DEEPSEEK_MODEL = "deepseek-flash"

npm --prefix packages/ze-agent run build
node packages/ze-agent/dist/cli.js serve --workspace D:\ctf\questions
```

The default control-plane address is `http://127.0.0.1:4318`.

## Workspace

```text
questions/<question-id>/
  attachments/
  scripts/
  evidence/
  artifacts/
  .agent/
    question.json
    state.json
    events.jsonl
    sessions/
```

`.agent` holds durable control state. All expert and subagent file and shell tools use `questions/<question-id>` as their current working directory.
