/**
 * infra.ts — F28 environment-outage detection (pure helpers).
 *
 * The Docker tool-worker is a single point of failure for every agent in the
 * forest: when its container dies (OOM, daemon crash, docker restart) all
 * bash calls fail with the same transport-level error. Agents cannot fix the
 * worker — and must not read the outage as "the target is dead" or file
 * exhaustion over it. The engine watches turn tool-evidence for the worker's
 * spawn_error signatures (docker-worker.ts), announces an infra outage to
 * every live tree, and while the outage is active refuses to let an
 * exhaustion report that blames the outage kill its idea (§5.1 guard).
 */

/** Transport-level worker failure signatures (the messages docker-worker.ts raises). */
export const WORKER_INFRA_ERROR =
	/tool-worker (?:request|stream) failed|tool-worker daemon answered HTTP \d+|tool-worker daemon did not come up/;

/** True when this turn captured at least one bash tool result killed by the worker outage. */
export function turnHasWorkerInfraError(
	evidence: readonly { tool: string; isError: boolean; outputPreview: string }[],
): boolean {
	return evidence.some(
		(event) => event.tool === "bash" && event.isError && WORKER_INFRA_ERROR.test(event.outputPreview),
	);
}

/** True when a serialized exhaustion payload pins the blockage on the worker outage. */
export function citesWorkerInfra(serializedPayload: string): boolean {
	return WORKER_INFRA_ERROR.test(serializedPayload);
}

/**
 * Directions the engine seeds into every live tree when an outage is
 * detected (and the patrol line when execution recovers).
 */
export const INFRA_OUTAGE_DIRECTION =
	"INFRA OUTAGE: the bash tool-worker is failing environment-wide ('tool-worker request/stream failed'). " +
	"This is OUR infrastructure dying, not the target — do NOT conclude any host/port is down, and do NOT file exhaustion citing worker errors. " +
	"The engine restarts the worker automatically; retry your critical command with backoff (sleep 20-60s between attempts). " +
	"If you were mid-exploitation, pick up exactly where you left off once a probe succeeds.";

export const INFRA_RECOVERY_LINE = "infra outage over — bash tool-worker executes again; agents resume their steps";

/**
 * Bound on the exhaustion guard: past this much continuous outage the guard
 * lifts, so a worker that NEVER recovers cannot keep every idea alive
 * forever (agents spin filing unaccepted exhaustion). Self-healing normally
 * ends an outage in seconds.
 */
export const INFRA_OUTAGE_GUARD_MS = 20 * 60 * 1000;
