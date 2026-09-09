/**
 * schema.js — the §9 budget keys and role-model fields shared by the
 * launch wizard and the settings page.
 */

export const BUDGET_KEYS = [
	["maxTrees", "最大树数"],
	["maxDepth", "最大深度"],
	["maxNodesPerTree", "每树节点数"],
	["maxTotalNodes", "总节点预算"],
	["maxIdeasPerTurn", "每轮想法数"],
	["maxRefillsPerIdea", "每想法补充次数"],
	["maxConcurrentAgents", "并发代理数"],
	["agentTurnTimeoutSec", "回合超时 (s)"],
	["maxAgentToolCallsPerTurn", "每回合工具执行上限"],
	["maxAutoContinuations", "有效回合自动续跑次数"],
	["maxAgentRespawns", "代理重生上限"],
	["maxConsecutiveAgentFailures", "连续失败熔断阈值"],
	["patrolIntervalSec", "巡逻间隔 (s)"],
	["mainReconTimeoutSec", "Main 侦察总超时 (s)"],
	["mainReconMaxToolCalls", "Main 侦察工具上限"],
	["mainReconCommandTimeoutSec", "Main 侦察单命令超时 (s)"],
	["mainRouteTimeoutSec", "Main 路由超时 (s)"],
];

export const MODEL_FIELDS = [
	["model", "Model（默认）"],
	["mainModel", "Main model（主代理）"],
	["treeModel", "Tree model（树代理）"],
	["verifyModel", "Verify model（验证）"],
];
