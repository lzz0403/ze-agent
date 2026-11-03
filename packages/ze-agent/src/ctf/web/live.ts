/**
 * live.ts — the per-run live agent stream behind the web UI 实况 tab
 * (#/runs/:id/live).
 *
 * Token-level agent activity exists only at the harness layer, so every
 * AgentHarness created for a run (main agent + each tree agent) is tapped
 * here via `subscribe()`: AgentHarnessEvents are translated into the same
 * frame protocol the chat page streams (text / thinking / tool_start /
 * tool_end …), tagged with the agent ref, and fanned out to the SSE
 * subscribers of `GET /api/runs/:id/live`.
 *
 * Frames are NOT routed through the engine WebEventBus: token traffic would
 * flush its 500-entry history in seconds. Each run gets its own ring buffer
 * (BUFFER_CAP frames) replayed to late subscribers; finished runs keep their
 * buffer for review (bounded by RETAINED_STREAMS).
 *
 * F22 persistence (dsh-style): every frame is ALSO appended to
 * `<runDir>/live.jsonl` when `runDirFor` is wired, so the stream survives
 * page re-entry, buffer eviction, and server restarts. A subscriber for a
 * run whose in-memory buffer is empty cold-loads the file's tail first
 * (`load()`), then live frames continue with monotonic seq. The file keeps
 * the FULL stream; memory keeps the tail. Torn tail lines (crash mid-write)
 * are skipped on load.
 *
 * Safety rule (agent-harness emit propagates listener exceptions into the
 * running turn): every listener invoked from here is wrapped — an observer
 * must never break a turn.
 */

import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentHarness, AgentHarnessEvent, Usage } from "../pi.ts";

/** Identifies one agent stream inside a run. */
export interface LiveAgentRef {
	readonly id: string;
	readonly tree?: string;
	readonly role: "main" | "tree";
}

/**
 * One streamed event in an agent's conversation. text / thinking /
 * tool_start / tool_end / done / error mirror the chat protocol (chat.ts
 * ChatStreamEvent); open/closed mark harness boundaries (a respawned agent
 * re-opens under the same id).
 */
export type LiveEvent =
	| { type: "open" }
	| { type: "closed" }
	| { type: "text"; delta: string }
	| { type: "thinking"; delta: string }
	| { type: "tool_start"; id: string; name: string; args: unknown }
	| { type: "tool_end"; id: string; name: string; isError: boolean; output: string }
	| { type: "done"; stopReason: string; errorMessage?: string; usage?: Usage }
	| { type: "retry"; attempt: number; maxAttempts: number; delayMs: number; message: string }
	| { type: "error"; message: string };

export interface LiveFrame {
	readonly seq: number;
	readonly ts: number;
	readonly agent: LiveAgentRef;
	readonly event: LiveEvent;
}

/** The subscribable harness surface (structural, so tests can inject fakes). */
export interface LiveHarness {
	subscribe(listener: (event: AgentHarnessEvent) => void): () => void;
}

/** Frames kept per run for late subscribers. */
const BUFFER_CAP = 2000;
/** Finished-run buffers retained for review. */
const RETAINED_STREAMS = 10;
/** The tool_result payload cap streamed to the browser (the file keeps all). */
const OUTPUT_CAP = 8 * 1024;

/** Flatten a tool_result into display text, capped for the wire. */
export function toolOutputText(result: unknown): string {
	const content = (result as { content?: { type: string; text?: string }[] } | undefined)?.content;
	const text = Array.isArray(content)
		? content
				.filter((part) => part.type === "text" && typeof part.text === "string")
				.map((part) => part.text!)
				.join("")
		: String(result ?? "");
	return text.length > OUTPUT_CAP ? `${text.slice(0, OUTPUT_CAP)}\n…（输出过长，已截断）` : text;
}

/**
 * Translate one harness event into a live frame event; undefined for events
 * with no visible rendering (toolcall deltas, message start/done markers…).
 */
