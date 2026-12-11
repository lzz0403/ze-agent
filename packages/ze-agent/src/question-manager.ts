import { resolve } from "node:path";
import { QuestionEventBus } from "./events.ts";
import { QuestionUnit } from "./question-unit.ts";
import type { AgentRuntime, QuestionDefinition, QuestionEvent } from "./types.ts";
import { QuestionWorkspace } from "./workspace.ts";

export class QuestionManager {
	readonly workspaceRoot: string;
	private readonly runtime: AgentRuntime;
	private readonly units = new Map<string, QuestionUnit>();
	private readonly creating = new Map<string, Promise<QuestionUnit>>();
	private readonly listeners = new Set<(event: QuestionEvent) => void>();

	constructor(options: { workspaceRoot: string; runtime: AgentRuntime }) {
		this.workspaceRoot = resolve(options.workspaceRoot);
		this.runtime = options.runtime;
	}

	async load(): Promise<void> {
		for (const workspace of await QuestionWorkspace.discover(this.workspaceRoot)) {
			const [metadata, state] = await Promise.all([workspace.readMetadata(), workspace.readState()]);
			const events = new QuestionEventBus(workspace.eventsPath);
			await events.initialize();
			const unit = new QuestionUnit({ metadata, state, workspace, events, runtime: this.runtime });
			this.attach(unit);
			this.units.set(metadata.id, unit);
		}
	}

	async create(definition: QuestionDefinition): Promise<QuestionUnit> {
		const existing = this.units.get(definition.id);
		if (existing !== undefined) return existing;
		const active = this.creating.get(definition.id);
		if (active !== undefined) return active;
		const operation = this.createUnit(definition);
		this.creating.set(definition.id, operation);
		try {
			return await operation;
		} finally {
			this.creating.delete(definition.id);
		}
	}

	private async createUnit(definition: QuestionDefinition): Promise<QuestionUnit> {
		const workspace = QuestionWorkspace.forQuestion(this.workspaceRoot, definition.id);
		const { metadata, state } = await workspace.initialize(definition);
		const events = new QuestionEventBus(workspace.eventsPath);
		await events.initialize();
		const unit = new QuestionUnit({ metadata, state, workspace, events, runtime: this.runtime });
		this.attach(unit);
		this.units.set(definition.id, unit);
		events.publish(definition.id, "question.created", { title: definition.title });
		return unit;
	}

	get(id: string): QuestionUnit | undefined {
		return this.units.get(id);
	}

	require(id: string): QuestionUnit {
		const unit = this.units.get(id);
		if (unit === undefined) throw new Error(`question not found: ${id}`);
		return unit;
	}

	list(): QuestionUnit[] {
		return [...this.units.values()].sort((left, right) =>
			left.metadata.createdAt.localeCompare(right.metadata.createdAt),
		);
	}

	subscribe(listener: (event: QuestionEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private attach(unit: QuestionUnit): void {
		unit.events.subscribe((event) => {
			for (const listener of this.listeners) listener(event);
		});
	}
}
