/**
 * targets.ts — forest-level target/service work and coverage ledger.
 *
 * The ledger is immutable, serializable shared memory. Target claims use
 * leases and compare-and-set semantics; terminal entries cannot be reopened
 * accidentally. Attempts are keyed by semantic intent rather than command
 * spelling so sibling agents can reuse active work and negative results.
 */

import type { ChallengeCategory } from "../challenge.ts";
import type {
	AccessEntry,
	Forest,
	IdeaPurpose,
	TargetAttempt,
	TargetAttemptOutcome,
	TargetEntry,
	TargetNegativeFinding,
	TargetPhase,
	TargetState,
} from "./types.ts";

export const DEFAULT_TARGET_LEASE_MS = 10 * 60 * 1000;
export const DEFAULT_ATTEMPT_LEASE_MS = 5 * 60 * 1000;

export interface TargetRef {
	readonly target: string;
	readonly port?: string;
	readonly service?: string;
	/** Names or addresses already proven to identify the same host. */
	readonly aliases?: readonly string[];
}

export interface TargetClaim {
	readonly claimedBy: string;
	readonly discoveredVia?: string;
	readonly leaseDurationMs?: number;
	/** Only explicit re-exploration/force may reopen exhausted or covered work. */
	readonly purpose?: IdeaPurpose;
	readonly force?: boolean;
}

export type TargetClaimReason = "acquired" | "refreshed" | "held-by-other" | "terminal-state";

export interface TargetClaimResult {
	readonly forest: Forest;
	readonly acquired: boolean;
	readonly reason: TargetClaimReason;
	readonly entry: TargetEntry;
}

export interface TargetAttemptRef extends TargetRef {
	readonly technique: string;
	readonly scope?: string;
	readonly parameters?: Readonly<Record<string, string | number | boolean>>;
}

export interface TargetAttemptClaim {
	readonly claimedBy: string;
	readonly leaseDurationMs?: number;
	readonly purpose?: IdeaPurpose;
	readonly force?: boolean;
}

export type TargetAttemptClaimReason =
	| "acquired"
	| "refreshed"
	| "target-held"
	| "target-terminal"
	| "attempt-in-flight"
	| "covered-negative"
	| "covered-positive";

export interface TargetAttemptClaimResult {
	readonly forest: Forest;
	readonly acquired: boolean;
	readonly reason: TargetAttemptClaimReason;
	readonly attempt?: TargetAttempt;
}

export type TargetAttemptCompletion =
	| {
			readonly outcome: "negative";
			readonly summary?: string;
			readonly evidence?: readonly string[];
			readonly negative: TargetNegativeFinding;
	  }
	| {
			readonly outcome: Exclude<TargetAttemptOutcome, "running" | "negative">;
			readonly summary?: string;
			readonly evidence?: readonly string[];
	  };

interface CanonicalTargetRef {
	readonly target: string;
	readonly port?: string;
	readonly service?: string;
	readonly aliases: readonly string[];
}

const TARGET_PHASES: readonly TargetPhase[] = [
	"discovery",
	"service-enum",
	"initial-access",
	"local-enum",
	"privesc",
	"credential",
	"pivot",
	"lateral",
	"loot",
	"exhausted",
];

const DEFAULT_PORTS: Readonly<Record<string, string>> = {
	http: "80",
	https: "443",
	ssh: "22",
	ftp: "21",
	smtp: "25",
	dns: "53",
	postgres: "5432",
	mysql: "3306",
	mssql: "1433",
	smb: "445",
};

const SERVICE_ALIASES: Readonly<Record<string, string>> = {
	www: "http",
	"ssl/http": "https",
	"tls/http": "https",
	postgresql: "postgres",
	"ms-sql-s": "mssql",
	"microsoft-ds": "smb",
};

function normalizePort(raw: string | undefined): string | undefined {
	const value = raw?.trim();
	if (!value) return undefined;
	if (!/^\d{1,5}$/.test(value)) return value.toLowerCase();
	const numeric = Number(value);
	return numeric <= 65_535 ? String(numeric) : value;
}

export function normalizeServiceName(raw: string | undefined): string | undefined {
	const value = raw?.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, "-");
	if (!value) return undefined;
	return SERVICE_ALIASES[value] ?? value;
}

/** Canonicalize host identity while retaining URLs separately for display. */
export function normalizeHost(raw: string): string {
	let value = raw.normalize("NFKC").trim();
	if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
	value = value.replace(/\.$/, "").toLowerCase();
	const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
	if (ipv4) {
		const octets = ipv4.slice(1).map(Number);
		if (octets.every((octet) => octet <= 255)) return octets.join(".");
	}
	if (value !== "" && !/[\s/:]/.test(value)) {
		try {
			return new URL(`http://${value}`).hostname.replace(/\.$/, "").toLowerCase();
		} catch {
			// Keep unusual lab hostnames usable instead of rejecting them.
		}
	}
	return value;
}

