/**
 * api.js — fetch wrapper with the bearer-token flow carried over from the
 * original UI: the token lives in localStorage, a 401 prompts once and retries.
 */

const TOKEN_KEY = "ze-agent-token";

export function getToken() {
	return localStorage.getItem(TOKEN_KEY) || "";
}

export function setToken(token) {
	if (token) localStorage.setItem(TOKEN_KEY, token);
	else localStorage.removeItem(TOKEN_KEY);
}

export class ApiError extends Error {
	constructor(message, { status, problems } = {}) {
		super(message);
		this.status = status;
		this.problems = problems;
	}
}

async function request(path, options = {}, retried = false) {
	const token = getToken();
	const headers = {
		...(options.body ? { "content-type": "application/json" } : {}),
		...(token ? { authorization: `Bearer ${token}` } : {}),
		...(options.headers || {}),
	};
	const response = await fetch(path, { ...options, headers });
	if (!response.ok) {
		const payload = await response.json().catch(() => ({}));
		if (response.status === 401 && !retried) {
			const entered = prompt("Bearer token for the ze-agent control plane:");
			if (entered) {
				setToken(entered);
				return request(path, options, true);
			}
		}
		throw new ApiError(payload.error || `${response.status} ${response.statusText}`, {
			status: response.status,
			problems: payload.problems,
		});
	}
	return response.headers.get("content-type")?.includes("json") ? response.json() : response.text();
}

/** Full-response variant for artifact fetches (content-type drives the viewer). */
export async function raw(path) {
	const token = getToken();
	const response = await fetch(path, {
		headers: token ? { authorization: `Bearer ${token}` } : {},
	});
	if (!response.ok) {
		const payload = await response.json().catch(() => ({}));
		throw new ApiError(payload.error || `${response.status} ${response.statusText}`, { status: response.status });
	}
	return response;
}

export const api = (path, options = {}) => request(path, options);
export const post = (path, body = {}) => request(path, { method: "POST", body: JSON.stringify(body) });
export const put = (path, body = {}) => request(path, { method: "PUT", body: JSON.stringify(body) });
export const del = (path) => request(path, { method: "DELETE" });
