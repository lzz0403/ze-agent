# Ze Agent on DeepSeek Harness

This branch is a full DeepSeek Harness-based rebuild of Ze Agent. It intentionally keeps the upstream Host, agent runtime, persistence, plugin system, and native Web UI as the platform foundation. Ze-specific behavior is additive:

- `packages/ctf/ctf` (`@deepseek-ai/dsh-ctf`) owns question and contest orchestration.
- `packages/bundle/ze-ctf` composes that domain into the native Web application and selects the `ze-attack-expert` preset.
- `pnpm start:ze` starts the native DSH Web UI with the Ze profile.

## Isolated application home

The Ze launcher always maps DSH storage to an independent application home. It
defaults to `~/.zeagent`, so Sessions, settings, credentials, logs, profiles,
and local patches are not shared with another DSH installation. Set
`ZE_AGENT_HOME` before launch to choose a different absolute or relative path.
Ambient `DSH_HOME` is intentionally ignored by this launcher.

## Architecture invariants

1. One question maps to one DSH Workspace and one lead attack-expert Session.
2. The lead and all of its subagents use the exact question workspace root. Ze Agent creates no worktrees or per-agent directories.
3. Contest mode uses the current root Session as the overall coordinator and creates one attack-expert Session per manifest question.
4. Attack experts delegate through native DSH subagents and Agent Team shared tasks.
5. Native DSH UI surfaces remain authoritative; Ze Agent does not maintain a parallel Web application.

## Upstream pin

- Repository: <https://github.com/deepseek-ai/deepseek-harness.git>
- Imported commit: `da0d9842537f4ce472691d53ad9467eaa5a0b0a8`

Future upstream updates should be merged as explicit pin changes, with the Ze packages kept additive wherever DSH extension points allow it.