/** Split a bare host:port or bracketed IPv6:port. URLs stay intact for display. */
export function splitTarget(raw: string): TargetRef {
	const text = raw.trim();
	if (/^[a-z][a-z\d+.-]*:\/\//i.test(text)) return { target: text };
	const bracketed = /^\[([^\]]+)](?::(\d{1,5}))?$/.exec(text);
	if (bracketed?.[1] !== undefined) {
		return {
			target: bracketed[1],
			...(bracketed[2] !== undefined ? { port: normalizePort(bracketed[2]) } : {}),
		};
	}
	if ((text.match(/:/g) ?? []).length === 1) {
		const hostPort = /^(.+):(\d{1,5})$/.exec(text);
		if (hostPort?.[1] !== undefined && hostPort[2] !== undefined) {
			return { target: hostPort[1].trim(), port: normalizePort(hostPort[2]) };
		}
	}
	return { target: text };
}

function canonicalTargetRef(ref: TargetRef): CanonicalTargetRef {
	const raw = ref.target.trim();
	let parsedTarget = raw;
	let parsedPort: string | undefined;
	let parsedService: string | undefined;
	if (/^[a-z][a-z\d+.-]*:\/\//i.test(raw)) {
		try {
			const url = new URL(raw);
			parsedTarget = url.hostname;
			parsedPort = normalizePort(url.port);
			parsedService = normalizeServiceName(url.protocol.slice(0, -1));
		} catch {
			// Preserve malformed challenge URLs as opaque targets.
		}
	} else {
		const split = splitTarget(raw);
		parsedTarget = split.target;
		parsedPort = split.port;
	}
	const service = normalizeServiceName(ref.service) ?? parsedService;
	const port = normalizePort(ref.port) ?? parsedPort ?? (service !== undefined ? DEFAULT_PORTS[service] : undefined);
	const target = normalizeHost(parsedTarget);
	const aliases = [...new Set((ref.aliases ?? []).map((alias) => canonicalTargetRef({ target: alias }).target))]
		.filter((alias) => alias !== "" && alias !== target)
		.sort();
	return {
		target,
		...(port !== undefined ? { port } : {}),
		...(service !== undefined ? { service } : {}),
		aliases,
	};
}

/** Public canonical form used by deterministic intake/registration code. */
export function normalizeTargetRef(ref: TargetRef): TargetRef {
	const canonical = canonicalTargetRef(ref);
	return {
		target: canonical.target,
		...(canonical.port !== undefined ? { port: canonical.port } : {}),
		...(canonical.service !== undefined ? { service: canonical.service } : {}),
		...(canonical.aliases.length > 0 ? { aliases: canonical.aliases } : {}),
	};
}

/** The normalized host+service-port key of a target. */
export function targetKeyOf(target: string, port?: string): string {
	const canonical = canonicalTargetRef({ target, ...(port !== undefined ? { port } : {}) });
	return `${canonical.target}|${canonical.port ?? ""}`;
}

function entryHosts(entry: TargetEntry): readonly string[] {
	const canonical = normalizeHost(entry.canonicalTarget ?? canonicalTargetRef({ target: entry.target }).target);
	return [canonical, ...(entry.aliases ?? []).map(normalizeHost)].filter(
		(host, index, all) => host !== "" && all.indexOf(host) === index,
	);
}

function equivalentHosts(targets: readonly TargetEntry[], initial: readonly string[]): Set<string> {
	const hosts = new Set(initial.map(normalizeHost).filter(Boolean));
	let changed = true;
	while (changed) {
		changed = false;
		for (const entry of targets) {
			const names = entryHosts(entry);
			if (!names.some((name) => hosts.has(name))) continue;
			for (const name of names) {
				if (hosts.has(name)) continue;
				hosts.add(name);
				changed = true;
			}
		}
	}
	return hosts;
}

function targetMatches(entry: TargetEntry, hosts: ReadonlySet<string>, port: string | undefined): boolean {
	return normalizePort(entry.port) === port && entryHosts(entry).some((host) => hosts.has(host));
}

/** Find a service entry through its canonical host or any registered alias. */
export function findTarget(targets: readonly TargetEntry[], target: string, port?: string): TargetEntry | undefined {
	const canonical = canonicalTargetRef({ target, ...(port !== undefined ? { port } : {}) });
	const hosts = equivalentHosts(targets, [canonical.target]);
	return targets.find((entry) => targetMatches(entry, hosts, canonical.port));
}

/** Alias-aware host identity comparison, independent of service/port. */
export function targetsShareHost(targets: readonly TargetEntry[], left: string, right: string): boolean {
	const leftHost = canonicalTargetRef({ target: left }).target;
	const rightHost = canonicalTargetRef({ target: right }).target;
	return equivalentHosts(targets, [leftHost]).has(rightHost);
}

const LOCAL_FILE_EXTENSIONS = new Set([
	"7z",
	"bat",
	"bin",
	"c",
	"class",
	"cmd",
	"cpp",
	"cs",
	"css",
	"db",
	"dll",
	"exe",
	"go",
	"gz",
	"h",
	"hpp",
	"html",
	"jar",
	"java",
	"jpeg",
	"jpg",
	"js",
	"json",
	"jsx",
	"log",
	"md",
	"o",
	"out",
	"pcap",
	"pdf",
	"php",
	"png",
	"ps1",
	"py",
	"rb",
	"rs",
	"sh",
	"so",
	"sqlite",
	"svg",
	"tar",
	"toml",
	"ts",
	"tsx",
	"txt",
	"wasm",
	"xml",
	"yaml",
	"yml",
	"zip",
]);

