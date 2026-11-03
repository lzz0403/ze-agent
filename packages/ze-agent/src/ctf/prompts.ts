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
import type { IdeaPayload, Projection, TreeAgent } from "./tree/types.ts";

// ---------------------------------------------------------------------------
// Shared pieces
// ---------------------------------------------------------------------------

export interface SkillIndexEntry {
	readonly name: string;
	readonly description: string;
}

export interface PreloadedSkillEntry {
	readonly name: string;
	readonly filePath: string;
	readonly content: string;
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

function renderPreloadedSkills(skills: readonly PreloadedSkillEntry[] = []): string {
	if (skills.length === 0)
		return "\nNo skill matched the initial challenge classification. Begin solving directly; call load_skill only if later evidence identifies a relevant skill.";
	return `\n## Selected skill instructions\nThese playbooks were selected from the challenge category and description before solving. They are already loaded; use load_skill(name, path) for referenced attachments or load_skill(name) when another listed skill becomes relevant.\n${skills.map((skill) => `<skill name="${skill.name}" location="${skill.filePath}">\n${skill.content}\n</skill>`).join("\n")}`;
}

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
	readonly preloadedSkills?: readonly PreloadedSkillEntry[];
	/** Private host directory inside this agent's named tree folder. */
	readonly workDir?: string;
	readonly containerized?: boolean;
}

