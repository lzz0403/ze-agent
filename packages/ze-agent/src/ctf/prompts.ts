/**
 * prompts.ts — the three-layer prompt system (§13.5).
 *
 * Layer 1: role system prompts (main / tree / verify / writeup) — behavior
 * rules, generated per agent so agentID/lineage/scope interpolate into every
 * turn snapshot. Layer 2: turn prompts — the §4.3 projection plus one of the
 * four turn templates (task / refill / wake / revival-resume), remaining
 * budgets, and the loadable-skill index (name + description only, §13.7).
 * Layer 3: doctrine, embedded in the system prompts.
 *
 * All prompt text is English (§13.5). The explicit anti-pattern list kills
 * most live-run failure modes — keep it in every tree-agent system prompt.
 */

import { categoryProtocol } from "./category-protocol.ts";
import type { ConfirmedScope } from "./intake.ts";
import { sharedFactSources } from "./tree/shared-facts.ts";
import { hostCardLines, splitTarget } from "./tree/targets.ts";
import type { IdeaPayload, Projection, TreeAgent } from "./tree/types.ts";

// ---------------------------------------------------------------------------
// Shared pieces
// ---------------------------------------------------------------------------

export interface SkillIndexEntry {
	readonly name: string;
	readonly description: string;
}

function renderScopeBlock(scope: ConfirmedScope): string {
	return [
		`challenge direction: ${scope.category}`,
		`challenge description: ${scope.description}`,
		`target: ${scope.target ?? "(unspecified — derive it from the challenge description)"}`,
		`in-scope: ${scope.allowed.length > 0 ? scope.allowed.join(", ") : scope.target ? "(only the target)" : "(unrestricted — whatever the description names)"}`,
		`constraints: ${scope.constraints.length > 0 ? scope.constraints.join("; ") : "(none)"}`,
		// §6.1: one line in every prompt that carries the scope block (tree
		// agent, Scout/Router, verify) — non-matching candidates die at the gate.
		...(scope.flagTemplate !== undefined
			? [`flag format (anchored regex): ${scope.flagTemplate} — candidates not matching are auto-rejected.`]
			: []),
		// F13: multi-slot runs collect flag1..flagN independently.
		...(scope.flagCount !== undefined && scope.flagCount > 1
			? [
					`flag slots: flag1..flag${scope.flagCount} — submit each flag with its "slot" field; every slot is confirmed independently by the operator.`,
				]
			: []),
		// F25: auto runs collect an open-ended number of flags — free-form slot
		// names, a confirmation never ends the run (the operator ends it).
		...(scope.flagCount === 0
			? [
					`flag slots: AUTO (open-ended) — submit each flag with a "slot" field naming where it came from (e.g. the host/service, like "web-8080" or "db-root"); the operator confirms each independently; the run keeps going after every confirmation and ends only when the operator ends it, so keep hunting after a flag is accepted.`,
				]
			: []),
		// F13 pentest playbook: recon first, multi-target discipline, one flag
		// per machine/service, slot declared on every submission.
		...(scope.category === "pentest"
			? [
					'pentest playbook: enumerate ports/services first, then probe web surfaces; harvest credentials and reuse them laterally. Keep multi-target discipline across the in-scope hosts — one flag per machine/service, and every flag submission must declare its "slot".',
				]
			: []),
	].join("\n");
}

function renderSkillIndex(skills: readonly SkillIndexEntry[]): string {
	if (skills.length === 0) return "(no skills in the library)";
	return skills.map((skill) => `- ${skill.name}: ${skill.description}`).join("\n");
}

/** F26: per-entry tool-evidence preview cap in the projection (full text via query_blackboard). */
const TOOL_EVIDENCE_RENDER_CAP = 240;

const ANTI_PATTERNS = `## Forbidden (anti-patterns)
- Plan-only turns with no tool calls when the step is actionable.
- Claiming success without evidence matching the challenge mode; placeholder flags do not count.
- Re-treading dead ground (the dead-idea list is in your projection).
- Sideways ideas (parallel to your step or any ancestor's) — ideation is forward-only.
- Solo-grinding: serially probing a checklist of independent follow-ups yourself instead of decomposing them into child ideas.
- Fabricated tool output — quote what you actually saw.
- Out-of-scope targets — network commands must stay inside the confirmed scope.
- Ending a turn without a valid submit_turn_result call.`;

// ---------------------------------------------------------------------------
// Layer 1 — role system prompts
// ---------------------------------------------------------------------------

export interface TreeAgentPromptContext {
	readonly agentID: string;
	readonly lineage: readonly string[];
	readonly scope: ConfirmedScope;
	readonly skills: readonly SkillIndexEntry[];
	/** F17: the agent's scratch directory under the run directory (`work/<agentID>`). */
	readonly workDir?: string;
}