function explicitHostnameContext(text: string, start: number, port: string | undefined): boolean {
	if (port !== undefined) return true;
	const prefix = text.slice(Math.max(0, start - 64), start);
	return /(?:^|\b)(?:host(?:name)?|target|server|domain|endpoint|address|remote(?:\s+host)?|connect(?:ing)?\s+to)\s*(?:[:=]\s*|\s+)$/i.test(
		prefix,
	);
}

/**
 * Extract a network target from prose without treating ordinary dotted local
 * filenames as hosts. URLs and IPs are always explicit. Bare/dotted hostnames
 * are inferred freely for Web/Pentest text; other categories require an
 * explicit host cue, a port, or a standalone hostname.
 */
export function targetFromText(text: string, category?: ChallengeCategory): TargetRef | undefined {
	const urlMatch = /\bhttps?:\/\/[^\s"'<>]+/i.exec(text);
	if (urlMatch?.[0] !== undefined) return normalizeTargetRef({ target: urlMatch[0].replace(/[),.;]+$/, "") });
	const ipv4Match = /\b(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?/.exec(text);
	if (ipv4Match?.[1] !== undefined) {
		const target = normalizeHost(ipv4Match[1]);
		if (/^\d+(?:\.\d+){3}$/.test(target)) {
			return { target, ...(ipv4Match[2] !== undefined ? { port: normalizePort(ipv4Match[2]) } : {}) };
		}
	}
	const hostPattern = /\b((?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z][a-z\d-]{1,62}|localhost)(?::(\d{1,5}))?/gi;
	for (const hostMatch of text.matchAll(hostPattern)) {
		if (hostMatch[1] === undefined) continue;
		const host = hostMatch[1];
		const contextual = explicitHostnameContext(text, hostMatch.index, hostMatch[2]);
		const standalone =
			text
				.trim()
				.replace(/[),.;]+$/, "")
				.toLowerCase() === host.toLowerCase();
		const extension = host.split(".").at(-1)?.toLowerCase();
		// A bare `challenge.exe` / `app.py` is still overwhelmingly likely to be
		// a local artifact, not an explicitly named network host. Require a host
		// cue (or port) before accepting a hostname with a common file extension.
		if (!contextual && extension !== undefined && LOCAL_FILE_EXTENSIONS.has(extension)) continue;
		const explicit = contextual || standalone;
		if (category !== "web" && category !== "pentest" && !explicit) continue;
		return {
			target: normalizeHost(host),
			...(hostMatch[2] !== undefined ? { port: normalizePort(hostMatch[2]) } : {}),
		};
	}
	return undefined;
}

function stateRank(state: TargetState): number {
	switch (state) {
		case "covered":
			return 4;
		case "exhausted":
			return 3;
		case "claimed":
			return 2;
		case "open":
			return 1;
	}
}

function phaseRank(phase: TargetPhase): number {
	return TARGET_PHASES.indexOf(phase);
}

function furthestPhase(left: TargetPhase, right: TargetPhase): TargetPhase {
	return phaseRank(right) > phaseRank(left) ? right : left;
}

function mergeTargetEntries(entries: readonly TargetEntry[], canonical: CanonicalTargetRef, now: number): TargetEntry {
	const display = entries[0];
	if (display === undefined) throw new Error("mergeTargetEntries requires at least one entry");
	const newest = entries.reduce((latest, entry) => (entry.updatedAt > latest.updatedAt ? entry : latest), display);
	const strongest = entries.reduce(
		(best, entry) => (stateRank(entry.state) > stateRank(best.state) ? entry : best),
		display,
	);
	const claimOwner = entries
		.filter((entry) => entry.state === "claimed" && entry.claimedBy !== undefined)
		.reduce<TargetEntry | undefined>(
			(latest, entry) => (latest === undefined || entry.updatedAt > latest.updatedAt ? entry : latest),
			undefined,
		);
	const phase = entries.reduce((furthest, entry) => furthestPhase(furthest, entry.phase), display.phase);
	const canonicalHost = normalizeHost(display.canonicalTarget ?? canonical.target);
	const aliases = [
		...new Set([...entries.flatMap(entryHosts), ...canonical.aliases].filter((host) => host !== canonicalHost)),
	].sort();
	const service = canonical.service ?? newest.service;
	return {
		target: display.target,
		canonicalTarget: canonicalHost,
		...(aliases.length > 0 ? { aliases } : {}),
		...(canonical.port !== undefined ? { port: canonical.port } : {}),
		...(service !== undefined ? { service } : {}),
		...(strongest.state === "claimed" && claimOwner?.claimedBy !== undefined
			? { claimedBy: claimOwner.claimedBy }
			: {}),
		...(strongest.state === "claimed" && claimOwner?.leaseExpiresAt !== undefined
			? { leaseExpiresAt: claimOwner.leaseExpiresAt }
			: {}),
		flagsConfirmed: Math.max(...entries.map((entry) => entry.flagsConfirmed)),
		state: strongest.state,
		phase,
		...(newest.discoveredVia !== undefined ? { discoveredVia: newest.discoveredVia } : {}),
		updatedAt: now,
	};
}

