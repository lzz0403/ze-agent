/**
 * ids.ts — hierarchical ID helpers (§10).
 *
 * Agents: `t<treeSeq>/a<agentSeq>` (roots `t1/a0`, `t2/a0`, ...).
 * Records: `t<treeSeq>/r<recordSeq>`.
 * Human-readable and legible in lineages; typable for `revive t2/r7 ...`.
 */

const AGENT_ID_PATTERN = /^t(\d+)\/a(\d+)$/;
const RECORD_ID_PATTERN = /^t(\d+)\/r(\d+)$/;

export function agentId(treeSeq: number, agentSeq: number): string {
	return `t${treeSeq}/a${agentSeq}`;
}

export function recordId(treeSeq: number, recordSeq: number): string {
	return `t${treeSeq}/r${recordSeq}`;
}

export function parseAgentId(id: string): { treeSeq: number; agentSeq: number } | undefined {
	const match = AGENT_ID_PATTERN.exec(id);
	if (!match) return undefined;
	return { treeSeq: Number(match[1]), agentSeq: Number(match[2]) };
}

export function parseRecordId(id: string): { treeSeq: number; recordSeq: number } | undefined {
	const match = RECORD_ID_PATTERN.exec(id);
	if (!match) return undefined;
	return { treeSeq: Number(match[1]), recordSeq: Number(match[2]) };
}

export function isAgentId(id: string): boolean {
	return AGENT_ID_PATTERN.test(id);
}

export function isRecordId(id: string): boolean {
	return RECORD_ID_PATTERN.test(id);
}

/** Tree sequence of an agent or record ID; undefined for malformed IDs. */
export function treeSeqOf(id: string): number | undefined {
	return parseAgentId(id)?.treeSeq ?? parseRecordId(id)?.treeSeq;
}