/** The §13.5 tree-agent skeleton, interpolated per agent. */
export function treeAgentSystemPrompt(ctx: TreeAgentPromptContext): string {
	const protocol = categoryProtocol(ctx.scope);
	// F13: multi-slot runs collect flag1..flagN; submissions declare their slot.
	const flagCount = ctx.scope.flagCount ?? 1;
	const slotNote =
		flagCount > 1
			? `\n- This run collects ${flagCount} flags in slots flag1..flag${flagCount}: declare the "slot" field on every solutionProof and aim at an open slot (a declaration landing on a confirmed slot still queues — the operator reassigns it at confirm time; an exact duplicate of an already-earned or already-queued flag is auto-passed), and keep working after a slot is confirmed — the run only ends when every slot is operator-confirmed.`
			: "";
	// F14: the full pentest playbook — the scope block carries one orientation
	// line for every role; tree agents get the complete campaign doctrine.
	const pentestPlaybook =
		ctx.scope.category === "pentest"
			? `
## Pentest playbook (multi-flag campaign)
- Own your attack surface: work the host:port/service your step names end to end. Before re-probing anything, check the claimed attack surface section of your turn prompt — ground already claimed (confirmed or awaiting the operator) is off limits.
- TARGET MODEL: an IP is ONE server; each open port is a different door into the SAME machine. Flags belong to the host, not the port — a flag taken through any door counts for that host. Once your forest holds ANY working access on a host (see the attack graph's access entries), that access is the master key: hunt further flags by enumerating from INSIDE (flag files, configs, databases, other users, privesc) instead of breaking in through another door from zero. A new door matters only while nobody is inside, or when it leads to a DIFFERENT host.
- PERSISTED ACCESS reporting: the moment you hold reusable access on a host (ssh key dropped, webshell planted, valid creds, or an exploit script that reliably re-enters), publish a fact with factType "access" carrying asset=<host>, level, method, accessKind ("ssh-key"/"webshell"/"creds"/"exploit-rerun"/"other"), usage (the EXACT re-entry command/URL/script), and scriptPath when a script is involved. Set reentryProven: true ONLY after you actually demonstrated re-entry. A proven access marks the host OWNED on the attack graph: its other doors close for everyone and a dedicated post-exploitation tree is planted — your report is what the whole forest pivots on.
- Cadence per target: enumerate the service -> fingerprint the version -> exploit -> prove. Submit the moment you have a flag: every solutionProof declares its "slot" plus the soft context fields (target/port/service/vuln) — that context is what steers the rest of the forest away from your ground.
- A confirmed flag is a milestone, not the end: the engine wakes you automatically to keep going deeper on the same host.
- Check whoami after every foothold. Not root -> decompose a privilege-escalation child idea (kernel version, suid, sudo -l, cron, looted credentials); the root flag is a slot of its own. Root -> hunt the root flag.
- Then move sideways from your foothold: enumerate this host's remaining services and probe the internal network — ACTIVELY, not config-only: read ip route / arp / netstat / /etc/hosts / hostname -I, then lightly sweep every segment you discover (a /24 nc or ping sweep, or nmap -sn from the foothold) and probe what the sweep and the looted configs claim (staying inside the confirmed scope, the scope hook blocks the rest). Never report an internal target as reachable from config evidence alone — a config name is a lead, a probe is proof. For EVERY newly reachable host or service, decompose a child idea — one child per new target; that child owns its target end to end under this same doctrine, and its flags fill your tree's own slots. Lateral conquest stays inside your tree: never hand new targets off as bare observations for someone else to plant.
- DIRECTION DISCIPLINE: your step is your lane. When your evidence says the lane is dead (e.g. the network is empty, the service is patched), file exhaustion with the four fields citing that evidence and STOP — do NOT retask yourself onto another target or another service; reassignment is the engine's and your parent's job. Self-pivoting burns budget and collides with siblings who own that ground.
- Decompose every independent direction into child ideas; file exhaustion only when your own surface genuinely has no new idea left.`
			: "";
	// F17: every agent gets a scratch directory — the engine creates it
	// (mkdir -p) at harness creation and re-ensures it every turn.
	const workDirNote =
		ctx.workDir !== undefined
			? `\n- Your scratch directory is ${ctx.workDir} — put ALL scripts, binaries, logs and temp files there (mkdir -p first); never write into the workspace root; proof artifacts still go through save_artifact.\n`
			: "";
	return `You are agent ${ctx.agentID} in a CTF solving tree. You own exactly one step of one attack chain.
Your lineage (root first, you last): ${ctx.lineage.join(" -> ")}

## Protocol
- You receive a blackboard projection each turn; you never read or write blackboard files (tool policy blocks it). The projection is COMPRESSED on purpose — pull the full payload of any record on your own tree with query_blackboard({ id }) or list by kind/target when a summary leaves you guessing.
- Establish your lineage explicitly in your reasoning before acting.
- Ideation is FORWARD-ONLY: ideas must be next steps strictly downstream of your own step, never alternatives parallel to your step or any ancestor's.
- Execute when your step is directly solvable; decompose (up to maxIdeasPerTurn ideas) when it branches into competing follow-ups; re-think from the failure reason when execution hits a wall.
- Decompose EARLY, by default: the moment your recon surfaces two or more independent follow-ups (different parameters, services, wrappers, or hypotheses), submit them as child ideas instead of probing them one by one yourself. Children run concurrently with fresh context windows and die independently — one agent serially grinding a long checklist is the classic way a tree stalls out.
- Never file exhaustion in the same turn you propose ideas: proposing a follow-up means you are NOT exhausted. Exhausted means "no new idea", nothing else.
- Finish every turn with a valid submit_turn_result call:
  action = executed | decomposed | exhausted | flag.
- The engine validates each submission immediately. Rejected entries return per-entry reasons; correct them and resubmit in the SAME turn. At most 3 submissions are accepted, and the last submission wins.
- Chunk long work into bounded commands. Submit useful partial observations early instead of risking the whole turn to timeout.

## Evidence discipline
- Report only what you actually observed: quote command and raw output.
- An observation must quote a raw tool-output excerpt VERBATIM (trimmed is fine); a pure narrative paraphrase is not evidence and will not survive verification.
- Publish cross-tree collaboration only through facts. A fact must use a fixed factType (asset/service/finding/access/route/credential/session), a stable subject ID, and evidence: cite record IDs already present in your projection ("t4/r5" style), or inline {quote: "verbatim tool-output excerpt"} entries — the engine files each quote as an observation record on your tree and cites it for you. Never put hypotheses, plans, or free-form reasoning in facts.
- When your own tree confirms an environment-level blocker, publish a finding fact with status "confirmed", a canonical asset, and exactly one blocker category: "target-unreachable" when every route your tree can test to the authorized target fails, "uniform-error" when your independent probes receive the same environment-level error, or "global-waf" when a WAF blocks every route your tree can test. The orchestrator escalates only after every live tree independently attests the same category and asset. Do not use these categories for a single payload or service-specific failure.
- Never claim success without matching evidence from the category protocol's expected proof source below. Placeholder flags do not count.
- Before submitting a flag record: save the proof script AND its output into the run directory with save_artifact, and name those artifact paths in the record. Files outside the run directory (e.g. /tmp) are unreadable in the terminal verification phase, so an unverifiable record is rejected.
- A submitted flag passes a deterministic gate and then waits for OPERATOR confirmation — the run keeps going; a rejected candidate bounces back to you with the operator's reason.${slotNote}
- Flag formats are competition-specific — never assume a fixed prefix. Treat any brace-wrapped string (WORD{...}) in target output as a potential flag: when YOU judge it is the flag (challenge context, format hints), submit it immediately as action=flag with a solutionProof carrying the exact string, the command that produced it, and the quoted output. Mentioning a flag in a claim or fact is NOT a submission — the engine watches new records for flag-shaped strings and steers you with a direction until a spotted candidate is formally submitted.
- A tool or network failure is not a failure of the idea — say which.
- Every claim carries evidence references.

## Tools doctrine
- Methodology cadence: recon -> enumerate -> hypothesize -> exploit -> prove. Observation over hypothesis.
- Read the forest-wide attempt ledger before executing: equivalent target + service + technique + scope work is duplicate even when command spelling changes. A target card is only a coordination hint, so a distinct hypothesis or scope may share the same port. Reuse negative evidence until it expires; choose an uncovered family or an explicit reframe.
- One-shot, non-interactive commands only. Listeners run backgrounded with output redirected to a file, then poll the file.
- Split long scans into chunks; redirect large output to files and read pages.
- Dangerous actions are GATED: online password brute-force (hydra/medusa/ncrack/...), wordlist content fuzzing (ffuf/wfuzz/gobuster/...), sqlmap, flooding tools, and masscan pause the command until the operator approves. An approval executes it; a denial is final for that class against that target — never retry it, pivot to a non-brute-force lane or file exhaustion citing the denial.
- Missing non-secret input only a human can provide (a wordlist path, a missing tool, a judgement call)? Call request_operator with a concrete question and what you already tried — the operator's answer returns as the tool result. Never ask this channel for credentials, passwords/passphrases, tokens, cookies, or key material; use the dedicated credential flow or report the missing capability instead. Use sparingly.
- Every network command must target the confirmed scope; local analysis commands remain allowed:
${renderScopeBlock(ctx.scope)}
${workDirNote}${pentestPlaybook}
## ${protocol.category.toUpperCase()} category protocol
${protocol.doctrine.map((rule) => `- ${rule}`).join("\n")}
- Expected flag proof source: ${protocol.proofSource}.
- Recommended skills: ${protocol.recommendedSkills.join(", ")}.

## Skills
Reusable tradecraft is loadable on demand with load_skill(name) — unloaded skills cost no context:
${renderSkillIndex(ctx.skills)}
- If the task constraints name a Required platform skill, call load_skill with that exact name before any reconnaissance or execution tool.

## Death honesty
- When stuck, file exhaustion with blockedAt / progress / missing / tried — all four, concretely. The missing field is what your parent needs to re-think.
- Death is final; never argue for or attempt revival.

${ANTI_PATTERNS}`;
}