export function translateStreamEvent(event: AgentHarnessEvent): LiveEvent | undefined {
	if (event.type === "message_update") {
		const delta = event.assistantMessageEvent;
		if (delta.type === "text_delta") return { type: "text", delta: delta.delta };
		if (delta.type === "thinking_delta") return { type: "thinking", delta: delta.delta };
		return undefined;
	}
	if (event.type === "tool_execution_start") {
		return { type: "tool_start", id: event.toolCallId, name: event.toolName, args: event.args };
	}
	if (event.type === "tool_execution_end") {
		return {
			type: "tool_end",
			id: event.toolCallId,
			name: event.toolName,
			isError: event.isError,
			output: toolOutputText(event.result),
		};
	}
	if (event.type === "turn_end") {
		const message = event.message as { stopReason?: string; errorMessage?: string; usage?: Usage };
		return {
			type: "done",
			stopReason: message.stopReason ?? "unknown",
			...(message.errorMessage !== undefined ? { errorMessage: message.errorMessage } : {}),
			...(message.usage !== undefined ? { usage: message.usage } : {}),
		};
	}
	return undefined;
}

interface Attachment {
	readonly ref: LiveAgentRef;
	readonly unsubscribe: () => void;
}

/** F24: one page of the dsh-style 实况 history (GET /live/history). */
export interface LiveHistoryQuery {
	/** Only this agent's frames; absent → all agents. */
	readonly agent?: string;
	/** Only frames with seq < beforeSeq; absent → page back from the tail. */
	readonly beforeSeq?: number;
	/** Page size in frames (default 400, capped at 2000). */
	readonly limit?: number;
}

export interface LiveHistoryPage {
	readonly frames: LiveFrame[];
	/** Older frames exist beyond this page. */
	readonly hasMore: boolean;
	/** The stream's current max seq — where a live subscription should resume. */
	readonly tail: number;
}

/** F24: one roster entry (GET /live/agents) — derived from the FULL stream. */
export interface LiveAgentInfo {
	readonly id: string;
	readonly tree?: string;
	readonly role: "main" | "tree";
	/** Last open/closed boundary state (never-opened agents report closed). */
	readonly open: boolean;
	readonly lastTs: number;
	readonly frames: number;
}

/** Parse live.jsonl content; torn tail lines (crash mid-write) are skipped. */
export function parseLiveFrames(raw: string): LiveFrame[] {
	const frames: LiveFrame[] = [];
	for (const line of raw.split("\n")) {
		if (line.trim() === "") continue;
		try {
			const frame = JSON.parse(line) as LiveFrame;
			if (Number.isInteger(frame?.seq) && frame.agent !== undefined && frame.event !== undefined) {
				frames.push(frame);
			}
		} catch {
			// torn tail line (crash mid-write) — skipped
		}
	}
	return frames;
}

interface RunStream {
	frames: LiveFrame[];
	seq: number;
	ended: boolean;
	/** F22: live.jsonl cold-load attempted (even when the file was absent). */
	loaded: boolean;
	/** F22: serialized append chain for live.jsonl (never rejects). */
	writeTail: Promise<void>;
	/**
	 * F24: per-agent roster meta updated on every emit and NEVER evicted — the
	 * 实况 roster must survive ring-buffer eviction (a quiet main agent whose
	 * frames were pushed out of the tail still shows up).
	 */
	readonly roster: Map<string, { ref: LiveAgentRef; open: boolean; lastTs: number; frames: number }>;
	readonly listeners: Set<(frame: LiveFrame) => void>;
	readonly attachments: Map<string, Attachment>;
}

export class LiveHub {
	private readonly streams = new Map<string, RunStream>();
	private readonly runDirFor?: (runID: string) => string | undefined;

	/**
	 * `runDirFor` (F22) resolves a run's directory (`<worktree>/.ctf/<runID>`);
	 * with it, frames persist to live.jsonl and cold subscribers replay from
	 * disk. Without it the hub is memory-only (tests).
	 */
	constructor(options: { runDirFor?: (runID: string) => string | undefined } = {}) {
		this.runDirFor = options.runDirFor;
	}

	/**
	 * Tap a freshly created harness: emits `open`, then forwards every
	 * translated event until detach/finish. A re-attach under the same agent
	 * id (respawn) replaces the stale subscription and re-opens the stream.
	 */
	attach(runID: string, ref: LiveAgentRef, harness: LiveHarness): void {
		const stream = this.streamFor(runID);
		stream.attachments.get(ref.id)?.unsubscribe();
		const unsubscribe = harness.subscribe((event) => {
			try {
				const translated = translateStreamEvent(event);
				if (translated !== undefined) this.emit(runID, ref, translated);
			} catch {
				// observers never break the running turn
			}
		});
		stream.attachments.set(ref.id, { ref, unsubscribe });
		this.emit(runID, ref, { type: "open" });
	}

