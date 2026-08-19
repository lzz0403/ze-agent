/**
 * chatStream.js — POST a chat message and read the SSE frame stream back
 * (fetch + ReadableStream; EventSource cannot POST). Frame format matches
 * api.ts chatStreamResponse: one `data: {json}` frame per ChatStreamEvent,
 * `: heartbeat` comment lines every 15s.
 */

import { ApiError, getToken, setToken } from "./api.js";

export async function streamChat(chatID, text, { signal, onEvent, retried = false } = {}) {
	const token = getToken();
	const response = await fetch(`/api/chat/sessions/${encodeURIComponent(chatID)}/messages`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			...(token ? { authorization: `Bearer ${token}` } : {}),
		},
		body: JSON.stringify({ text }),
		signal,
	});
	if (!response.ok || response.body === null) {
		const payload = await response.json().catch(() => ({}));
		if (response.status === 401 && !retried) {
			const entered = prompt("Bearer token for the ze-agent control plane:");
			if (entered) {
				setToken(entered);
				return streamChat(chatID, text, { signal, onEvent, retried: true });
			}
		}
		throw new ApiError(payload.error || `${response.status} ${response.statusText}`, { status: response.status });
	}
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		buffer += decoder.decode(value, { stream: true });
		let cut;
		while ((cut = buffer.indexOf("\n\n")) !== -1) {
			const frame = buffer.slice(0, cut);
			buffer = buffer.slice(cut + 2);
			for (const line of frame.split("\n")) {
				if (!line.startsWith("data: ")) continue;
				try {
					onEvent(JSON.parse(line.slice(6)));
				} catch (error) {
					console.error("chat frame dropped:", error);
				}
			}
		}
	}
}
