import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { ContestCoordinator } from "../src/contest.ts";
import { QuestionManager } from "../src/question-manager.ts";
import type { ContestPlatform, ContestQuestion } from "../src/types.ts";
import { ScriptedRuntime } from "./helpers.ts";

let temporaryDirectory: string | undefined;

afterEach(async () => {
	if (temporaryDirectory !== undefined) await rm(temporaryDirectory, { recursive: true, force: true });
	temporaryDirectory = undefined;
});

test("contest coordinator creates one expert unit per question and submits verified flags", async () => {
	temporaryDirectory = await mkdtemp(join(tmpdir(), "ze-agent-dev4-contest-"));
	const questions: ContestQuestion[] = [
		{ id: "web-1", remoteId: "remote-1", title: "Web", description: "web task" },
		{ id: "pwn-1", remoteId: "remote-2", title: "Pwn", description: "pwn task" },
	];
	const submissions: { remoteId: string; flag: string }[] = [];
	const platform: ContestPlatform = {
		listQuestions: async () => questions,
		submitFlag: async (remoteId, flag) => {
			submissions.push({ remoteId, flag });
			return { accepted: true };
		},
	};
	const runtime = new ScriptedRuntime();
	const manager = new QuestionManager({ workspaceRoot: temporaryDirectory, runtime });
	const coordinator = new ContestCoordinator({ manager, platform, maxConcurrentQuestions: 2 });

	const result = await coordinator.run();

	expect(result).toEqual({ questions: 2, completed: 2, failed: 0, submittedFlags: 2 });
	expect(submissions).toEqual([
		{ remoteId: "remote-1", flag: "flag{dev4}" },
		{ remoteId: "remote-2", flag: "flag{dev4}" },
	]);
	expect(runtime.requests.filter((request) => request.role === "expert")).toHaveLength(2);
	expect(new Set(manager.list().map((unit) => unit.metadata.workspace)).size).toBe(2);
});