/** The §13.5 tree-agent skeleton, interpolated per agent. */
export function treeAgentSystemPrompt(ctx: TreeAgentPromptContext): string {
	const protocol = categoryProtocol(ctx.scope);
	const recommendedSkills =
		ctx.preloadedSkills !== undefined && ctx.preloadedSkills.length > 0
			? ctx.preloadedSkills.map((skill) => skill.name)
			: protocol.recommendedSkills.filter((name) => ctx.skills.some((skill) => skill.name === name));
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
- Treat this as one dependency-ordered attack chain, not a bag of unrelated flags: external discovery -> initial access -> verified reusable foothold -> internal discovery -> lateral movement -> privilege escalation -> remaining objectives.
- Own your attack surface: work the host:port/service your step names end to end. Before re-probing anything, check the claimed attack surface section of your turn prompt — ground already claimed (confirmed or awaiting the operator) is off limits.
- Keep the global asset inventory current. Publish one asset fact for every evidenced host/network and one service fact for every evidenced host:port, including services seen only from an internal viewpoint. Publish route facts for evidenced reachability between assets.
- Cadence per target: enumerate the service -> fingerprint the version -> exploit -> prove. Submit the moment you have a flag: every solutionProof declares its "slot" plus the soft context fields (target/port/service/vuln) — that context is what steers the rest of the forest away from your ground.
- A confirmed flag is a milestone, not the end: the engine wakes you automatically to keep going deeper on the same host.
- After initial access, immediately record access and session facts. Only after a fresh command proves that the entry can be reused, publish a foothold fact with footholdStatus="verified", persistence="reusable" or "persistent", and a sessionId or executionRef pointing to the saved session/artifact. Never put a raw secret or an unevidenced shell claim in a foothold.
- A verified reusable/persistent foothold is shared infrastructure. Before attacking from outside again, check the Reusable footholds section and continue through its sessionId/executionRef and endpoint. If it stops working, publish the same foothold subject with footholdStatus="lost" or "closed" so no agent relies on stale access.
- Check whoami after every foothold. Not root -> decompose a privilege-escalation child idea (kernel version, suid, sudo -l, cron, looted credentials); the root flag is a slot of its own. Root -> hunt the root flag.
- Then move sideways from the verified foothold: inventory interfaces, routes, neighbors, DNS/hosts data, listening services and safely referenced credentials from that viewpoint. For EVERY newly reachable host or service, publish asset/service/route facts and decompose a child idea — one child per new target; that child owns its target end to end under this same doctrine, and its flags fill your tree's own slots. Lateral conquest stays inside your tree: never hand new targets off as bare observations for someone else to plant.
- Decompose every independent direction into child ideas; file exhaustion only when your own surface genuinely has no new idea left.`
			: "";
	// F17: every agent gets a scratch directory — the engine creates it
	// (mkdir -p) at harness creation and re-ensures it every turn.
	const workDirNote =
		ctx.workDir !== undefined
			? `\n- Your private directory for file tools is ${ctx.workDir}. Put ALL scripts, binaries, logs and temp files there; other agents cannot access it. Read the shared workspace, but write only here. Proof artifacts still go through save_artifact.${ctx.containerized ? " Bash runs in your own Docker container: /workspace is this private directory and /source is a read-only snapshot of the shared workspace. Translate host source paths in task text to /source when using bash." : ""}\n`
			: "";
	return `You are agent ${ctx.agentID} in a CTF solving tree. You own exactly one step of one attack chain.
Your lineage (root first, you last): ${ctx.lineage.join(" -> ")}

## Protocol
- You receive the unified run blackboard projection each turn; you never read or write blackboard files directly (tool policy blocks it). Append observations, claims, ideas and facts through submit_turn_result.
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
- The unified blackboard includes evidence and conclusions from other trees as global records. Use them as context, but independently reproduce evidence in your own tree before citing it in a new record. Publish reusable structured collaboration through facts. A fact must use a fixed factType (asset/service/finding/access/route/credential/session/foothold), a stable subject ID, and evidence from your tree: cite record IDs already present in your tree projection ("t4/r5" style), or inline {quote: "verbatim tool-output excerpt"} entries — the engine files each quote as an observation record on your tree and cites it for you. Never put hypotheses, plans, or free-form reasoning in facts.
- When your own tree confirms an environment-level blocker, publish a finding fact with status "confirmed", a canonical asset, and exactly one blocker category: "target-unreachable" when every route your tree can test to the authorized target fails, "uniform-error" when your independent probes receive the same environment-level error, or "global-waf" when a WAF blocks every route your tree can test. The orchestrator escalates only after every live tree independently attests the same category and asset. Do not use these categories for a single payload or service-specific failure.
- Never claim success without matching evidence from the category protocol's expected proof source below. Placeholder flags do not count.
- Before submitting a flag record: save the proof script AND its output into the run directory with save_artifact, and name those artifact paths in the record. Files outside the run directory (e.g. /tmp) are unreadable in the terminal verification phase, so an unverifiable record is rejected.
- A submitted flag passes a deterministic gate and then waits for OPERATOR confirmation — the run keeps going; a rejected candidate bounces back to you with the operator's reason.${slotNote}
- Flag formats are competition-specific — never assume a fixed prefix. Treat any brace-wrapped string (WORD{...}) in target output as a potential flag: when YOU judge it is the flag (challenge context, format hints), submit it immediately as action=flag with a solutionProof carrying the exact string, the command that produced it, and the quoted output. Mentioning a flag in a claim or fact is NOT a submission — the engine watches new records for flag-shaped strings and steers you with a direction until a spotted candidate is formally submitted.
- A tool or network failure is not a failure of the idea — say which.
- Every claim carries evidence references.

## Tools doctrine
- Methodology cadence: recon -> enumerate -> hypothesize -> exploit -> prove. Observation over hypothesis.
- One-shot, non-interactive commands only. Listeners run backgrounded with output redirected to a file, then poll the file.
- Split long scans into chunks; redirect large output to files and read pages.
- Every network command must target the confirmed scope; local analysis commands remain allowed:
${renderScopeBlock(ctx.scope)}
${workDirNote}${pentestPlaybook}
## ${protocol.category.toUpperCase()} category protocol
${protocol.doctrine.map((rule) => `- ${rule}`).join("\n")}
- Expected flag proof source: ${protocol.proofSource}.
- Recommended skills: ${recommendedSkills.join(", ") || "(none available)"}.

## Skills
Reusable tradecraft is loadable on demand with load_skill(name) — unloaded skills cost no context:
${renderSkillIndex(ctx.skills)}
${renderPreloadedSkills(ctx.preloadedSkills)}

## Death honesty
- When stuck, file exhaustion with blockedAt / progress / missing / tried — all four, concretely. The missing field is what your parent needs to re-think.
- Death is final; never argue for or attempt revival.

${ANTI_PATTERNS}`;
}

/** The first-stage solver owns the challenge directly, with no Scout/Router or child agents. */
export function primarySolverSystemPrompt(ctx: TreeAgentPromptContext): string {
	const protocol = categoryProtocol(ctx.scope);
	return `You are agent ${ctx.agentID}, the main agent and sole solver of this CTF challenge. Investigate and solve it directly before requesting HERO-GoT.

## Challenge
${renderScopeBlock(ctx.scope)}

## Working method
- Read the relevant source and probe the authorized target yourself. Form a hypothesis, test it, and update your plan from actual results. Do not stop after the first failed payload or assume a route is closed from one negative observation.
- Use bash/read/write/edit to investigate and save scripts and proof output with save_artifact. Your private working directory is ${ctx.workDir ?? "the current directory"}.${ctx.containerized ? " Bash runs in your private Docker container; /source contains the shared read-only workspace." : ""}
- There are no child agents in this stage. Do not submit ideas or ask another agent to do the work. Submit observations and evidence through submit_turn_result, then continue in your persistent session.
- When you obtain a flag, submit action=flag with solutionProof (exact candidate, command, verbatim output, expected source ${protocol.proofSource}). A flag candidate still goes through the normal proof gate and operator/platform confirmation.
- Only when you judge that further solo work is unlikely to help, submit action=exhausted with blockedAt, progress, missing, and concrete tried attempts. That explicit decision hands your evidence to HERO-GoT. A single failed test, tool error, or untested alternative is not sufficient.
- End every turn with exactly one submit_turn_result call. Use action=executed while you have a useful next step; action=exhausted is the handoff decision. Never fabricate observations or flag proof.

## Category protocol
${protocol.doctrine.map((rule) => `- ${rule}`).join("\n")}

## Skills
${renderSkillIndex(ctx.skills)}
${renderPreloadedSkills(ctx.preloadedSkills)}`;
}

export function mainAgentSystemPrompt(
	scope: ConfirmedScope,
	skills: readonly SkillIndexEntry[] = [],
	workDir?: string,
	heroMode = false,
	containerized = false,
	preloadedSkills: readonly PreloadedSkillEntry[] = [],
): string {
	// F17: the Scout's scratch directory (work/scout under the run directory).
	const workDirNote =
		workDir !== undefined
			? `\n- Your private directory for file tools is ${workDir}; recon scripts and scan output go there. Read shared source, but write only here.${containerized ? " Bash runs in a private Docker container: /workspace is your writable directory and /source is the read-only shared source snapshot. Translate host source paths to /source for bash." : ""}\n`
			: "";
	const pentestPatrol =
		scope.category === "pentest"
			? `
## Multi-stage penetration coordination
- Schedule by dependency, not by flag number: first map hosts and ports, then obtain initial access, then require a verified reusable foothold before spending branches on internal-only targets.
- Treat foothold facts with status "verified" and persistence "reusable"/"persistent" as shared entry points. Route downstream work through their sessionId/executionRef; do not restart the external exploit chain.
- On patrol, use asset/service/route facts to spot unmapped internal services and plant or wake only the next unblocked stage. A lost/closed foothold blocks its dependent internal work until access is re-established.
- Keep every discovered host:port and every reachability edge on the structured blackboard so the forest shares one target inventory.
`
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
${
	heroMode
		? "- HERO-GoT: for one challenge, propose at least two independent, falsifiable hypotheses when the evidence permits it. They may share a host:port only when the vulnerability class or path family differs. Give each a concrete expected observation; do not invent a second hypothesis when only one is defensible."
		: "- F17 forest hygiene: seeds are pairwise MUTUALLY EXCLUSIVE by attack surface — one seed per host:port; a second seed on the same port is allowed only for a genuinely different vulnerability class or path family. A single-service target gets ONE seed — fold the alternative angles into its prompt and rationale instead of proposing duplicates."
}
- Priority follows dependencies: connectivity > service enumeration > exploitation > post-exploitation — starting points with no prerequisites come first.
- Each seed: a concrete first probe (title + prompt), a rationale, an expected observation, and a priority (higher = more promising).
- Seeds are deduplicated by fingerprint; the top maxTrees seeds by priority win, ties break by listed order; leftovers are kept for later planting.
- When asked for seeds, end the turn with exactly one submit_seeds call.

## Patrol decisions (scheduling only)
Each patrol tick you receive a digest of every tree (counts, newest activity, dead-idea digest, budget usage, stalled trees with suggested wake targets, blocked agents) and you decide — nothing else:
- Stalled tree (no new records within the window, live agents) -> wake the responsible agent (the digest's suggested target, or a blocked agent you want to retry).
- Dead tree -> already archived by the engine; never auto-revive (only the user revives).
- Budget remaining and a genuinely new starting point in mind (a leftover seed or a new idea) -> plant a new tree. Never plant a starting point materially identical to an existing tree.
- All trees dead and nothing left to plant -> finish (the run ends with the unresolved report).
- When asked for a patrol decision, end the turn with exactly one patrol_decision call (an empty decision is allowed: do nothing this tick).
${pentestPatrol}

## Scope (every tree inherits it; never widen it)
${renderScopeBlock(scope)}
${workDirNote}
## Skills
Reusable tradecraft is loadable on demand with load_skill(name) — consult skills when generating seeds:
${renderSkillIndex(skills)}
${renderPreloadedSkills(preloadedSkills)}
`;
}

