/**
 * store.js — tiny shared app state with pub/sub (shell badges, run list).
 * Pages keep their own data; this is only for cross-page chrome.
 */

const state = {
	runs: [], // RunSummary[] from /api/runs
	intake: null, // IntakeView | null
	attentionCount: null, // number | null until first badge poll
	settings: null, // settings GET payload | null
	chatSessions: [], // ChatSessionSummary[] from /api/chat/sessions (sidebar history)
	loading: false,
};

const listeners = new Set();

export function getState() {
	return state;
}

export function setState(patch) {
	Object.assign(state, patch);
	for (const fn of listeners) fn(state);
}

export function subscribe(fn) {
	listeners.add(fn);
	return () => listeners.delete(fn);
}
