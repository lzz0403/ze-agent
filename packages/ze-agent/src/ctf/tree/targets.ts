/**
 * targets.ts — the F26 forest-level target ledger (pure functions).
 *
 * Tree blackboards stay tree-isolated, but the ledger — like confirmed flags —
 * is forest-wide shared memory: every agent's projection and the patrol digest
 * render the same compressed table, so the forest can see who is working which
 * host:port, how many flags a target has yielded, and which targets look
 * exhausted. The ENGINE maintains it (spawn claims, confirm-flag increments,
 * exhaustion-driven state flips); agents never write it.
 *
 * Entries key on (target, port): `target` may itself carry a ":port" suffix —
 * the key normalizes that away so "10.0.0.5:80" and target "10.0.0.5" + port
 * "80" land on the same entry.
 */

import type { AccessEntry, Forest, TargetEntry, TargetState } from "./types.ts";

export interface TargetRef {
	readonly target: string;
	readonly port?: string;
	readonly service?: string;
}

/** Split "host:port" into its parts; a bare host keeps port undefined. */
export function splitTarget(raw: string): TargetRef {
	const text = raw.trim();
	const match = /^(.+):(\d{1,5})$/.exec(text);
	if (match && match[1] !== undefined && match[2] !== undefined) {
		return { target: match[1].trim(), port: match[2] };
	}
	return { target: text };
}

/** The dedup key of a ledger entry: host + port, lowercase. */
export function targetKeyOf(target: string, port?: string): string {
	const ref = splitTarget(target);
	const explicit = port?.trim();
	const effectivePort = explicit !== undefined && explicit !== "" ? explicit : ref.port;
	return `${ref.target.toLowerCase()}|${effectivePort ?? ""}`;
}

/** Find the ledger entry for a target (host:port suffixes normalized away). */
export function findTarget(targets: readonly TargetEntry[], target: string, port?: string): TargetEntry | undefined {
	const key = targetKeyOf(target, port);
	return targets.find((entry) => targetKeyOf(entry.target, entry.port) === key);
}

/**
 * Extract a ledger target from free text (a seed title per the pentest
 * doctrine carries "host:port service"): the first IPv4(:port) wins. Returns
 * undefined when no IP is present — non-IP targets register through the
 * explicit idea fields instead.
 */
