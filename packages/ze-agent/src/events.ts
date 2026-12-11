import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { QuestionEvent } from "./types.ts";

export type QuestionEventListener = (event: QuestionEvent) => void;

export class QuestionEventBus {
	private readonly eventsPath: string;
	private readonly listeners = new Set<QuestionEventListener>();
	private seq = 0;
	private writeTail = Promise.resolve();

	constructor(eventsPath: string) {
		this.eventsPath = eventsPath;
	}

	async initialize(): Promise<void> {
		try {
			const lines = (await readFile(this.eventsPath, "utf8")).trim().split(/\r?\n/);
			for (const line of lines) {
				if (!line) continue;
				const event = JSON.parse(line) as QuestionEvent;
				this.seq = Math.max(this.seq, event.seq);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}

	publish(questionId: string, type: string, data?: Record<string, unknown>, agentId?: string): QuestionEvent {
		const event: QuestionEvent = {
			seq: ++this.seq,
			timestamp: new Date().toISOString(),
			questionId,
			type,
			...(agentId === undefined ? {} : { agentId }),
			...(data === undefined ? {} : { data }),
		};
		const line = `${JSON.stringify(event)}\n`;
		this.writeTail = this.writeTail
			.then(async () => {
				await mkdir(dirname(this.eventsPath), { recursive: true });
				await appendFile(this.eventsPath, line, "utf8");
			})
			.catch(() => {});
		for (const listener of this.listeners) listener(event);
		return event;
	}

	subscribe(listener: QuestionEventListener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	async history(): Promise<QuestionEvent[]> {
		await this.writeTail;
		try {
			return (await readFile(this.eventsPath, "utf8"))
				.split(/\r?\n/)
				.filter(Boolean)
				.map((line) => JSON.parse(line) as QuestionEvent);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
	}
}
