import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { routeSchema } from "../src/contracts.ts";
import { loadConfig } from "../src/config.ts";
import { createJevClassifier } from "../src/intent.ts";
import { observeAlarms, observeHealth } from "../src/observations.ts";
import { createOpsRuntime } from "../src/workflow.ts";

const production = loadConfig("production", { TYPESAFE_AI_API_KEY: "fixture-key" });
const emptyOptions = Object.fromEntries(routeSchema.options.map((route) => [route, 0]));
const symptom = "登录页正常，API 返回 503，帮我排查";

test("Jev provider sends the typed choice question and routes by its probability", async () => {
	const classify = createJevClassifier(production, async (input, init) => {
		assert.match(String(input), /\/systemone$/u);
		assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer fixture-key");
		assert.equal(typeof init?.body, "string");
		const body = JSON.parse(String(init?.body));
		assert.equal(body.model, "jev-latest");
		assert.deepEqual(body.state, { message: symptom, target: "production" });
		assert.equal(body.questions.intent.type, "choice");
		assert.deepEqual(
			Object.keys(body.questions.intent.criteria).sort(),
			[...routeSchema.options, "other"].sort(),
		);
		return Response.json({
			answers: {
				intent: {
					type: "choice",
					choice: "incident",
					probabilities: {
						...emptyOptions,
						health: 0.02,
						alarms: 0,
						incident: 0.95,
						runbook: 0.01,
						other: 0.02,
					},
				},
			},
		});
	});
	assert.deepEqual(await classify(symptom), {
		source: "jev",
		route: "incident",
		candidate: "incident",
		confidence: 0.95,
	});
});

test("low-confidence Jev responses do not run probes or AWS queries", async () => {
	const classify = createJevClassifier(production, async () =>
		Response.json({
			answers: {
				intent: {
					type: "choice",
					choice: "health",
					probabilities: {
						...emptyOptions,
						health: 0.4,
						alarms: 0.1,
						incident: 0.2,
						runbook: 0.1,
						other: 0.2,
					},
				},
			},
		}),
	);
	const mustNotCollect = async () => assert.fail("Unexpected collector execution");
	const mastra = createOpsRuntime("production", {
		classify,
		health: mustNotCollect,
		alarms: mustNotCollect,
	});
	const run = await mastra.getWorkflow("ops").createRun();
	const result = await run.start({ inputData: { request: { mode: "ask", message: "看看这个" } } });
	assert.equal(result.status, "success");
	assert.equal(result.result.status, "clarify");
	assert.equal(result.result.decision.reason, "uncertain");
	assert.deepEqual(result.result.observations, []);
});

test("provider rejection produces an unavailable decision", async () => {
	const classify = createJevClassifier(production, async () =>
		Response.json({ message: "invalid API key" }, { status: 401 }),
	);
	assert.deepEqual(await classify(symptom), {
		source: "jev",
		route: null,
		reason: "unavailable",
	});
});