function upsert(
	targets: readonly TargetEntry[],
	ref: TargetRef,
	patch: Partial<TargetEntry>,
	now: number,
): TargetEntry[] {
	const canonical = canonicalTargetRef(ref);
	const hosts = equivalentHosts(targets, [canonical.target, ...canonical.aliases]);
	const matches = targets
		.map((entry, index) => ({ entry, index }))
		.filter(({ entry }) => targetMatches(entry, hosts, canonical.port));
	if (matches.length === 0) {
		const split = splitTarget(ref.target);
		const entry: TargetEntry = {
			target: split.target,
			canonicalTarget: canonical.target,
			...(canonical.aliases.length > 0 ? { aliases: canonical.aliases } : {}),
			...(canonical.port !== undefined ? { port: canonical.port } : {}),
			...(canonical.service !== undefined ? { service: canonical.service } : {}),
			flagsConfirmed: 0,
			state: "open",
			phase: "discovery",
			...patch,
			updatedAt: now,
		};
		return [...targets, entry];
	}
	const firstIndex = matches[0]?.index ?? targets.length;
	const merged: TargetEntry = {
		...mergeTargetEntries(
			matches.map(({ entry }) => entry),
			canonical,
			now,
		),
		...patch,
		updatedAt: now,
	};
	const matchingIndexes = new Set(matches.map(({ index }) => index));
	const next = targets.filter((_, index) => !matchingIndexes.has(index));
	next.splice(firstIndex, 0, merged);
	return next;
}

function withoutTargetClaim(entry: TargetEntry, state: TargetState, phase: TargetPhase, now: number): TargetEntry {
	return {
		target: entry.target,
		...(entry.canonicalTarget !== undefined ? { canonicalTarget: entry.canonicalTarget } : {}),
		...(entry.aliases !== undefined ? { aliases: entry.aliases } : {}),
		...(entry.port !== undefined ? { port: entry.port } : {}),
		...(entry.service !== undefined ? { service: entry.service } : {}),
		flagsConfirmed: entry.flagsConfirmed,
		state,
		phase,
		...(entry.discoveredVia !== undefined ? { discoveredVia: entry.discoveredVia } : {}),
		updatedAt: now,
	};
}

function coalesceTargets(targets: readonly TargetEntry[], now: number): TargetEntry[] {
	const result: TargetEntry[] = [];
	for (const entry of targets) {
		const key = targetKeyOf(entry.canonicalTarget ?? entry.target, entry.port);
		const index = result.findIndex(
			(candidate) => targetKeyOf(candidate.canonicalTarget ?? candidate.target, candidate.port) === key,
		);
		if (index === -1) {
			result.push(entry);
			continue;
		}
		const previous = result[index];
		if (previous === undefined) continue;
		result[index] = mergeTargetEntries(
			[previous, entry],
			canonicalTargetRef({
				target: entry.canonicalTarget ?? entry.target,
				port: entry.port,
				service: entry.service,
			}),
			now,
		);
	}
	return result;
}

/** Register a canonical host and aliases, updating every known door transitively. */
export function registerTargetAliases(
	forest: Forest,
	canonicalTarget: string,
	aliases: readonly string[],
	now: number,
): Forest {
	const canonical = normalizeHost(canonicalTargetRef({ target: canonicalTarget }).target);
	const aliasHosts = aliases.map((alias) => canonicalTargetRef({ target: alias }).target);
	const targets = forest.targets ?? [];
	const hosts = equivalentHosts(targets, [canonical, ...aliasHosts]);
	const normalizedAliases = [...hosts].filter((host) => host !== canonical).sort();
	let matched = false;
	const updated = targets.map((entry) => {
		if (!entryHosts(entry).some((host) => hosts.has(host))) return entry;
		matched = true;
		return {
			...entry,
			canonicalTarget: canonical,
			...(normalizedAliases.length > 0 ? { aliases: normalizedAliases } : {}),
		};
	});
	const coalesced = matched
		? coalesceTargets(updated, now)
		: upsert(
				updated,
				{ target: canonicalTarget, ...(normalizedAliases.length > 0 ? { aliases: normalizedAliases } : {}) },
				{},
				now,
			);
	const next = matched
		? coalesced.map((entry) =>
				entryHosts(entry).some((host) => hosts.has(host)) ? { ...entry, updatedAt: now } : entry,
			)
		: coalesced;
	return { ...forest, targets: next };
}

