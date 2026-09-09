/**
 * sse.js — one EventSource per run, shared across pages.
 *
 * The old UI opened a fresh EventSource on every render (each reconnect
 * replays up to 500 buffered events). This manager keeps a single connection
 * per runID alive across route changes; pages acquire/release it and only
 * ever subscribe/unsubscribe their listeners. The server replays missed
 * history via Last-Event-ID on genuine reconnects, so nothing is lost.
 */

import { getToken } from "./api.js";

/** Every named event type the engine/supervisor publishes (EngineEvent + web). */
export const EVENT_TYPES = [
	"seeds",
	"plant",
	"archive",
	"wake",
	"steer",
	"kill",
	"patrol",
	"revive",
	"turn",
	"refill",
	"flag",
	"finish",
	"error",
	"run",
	"console",
	"ask",
	"abort",
	"intake",
];

const BUFFER_LIMIT = 500;
const CLOSE_GRACE_MS = 30_000;

class RunStream {
	constructor(runID) {
		this.runID = runID;
		this.listeners = new Map(); // type -> Set<fn>
		this.statusListeners = new Set();
		this.buffer = []; // recent events, oldest first
		this.refs = 0;
		this.closeTimer = undefined;
		this.source = undefined;
		this.status = "connecting"; // connecting | live | closed
		this.open();
	}

	url() {
		const suffix = getToken() ? `?token=${encodeURIComponent(getToken())}` : "";
		return `/api/runs/${encodeURIComponent(this.runID)}/events${suffix}`;
	}

	open() {
		this.setStatus("connecting");
		const source = new EventSource(this.url());
		this.source = source;
		source.onopen = () => this.setStatus("live");
		source.onerror = () => this.setStatus("connecting"); // EventSource auto-retries with Last-Event-ID
		source.onmessage = (message) => this.dispatch(JSON.parse(message.data));
		for (const type of EVENT_TYPES) {
			source.addEventListener(type, (message) => this.dispatch(JSON.parse(message.data)));
		}
	}

	setStatus(status) {
		if (this.status === status) return;
		this.status = status;
		for (const fn of this.statusListeners) fn(status);
	}

	dispatch(event) {
		this.buffer.push(event);
		if (this.buffer.length > BUFFER_LIMIT) this.buffer.splice(0, this.buffer.length - BUFFER_LIMIT);
		const specific = this.listeners.get(event.type);
		if (specific) for (const fn of specific) fn(event);
		const any = this.listeners.get("*");
		if (any) for (const fn of any) fn(event);
	}

	on(type, fn) {
		if (!this.listeners.has(type)) this.listeners.set(type, new Set());
		this.listeners.get(type).add(fn);
		return () => this.listeners.get(type)?.delete(fn);
	}

	onStatus(fn) {
		this.statusListeners.add(fn);
		fn(this.status);
		return () => this.statusListeners.delete(fn);
	}

	acquire() {
		this.refs++;
		clearTimeout(this.closeTimer);
		return this;
	}

	release() {
		this.refs = Math.max(0, this.refs - 1);
		if (this.refs === 0) {
			// Grace period: tab switches within the same run reuse the stream.
			clearTimeout(this.closeTimer);
			this.closeTimer = setTimeout(() => this.destroy(), CLOSE_GRACE_MS);
		}
	}

	destroy() {
		clearTimeout(this.closeTimer);
		this.source?.close();
		this.setStatus("closed");
		streams.delete(this.runID);
	}
}

const streams = new Map(); // runID -> RunStream

/** Acquire the shared stream for a run (reference counted). */
export function acquire(runID) {
	let stream = streams.get(runID);
	if (!stream) {
		stream = new RunStream(runID);
		streams.set(runID, stream);
	}
	return stream.acquire();
}

/** Release a previously acquired stream. */
export function release(runID) {
	streams.get(runID)?.release();
}