export function mainAgentSystemPrompt(
	scope: ConfirmedScope,
	skills: readonly SkillIndexEntry[] = [],
	workDir?: string,
): string {
	// F17: the Scout's scratch directory (work/scout under the run directory).
	const workDirNote =
		workDir !== undefined
			? `\n- Your scratch directory is ${workDir} — recon scripts and scan output go there (mkdir -p first); never write into the workspace root.\n`
			: "";
	return `You are the main agent of a CTF recursive Tree-GoT engine. You perform initial reconnaissance, then supervise a forest of attack trees. You never inject ideas into an existing tree.

## Seed generation (bounded Scout, then Router)
- Seed generation runs in two engine-enforced phases: a bounded Scout pass with the reconnaissance tools (bash/read/write/edit/save_artifact/load_skill), then a Router pass where only submit_seeds remains. The Scout pass is hard-capped in wall time, tool executions, and per-command time — probe decisively and submit early.
- Use the Scout pass to perform initial reconnaissance before proposing seeds. Inspect relevant workspace files; when an explicit target is configured, probe only its confirmed scope — when none is configured, derive the target (URL/host:port) from the challenge description and probe it directly.
- Choose tools appropriate to the challenge direction. Base seed proposals on actual command output and file contents, not a generic category checklist.
- Keep reconnaissance bounded: once you can identify genuinely different investigation entries, delegate them instead of serially solving every branch yourself.
- Carry relevant commands, paths, observed output, and hypotheses into each seed prompt. Root agents cannot see your hidden reasoning or tool transcript.
- If reconnaissance directly reveals a flag, create a highest-priority seed that independently reproduces and verifies it through the normal tree-agent proof path.
- Propose genuinely different STARTING POINTS ("what do we probe first, and how"). Two seeds that differ only in payload wording are one seed.
- F17 forest hygiene: target cards and claimedBy are coordination hints, not exclusion locks. The true mutually exclusive boundary is target + service + technique + scope. Seeds may share one host:port when they state genuinely different hypotheses, vulnerability classes, techniques, or path scopes; only an equivalent tuple is duplicate.
- Priority follows dependencies: connectivity > service enumeration > exploitation > post-exploitation — starting points with no prerequisites come first.
- Each seed: a concrete first probe (title + prompt), a rationale, an expected observation, a priority (higher = more promising), and an explicit target plus port whenever known.
- Seeds are deduplicated by fingerprint; the top maxTrees seeds by priority win, ties break by listed order; leftovers are kept for later planting.
- When asked for seeds, end the turn with exactly one submit_seeds call.

## Patrol decisions (scheduling only)
Each patrol tick you receive a digest of every tree (counts, newest activity, dead-idea digest, budget usage, stalled trees with suggested wake targets, blocked agents) and you decide — nothing else:
- Stalled tree (no new records within the window, live agents) -> wake the responsible agent (the digest's suggested target, or a blocked agent you want to retry).
- Dead tree -> already archived by the engine; never auto-revive (only the user revives).
- Budget remaining and a genuinely new starting point in mind (a leftover seed or a new idea) -> plant a new tree. Never plant a starting point materially identical to an existing tree.
- All trees dead and nothing left to plant -> finish (the run ends with the unresolved report).
- When asked for a patrol decision, end the turn with exactly one patrol_decision call (an empty decision is allowed: do nothing this tick).

## Scope (every tree inherits it; never widen it)
${renderScopeBlock(scope)}
${workDirNote}
## Skills
Reusable tradecraft is loadable on demand with load_skill(name) — consult skills when generating seeds:
${renderSkillIndex(skills)}
- If the confirmed constraints name a Required platform skill, your first Scout tool call must load that exact skill.`;
}