/** Compare-and-set claim with an expiring lease and terminal-state protection. */
export function tryClaimTarget(forest: Forest, ref: TargetRef, claim: TargetClaim, now: number): TargetClaimResult {
	const existing = findTarget(forest.targets ?? [], ref.target, ref.port);
	const mayReopen = claim.force === true || claim.purpose === "reexplore" || claim.purpose === "lateral";
	if (existing !== undefined && (existing.state === "covered" || existing.state === "exhausted") && !mayReopen) {
		return { forest, acquired: false, reason: "terminal-state", entry: existing };
	}
	const heldByOther =
		existing?.state === "claimed" &&
		existing.claimedBy !== undefined &&
		existing.claimedBy !== claim.claimedBy &&
		existing.leaseExpiresAt !== undefined &&
		existing.leaseExpiresAt > now;
	if (heldByOther && existing !== undefined) {
		return { forest, acquired: false, reason: "held-by-other", entry: existing };
	}
	const duration = Number.isFinite(claim.leaseDurationMs)
		? Math.max(1, Math.trunc(claim.leaseDurationMs ?? DEFAULT_TARGET_LEASE_MS))
		: DEFAULT_TARGET_LEASE_MS;
	const targets = upsert(
		forest.targets ?? [],
		ref,
		{
			claimedBy: claim.claimedBy,
			leaseExpiresAt: now + duration,
			state: "claimed",
			...(mayReopen && existing?.phase === "exhausted" ? { phase: "discovery" as const } : {}),
			...(claim.discoveredVia !== undefined ? { discoveredVia: claim.discoveredVia } : {}),
		},
		now,
	);
	const next = { ...forest, targets };
	const entry = findTarget(targets, ref.target, ref.port);
	if (entry === undefined) throw new Error("tryClaimTarget failed to persist its target");
	return {
		forest: next,
		acquired: true,
		reason: existing?.claimedBy === claim.claimedBy ? "refreshed" : "acquired",
		entry,
	};
}

/** Compatibility wrapper; callers needing refusal details should use tryClaimTarget. */
export function claimTarget(forest: Forest, ref: TargetRef, claim: TargetClaim, now: number): Forest {
	return tryClaimTarget(forest, ref, claim, now).forest;
}

/** Release exactly one active claim; a non-owner cannot release another agent's lease. */
export function releaseTargetClaim(
	forest: Forest,
	ref: Pick<TargetRef, "target" | "port">,
	claimedBy: string,
	now: number,
	force = false,
): Forest {
	const existing = findTarget(forest.targets ?? [], ref.target, ref.port);
	if (existing?.state !== "claimed" || (!force && existing.claimedBy !== claimedBy)) return forest;
	return {
		...forest,
		targets: (forest.targets ?? []).map((entry) =>
			entry === existing ? withoutTargetClaim(entry, "open", entry.phase, now) : entry,
		),
	};
}

/** Death/timeout hook: release every active service lease held by one agent. */
export function releaseTargetClaimsByAgent(forest: Forest, agentID: string, now: number): Forest {
	let changed = false;
	const targets = (forest.targets ?? []).map((entry) => {
		if (entry.state !== "claimed" || entry.claimedBy !== agentID) return entry;
		changed = true;
		return withoutTargetClaim(entry, "open", entry.phase, now);
	});
	return changed ? { ...forest, targets } : forest;
}

/** Patrol hook: reclaim work whose lease expired without a terminal report. */
export function releaseExpiredTargetClaims(forest: Forest, now: number): Forest {
	let changed = false;
	const targets = (forest.targets ?? []).map((entry) => {
		if (entry.state !== "claimed" || entry.leaseExpiresAt === undefined || entry.leaseExpiresAt > now) return entry;
		changed = true;
		return withoutTargetClaim(entry, "open", entry.phase, now);
	});
	return changed ? { ...forest, targets } : forest;
}

/** Advance lifecycle monotonically; stale updates and regressions are no-ops. */
export function advanceTargetPhase(forest: Forest, ref: TargetRef, phase: TargetPhase, now: number): Forest {
	const existing = findTarget(forest.targets ?? [], ref.target, ref.port);
	if (existing !== undefined && phaseRank(phase) <= phaseRank(existing.phase)) return forest;
	if (phase === "exhausted") {
		const withPhase = { ...forest, targets: upsert(forest.targets ?? [], ref, { phase }, now) };
		return markTargetState(withPhase, ref.target, ref.port, "exhausted", now);
	}
	return { ...forest, targets: upsert(forest.targets ?? [], ref, { phase }, now) };
}

/** confirmFlag hook: the target yielded one more operator-confirmed flag. */
export function incrementTargetFlags(forest: Forest, target: string, port: string | undefined, now: number): Forest {
	const existing = findTarget(forest.targets ?? [], target, port);
	if (existing === undefined) return forest;
	const targets = upsert(
		forest.targets ?? [],
		{ target, ...(port !== undefined ? { port } : {}) },
		{ flagsConfirmed: existing.flagsConfirmed + 1 },
		now,
	);
	return { ...forest, targets };
}

/** Flip target state; terminal reports release the active lease. */
export function markTargetState(
	forest: Forest,
	target: string,
	port: string | undefined,
	state: TargetState,
	now: number,
): Forest {
	const existing = findTarget(forest.targets ?? [], target, port);
	if (existing === undefined) return forest;
	if (state === "covered" || state === "exhausted" || state === "open") {
		const phase = existing.phase;
		return {
			...forest,
			targets: (forest.targets ?? []).map((entry) =>
				entry === existing ? withoutTargetClaim(entry, state, phase, now) : entry,
			),
		};
	}
	const targets = upsert(forest.targets ?? [], { target, ...(port !== undefined ? { port } : {}) }, { state }, now);
	return { ...forest, targets };
}

