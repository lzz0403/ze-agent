import type { AgentRuntime, AgentRuntimeRequest, AgentRuntimeResult, QuestionToolContext } from "../src/types.ts";

export class ScriptedRuntime implements AgentRuntime {
	readonly requests: AgentRuntimeRequest[] = [];
	private sequence = 0;

	async run(request: AgentRuntimeRequest): Promise<AgentRuntimeResult> {
		this.requests.push(request);
		const sessionId = request.sessionId ?? `${request.agentId}-session-${++this.sequence}`;
		if (request.role === "subagent") {
			const report = request.tools.find((tool) => tool.name === "report_result");
			if (report === undefined) throw new Error("subagent report tool missing");
			await report.execute(
				"report",
				{ summary: `finished ${request.task} in ${request.question.workspace}` } as never,
				undefined,
				undefined,
				{} as QuestionToolContext,
			);
			return { sessionId, text: "subagent finished" };
		}

		const delegate = request.tools.find((tool) => tool.name === "delegate_task");
		const submit = request.tools.find((tool) => tool.name === "submit_flag");
		const complete = request.tools.find((tool) => tool.name === "complete_question");
		if (delegate === undefined || submit === undefined || complete === undefined) {
			throw new Error("expert coordination tools missing");
		}
		await delegate.execute(
			"delegate",
			{ task: "inspect attachments" } as never,
			undefined,
			undefined,
			{} as QuestionToolContext,
		);
		await submit.execute(
			"submit",
			{ value: "flag{dev4}", evidence: "evidence/proof.txt" } as never,
			undefined,
			undefined,
			{} as QuestionToolContext,
		);
		await complete.execute(
			"complete",
			{ summary: "solved by expert" } as never,
			undefined,
			undefined,
			{} as QuestionToolContext,
		);
		return { sessionId, text: "expert finished" };
	}
}