test("health verifies project response shapes and never follows a redirect", async (t) => {
	let redirectedRequests = 0;
	const server = createServer((request, response) => {
		switch (request.url) {
			case "/login":
				response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
				response.end("<html></html>");
				break;
			case "/trpc/healthCheck":
				response.end(JSON.stringify({ result: { data: "WRONG" } }));
				break;
			case "/trpc/readiness":
				response.writeHead(503);
				response.end("private body");
				break;
			case "/ready":
				response.writeHead(302, { Location: "/unexpected" });
				response.end();
				break;
			default:
				redirectedRequests += 1;
				response.end();
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const address = server.address();
	assert(address && typeof address !== "string");
	const origin = `http://127.0.0.1:${address.port}`;
	const config = loadConfig("local", {
		OPS_LOCAL_WEB_ORIGIN: origin,
		OPS_LOCAL_API_ORIGIN: origin,
		OPS_LOCAL_GO_ORIGIN: origin,
	});
	const observations = await observeHealth(config);
	assert.deepEqual(
		observations.map(({ id, status, httpStatus }) => [id, status, httpStatus]),
		[
			["web-login", "ok", 200],
			["api-health", "problem", 200],
			["api-readiness", "problem", 503],
			["go-readiness", "unknown", 302],
		],
	);
	assert.equal(redirectedRequests, 0);
	assert.doesNotMatch(JSON.stringify(observations), /private body/u);
});

test("CloudWatch preserves alarm, insufficient data and absent alarm states", async () => {
	const config = loadConfig("production", { OPS_ALARM_NAMES: "active,stale,missing" });
	const alarms = await observeAlarms(config, async function* () {
		yield {
			$metadata: {},
			MetricAlarms: [
				{
					AlarmName: "active",
					StateValue: "ALARM",
					StateUpdatedTimestamp: new Date("2026-12-23T12:00:00Z"),
				},
				{ AlarmName: "unrelated", StateValue: "ALARM" },
			],
		};
		yield {
			$metadata: {},
			MetricAlarms: [{ AlarmName: "stale", StateValue: "INSUFFICIENT_DATA" }],
		};
	});
	assert.deepEqual(
		alarms.map(({ id, status }) => [id, status]),
		[
			["active", "problem"],
			["stale", "unknown"],
			["missing", "unknown"],
		],
	);
	assert.equal(alarms[0]?.stateUpdatedAt, "2026-12-23T12:00:00.000Z");
});

test("local incident workflow keeps failed health evidence and omits production alarms", async () => {
	const runtime = createOpsRuntime("local", {
		classify: async () => assert.fail("Unexpected classification"),
		health: async () => [
			{
				id: "api-readiness",
				source: "http",
				status: "problem",
				detail: "HTTP 503",
				observedAt: "2026-12-23T12:00:00.000Z",
			},
		],
		alarms: async () => assert.fail("Unexpected AWS query"),
	});
	const run = await runtime.getWorkflow("ops").createRun();
	const result = await run.start({
		inputData: { request: { mode: "collect", route: "incident" } },
	});
	assert.equal(result.status, "success");
	assert.equal(result.result.status, "attention");
	assert.equal(result.result.observations.length, 1);
	assert.ok(result.result.guidance.some(({ title }) => title === "数据库与 Go 网关"));
});

test("Mastra Agent turns runbook evidence into structured analysis", async (t) => {
	const originalApiKey = process.env.OPENAI_API_KEY;
	process.env.OPENAI_API_KEY = "fixture-key";
	t.after(() => {
		if (originalApiKey === undefined) {
			delete process.env.OPENAI_API_KEY;
		} else {
			process.env.OPENAI_API_KEY = originalApiKey;
		}
	});

	const analysis = {
		summary: "核对 ECS 与 ALB。",
		hypotheses: [],
		nextChecks: ["查看目标组健康状态。"],
	};
	const fetchMock = t.mock.method(
		globalThis,
		"fetch",
		async (input: RequestInfo | URL, init?: RequestInit) => {
			assert.equal(String(input), "https://api.openai.com/v1/responses");
			assert.match(String(init?.body), /发布验收/u);
			return Response.json({
				id: "resp_fixture",
				object: "response",
				created_at: 1800000000,
				model: "gpt-5-mini",
				status: "completed",
				output: [
					{
						id: "msg_fixture",
						type: "message",
						status: "completed",
						role: "assistant",
						content: [{ type: "output_text", text: JSON.stringify(analysis), annotations: [] }],
					},
				],
				usage: { input_tokens: 50, output_tokens: 15, total_tokens: 65 },
			});
		},
	);

	const runtime = createOpsRuntime(
		"local",
		{
			classify: async () => ({ source: "jev", route: "runbook" }),
			health: async () => assert.fail("Unexpected probe"),
			alarms: async () => assert.fail("Unexpected AWS query"),
		},
		{ agentModel: "openai/gpt-5-mini", timeoutMs: 3000 },
	);
	const run = await runtime.getWorkflow("ops").createRun();
	const result = await run.start({
		inputData: { request: { mode: "ask", message: "Go 网关怎么验收？" } },
	});
	assert.equal(result.status, "success");
	assert.equal(result.result.status, "guidance");
	assert.deepEqual(result.result.analysis, analysis);
	assert.equal(fetchMock.mock.callCount(), 1);
});

test("incident analysis can add a read-only GitHub observation to the report", async (t) => {
	const originalKey = process.env.OPENAI_API_KEY;
	process.env.OPENAI_API_KEY = "fixture-key";
	t.after(() => {
		if (originalKey === undefined) delete process.env.OPENAI_API_KEY;
		else process.env.OPENAI_API_KEY = originalKey;
	});
	let calls = 0;
	let githubReads = 0;
	const analysis = { summary: "发布相关性待核对。", hypotheses: [], nextChecks: [] };
	t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		assert.equal(String(input), "https://api.openai.com/v1/responses");
		const sent = JSON.parse(String(init?.body));
		calls += 1;
		let output;
		if (calls === 1) {
			const tool = (sent.tools ?? []).find(
				({ name }: { name?: string }) => name && /recentFailures|read.git(hub)?/iu.test(name),
			);
			assert.ok(tool, "GitHub tool was made available for incident analysis");
			output = [
				{
					type: "function_call",
					id: "fc_fixture",
					call_id: "call_fixture",
					name: tool.name,
					arguments: "{}",
					status: "completed",
				},
			];
		} else {
			assert.match(String(init?.body), /github-actions/u);
			output = [
				{
					type: "message",
					id: "msg_fixture",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: JSON.stringify(analysis), annotations: [] }],
				},
			];
		}
		return Response.json({
			id: `resp_${calls}`,
			object: "response",
			created_at: 1800000000,
			model: "gpt-5-mini",
			status: "completed",
			output,
			usage: { input_tokens: 30, output_tokens: 15, total_tokens: 45 },
		});
	});
	const runtime = createOpsRuntime(
		"local",
		{
			classify: async () => ({ source: "jev", route: "incident" }),
			health: async () => [],
			alarms: async () => assert.fail("Unexpected alarm query"),
			github: async () => {
				githubReads += 1;
				return [
					{
						id: "github-actions",
						source: "github",
						status: "problem",
						detail: "失败运行 #14",
						observedAt: "2026-12-23T12:00:00.000Z",
					},
				];
			},
		},
		{ agentModel: "openai/gpt-5-mini", timeoutMs: 3000 },
	);
	const run = await runtime.getWorkflow("ops").createRun();
	const result = await run.start({
		inputData: { request: { mode: "ask", message: "发布后 API 失败" } },
	});
	assert.equal(result.status, "success");
	assert.deepEqual(result.result.analysis, analysis);
	assert.equal(githubReads, 1);
	assert.equal(result.result.observations[0]?.id, "github-actions");
});