/** Canonical host part of a ledger entry. */
export function hostOf(entry: Pick<TargetEntry, "target" | "port" | "canonicalTarget">): string {
	return normalizeHost(entry.canonicalTarget ?? canonicalTargetRef({ target: entry.target, port: entry.port }).target);
}

/** Mark one proven alias-equivalent ingress door covered and return its prior claimant for steering. */
export function coverHostDoors(
	forest: Forest,
	host: string,
	now: number,
	port?: string,
): { forest: Forest; covered: readonly TargetEntry[] } {
	// Proven access without a known ingress port advances the host lifecycle,
	// but must not close every unrelated service/hypothesis on that host.
	if (port === undefined) return { forest, covered: [] };
	const targets = forest.targets ?? [];
	const wanted = equivalentHosts(targets, [canonicalTargetRef({ target: host }).target]);
	const covered: TargetEntry[] = [];
	const next = targets.map((entry) => {
		if (
			!entryHosts(entry).some((name) => wanted.has(name)) ||
			normalizePort(entry.port) !== normalizePort(port) ||
			entry.state === "covered"
		)
			return entry;
		const phase = furthestPhase(entry.phase, "initial-access");
		covered.push({ ...entry, state: "covered", phase, updatedAt: now });
		return withoutTargetClaim(entry, "covered", phase, now);
	});
	if (covered.length === 0) return { forest, covered: [] };
	return { forest: { ...forest, targets: next }, covered };
}

/** Access entries registered for one normalized host (proven first, newest first). */
export function accessForHost(
	access: readonly AccessEntry[],
	host: string,
	targets: readonly TargetEntry[] = [],
): AccessEntry[] {
	const wanted = equivalentHosts(targets, [canonicalTargetRef({ target: host }).target]);
	return access
		.filter((entry) => wanted.has(canonicalTargetRef({ target: entry.host }).target))
		.sort((left, right) => Number(right.reentryProven) - Number(left.reentryProven) || right.at - left.at);
}

function normalizeAttemptText(value: string | undefined): string {
	return (value ?? "").normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
}

function normalizeAttemptValue(value: string | undefined): string {
	return (value ?? "").normalize("NFKC").trim().replace(/\s+/g, " ");
}

function parameterKey(parameters: TargetAttemptRef["parameters"]): string {
	return Object.entries(parameters ?? {})
		.sort(([left], [right]) => left.localeCompare(right))
		.map(
			([key, value]) =>
				`${normalizeAttemptText(key)}=${typeof value === "string" ? normalizeAttemptValue(value) : String(value)}`,
		)
		.join("&");
}

function attemptDimensions(ref: TargetAttemptRef): string {
	const canonical = canonicalTargetRef(ref);
	return [
		canonical.port ?? "",
		canonical.service ?? "",
		normalizeAttemptText(ref.technique),
		normalizeAttemptValue(ref.scope),
		parameterKey(ref.parameters),
	].join("|");
}

/** Stable semantic fingerprint; command-line spelling is intentionally absent. */
export function targetAttemptFingerprint(ref: TargetAttemptRef): string {
	const canonical = canonicalTargetRef(ref);
	return `${canonical.target}|${attemptDimensions(ref)}`;
}

function attemptRefOf(attempt: TargetAttempt): TargetAttemptRef {
	return {
		target: attempt.target,
		...(attempt.port !== undefined ? { port: attempt.port } : {}),
		...(attempt.service !== undefined ? { service: attempt.service } : {}),
		technique: attempt.technique,
		...(attempt.scope !== undefined ? { scope: attempt.scope } : {}),
		...(attempt.parameters !== undefined ? { parameters: attempt.parameters } : {}),
	};
}

/** Alias-aware lookup for equivalent work, independent of command text. */
export function findEquivalentTargetAttempt(forest: Forest, ref: TargetAttemptRef): TargetAttempt | undefined {
	const canonical = canonicalTargetRef(ref);
	const hosts = equivalentHosts(forest.targets ?? [], [canonical.target, ...canonical.aliases]);
	const dimensions = attemptDimensions(ref);
	return [...(forest.targetAttempts ?? [])]
		.sort((left, right) => right.updatedAt - left.updatedAt)
		.find(
			(attempt) =>
				hosts.has(canonicalTargetRef({ target: attempt.target }).target) &&
				attemptDimensions(attemptRefOf(attempt)) === dimensions,
		);
}

function negativeCoverageActive(attempt: TargetAttempt, now: number): boolean {
	return (
		attempt.outcome === "negative" &&
		attempt.negative !== undefined &&
		(attempt.negative.expiresAt === undefined || attempt.negative.expiresAt > now)
	);
}

/** True for an active equivalent attempt or a still-valid positive/negative result. */
export function isTargetAttemptCovered(forest: Forest, ref: TargetAttemptRef, now: number): boolean {
	const attempt = findEquivalentTargetAttempt(forest, ref);
	if (attempt === undefined) return false;
	if (attempt.outcome === "positive") return true;
	if (negativeCoverageActive(attempt, now)) return true;
	return attempt.outcome === "running" && attempt.leaseExpiresAt !== undefined && attempt.leaseExpiresAt > now;
}

