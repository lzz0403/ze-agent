# ze-agent Dev4 architecture

## System shape

```mermaid
flowchart TB
    Web[Web control plane] --> Solve[Solve mode]
    Web --> Contest[Contest mode]

    Solve --> Manager[QuestionManager]
    Contest --> Coordinator[ContestCoordinator]
    Coordinator --> Manager

    Manager --> UnitA[QuestionUnit A]
    Manager --> UnitB[QuestionUnit B]

    subgraph Unit[One QuestionUnit]
        Expert[Attack expert]
        Expert --> Sub1[Subagent]
        Expert --> Sub2[Subagent]
        Expert --> State[Question state]

        Expert --> Root[Question workspace root]
        Sub1 --> Root
        Sub2 --> Root
    end

    UnitA --> Unit
    UnitB --> Unit

    Expert --> Runtime[Pi Agent runtime]
    Sub1 --> Runtime
    Sub2 --> Runtime
    Runtime --> DeepSeek[DeepSeek API]
    Runtime --> Tools[Shell and file tools]
```

## Ownership

`QuestionManager` owns the registry of durable question units. It creates each question directory once and restores existing units when the process starts.

`QuestionUnit` owns one question state machine, one attack-expert session, its subagent records, verified flags, and its event stream. State mutations are serialized before an atomic snapshot is written.

The attack expert owns all task decomposition inside a question. A `delegate_task` call starts a focused subagent and waits for its result. The expert integrates the result and remains the only coordinator for that question.

Every runtime request receives the same `QuestionMetadata.workspace` path. Expert and subagent JSONL headers therefore contain the same `cwd`. No agent-level workspace allocator exists in Dev4.

`ContestCoordinator` owns platform-level concurrency and Flag submission. It discovers questions and creates ordinary `QuestionUnit` instances. It does not schedule subagents or modify question files.

## Question state machine

```mermaid
stateDiagram-v2
    [*] --> created
    created --> running: start
    waiting --> running: continue
    stopped --> running: restart
    failed --> running: retry
    running --> waiting: expert turn ends
    running --> completed: complete_question
    running --> failed: runtime failure
    running --> stopped: operator stop
    waiting --> stopped: operator stop
```

A question admits one active expert turn. The expert session ID is persisted before the model request begins, allowing stop and later resume to address the durable session correctly.

## Durable layout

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

`question.json` is immutable question identity and input metadata. `state.json` is the latest recoverable snapshot. `events.jsonl` records lifecycle and coarse runtime events. Token-level updates are omitted to control disk growth. `sessions` contains the expert and subagent conversations.

## Concurrency invariants

- Concurrent creation of the same question resolves to one `QuestionUnit`.
- A question accepts one active expert turn.
- Question state writes execute in revision order.
- Each subagent receives a unique session and shares the question root.
- Contest concurrency applies between questions.
- Task concurrency inside a question is controlled by the attack expert.

## Recovery

On restart, `QuestionManager.load` discovers directories containing `.agent/question.json`, reads the latest state snapshot, restores event sequence numbers, and reopens the expert session on the next turn. A runtime failure is persisted as `failed`, allowing a later start to retry from the same expert session.
