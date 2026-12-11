# @deepseek-ai/dsh-client-ui-ctf

English | [中文](README.zh.md)

Dedicated native DeepSeek Harness Web page for platform-backed CTF contests.

Select a registered platform, choose the coordinator workspace, and click **Sync challenges**. The Host adapter reads the current attempt, returns a credential-free preview, and starts or resumes one coordinator plus one attack-expert Session per challenge. No hand-written JSON or manifest path is required.

Cyber Arena credentials stay behind the Host boundary. The browser receives only readiness, missing environment-variable names, challenge metadata, and contest status. A generated `.ze-contest-manifest.json` remains in the coordinator workspace for recovery and audit.

The platform selector is dynamic: any future discoverable adapter registered with `ctx.zeCtf.registerPlatform()` appears without creating another contest page.

The page uses DSH's native layout, menus, buttons, status primitives, Session navigation, and responsive behavior.

## Model Experience

### Contest launch

#### What the model sees

Starting a contest creates one coordinator task with contest metadata and one scoped initial task per challenge. The coordinator receives its normal `contest_status` workflow; platform credentials and browser-only preview state are not model-visible.

#### Token effect

The initial coordinator and challenge tasks add input tokens once. Syncing, previewing, loading, or refreshing the browser page adds no model tokens.

#### KV Cache effect

Stable coordinator and attack-expert role instructions remain reusable prefixes. Contest titles, challenge metadata, and workspace paths vary after those prefixes.

## Known Limitations and Deferred Work

- Platform environment variables must be injected before the Host starts.
- Browser status refresh is explicit rather than streamed.
- An existing coordinator workspace stays associated with its original contest and platform.