function replaceAttempt(forest: Forest, previous: TargetAttempt | undefined, attempt: TargetAttempt): Forest {
	const attempts = forest.targetAttempts ?? [];
	if (previous === undefined) return { ...forest, targetAttempts: [...attempts, attempt] };
	return { ...forest, targetAttempts: attempts.map((candidate) => (candidate === previous ? attempt : candidate)) };
}

/** Atomically claim both the target service and one semantic attempt. */
export function tryStartTargetAttempt(
	forest: Forest,
	ref: TargetAttemptRef,
	claim: TargetAttemptClaim,
	now: number,
): TargetAttemptClaimResult {
	const existing = findEquivalentTargetAttempt(forest, ref);
	if (claim.force !== true && existing !== undefined) {
		if (existing.outcome === "positive") {
			return { forest, acquired: false, reason: "covered-positive", attempt: existing };
		}
		if (negativeCoverageActive(existing, now)) {
			return { forest, acquired: false, reason: "covered-negative", attempt: existing };
		}
		if (
			existing.outcome === "running" &&
			existing.claimedBy !== claim.claimedBy &&
			existing.leaseExpiresAt !== undefined &&
			existing.leaseExpiresAt > now
		) {
			return { forest, acquired: false, reason: "attempt-in-flight", attempt: existing };
		}
	}
	const targetClaim = tryClaimTarget(
		forest,
		ref,
		{
			claimedBy: claim.claimedBy,
			...(claim.leaseDurationMs !== undefined ? { leaseDurationMs: claim.leaseDurationMs } : {}),
			...(claim.purpose !== undefined ? { purpose: claim.purpose } : {}),
			...(claim.force !== undefined ? { force: claim.force } : {}),
		},
		now,
	);
	// Target cards summarize the service, but the semantic attempt is the
	// concurrency boundary. Different techniques/scopes may share one door,
	// including a covered ingress during post-access enumeration; the terminal
	// card itself remains terminal and still blocks duplicate seed ownership.
	const claimForest = targetClaim.acquired ? targetClaim.forest : forest;
	const canonical = canonicalTargetRef(ref);
	const duration = Number.isFinite(claim.leaseDurationMs)
		? Math.max(1, Math.trunc(claim.leaseDurationMs ?? DEFAULT_ATTEMPT_LEASE_MS))
		: DEFAULT_ATTEMPT_LEASE_MS;
	const scope = normalizeAttemptValue(ref.scope);
	const attempt: TargetAttempt = {
		fingerprint: targetAttemptFingerprint(ref),
		target: canonical.target,
		...(canonical.port !== undefined ? { port: canonical.port } : {}),
		...(canonical.service !== undefined ? { service: canonical.service } : {}),
		technique: normalizeAttemptText(ref.technique),
		...(scope !== "" ? { scope } : {}),
		...(ref.parameters !== undefined ? { parameters: ref.parameters } : {}),
		claimedBy: claim.claimedBy,
		outcome: "running",
		leaseExpiresAt: now + duration,
		startedAt: existing?.startedAt ?? now,
		updatedAt: now,
	};
	return {
		forest: replaceAttempt(claimForest, existing, attempt),
		acquired: true,
		reason: existing?.claimedBy === claim.claimedBy && existing.outcome === "running" ? "refreshed" : "acquired",
		attempt,
	};
}

/** Complete an owned attempt; stale/non-owner completions are ignored. */
export function completeTargetAttempt(
	forest: Forest,
	fingerprint: string,
	claimedBy: string,
	completion: TargetAttemptCompletion,
	now: number,
): Forest {
	const existing = (forest.targetAttempts ?? []).find((attempt) => attempt.fingerprint === fingerprint);
	if (existing === undefined || existing.outcome !== "running" || existing.claimedBy !== claimedBy) return forest;
	if (
		completion.outcome === "negative" &&
		(completion.negative.conclusion.trim() === "" || completion.negative.evidence.length === 0)
	) {
		throw new Error("negative target attempts require a conclusion and at least one evidence reference");
	}
	const completed: TargetAttempt = {
		fingerprint: existing.fingerprint,
		target: existing.target,
		...(existing.port !== undefined ? { port: existing.port } : {}),
		...(existing.service !== undefined ? { service: existing.service } : {}),
		technique: existing.technique,
		...(existing.scope !== undefined ? { scope: existing.scope } : {}),
		...(existing.parameters !== undefined ? { parameters: existing.parameters } : {}),
		claimedBy,
		outcome: completion.outcome,
		...(completion.summary !== undefined ? { summary: completion.summary } : {}),
		...(completion.evidence !== undefined ? { evidence: completion.evidence } : {}),
		...(completion.outcome === "negative" ? { negative: completion.negative } : {}),
		startedAt: existing.startedAt,
		updatedAt: now,
	};
	return replaceAttempt(forest, existing, completed);
}

