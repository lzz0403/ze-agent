/**
 * pi.ts — P0.3 API surface inventory (architecture doc §16/P0.3, §13.2).
 *
 * The CTF engine imports pi APIs ONLY through this module. Upstream drift in
 * `@earendil-works/pi-agent-core` / `@earendil-works/pi-ai` surfaces here in
 * one file instead of across the engine. `packages/agent` and `packages/ai`
 * are never edited (§13.1 rule 1).
 *
 * Pinned surface (verified against pi-agent-core 0.83.0 / pi-ai 0.83.0):
 *
 * - AgentHarness        class, packages/agent/src/harness/agent-harness.ts:173
 * - Session             interface, harness/session/session.ts:215 (never
 *                       constructed directly; obtained via repository.create)
 * - "JsonlStore"        = createJsonlSessionStore({ fs, sessionsRoot }),
 *                       harness/session/jsonl-store.ts:438. The `fs` argument
 *                       is satisfied by NodeExecutionEnv (it implements the
 *                       FileSystem interface, harness/types.ts:291).
 * - "MemoryStore"       = createInMemorySessionStore(),
 *                       harness/session/memory-store.ts:132
 * - tool factories      createBashTool / createReadTool / createWriteTool /
 *                       createEditTool, harness/tools/*.ts (no cwd option —
 *                       cwd comes from toolContext.env = NodeExecutionEnv)
 * - Models/Model        createModels() (pi-ai root, models.ts:529) +
 *                       createProvider (models.ts:556) + per-API lazy streams
 *                       (api/anthropic-messages.lazy.ts). NOTE:
 *                       builtinProvider() factories import
 *                       the generated model catalog (providers/data/*.json),
 *                       which is NOT committed; engines without catalog access
 *                       must hand-build Model objects and register a
 *                       createProvider() provider (see scripts/spike-harness.ts).
 * - TypeBox             `typebox` 1.3.7, imported as { Type, Static, TSchema }
 *
 * Resolution note: at dev time these bare specifiers resolve to TypeScript
 * sources via the repo-root tsconfig `paths` (pi-main/tsconfig.json); after
 * `npm run build` they resolve to dist. Both paths must keep working.
 */

// ---------------------------------------------------------------------------
// Harness core (packages/agent → @earendil-works/pi-agent-core)
// ---------------------------------------------------------------------------

// Hooks — the isolation and structured-output enforcement points (§12.1):
// - "tool_call"   → { block, reason }     deny file access under .ctf/ (§14.4)
// - "tool_result" → { terminate: true }   capture submit_turn_result details
// - "context"     → { messages }          per-call projection refresh
// Tool results (custom tool implementations, e.g. submit_turn_result).
// TextContent/ImageContent live in pi-ai's shared message types, below.
// Skills (§13.7) — user-authored tradecraft library: one directory per skill
// containing SKILL.md (frontmatter name/description). loadSourcedSkills tags
// every loaded skill with its provenance; F3 wires the load_skill tool.
export type {
	AgentHarnessEvent,
	AgentHarnessOptions,
	AgentHarnessStreamOptions,
	AgentHarnessTool,
	AgentToolResult,
	ContextEvent,
	ContextResult,
	// ExecutionEnv/Shell + Result plumbing — the tool-worker layer (ctf/tool-worker/)
	// wraps NodeExecutionEnv and needs these exact shapes to stay drop-in.
	ExecutionEnv,
	FileError,
	InMemorySessionCreateOptions,
	JsonlSessionStoreFileSystem,
	JsonlSessionStoreOptions,
	// turn mechanics
	QueueMode,
	Result,
	Session,
	SessionStore,
	ShellExecOptions,
	Skill,
	SkillDiagnostic,
	ThinkingLevel,
	ToolCallEvent,
	ToolCallResult,
	ToolResultEvent,
	ToolResultPatch,
} from "@earendil-works/pi-agent-core";
// Built-in tool factories (tool gating happens via AgentHarness options
// `activeToolNames`, not by editing the tools)
// Sessions — "Session" (doc §13.2/P0.3) is an interface obtained from a
// repository over a store; stores are factories, not classes.
export {
	AgentHarness,
	AgentHarnessError,
	createBashTool,
	createEditTool,
	createInMemorySessionStore,
	createJsonlSessionStore,
	createReadTool,
	createSessionRepository,
	createWriteTool,
	ExecutionError,
	// ExecutionError + ok/err — the Result constructors the tool-worker layer
	// returns from its Shell.exec adaptation.
	err,
	loadSourcedSkills,
	ok,
} from "@earendil-works/pi-agent-core";
// Node execution environment — implements both ExecutionEnv (tool cwd/env)
// and FileSystem (jsonl session store backend). Published on the ./node
// subpath (dev-time source resolution is pinned in the repo-root tsconfig
// `paths`, which upstream only maps extensionlessly — unresolvable under
// NodeNext — so the fork adds the explicit `/node` entry there).
export { NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";

// ---------------------------------------------------------------------------
// Models (packages/ai → @earendil-works/pi-ai)
// ---------------------------------------------------------------------------

export type {
	Api,
	ApiKeyAuth,
	AssistantMessage,
	AuthResult,
	FetchFunction,
	ImageContent,
	Model,
	ModelCost,
	Models,
	MutableModels,
	Provider,
	ProviderHeaders,
	ProviderStreams,
	SimpleStreamOptions,
	TextContent,
	Usage,
} from "@earendil-works/pi-ai";
// Event streams for hand-rolled local providers (scripted models in tests).
// Offline scripted models for engine tests (the repo's own harness-test recipe,
// packages/ai/src/providers/faux.ts): queue AssistantMessage steps per provider.
export {
	createAssistantMessageEventStream,
	createModels,
	createProvider,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai";
// Wire protocol for Anthropic-compatible endpoints (lazy — no catalog data
// import, works without the generated providers/data/*.json files).
export { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
// Wire protocol for OpenAI chat/completions-compatible endpoints (same lazy
// pattern; DeepSeek/OpenRouter/vLLM/OneAPI-style third-party endpoints).
export { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
// OpenCode Go is a mixed-protocol provider. Its generated catalog selects the
// correct wire API per model, while ze-agent adds the Go-specific session
// identity headers in run.ts.
export { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
export { OPENCODE_GO_MODELS } from "@earendil-works/pi-ai/providers/opencode-go.models";

// ---------------------------------------------------------------------------
// TypeBox (output contract schemas, §14.12)
// ---------------------------------------------------------------------------

export type { Static, TSchema } from "typebox";
export { Type } from "typebox";
// Validation of untrusted turn output (§17: agent output is validated field
// by field). typebox 1.x moved runtime checking to the Value submodule.
export { Value } from "typebox/value";