export function targetFromText(text: string): TargetRef | undefined {
	const match = /\b(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?/.exec(text);
	if (match?.[1] === undefined) return undefined;
	return { target: match[1], ...(match[2] !== undefined ? { port: match[2] } : {}) };
}

function upsert(
	targets: readonly TargetEntry[],
	ref: TargetRef,
	patch: Partial<TargetEntry>,
	now: number,
): TargetEntry[] {
	const key = targetKeyOf(ref.target, ref.port);
	const index = targets.findIndex((entry) => targetKeyOf(entry.target, entry.port) === key);
	if (index === -1) {
		const split = splitTarget(ref.target);
		const entry: TargetEntry = {
			target: split.target,
			...(ref.port?.trim() ? { port: ref.port.trim() } : split.port !== undefined ? { port: split.port } : {}),
			...(ref.service?.trim() ? { service: ref.service.trim() } : {}),
			flagsConfirmed: 0,
			state: "open",
			...patch,
			updatedAt: now,
		};
		return [...targets, entry];
	}
	const existing = targets[index];
	if (existing === undefined) return [...targets];
	const refService = ref.service?.trim();
	const merged: TargetEntry = {
		...existing,
		...(refService !== undefined && refService !== "" && existing.service === undefined
			? { service: refService }
			: {}),
		...patch,
		updatedAt: now,
	};
	return [...targets.slice(0, index), merged, ...targets.slice(index + 1)];
}

/**
 * Claim a target for an agent (spawn time): creates the entry when absent,
 * stamps claimedBy and flips state to "claimed". A target flagged `exhausted`
 * re-opens on a fresh claim — new work on it is exactly the override path.
 */
export function claimTarget(
	forest: Forest,
	ref: TargetRef,
	claim: { claimedBy: string; discoveredVia?: string },
	now: number,
): Forest {
	const targets = upsert(
		forest.targets ?? [],
		ref,
		{
			claimedBy: claim.claimedBy,
			state: "claimed",
			...(claim.discoveredVia !== undefined ? { discoveredVia: claim.discoveredVia } : {}),
		},
		now,
	);
	return { ...forest, targets };
}

/** confirmFlag hook: the target yielded one more operator-confirmed flag. */
export function incrementTargetFlags(forest: Forest, target: string, port: string | undefined, now: number): Forest {
	const existing = findTarget(forest.targets ?? [], target, port);
	if (existing === undefined) return forest; // flags on never-claimed targets simply skip the ledger
	const targets = upsert(
		forest.targets ?? [],
		{ target, ...(port !== undefined ? { port } : {}) },
		{ flagsConfirmed: existing.flagsConfirmed + 1 },
		now,
	);
	return { ...forest, targets };
}

/** Flip a target's state (e.g. "exhausted" after a re-exploration reports dry). */
export function markTargetState(
	forest: Forest,
	target: string,
	port: string | undefined,
	state: TargetState,
	now: number,
): Forest {
	const existing = findTarget(forest.targets ?? [], target, port);
	if (existing === undefined) return forest;
	const targets = upsert(forest.targets ?? [], { target, ...(port !== undefined ? { port } : {}) }, { state }, now);
	return { ...forest, targets };
}

/** The host part of a ledger entry's key. */
export function hostOf(entry: Pick<TargetEntry, "target" | "port">): string {
	return targetKeyOf(entry.target, entry.port).split("|")[0] ?? "";
}

/**
 * F27: a host is OWNED via proven persisted access — every ledger door on it
 * flips to "covered" (re-exploiting from outside is redundant). Returns the
 * covered entries so the caller can steer their claimants. A later fresh
 * claim re-opens an entry (claimTarget flips state back to "claimed").
 */
export function coverHostDoors(
	forest: Forest,
	host: string,
	now: number,
): { forest: Forest; covered: readonly TargetEntry[] } {
	const wanted = host.toLowerCase();
	const targets = forest.targets ?? [];
	const covered: TargetEntry[] = [];
	const next = targets.map((entry) => {
		if (hostOf(entry) !== wanted || entry.state === "covered") return entry;
		const merged: TargetEntry = { ...entry, state: "covered", updatedAt: now };
		covered.push(merged);
		return merged;
	});
	if (covered.length === 0) return { forest, covered: [] };
	return { forest: { ...forest, targets: next }, covered };
}

/** F27: access entries registered for one host (proven first, newest first). */
export function accessForHost(access: readonly AccessEntry[], host: string): AccessEntry[] {
	const wanted = host.toLowerCase();
	return access
		.filter((entry) => entry.host.toLowerCase() === wanted)
		.sort((a, b) => Number(b.reentryProven) - Number(a.reentryProven) || b.at - a.at);
}

const ACCESS_USAGE_CAP = 100;

/**
 * F27: the attack-graph rendering — one card per host rolling up its doors
 * (ledger entries), confirmed flags across ALL doors (flags belong to the
 * host, not the port), and its persisted access entries. Shared by the §4.3
 * projection and the patrol digest.
 */
export function hostCardLines(targets: readonly TargetEntry[], access: readonly AccessEntry[]): string[] {
	const hosts = new Map<string, TargetEntry[]>();
	for (const entry of targets) {
		const host = hostOf(entry);
		const list = hosts.get(host) ?? [];
		list.push(entry);
		hosts.set(host, list);
	}
	for (const entry of access) {
		const host = entry.host.toLowerCase();
		if (!hosts.has(host)) hosts.set(host, []);
	}
	return [...hosts.entries()]
		.sort((a, b) => {
			const latest = (entries: TargetEntry[]) => entries.reduce((max, entry) => Math.max(max, entry.updatedAt), 0);
			return latest(b[1]) - latest(a[1]);
		})
		.map(([host, doors]) => {
			const accessEntries = accessForHost(access, host);
			const owned = accessEntries.some((entry) => entry.reentryProven);
			const flags = doors.reduce((sum, entry) => sum + entry.flagsConfirmed, 0);
			const doorText =
				doors.length === 0
					? "no ledger doors"
					: doors
							.sort((a, b) => a.target.localeCompare(b.target) || (a.port ?? "").localeCompare(b.port ?? ""))
							.map((entry) => {
								const where = entry.port !== undefined ? `:${entry.port}` : "";
								const who = entry.claimedBy !== undefined ? ` ${entry.claimedBy}` : "";
								return `${entry.target}${where}[${entry.state}${who}]`;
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

/**
 * The compressed one-line-per-target rendering shared by the §4.3 projection
 * and the patrol digest: `host:port [state] flags=N claimedBy=… service=…`.
 */
export function targetLedgerLines(targets: readonly TargetEntry[]): string[] {
	return [...targets]
		.sort((a, b) => b.updatedAt - a.updatedAt)
		.map((entry) => {
			const where = `${entry.target}${entry.port !== undefined ? `:${entry.port}` : ""}`;
			const parts = [
				`${where} [${entry.state}]`,
				`flags=${entry.flagsConfirmed}`,
				...(entry.claimedBy !== undefined ? [`claimedBy=${entry.claimedBy}`] : []),
				...(entry.service !== undefined ? [`service=${entry.service}`] : []),
				...(entry.discoveredVia !== undefined ? [`via=${entry.discoveredVia}`] : []),
			];
			return parts.join(" ");
		});
}