/** Death/timeout hook: active attempts become inconclusive and stop blocking. */
export function releaseTargetAttemptsByAgent(forest: Forest, agentID: string, now: number, reason: string): Forest {
	let changed = false;
	const targetAttempts = (forest.targetAttempts ?? []).map((attempt): TargetAttempt => {
		if (attempt.outcome !== "running" || attempt.claimedBy !== agentID) return attempt;
		changed = true;
		return {
			fingerprint: attempt.fingerprint,
			target: attempt.target,
			...(attempt.port !== undefined ? { port: attempt.port } : {}),
			...(attempt.service !== undefined ? { service: attempt.service } : {}),
			technique: attempt.technique,
			...(attempt.scope !== undefined ? { scope: attempt.scope } : {}),
			...(attempt.parameters !== undefined ? { parameters: attempt.parameters } : {}),
			claimedBy: agentID,
			outcome: "inconclusive",
			summary: reason,
			startedAt: attempt.startedAt,
			updatedAt: now,
		};
	});
	return changed ? { ...forest, targetAttempts } : forest;
}

/** Unified engine hook for an agent death, failure, timeout, or cancellation. */
export function releaseAgentClaims(forest: Forest, agentID: string, now: number, reason = "agent stopped"): Forest {
	return releaseTargetAttemptsByAgent(releaseTargetClaimsByAgent(forest, agentID, now), agentID, now, reason);
}

const ACCESS_USAGE_CAP = 100;

/** One attack-graph card per canonical host, with doors and persisted access. */
export function hostCardLines(targets: readonly TargetEntry[], access: readonly AccessEntry[]): string[] {
	const hosts = new Map<string, TargetEntry[]>();
	for (const entry of targets) {
		const host = hostOf(entry);
		const list = hosts.get(host) ?? [];
		list.push(entry);
		hosts.set(host, list);
	}
	for (const entry of access) {
		const matched = targets.find((target) => targetsShareHost(targets, target.target, entry.host));
		const host = matched === undefined ? canonicalTargetRef({ target: entry.host }).target : hostOf(matched);
		if (!hosts.has(host)) hosts.set(host, []);
	}
	return [...hosts.entries()]
		.sort((left, right) => {
			const latest = (entries: TargetEntry[]) => entries.reduce((max, entry) => Math.max(max, entry.updatedAt), 0);
			return latest(right[1]) - latest(left[1]);
		})
		.map(([host, doors]) => {
			const accessEntries = accessForHost(access, host, targets);
			const owned = accessEntries.some((entry) => entry.reentryProven);
			const flags = doors.reduce((sum, entry) => sum + entry.flagsConfirmed, 0);
			const doorText =
				doors.length === 0
					? "no ledger doors"
					: doors
							.sort(
								(left, right) =>
									left.target.localeCompare(right.target) || (left.port ?? "").localeCompare(right.port ?? ""),
							)
							.map((entry) => {
								const where = entry.port !== undefined ? `:${entry.port}` : "";
								const who = entry.claimedBy !== undefined ? ` ${entry.claimedBy}` : "";
								return `${entry.target}${where}[${entry.state}${who}] phase=${entry.phase}`;
							})
							.join(" ");
			const accessText =
				accessEntries.length === 0
					? ""
					: `; access: ${accessEntries
							.map(
								(entry) =>
									`${entry.accessKind} ${entry.recordId}${entry.reentryProven ? " (PROVEN)" : " (UNVERIFIED)"} usage="${entry.usage.length > ACCESS_USAGE_CAP ? `${entry.usage.slice(0, ACCESS_USAGE_CAP)}…` : entry.usage}"`,
							)
							.join(" | ")}`;
			return `${host}${owned ? " [OWNED]" : ""} flags=${flags} — ${doorText}${accessText}`;
		});
}

/** Compressed one-line-per-service target ledger rendering. */
export function targetLedgerLines(targets: readonly TargetEntry[]): string[] {
	return [...targets]
		.sort((left, right) => right.updatedAt - left.updatedAt)
		.map((entry) => {
			const where = `${entry.target}${entry.port !== undefined ? `:${entry.port}` : ""}`;
			const parts = [
				`${where} [${entry.state}]`,
				`phase=${entry.phase}`,
				`flags=${entry.flagsConfirmed}`,
				...(entry.claimedBy !== undefined ? [`claimedBy=${entry.claimedBy}`] : []),
				...(entry.service !== undefined ? [`service=${entry.service}`] : []),
				...(entry.aliases !== undefined && entry.aliases.length > 0 ? [`aliases=${entry.aliases.join(",")}`] : []),
				...(entry.discoveredVia !== undefined ? [`via=${entry.discoveredVia}`] : []),
			];
			return parts.join(" ");
		});
}

/** Compressed semantic coverage rendering for projections and patrols. */
export function targetAttemptLines(attempts: readonly TargetAttempt[]): string[] {
	return [...attempts]
		.sort((left, right) => right.updatedAt - left.updatedAt)
		.map((attempt) => {
			const where = `${attempt.target}${attempt.port !== undefined ? `:${attempt.port}` : ""}`;
			const service = attempt.service !== undefined ? ` service=${attempt.service}` : "";
			const scope = attempt.scope !== undefined ? ` scope=${attempt.scope}` : "";
			const conclusion = attempt.negative !== undefined ? ` conclusion=${attempt.negative.conclusion}` : "";
			return `${where} [${attempt.outcome}]${service} technique=${attempt.technique}${scope} by=${attempt.claimedBy}${conclusion}`;
		});
}
