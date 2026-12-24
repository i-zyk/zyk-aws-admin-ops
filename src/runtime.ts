import { loadConfig } from "./config.ts";
import {
	observation,
	observeAwsLogs,
	observeAwsResources,
	observeGitHub,
	observePostHog,
	observeRecord,
	observeSentry,
} from "./connectors.ts";
import { type Request, type Target, usesSimulatedObservations } from "./contracts.ts";
import { createJevClassifier } from "./intent.ts";
import { observeAlarms, observeHealth } from "./observations.ts";
import { createOpsRuntime, type Operations } from "./workflow.ts";

function simulatedOperations(): Omit<Operations, "classify"> {
	return {
		health: async () => [
			observation("web-login", "http", "ok", "登录页返回 HTTP 200 和 HTML。"),
			observation("api-health", "http", "ok", "tRPC 存活检查通过。"),
			observation("api-readiness", "http", "problem", "就绪检查返回 HTTP 503。"),
		],
		alarms: async () => [
			observation("zyk-aws-admin-monitoring-site-canary-failing", "cloudwatch", "problem", "ALARM"),
			observation(
				"zyk-aws-admin-monitoring-db-connections-high",
				"cloudwatch",
				"unknown",
				"INSUFFICIENT_DATA",
			),
		],
		diagnostics: async (area) => [
			observation(
				`cloudwatch-logs-${area}`,
				"aws-mcp",
				"problem",
				"最近 30 分钟内匹配错误关键字的日志为 7 条。",
			),
		],
		record: async (id) => [observation("go-record", "go-gateway", "ok", `模拟记录 #${id} 存在。`)],
		github: async () => [
			observation("github-actions", "github", "problem", "过去 24 小时内模拟失败运行 #1042。"),
		],
		resources: async () => [
			observation("rds-instance", "aws-mcp", "ok", "模拟 RDS 实例可用。"),
			observation("s3-object", "aws-mcp", "ok", "模拟发布对象大小为 16384 字节。"),
		],
	};
}

function makeRuntime(target: Target, request: Request, env: NodeJS.ProcessEnv) {
	if (request.mode === "demo") {
		return createOpsRuntime("production", {
			...simulatedOperations(),
			classify: async () => {
				throw new Error("A fixed demo has no text to classify.");
			},
		});
	}
	const config = loadConfig(target, env);
	if (request.mode === "ask" && !config.jevKey) {
		throw new Error("请在 .env 中配置 TYPESAFE_AI_API_KEY，或选择固定检查。");
	}

	const classify = createJevClassifier(config);
	if (usesSimulatedObservations(request)) {
		return createOpsRuntime(config.target, { ...simulatedOperations(), classify });
	}

	return createOpsRuntime(
		config.target,
		{
			classify,
			health: () => observeHealth(config),
			alarms: () => observeAlarms(config),
			diagnostics: async (area) => {
				const awsLogs = observeAwsLogs(config, area);
				if (config.target === "local" || area === "sync") return [await awsLogs];
				const sources = [awsLogs];
				if (config.sentryToken) sources.push(observeSentry(config));
				if (config.posthogToken) sources.push(observePostHog(config));
				return Promise.all(sources);
			},
			record: (id) => observeRecord(config, id),
			github: () => observeGitHub(config),
			resources: () => observeAwsResources(config),
		},
		request.mode === "ask" ? config : undefined,
	);
}

export async function runOps(target: Target, request: Request, env = process.env) {
	const runtime = makeRuntime(target, request, env);
	const run = await runtime.getWorkflow("ops").createRun();
	const result = await run.start({ inputData: { request } });
	if (result.status !== "success") throw new Error(`Mastra 工作流未完成 (${result.status})。`);
	return result.result;
}
