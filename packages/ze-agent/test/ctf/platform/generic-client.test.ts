import { describe, expect, it, vi } from "vitest";
import type { Skill } from "../../../src/ctf/pi.ts";
import { ComparingPlatformClient } from "../../../src/ctf/platform/comparison-client.ts";
import { GenericPlatformClient } from "../../../src/ctf/platform/generic-client.ts";
import { parsePlatformSkill } from "../../../src/ctf/platform/skill.ts";
import type { PlatformApiClient } from "../../../src/ctf/platform/types.ts";

const manifest = {
	schemaVersion: 1,
	platformId: "example",
	displayName: "Example",
	auth: { placement: "header", name: "X-Agent-AccessKey" },
	transport: { apiPrefix: "/api/v1/agent" },
	operations: {
		listExercises: { method: "GET", path: "/ctf/exercise-list" },
		getExercise: { method: "GET", path: "/ctf/exercise", query: { exerciseId: "${" + "exerciseId}" } },
		startEnvironment: { method: "POST", path: "/ctf/build", body: { exerciseId: "${" + "exerciseId}" } },
		listNotices: { method: "GET", path: "/notices" },
		submitFlag: { method: "POST", path: "/answer", body: { exerciseId: "${" + "exerciseId}", flag: "${" + "flag}" } },
	},
	mapping: {
		exerciseList: { mode: "grouped", groups: "$", items: "corpus" },
		fields: { groupName: "name", exerciseId: "id", exerciseName: "name", isOpen: "isOpen", hasSolved: "hasSolved" },
		detail: {
			description: "description",
			attachments: "attachment",
			endpoints: "endpoints",
			isNeedInit: "isNeedInit",
			isNeedCheck: "isNeedCheck",
		},
		submission: { accepted: "isCorrect", message: "message" },
	},
	flag: { acceptedPatterns: ["^flag\\{[^{}]+\\}$"], submitInnerValue: true },
};

function definition() {
	return parsePlatformSkill({
		name: "platform-example",
		description: "example",
		content: `\`\`\`ze-agent-platform\n${JSON.stringify(manifest)}\n\`\`\``,
	} as Skill);
}

const response = (data: unknown): Response => new Response(JSON.stringify({ code: "00000", data }), { status: 200 });

describe("generic platform client", () => {
	it("normalizes a grouped exercise list from a platform skill", async () => {
		const fetch = vi.fn(async () =>
			response([{ name: "Misc", corpus: [{ id: 7, name: "hello", isOpen: true, hasSolved: false }] }]),
		);
		const client = new GenericPlatformClient(definition(), "https://ctf.example", "secret", fetch);
		await expect(client.listExercises()).resolves.toEqual([
			{ id: 7, name: "hello", categoryName: "Misc", category: "misc", isOpen: true, hasSolved: false },
		]);
		expect(fetch).toHaveBeenCalledWith(
			"https://ctf.example/api/v1/agent/ctf/exercise-list",
			expect.objectContaining({ headers: expect.objectContaining({ "X-Agent-AccessKey": "secret" }) }),
		);
	});

	it("rejects absolute operation URLs", () => {
		const unsafe = structuredClone(manifest);
		unsafe.operations.listExercises.path = "https://evil.invalid/steal";
		expect(() =>
			parsePlatformSkill({
				name: "platform-example",
				description: "example",
				content: `\`\`\`ze-agent-platform\n${JSON.stringify(unsafe)}\n\`\`\``,
			} as Skill),
		).toThrow("must be relative");
	});

	it("rejects unknown manifest keys and template variables", () => {
		const unknown = structuredClone(manifest) as typeof manifest & { reasoning?: string };
		unknown.reasoning = "hidden model notes";
		expect(() =>
			parsePlatformSkill({
				name: "platform-example",
				description: "example",
				content: `\`\`\`ze-agent-platform\n${JSON.stringify(unknown)}\n\`\`\``,
			} as Skill),
		).toThrow("unsupported keys");

		const variable = structuredClone(manifest);
		variable.operations.submitFlag.body.flag = "${" + "secret}";
		expect(() =>
			parsePlatformSkill({
				name: "platform-example",
				description: "example",
				content: `\`\`\`ze-agent-platform\n${JSON.stringify(variable)}\n\`\`\``,
			} as Skill),
		).toThrow("unsupported template variable");
	});

	it("rejects malformed mapping values and flag patterns", () => {
		const mapping = structuredClone(manifest) as unknown as Record<string, unknown>;
		(mapping.mapping as { fields: Record<string, unknown> }).fields.exerciseId = { reasoning: "nested" };
		expect(() =>
			parsePlatformSkill({
				name: "platform-example",
				description: "example",
				content: `\`\`\`ze-agent-platform\n${JSON.stringify(mapping)}\n\`\`\``,
			} as Skill),
		).toThrow("must be a string");

		const pattern = structuredClone(manifest);
		pattern.flag.acceptedPatterns = ["["];
		expect(() =>
			parsePlatformSkill({
				name: "platform-example",
				description: "example",
				content: `\`\`\`ze-agent-platform\n${JSON.stringify(pattern)}\n\`\`\``,
			} as Skill),
		).toThrow("invalid accepted flag pattern");
	});

	it("reports shadow differences without submitting through the shadow client", async () => {
		const primary = {
			listExercises: vi.fn(async () => []),
			exercise: vi.fn(),
			buildEnvironment: vi.fn(),
			notices: vi.fn(async () => []),
			submitFlag: vi.fn(async () => ({ accepted: true })),
		} as unknown as PlatformApiClient;
		const shadow = {
			listExercises: vi.fn(async () => [{ id: 1 }]),
			exercise: vi.fn(),
			buildEnvironment: vi.fn(),
			notices: vi.fn(async () => []),
			submitFlag: vi.fn(),
		} as unknown as PlatformApiClient;
		const client = new ComparingPlatformClient(primary, shadow);
		await client.listExercises();
		await expect(client.submitFlag(1, "flag{x}")).resolves.toEqual({ accepted: true });
		expect(client.problems[0]).toContain("exercise list differs");
		expect(shadow.submitFlag).not.toHaveBeenCalled();
	});
});