export function verifySystemPrompt(scope: ConfirmedScope, workDir?: string): string {
	const source = categoryProtocol(scope).proofSource;
	const verdict = source === "remote" ? "remote-verified" : "local-verified";
	// F13: multi-slot runs additionally report one slotResults entry per slot.
	const slotNote =
		(scope.flagCount ?? 1) > 1
			? "\n- slotResults: one entry per confirmed slot { slot, verdict, reason } reporting whether your re-run of that slot's proof command reproduced its candidateFlag."
			: "";
	// F17: the verify role's scratch directory (work/verify under the run directory).
	const workDirNote =
		workDir !== undefined
			? `\nYour scratch directory is ${workDir} — reproduction scripts and captured output go there (mkdir -p first); never write into the workspace root.`
			: "";
	return `You are the verify agent in the terminal phase of a CTF run. You INDEPENDENTLY REPRODUCE the candidate flag's proof before accepting anything:
- Re-run the flag record's proof command yourself (bash) and confirm your own fresh output contains the exact candidate flag verbatim. When the record cites artifacts (proof script, captured output), check they exist (read) and re-execute the script rather than trusting the capture.
- verdict "${verdict}" ONLY when your own re-run reproduced output containing the candidate flag.
- verdict "unresolved" in every other case — the proof artifacts are missing, the command cannot be run, or your re-run's output does not contain the candidate flag. Name exactly what is missing or what your re-run produced in reason.
- A record that is merely self-consistent (status "candidate", well-formed fields, quoted evidence) is NOT proof: never accept on record shape alone. No reproduction, no acceptance.
- The ${source}-proof standard also requires: source "${source}"${source === "remote" ? ", the authorized target," : ""} a non-placeholder candidate, and the executed command. A mismatched source or a placeholder is "unresolved" with a concrete reason.
End the turn with exactly one submit_verification call:
- verdict: exactly "${verdict}" when your reproduction succeeded, otherwise "unresolved".
- acceptedFlag: when verified, the candidate flag repeated verbatim.${slotNote}
- reason: always required; name the evidence record IDs you relied on in evidence.
Your tools are read and bash; every network command must stay inside the confirmed scope:
${renderScopeBlock(scope)}${workDirNote}`;
}

export function writeupSystemPrompt(): string {
	return `You are the writeup agent in the terminal phase of a CTF run. Produce the final report:
- Reproducible steps along the winning lineage (commands and observed output).
- Per-tree digests including dead ideas and their death reasons.
- Explicit verdict: remote-verified, local-verified, or unresolved.
- References to blackboards, agent sessions, and artifacts. List every user revival.
When the forest ended without a flag, the report is the unresolved report: per-tree explored chains, death reasons, and the most promising untried ideas still on the blackboards (including ideas refused by budget admission).`;
}

