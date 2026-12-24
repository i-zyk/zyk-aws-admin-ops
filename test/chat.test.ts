import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { createOpsApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { observeAwsLogs, observeGitHub, observeRecord } from "../src/connectors.ts";
import { routeSchema } from "../src/contracts.ts";
import { runOps } from "../src/runtime.ts";

const host = "http://127.0.0.1:4317";
function post(request: unknown, origin = host) {
	return new Request(`${host}/api/chat`, {
		method: "POST",
		headers: { Origin: origin, "Content-Type": "application/json" },
		body: JSON.stringify({ target: "local", request }),
	});
}

test("the same-origin chat creates a simulated ticket with no provider credentials", async () => {
	const app = createOpsApp({});
	const response = await app.request(post({ mode: "demo", route: "ticket" }));
	assert.equal(response.status, 200);
	const report = await response.json();
	assert.equal(report.simulated, true);
	assert.match(report.ticket.body, /模拟工单草稿/u);
	assert.deepEqual(report.decision, { source: "fixture", route: "ticket" });
	assert.match(report.ticket.body, /api-readiness/u);
	assert.match(report.ticket.body, /待确认/u);
});

test("the chat rejects a foreign origin, an unconfigured Jev call, and a write tool request", async () => {
	const app = createOpsApp({});
	assert.equal((await app.request(post({ mode: "demo" }, "https://example.com"))).status, 403);
	assert.equal((await app.request(post({ mode: "ask", message: "健康检查" }))).status, 503);
	assert.equal((await app.request(post({ mode: "collect", route: "delete" }))).status, 400);
});

test("numbered record lookup requires an ID and only exposes the configured Go record metadata", async () => {
	const report = await runOps("local", { mode: "collect", route: "record" }, {});
	assert.equal(report.status, "clarify");

	const config = loadConfig("local", { OPS_LOCAL_GO_ORIGIN: "http://127.0.0.1:8080" });
	const rows = await observeRecord(config, 7, async (input, init) => {
		assert.equal(String(input), "http://127.0.0.1:8080/records/7");
		assert.equal(init?.method, "GET");
		return Response.json({ id: 7, name: "private-name", created_at: "2026-12-23T12:00:00Z" });
	});
	assert.match(rows[0]?.detail ?? "", /记录 #7 存在/u);
	assert.doesNotMatch(JSON.stringify(rows), /private-name/u);
});

test("GitHub fetches the last day of failed runs without exposing titles and authors", async () => {
	const rows = await observeGitHub(loadConfig("local", {}), async (input, init) => {
		const url = new URL(String(input));
		assert.equal(url.origin, "https://api.github.com");
		assert.equal(url.pathname, "/repos/i-zyk/zyk-aws-admin/actions/runs");
		assert.equal(url.searchParams.get("status"), "failure");
		assert.match(url.searchParams.get("created") ?? "", /^>=/u);
		assert.equal(init?.method, "GET");
		return Response.json({
			workflow_runs: [
				{
					id: 14,
					created_at: "2026-12-23T12:00:00Z",
					display_title: "private-title",
					actor: "private-actor",
				},
			],
		});
	});
	assert.match(rows[0]?.detail ?? "", /#14/u);
	assert.doesNotMatch(JSON.stringify(rows), /private-/u);
});

test("CloudWatch MCP talks to the real transport with a fixed aggregate query", async (t) => {
	let requestedTool = "";
	const server = createServer(async (request, response) => {
		if (request.method === "GET") {
			response.writeHead(405).end();
			return;
		}
		let text = "";
		for await (const chunk of request) text += String(chunk);
		const rpc = JSON.parse(text);
		if (rpc.method === "notifications/initialized") {
			response.writeHead(202).end();
			return;
		}
		const result =
			rpc.method === "initialize"
				? {
						protocolVersion: rpc.params.protocolVersion,
						capabilities: { tools: {} },
						serverInfo: { name: "fixture", version: "1" },
					}
				: {
						structuredContent: {
							summary: { failed_chunks: 0, warnings: [] },
							results: [{ error_count: "7", raw: "private-log-content" }],
						},
						content: [],
					};
		if (rpc.method === "tools/call") {
			requestedTool = rpc.params.name;
			assert.deepEqual(rpc.params.arguments.log_group_names, [
				"/aws/lambda/zyk-aws-admin-api-github-sync-worker",
			]);
			assert.match(rpc.params.arguments.query_string, /stats count\(\*\)/u);
			assert.equal(
				Date.parse(rpc.params.arguments.end_time) - Date.parse(rpc.params.arguments.start_time),
				30 * 60 * 1000,
			);
		}
		response.writeHead(200, { "Content-Type": "application/json" });
		response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const address = server.address();
	assert(address && typeof address !== "string");
	const config = loadConfig("production", {
		OPS_AWS_MCP_URL: `http://127.0.0.1:${address.port}/mcp`,
	});
	const result = await observeAwsLogs(config, "sync");
	assert.equal(requestedTool, "execute_cwl_insights_batch");
	assert.equal(result.status, "problem");
	assert.match(result.detail, /7 条/u);
	assert.doesNotMatch(JSON.stringify(result), /private-log-content/u);
});

test("the AWS resources MCP advertises only metadata operations", async () => {
	const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
	const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
	const { fileURLToPath } = await import("node:url");
	const client = new Client({ name: "gitspace-test", version: "1" });
	try {
		await client.connect(
			new StdioClientTransport({
				command: process.execPath,
				args: [fileURLToPath(new URL("../src/resource-mcp.ts", import.meta.url))],
				env: {},
			}),
			{ timeout: 3000 },
		);
		const response = await client.listTools();
		assert.deepEqual(response.tools.map(({ name }) => name).sort(), [
			"rds_status",
			"s3_object_metadata",
		]);
		assert.ok(response.tools.every(({ annotations }) => annotations?.readOnlyHint));
	} finally {
		await client.close();
	}
});

test("the GitSpace service endpoint only accepts its configured bearer token", async () => {
	const secret = "fixture-service-token-with-at-least-32-characters";
	const app = createOpsApp({ OPS_AGENT_TOKEN: secret });
	const trustedHost = "https://ops.internal.example";
	const makeRequest = (authorization?: string, origin?: string) =>
		new Request(`${trustedHost}/api/internal/chat`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...(authorization ? { Authorization: authorization } : {}),
				...(origin ? { Origin: origin } : {}),
			},
			body: JSON.stringify({ target: "local", request: { mode: "demo", route: "ticket" } }),
		});
	assert.equal((await app.request(makeRequest())).status, 401);
	assert.equal((await app.request(makeRequest("Bearer wrong"))).status, 401);
	assert.equal(
		(await app.request(makeRequest(`Bearer ${secret}`, "https://frontend.example"))).status,
		403,
	);
	const response = await app.request(makeRequest(`Bearer ${secret}`));
	assert.equal(response.status, 200);
	const report = await response.json();
	assert.equal(report.simulated, true);
	assert.match(report.ticket.body, /模拟工单草稿/u);
});

test("demo free text goes through Jev before running a simulated route", async (t) => {
	const choices = [
		{
			message: "生产环境目前有告警吗？",
			route: "alarms",
			observationId: "zyk-aws-admin-monitoring-site-canary-failing",
		},
		{
			message: "帮我查下 API 最近的错误日志。",
			route: "logs",
			observationId: "cloudwatch-logs-api",
		},
	] as const;
	const defaults = Object.fromEntries(routeSchema.options.map((route) => [route, 0]));
	let next = 0;
	const transport = t.mock.method(
		globalThis,
		"fetch",
		async (input: RequestInfo | URL, init?: RequestInit) => {
			assert.match(String(input), /\/systemone$/u);
			const expected = choices[next++];
			assert.ok(expected);
			const payload = JSON.parse(String(init?.body));
			assert.equal(payload.state.message, expected.message);
			return Response.json({
				answers: {
					intent: {
						type: "choice",
						choice: expected.route,
						probabilities: { ...defaults, [expected.route]: 0.94, other: 0.06 },
					},
				},
			});
		},
	);
	const app = createOpsApp({ TYPESAFE_AI_API_KEY: "fixture-key" });
	for (const expected of choices) {
		const response = await app.request(
			post({ mode: "ask", simulate: true, message: expected.message }),
		);
		assert.equal(response.status, 200);
		const report = await response.json();
		assert.equal(report.simulated, true);
		assert.deepEqual(report.decision, {
			source: "jev",
			route: expected.route,
			candidate: expected.route,
			confidence: 0.94,
		});
		assert.equal(report.observations[0]?.id, expected.observationId);
	}
	assert.equal(transport.mock.callCount(), choices.length);
});

test("a demo question without Jev configuration does not run the fixed demo", async () => {
	const response = await createOpsApp({}).request(
		post({ mode: "ask", simulate: true, message: "我想查看错误日志" }),
	);
	assert.equal(response.status, 503);
	const result = await response.json();
	assert.equal(result.code, "JEV_NOT_CONFIGURED");
	assert.equal(result.observations, undefined);
});