	/** Harness discarded (respawn exhausted, operator kill, shutdown): emits `closed`. */
	detach(runID: string, agentID: string): void {
		const stream = this.streams.get(runID);
		const attachment = stream?.attachments.get(agentID);
		if (stream === undefined || attachment === undefined) return;
		attachment.unsubscribe();
		stream.attachments.delete(agentID);
		this.emit(runID, attachment.ref, { type: "closed" });
	}

	/** Publish retry state alongside model deltas so it survives page reloads. */
	reportRetry(
		runID: string,
		ref: LiveAgentRef,
		attempt: number,
		maxAttempts: number,
		delayMs: number,
		message: string,
	): void {
		this.emit(runID, ref, { type: "retry", attempt, maxAttempts, delayMs, message });
	}

	/**
	 * F22: cold-load the persisted stream (live.jsonl tail) into an empty
	 * in-memory buffer. Called by the SSE handler before subscribing, so the
	 * replay below covers page re-entry after a restart/eviction. No-op when
	 * the stream already has frames, was loaded before, or persistence is not
	 * wired. Never throws — a missing/corrupt file just means no history.
	 */
	async load(runID: string): Promise<void> {
		const stream = this.streamFor(runID);
		if (stream.loaded || stream.frames.length > 0 || this.runDirFor === undefined) return;
		stream.loaded = true;
		const runDir = this.runDirFor(runID);
		if (runDir === undefined) return;
		let raw: string;
		try {
			raw = await readFile(join(runDir, "live.jsonl"), "utf8");
		} catch {
			return; // no persisted stream (pre-F22 run, or never tapped)
		}
		const frames = parseLiveFrames(raw);
		if (frames.length === 0) return;
		stream.frames = frames.slice(-BUFFER_CAP);
		stream.seq = stream.frames[stream.frames.length - 1]?.seq ?? 0;
	}

	/**
	 * F24: every known frame of a run — the persisted live.jsonl merged with
	 * the in-memory tail, deduped by seq, ascending. Memory covers the append
	 * flush lag; a missing file just means the run was never persisted.
	 */
	private async collectFrames(runID: string): Promise<LiveFrame[]> {
		const bySeq = new Map<number, LiveFrame>();
		const runDir = this.runDirFor?.(runID);
		if (runDir !== undefined) {
			try {
				for (const frame of parseLiveFrames(await readFile(join(runDir, "live.jsonl"), "utf8"))) {
					bySeq.set(frame.seq, frame);
				}
			} catch {
				// no persisted stream
			}
		}
		for (const frame of this.streams.get(runID)?.frames ?? []) bySeq.set(frame.seq, frame);
		return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
	}

	/**
	 * F24: dsh-style paged history over the FULL stream, optionally filtered to
	 * one agent. The 实况 tab pages backwards with beforeSeq, so a quiet agent
	 * (the main agent between patrols) keeps its history even when the ring
	 * buffer's tail holds only another agent's token flood.
	 */
	async history(runID: string, query: LiveHistoryQuery = {}): Promise<LiveHistoryPage> {
		const limit = Math.min(Math.max(1, Math.floor(query.limit ?? 400)), 2000);
		const all = await this.collectFrames(runID);
		const tail = all.length > 0 ? all[all.length - 1].seq : 0;
		const matching = all.filter(
			(frame) =>
				(query.agent === undefined || frame.agent.id === query.agent) &&
				(query.beforeSeq === undefined || frame.seq < query.beforeSeq),
		);
		const frames = matching.slice(-limit);
		return { frames, hasMore: matching.length > frames.length, tail };
	}