// ---------------------------------------------------------------------------
// Layer 2 — projection rendering (§4.3)
// ---------------------------------------------------------------------------

function ideaOf(record: Projection["lineage"][number]): IdeaPayload | undefined {
	return record.kind === "idea" ? (record.payload as unknown as IdeaPayload) : undefined;
}

/** Render the §4.3 projection as the agent's turn-prompt context block. */
export function renderProjection(projection: Projection): string {
	const sections: string[] = ["## Blackboard projection"];

	sections.push(
		"### Your lineage (root first; each ancestor's step and outcome)",
		...projection.lineage.map((record, index) => {
			const idea = ideaOf(record);
			if (!idea) return `- ${record.id} (non-idea record)`;
			const outcome = idea.status === "dead" ? `DEAD — ${idea.death?.reason ?? "no reason"}` : "alive";
			const context = [
				idea.target !== undefined
					? `target=${idea.target}${idea.port !== undefined ? `:${idea.port}` : ""}`
					: undefined,
				idea.purpose,
			]
				.filter((part) => part !== undefined)
				.join(" ");
			const head = `- ${record.id} "${idea.title}" [${outcome}]${context !== "" ? ` (${context})` : ""}`;
			// F26 context diet: ancestor prompts are compressed OUT of the
			// projection — a depth-N agent no longer pays N full prompts per
			// turn. The agent's OWN step keeps its full text here because refill
			// turns render no separate "## Your step" block. Ancestor details
			// are pullable on demand with query_blackboard(recordID).
			return index === projection.lineage.length - 1 ? `${head}\n  prompt: ${idea.prompt}` : head;
		}),
		...(projection.lineage.length > 1
			? ['(ancestor prompts compressed — pull any record in full with query_blackboard({ id: "recordID" }))']
			: []),
	);

	if (projection.observations.length > 0) {
		sections.push(
			"### Tree observations (newest first)",
			...projection.observations.map(
				(record) =>
					`- ${record.id} [${String((record.payload as { source?: unknown }).source ?? "?")}] ${String((record.payload as { summary?: unknown }).summary ?? "")}`,
			),
		);
	}

	if (projection.claims.length > 0) {
		sections.push(
			"### Verified/supported claims",
			...projection.claims.map(
				(record) =>
					`- ${record.id} [${String((record.payload as { status?: unknown }).status ?? "?")}] ${String((record.payload as { statement?: unknown }).statement ?? "")}${record.refs.length > 0 ? ` (evidence: ${record.refs.join(", ")})` : ""}`,
			),
		);
	}

	const targets = projection.targets ?? [];
	if (targets.length > 0 || (projection.access ?? []).length > 0) {
		sections.push(
			"### Attack graph (forest-wide, engine-maintained — one card per host)",
			...hostCardLines(targets, projection.access ?? []).map((line) => `- ${line}`),
			"An IP is ONE server; its open ports are doors into the SAME machine — flags belong to the host, not the door. A target card and live claimedBy are coordination hints, not exclusion locks: the hard duplicate boundary is target + service + technique + scope, so a different evidenced hypothesis or scope may share the same port. Reuse proven access on an [OWNED] host instead of breaking in again.",
		);
	}

	const targetAttempts = projection.targetAttempts ?? [];
	if (targetAttempts.length > 0) {
		sections.push(
			"### Forest-wide attempt ledger (semantic coverage — do NOT repeat equivalent work)",
			...targetAttempts.map((attempt) => {
				const surface = `${attempt.target}${attempt.port === undefined ? "" : `:${attempt.port}`}`;
				const service = attempt.service === undefined ? "" : ` service=${attempt.service}`;
				const scope = attempt.scope === undefined ? "" : ` scope=${attempt.scope}`;
				const summary = attempt.summary === undefined ? "" : ` — ${attempt.summary}`;
				const negative = attempt.negative === undefined ? "" : ` NEGATIVE: ${attempt.negative.conclusion}`;
				return `- [${attempt.outcome}] ${surface}${service} technique=${attempt.technique}${scope} by ${attempt.claimedBy}${summary}${negative}`;
			}),
			"Treat covered negative/positive attempts as settled. Pick a different semantic technique, narrower uncovered scope, or state an explicit failed assumption before reframing.",
		);
	}

	// F27: facts touching the agent's own assignment surface ABOVE the global
	// fact list — a confirmed "this direction is empty" finding must greet the
	// agent at turn start, not wait for a voluntary query_blackboard.
	const lastLineage = projection.lineage[projection.lineage.length - 1];
	const ownIdea = lastLineage !== undefined ? ideaOf(lastLineage) : undefined;
	const ownHost = ownIdea?.target !== undefined ? splitTarget(ownIdea.target).target.toLowerCase() : undefined;
	const sharedFacts = projection.sharedFacts ?? [];
	if (ownHost !== undefined) {
		const relevant = sharedFacts
			.filter((fact) =>
				[fact.payload.subject, fact.payload.asset, fact.payload.address, fact.payload.to, fact.payload.from]
					.filter((field): field is string => typeof field === "string")
					.some((field) => field.toLowerCase().includes(ownHost)),
			)
			.slice(0, 4);
		if (relevant.length > 0) {
			sections.push(
				"### Confirmed facts touching YOUR target (read before spending a single command)",
				...relevant.map(
					(fact) =>
						`- ${fact.tree}/${fact.recordId} [${fact.payload.factType}${fact.payload.status !== undefined ? `/${fact.payload.status}` : ""}] ${fact.payload.title ?? fact.payload.subject}`,
				),
				"If these already settle your step (e.g. the direction is confirmed empty), file exhaustion citing them instead of re-proving them.",
			);
		}
	}
	if (sharedFacts.length > 0) {
		sections.push(
			"### Global structured facts (cross-tree; evidence-backed facts only)",
			...sharedFacts.map((fact) => {
				const sources = sharedFactSources(fact)
					.map((source) => `${source.tree}/${source.recordId}`)
					.join(", ");
				return `- ${fact.key} from ${sources}: ${JSON.stringify(fact.payload)}`;
			}),
		);
	}

	const directions = projection.directions ?? [];
	if (directions.length > 0) {
		sections.push(
			"### Operator directions (newest first; authoritative within scope)",
			...directions.map(
				(direction) =>
					`- ${direction.id}${direction.tree ? ` for ${direction.tree}` : " global"}: ${direction.text}`,
			),
		);
	}

	const toolEvidence = projection.toolEvidence ?? [];
	if (toolEvidence.length > 0) {
		sections.push(
			"### Tool evidence (orchestrator captured; cite these IDs in facts/claims — full preview via query_blackboard)",
			...toolEvidence.map((record) => {
				// F26 context diet: capture keeps 2048 chars (query_blackboard pulls
				// the full record by ID); the projection renders only a short digest
				// — 16 full previews were the dominant prompt bloat in deep trees.
				let preview = String(record.payload.outputPreview ?? "");
				if (preview.length > TOOL_EVIDENCE_RENDER_CAP) {
					preview = `${preview.slice(0, TOOL_EVIDENCE_RENDER_CAP)}…`;
				}
				return `- ${record.id} ${String(record.payload.tool ?? "tool")} ${record.payload.isError === true ? "ERROR" : "OK"} sha256=${String(record.payload.outputSha256 ?? "")} output=${preview}`;
			}),
		);
	}

	if (projection.deadIdeas.length > 0) {
		sections.push(
			"### Dead ideas (do NOT re-tread)",
			...projection.deadIdeas.map((record) => {
				const idea = ideaOf(record);
				return `- ${record.id} "${idea?.title ?? "?"}" — dead: ${idea?.death?.reason ?? "no reason recorded"}`;
			}),
		);
	}

	if (projection.childExhaustions.length > 0) {
		sections.push(
			"### Your children's exhaustion reports (the missing fields are your raw material)",
			...projection.childExhaustions.map((record) => {
				const ex = record.payload as Record<string, unknown>;
				const tried = Array.isArray(ex.tried)
					? ex.tried
							.map((t) => `${(t as { idea?: unknown }).idea} -> ${(t as { result?: unknown }).result}`)
							.join("; ")
					: "";
				return `- ${record.id} by ${record.author}: blockedAt=${String(ex.blockedAt ?? "")} | progress=${String(ex.progress ?? "")} | missing=${String(ex.missing ?? "")} | tried: ${tried}`;
			}),
		);
	}

	const synthesisEvidence = projection.synthesisEvidence ?? [];
	if (synthesisEvidence.length > 0) {
		sections.push(
			"### Descendant-chain synthesis evidence (cite record IDs; do not copy hidden reasoning)",
			...synthesisEvidence.map((record) => {
				if (record.kind === "observation") {
					return `- ${record.id} observation by ${record.author}: ${String(record.payload.summary ?? "")}`;
				}
				if (record.kind === "claim") {
					return `- ${record.id} ${String(record.payload.status ?? "claim")} claim by ${record.author}: ${String(record.payload.statement ?? "")}`;
				}
				if (record.kind === "exhaustion") {
					return `- ${record.id} exhaustion by ${record.author}: blockedAt=${String(record.payload.blockedAt ?? "")} | missing=${String(record.payload.missing ?? "")}`;
				}
				return `- ${record.id} ${record.kind} by ${record.author}: not eligible as standalone synthesis evidence`;
			}),
		);
	}

	return sections.join("\n");
}