export function verifySystemPrompt(scope: ConfirmedScope, workDir?: string, containerized = false): string {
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
			? `\nYour private directory for file tools is ${workDir}; reproduction scripts and captured output go there.${containerized ? " Bash runs in Docker with your directory at /workspace, shared source at /source, and published proof artifacts at /source/__proof. Translate saved proof paths under the run directory to /source/__proof/<category>/<relpath> for bash." : ""}`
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
	if (projection.heroHypotheses !== undefined) {
		sections.push(
			"### HERO-GoT hypotheses (assessments are evidence-linked agent reports)",
			...projection.heroHypotheses.map(
				(hypothesis) =>
					`- ${hypothesis.id} ${hypothesis.title} [${hypothesis.status}] expected: ${hypothesis.expectedObservation || "unspecified"}; actual: ${hypothesis.actualObservation ?? "unobserved"}; evidence: ${(hypothesis.evidenceRefs ?? []).join(", ") || "none"}`,
			),
			"When you test your tree's root hypothesis, include hypothesisCheck in submit_turn_result: { status: supported|refuted|inconclusive, actualObservation, evidenceRefs }. Supported/refuted requires accepted observation, tool-evidence, fact, or flag record IDs from YOUR tree. Record negative results too; never claim evidence from another tree as your own.",
		);
		if ((projection.globalFailures ?? []).length > 0)
			sections.push(
				"### Other trees' reported failures (avoid duplicate attempts; reproduce before treating as fact)",
				...(projection.globalFailures ?? []).map(
					(record) => `- ${record.id} ${record.tree}/${record.author}: ${JSON.stringify(record.payload)}`,
				),
			);
	}

	sections.push(
		"### Your lineage (root first; each ancestor's step and outcome)",
		...projection.lineage.map((record) => {
			const idea = ideaOf(record);
			if (!idea) return `- ${record.id} (non-idea record)`;
			const outcome = idea.status === "dead" ? `DEAD — ${idea.death?.reason ?? "no reason"}` : "alive";
			return `- ${record.id} "${idea.title}" [${outcome}]\n  prompt: ${idea.prompt}`;
		}),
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

	const sharedFacts = projection.sharedFacts ?? [];
	const latestFootholds = new Map<string, (typeof sharedFacts)[number]>();
	for (const fact of sharedFacts) {
		if (fact.payload.factType === "foothold" && !latestFootholds.has(fact.payload.subject))
			latestFootholds.set(fact.payload.subject, fact);
	}
	const reusableFootholds = [...latestFootholds.values()].filter(
		(fact) =>
			fact.payload.footholdStatus === "verified" &&
			(fact.payload.persistence === "reusable" || fact.payload.persistence === "persistent"),
	);
	if (reusableFootholds.length > 0) {
		sections.push(
			"### Reusable footholds (verified shared entry points — continue internal work from these)",
			...reusableFootholds.map(
				(fact) =>
					`- ${fact.payload.subject}: asset=${fact.payload.asset ?? "?"}, method=${fact.payload.method ?? "?"}, endpoint=${fact.payload.endpoint ?? "?"}, session=${fact.payload.sessionId ?? "?"}, executionRef=${fact.payload.executionRef ?? "?"}`,
			),
		);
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

	const globalRecords = projection.globalRecords ?? [];
	if (globalRecords.length > 0) {
		sections.push(
			"### Unified blackboard: other solver trees (context only; reproduce evidence before citing)",
			...globalRecords.map(
				(record) => `- ${record.id} [${record.kind}] by ${record.author}: ${JSON.stringify(record.payload)}`,
			),
		);
	}

	const directions = projection.directions ?? [];
	if (directions.length > 0) {
		sections.push(
			"### Operator directions (newest first; authoritative within scope)",
			...directions.map(
				(direction) =>
					`- ${direction.id}${direction.agent ? ` for ${direction.agent}` : direction.tree ? ` for ${direction.tree}` : " global"}: ${direction.text}`,
			),
		);
	}

	const toolEvidence = projection.toolEvidence ?? [];
	if (toolEvidence.length > 0) {
		sections.push(
			"### Tool evidence (orchestrator captured; cite these IDs in facts/claims)",
			...toolEvidence.map(
				(record) =>
					`- ${record.id} ${String(record.payload.tool ?? "tool")} ${record.payload.isError === true ? "ERROR" : "OK"} sha256=${String(record.payload.outputSha256 ?? "")} output=${String(record.payload.outputPreview ?? "")}`,
			),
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
Act on your step now: execute it, or decompose it into forward-only next steps, or file exhaustion if you are truly stuck. End the turn with a valid submit_turn_result call.`;
}

export function renderPrimarySolverTurn(ctx: TurnPromptContext, note?: string): string {
	return `${renderProjection(ctx.projection)}

${renderClaimedBlock(ctx.claimed)}## Solve the challenge directly
${ctx.stepPrompt}
${note === undefined ? "" : `\nOperator update: ${note}\n`}
Continue from your own previous tests. Probe the next useful hypothesis and record the observed output. Submit action=executed to continue, action=flag with proof if solved, or action=exhausted with a concrete handoff only when you judge solo work has no productive next step. Do not propose child ideas.`;
}

/** The §5.2 evidence-scored synthesis turn after every child idea is dead. */
export function renderRefillTurn(ctx: TurnPromptContext, refillsLeft: number): string {
	return `${renderProjection(ctx.projection)}

## Evidence-scored synthesis for your step "${ctx.stepTitle}"
All follow-up ideas of your step are dead. Use only the descendant-chain synthesis evidence above plus global structured facts to decide whether one genuinely NEW executable next step exists.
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
 * model can budget itself. There is no wall-clock cutoff: the pass ends
 * when the Scout submits. `direction` carries the user's steering text when
 * a re-seed was steered mid-run (§14.17).
 */
export function renderSeedScoutTurn(
	scope: ConfirmedScope,
	budgets: {
		maxTrees: number;
		mainReconMaxToolCalls: number;
		mainReconCommandTimeoutSec: number;
	},
	options: { direction?: string; claimed?: readonly string[]; heroMode?: boolean } = {},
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
		`Hard bounds, enforced by the engine rather than by your judgment: the Scout pass ends after ${budgets.mainReconMaxToolCalls} tool executions, and every bash command is capped at ${budgets.mainReconCommandTimeoutSec} seconds. There is no wall-clock cutoff — the pass ends when you submit, so prefer a few decisive probes over a serial checklist and submit as early as your evidence allows.`,
		`Propose up to ${budgets.maxTrees * 2} genuinely different starting points ("what do we investigate first, and how"). Include relevant reconnaissance evidence in each seed prompt. Divergence lives at the starting points: two seeds that differ only in payload wording are one seed. The top ${budgets.maxTrees} unique seeds by priority are planted now; the rest are kept as leftovers for later planting.`,
	);
	// F14: pentest runs seed one tree per confirmed service port.
	if (scope.category === "pentest") {
		sections.push(
			"## Pentest seeding doctrine",
			"- Spend the bounded pass on a full port scan and service identification first (nmap -sV, chunked; a full -p- pass when the bounds allow) — decide from actual banners, never guesses.",
			'- Propose one seed per confirmed service port: the title carries "host:port service", and the prompt carries the reconnaissance starting point — banner, version, and the first exploitation hypothesis.',
			"- Initial seeds cover externally reachable entry services only. Internal discovery and lateral movement are downstream stages unlocked by a verified foothold, not speculative initial seeds.",
			"- Order priorities by exploitability: known-vulnerable versions and anonymous-access services first, hardened or filtered services last.",
			`- Spend the whole tree budget when the ports justify it: ${budgets.maxTrees} concrete per-port seeds beat two vague "probe the web" ones.`,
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
	// F17 forest hygiene: pairwise-exclusive seeds, one per attack surface.
	sections.push(
		"## Seed exclusivity (forest hygiene)",
		"Seeds must be pairwise MUTUALLY EXCLUSIVE by attack surface: different host:port pairs, or — on the same port — genuinely different vulnerability classes or path families. Two seeds on the same host:port with the same bug class are one seed.",
		options.heroMode
			? "HERO-GoT: if a single service admits two distinct vulnerability classes or path families, propose separate falsifiable hypotheses for them. Give each an expected observation; avoid near-duplicate probes."
			: "When the target surface offers a single service, propose ONE seed for it and fold the alternative angles into its prompt and rationale (leftovers are kept for later planting, not for duplicates).",
		"Order priority strictly by dependency: connectivity first, then service enumeration, then exploitation, then post-exploitation — starting points with no prerequisites outrank everything else.",
	);
	sections.push(
		`End the turn with exactly one submit_seeds call carrying every proposal: { title, prompt, rationale, expectedObservation, priority }.`,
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
	options: { strict?: boolean; direction?: string; heroMode?: boolean } = {},
): string {
	const sections: string[] = [];
	if (options.strict) {
		sections.push(
			"## Your previous answer produced no valid seeds",
			"A valid seed needs a non-empty title and prompt, a rationale, an expected observation, and a numeric priority. Reply with exactly one submit_seeds call and nothing else.",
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
		...(options.heroMode
			? [
					"For HERO-GoT, propose two competing, falsifiable hypotheses for one challenge when evidence permits, with distinct expected observations; a shared service is allowed only for different vulnerability classes or path families.",
				]
			: []),
		`End the turn with exactly one submit_seeds call carrying every proposal: { title, prompt, rationale, expectedObservation, priority }.`,
	);
	return sections.join("\n");
}

/** The §7 patrol turn: the forest digest plus the decision contract. */
export function renderPatrolTurn(digest: string, heroMode = false): string {
	return `${digest}

## Your patrol decision (scheduling only — never inject ideas into a tree)
${heroMode ? "- HERO-GoT: compare expected and actual observations, inspect cited evidence and reported failures, then adapt the plan. Plant a distinct leftover or new hypothesis when the current one is refuted; wake an agent only for a concrete missing observation. A reported failure is a lead, not proof.\n" : ""}
- Wake: name stalled agents to nudge (the suggested targets above), or blocked agents worth retrying.
- Plant: while tree budget remains, plant a leftover seed by index or propose a genuinely new starting point — never one materially identical to an existing tree. Before planting, check the seed's ground against the claimed attack surface and the live trees' territory in the digest: overlapping ground is never planted.
- Finish: only when every tree is dead and nothing remains to plant.
End the turn with exactly one patrol_decision call: { wakes?: agentIDs, plants?: [{ leftover: index } | { seed: {...} }], finish?: boolean, note? }. An empty decision means: do nothing this tick.`;
}