	/**
	 * F24: the 实况 roster — every agent that ever emitted a frame, with its
	 * last open/closed state. Sources: the full persisted stream (survives
	 * restarts) overlaid with the never-evicted in-memory roster meta (covers
	 * ring-buffer eviction and the append flush lag). Main first, then tree
	 * agents by id. `tail` is the stream's current max seq (a live
	 * subscription's resume anchor).
	 */
	async agents(runID: string): Promise<{ agents: LiveAgentInfo[]; tail: number }> {
		const all = await this.collectFrames(runID);
		const tail = Math.max(all.length > 0 ? all[all.length - 1].seq : 0, this.streams.get(runID)?.seq ?? 0);
		const byId = new Map<string, { ref: LiveAgentRef; open: boolean; lastTs: number; frames: number }>();
		for (const frame of all) {
			let entry = byId.get(frame.agent.id);
			if (entry === undefined) {
				entry = { ref: frame.agent, open: false, lastTs: 0, frames: 0 };
				byId.set(frame.agent.id, entry);
			}
			entry.lastTs = frame.ts;
			entry.frames += 1;
			if (frame.event.type === "open") entry.open = true;
			else if (frame.event.type === "closed") entry.open = false;
		}
		for (const meta of this.streams.get(runID)?.roster.values() ?? []) {
			const entry = byId.get(meta.ref.id);
			if (entry === undefined) {
				byId.set(meta.ref.id, { ref: meta.ref, open: meta.open, lastTs: meta.lastTs, frames: meta.frames });
				continue;
			}
			if (meta.lastTs > entry.lastTs) {
				entry.open = meta.open;
				entry.lastTs = meta.lastTs;
			}
			entry.frames = Math.max(entry.frames, meta.frames);
		}
		const agents = [...byId.values()]
			.map((entry) => ({
				id: entry.ref.id,
				...(entry.ref.tree !== undefined ? { tree: entry.ref.tree } : {}),
				role: entry.ref.role,
				open: entry.open,
				lastTs: entry.lastTs,
				frames: entry.frames,
			}))
			.sort((a, b) => (a.role !== b.role ? (a.role === "main" ? -1 : 1) : a.id.localeCompare(b.id)));
		return { agents, tail };
	}

	/** The run ended: drop live subscriptions; the buffer stays for review. */
	finish(runID: string): void {
		const stream = this.streams.get(runID);
		if (stream === undefined) return;
		stream.ended = true;
		for (const attachment of stream.attachments.values()) {
			attachment.unsubscribe();
			this.emit(runID, attachment.ref, { type: "closed" });
		}
		stream.attachments.clear();
	}

	/** Replay the ring buffer (frames with seq > afterSeq), then push live frames until unsubscribed. */
	subscribe(runID: string, listener: (frame: LiveFrame) => void, afterSeq = 0): () => void {
		const stream = this.streamFor(runID);
		for (const frame of stream.frames) {
			if (frame.seq <= afterSeq) continue;
			try {
				listener(frame);
			} catch {
				// a broken subscriber never affects the run
			}
		}
		stream.listeners.add(listener);
		return () => {
			stream.listeners.delete(listener);
		};
	}

	private emit(runID: string, ref: LiveAgentRef, event: LiveEvent): void {
		const stream = this.streamFor(runID);
		const frame: LiveFrame = { seq: ++stream.seq, ts: Date.now(), agent: ref, event };
		stream.frames.push(frame);
		if (stream.frames.length > BUFFER_CAP) stream.frames.splice(0, stream.frames.length - BUFFER_CAP);
		let meta = stream.roster.get(ref.id);
		if (meta === undefined) {
			meta = { ref, open: false, lastTs: 0, frames: 0 };
			stream.roster.set(ref.id, meta);
		}
		meta.lastTs = frame.ts;
		meta.frames += 1;
		if (event.type === "open") meta.open = true;
		else if (event.type === "closed") meta.open = false;
		// F22: append-only persistence; the write chain serializes appends and
		// swallows I/O errors — persistence must never break a turn either.
		const runDir = this.runDirFor?.(runID);
		if (runDir !== undefined) {
			const line = `${JSON.stringify(frame)}\n`;
			stream.writeTail = stream.writeTail.then(() => appendFile(join(runDir, "live.jsonl"), line)).catch(() => {});
		}
		for (const listener of stream.listeners) {
			try {
				listener(frame);
			} catch {
				// a broken subscriber never affects the run
			}
		}
	}

	private streamFor(runID: string): RunStream {
		const existing = this.streams.get(runID);
		if (existing !== undefined) return existing;
		const stream: RunStream = {
			frames: [],
			seq: 0,
			ended: false,
			loaded: false,
			writeTail: Promise.resolve(),
			roster: new Map(),
			listeners: new Set(),
			attachments: new Map(),
		};
		this.streams.set(runID, stream);
		// Bound retained buffers: evict the oldest ended stream beyond the cap.
		if (this.streams.size > RETAINED_STREAMS) {
			for (const [id, candidate] of this.streams) {
				if (candidate.ended && id !== runID) {
					this.streams.delete(id);
					break;
				}
			}
		}
		return stream;
	}
}

/** Structural view for the harness callback wiring (run.ts ExecuteRunOptions). */
export type AgentHarnessTap = (ref: LiveAgentRef, harness: AgentHarness<any>) => void;