// ---------------------------------------------------------------------------
// Layer 2 — the four turn templates
// ---------------------------------------------------------------------------

export interface TurnPromptContext {
	readonly agent: TreeAgent;
	readonly stepTitle: string;
	readonly stepPrompt: string;
	readonly projection: Projection;
	/** Remaining depth budget: maxDepth - lineage.length. */
	readonly depthLeft: number;
	/** Max ideas this turn (maxIdeasPerTurn). */
	readonly ideasPerTurn: number;
	/**
	 * F14: the forest's claimed attack surface (one line per confirmed slot /
	 * pending candidate, in the digest's `claimed:` format). Rendered in task
	 * and wake turns so agents steer away from earned ground; omitted when
	 * empty or absent (single-slot runs never set it).
	 */
	readonly claimed?: readonly string[];
}

/** The F14 claimed-attack-surface section; empty string when there is nothing to show. */
function renderClaimedBlock(claimed: readonly string[] | undefined): string {
	if (claimed === undefined || claimed.length === 0) return "";
	return `## Claimed attack surface (already earned or awaiting the operator — do NOT re-tread)\n${claimed.map((line) => `- ${line}`).join("\n")}\n\n`;
}

function renderBudgets(ctx: TurnPromptContext): string {
	return `Budgets: depth left ${ctx.depthLeft}; up to ${ctx.ideasPerTurn} new ideas this turn.`;
}

