export interface WebEvent {
	readonly id: number;
	readonly ts: number;
	readonly type: string;
	readonly message: string;
	readonly runID?: string;
}

export class WebEventBus {
	private nextID = 1;
	private readonly history: WebEvent[] = [];
	private readonly listeners = new Set<(event: WebEvent) => void>();

	publish(event: Omit<WebEvent, "id" | "ts"> & { readonly ts?: number }): WebEvent {
		const published: WebEvent = {
			id: this.nextID++,
			ts: event.ts ?? Date.now(),
			type: event.type,
			message: event.message,
			...(event.runID !== undefined ? { runID: event.runID } : {}),
		};
		this.history.push(published);
		if (this.history.length > 500) this.history.shift();
		for (const listener of this.listeners) listener(published);
		return published;
	}

	since(id: number): readonly WebEvent[] {
		return this.history.filter((event) => event.id > id);
	}

	subscribe(listener: (event: WebEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
}