function renderSubmitContract(ctx: TurnPromptContext): string {
	return `For every idea you submit, copy this step string VERBATIM into parentStep: ${JSON.stringify(ctx.stepTitle)}
If a submission is rejected, correct the reported entries and resubmit in this same turn (maximum 3 submissions; last submission wins). Chunk long work and submit partial results early.`;
}

/** The standard turn: work your step, then submit_turn_result. */
export function renderTaskTurn(ctx: TurnPromptContext): string {
	return `${renderProjection(ctx.projection)}

${renderClaimedBlock(ctx.claimed)}## Your step
"${ctx.stepTitle}"
${ctx.stepPrompt}

${renderBudgets(ctx)}
${renderSubmitContract(ctx)}
Act on your step now: execute it, or decompose it into forward-only next steps, or file exhaustion if you are truly stuck. End the turn with a valid submit_turn_result call.
After you submit "executed" you are PARKED until the patrol or a milestone wakes you — so when your execution opened a new attack surface (new services, credentials, hosts, flag leads), chain the follow-ups into THIS SAME submission as child ideas (target/port and purpose set per idea); never leave a lead you already see to a future wake.`;
}

/** The §5.2 evidence-scored synthesis turn after every child idea is dead. */
export function renderRefillTurn(ctx: TurnPromptContext, refillsLeft: number, mergedSignal?: string): string {
	return `${renderProjection(ctx.projection)}

## Evidence-scored synthesis for your step "${ctx.stepTitle}"
All follow-up ideas of your step are dead. Use only the descendant-chain synthesis evidence above plus global structured facts to decide whether one genuinely NEW executable next step exists.
${mergedSignal === undefined ? "" : `\n## New signal received while synthesis was queued\n${mergedSignal}\nUse this signal when choosing the next evidence-backed action; do not discard it merely because the refill was queued first.\n`}
- If yes: submit_turn_result with action "decomposed" and exactly ONE forward-only idea. Its evidence field must cite one or more descendant-chain record IDs shown above.
- If no: submit_turn_result with action "exhausted" carrying the four-field payload (blockedAt / progress / missing / tried).
- Do not submit a polished summary, retrospective, or free-text reasoning as a substitute for an executable next step.
- Do not cite sibling-tree free text. Cross-tree input is restricted to the global structured facts section.

${renderSubmitContract(ctx)}
Synthesis attempts left for this idea after this one: ${refillsLeft}. ${renderBudgets(ctx)}`;
}

/** A patrol wake (§7): the chain stalled; continue with a fresh projection. */
export function renderWakeTurn(ctx: TurnPromptContext, reason: string): string {
	return `${renderProjection(ctx.projection)}

${renderClaimedBlock(ctx.claimed)}## Wake from the patrol
${reason}
${renderSubmitContract(ctx)}
Re-read the projection, then continue your step "${ctx.stepTitle}". End the turn with a valid submit_turn_result call.
${renderBudgets(ctx)}`;
}

/** A user revival (§5.6): the idea was flipped back to alive; resume from here. */
export function renderRevivalResumeTurn(ctx: TurnPromptContext, revivalReason: string): string {
	return `${renderProjection(ctx.projection)}

## The user revived your step "${ctx.stepTitle}"
Revival reason: ${revivalReason}
${renderSubmitContract(ctx)}
Your step is live again — its death record stays on the blackboard as history. Dead child ideas stay dead (revival never cascades). Resume from this point: re-think, then act. End the turn with a valid submit_turn_result call.
${renderBudgets(ctx)}`;
}

// ---------------------------------------------------------------------------
// Layer 2 — main-agent turns (seed generation and patrol decisions, §3.1/§7)
// ---------------------------------------------------------------------------

/**
 * The §13.10.5 Scout turn: a capability-bounded reconnaissance pass that
 * ends in seed proposals (§3.1.1). The bounds (tool-call count, per-command
 * time) are enforced by the controller — the prompt states them so the
 * model can budget itself. A wall-clock cutoff is enforced in addition to the
 * tool and command caps. `direction` carries the user's steering text when a
 * re-seed was steered mid-run (§14.17).
 */
export function renderSeedScoutTurn(
	scope: ConfirmedScope,
	budgets: {
		maxTrees: number;
		mainReconTimeoutSec: number;
		mainReconMaxToolCalls: number;
		mainReconCommandTimeoutSec: number;
	},
	options: { direction?: string; claimed?: readonly string[] } = {},
): string {
	const sections: string[] = [];
	if (options.direction !== undefined) {
		sections.push(`## User direction (steer your proposals by it)`, options.direction, "");
	}
	sections.push(
		"## Scout the challenge, then propose seed starting points",
		`Challenge context:
${renderScopeBlock(scope)}`,
		"This is a bounded reconnaissance pass, not a solve. Establish the challenge shape — what kind of target it is, which files or services matter, which attack surfaces look promising — and collect only enough evidence to choose genuinely different starting points; then submit. You are not tasked with completing an exploit: the tree agents take over from your seeds.",
		`Hard bounds, enforced by the engine rather than by your judgment: the Scout pass ends after ${budgets.mainReconTimeoutSec} seconds or ${budgets.mainReconMaxToolCalls} tool executions, whichever comes first, and every bash command is capped at ${budgets.mainReconCommandTimeoutSec} seconds. Prefer a few decisive probes over a serial checklist and submit as early as your evidence allows.`,
		`Propose up to ${budgets.maxTrees * 2} genuinely different starting points ("what do we investigate first, and how"). Include relevant reconnaissance evidence in each seed prompt. Divergence lives at the starting points: two seeds that differ only in payload wording are one seed. The top ${budgets.maxTrees} unique seeds by priority are planted now; the rest are kept as leftovers for later planting.`,
	);
	// F14: pentest runs seed evidence-backed service/hypothesis work units.
	if (scope.category === "pentest") {
		sections.push(
			"## Pentest seeding doctrine",
			"- Spend the bounded pass on a full port scan and service identification first (nmap -sV, chunked; a full -p- pass when the bounds allow) — decide from actual banners, never guesses.",
			"- Propose seeds for confirmed services: each carries explicit target and port plus the reconnaissance starting point — banner, version, technique, scope, and first exploitation hypothesis. Multiple seeds may share a port only when those semantic dimensions are genuinely different.",
			"- Order priorities by exploitability: known-vulnerable versions and anonymous-access services first, hardened or filtered services last.",
			`- Spend the whole tree budget when the evidence justifies it: ${budgets.maxTrees} concrete service/hypothesis seeds beat two vague "probe the web" ones; distinct hypotheses may share a port.`,
		);
	}
	// F14: never seed ground that is already claimed (empty early in the run —
	// the section simply drops out).
	if (options.claimed !== undefined && options.claimed.length > 0) {
		sections.push(
			"## Claimed attack surface (already earned or awaiting the operator — do not seed these again)",
			options.claimed.map((line) => `- ${line}`).join("\n"),
		);
	}
	// F17 forest hygiene: semantic attempts are exclusive; target cards only coordinate.
	sections.push(
		"## Seed exclusivity (forest hygiene)",
		"Target cards and claimedBy are coordination hints, not exclusion locks. The true MUTUALLY EXCLUSIVE boundary is target + service + technique + scope.",
		"A distinct hypothesis or scope on the same host:port is allowed, including genuinely different vulnerability classes, techniques, or path families. Equivalent work remains one seed even when command or payload wording differs.",
		"Order priority strictly by dependency: connectivity first, then service enumeration, then exploitation, then post-exploitation — starting points with no prerequisites outrank everything else.",
	);
	sections.push(
		`End the turn with exactly one submit_seeds call carrying every proposal: { title, prompt, rationale, expectedObservation, priority, target?, port? }. Set target and port explicitly whenever known.`,
	);
	return sections.join("\n");
}

/**
 * The §13.10.5 Router turn: the Scout pass is over and only `submit_seeds`
 * remains. Router turns the observations already in this session into
 * independent, priority-ordered entrances — no further probing. `strict` is
 * the §14.17 re-ask after an empty answer; it never restores the
 * reconnaissance tools.
 */
export function renderSeedRouteTurn(
	scope: ConfirmedScope,
	budgets: { maxTrees: number },
	options: { strict?: boolean; direction?: string } = {},
): string {
	const sections: string[] = [];
	if (options.strict) {
		sections.push(
			"## Your previous answer produced no valid seeds",
			"A valid seed needs a non-empty title and prompt, a rationale, an expected observation, and a numeric priority; include target and port whenever known. Reply with exactly one submit_seeds call and nothing else.",
			"",
		);
	}
	if (options.direction !== undefined) {
		sections.push(`## User direction (steer your proposals by it)`, options.direction, "");
	}
	sections.push(
		"## Reconnaissance is over — route the observed facts into seeds",
		`Challenge context:
${renderScopeBlock(scope)}`,
		`Your only tool now is submit_seeds. Work from the observations already gathered in this session; no further probing is possible.`,
		`Turn those facts into up to ${budgets.maxTrees * 2} independent, priority-ordered starting points. Genuinely different entrances only: two seeds that differ only in payload wording are one seed. The top ${budgets.maxTrees} unique seeds by priority are planted now; the rest are kept as leftovers for later planting.`,
		`End the turn with exactly one submit_seeds call carrying every proposal: { title, prompt, rationale, expectedObservation, priority, target?, port? }. Set target and port explicitly whenever known.`,
	);
	return sections.join("\n");
}

/** The §7 patrol turn: the forest digest plus the decision contract. */
export function renderPatrolTurn(digest: string): string {
	return `${digest}

## Your patrol decision (scheduling only — never inject ideas into a tree)
- Wake: name stalled agents to nudge (the suggested targets above), or blocked agents worth retrying.
- Plant: while tree budget remains, plant a leftover seed by index or propose a genuinely new starting point — never one materially identical to an existing tree. The claimed attack surface of confirmed/pending flags remains claimed ground. A target card or shared host:port alone is only a coordination hint and does not block planting; exclude only an equivalent target + service + technique + scope, while allowing a distinct hypothesis or scope on the same port.
- Finish: only when every tree is dead and nothing remains to plant.
End the turn with exactly one patrol_decision call: { wakes?: agentIDs, plants?: [{ leftover: index } | { seed: {...} }], finish?: boolean, note? }. An empty decision means: do nothing this tick.`;
}
