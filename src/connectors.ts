import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import type { Config } from "./config.ts";
import type { Observation } from "./contracts.ts";

export function observation(
	id: string,
	source: Observation["source"],
	status: Observation["status"],
	detail: string,
): Observation {
	return { id, source, status, detail, observedAt: new Date().toISOString() };
}

const responseLimit = 256 * 1024;
async function readJson(response: Response): Promise<unknown> {
	if (!response.body) return null;
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let bytes = 0;
	let text = "";
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) return JSON.parse(text + decoder.decode());
			bytes += chunk.value.byteLength;
			if (bytes > responseLimit) {
				await reader.cancel();
				throw new Error("Response too large");
			}
			text += decoder.decode(chunk.value, { stream: true });
		}
	} finally {
		reader.releaseLock();
	}
}

export async function observeGitHub(config: Config, fetcher = globalThis.fetch) {
	const id = "github-actions";
	try {
		const url = new URL(`https://api.github.com/repos/${config.githubRepo}/actions/runs`);
		const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
		url.search = new URLSearchParams({
			status: "failure",
			created: `>=${since}`,
			per_page: "5",
		}).toString();
		const headers = new Headers({ Accept: "application/vnd.github+json" });
		if (config.githubToken) headers.set("Authorization", `Bearer ${config.githubToken}`);
		const response = await fetcher(url, {
			method: "GET",
			headers,
			redirect: "error",
			signal: AbortSignal.timeout(config.timeoutMs),
		});
		if (!response.ok) {
			await response.body?.cancel();
			return [
				observation(
					id,
					"github",
					"unknown",
					`GitHub 返回 HTTP ${response.status}，请核对仓库访问权限。`,
				),
			];
		}
		const { workflow_runs: runs } = z
			.object({
				workflow_runs: z
					.array(z.object({ id: z.number().int().positive(), created_at: z.iso.datetime() }))
					.max(5),
			})
			.parse(await readJson(response));
		const detail = runs.length
			? `过去 24 小时的失败运行（最多 5 条） ${runs.map((run) => `#${run.id} (${run.created_at})`).join("、")}。`
			: "过去 24 小时未返回失败的 GitHub Actions 运行。";
		return [observation(id, "github", runs.length ? "problem" : "ok", detail)];
	} catch {
		return [
			observation(id, "github", "unknown", "GitHub Actions 查询失败或返回了无法验证的数据。"),
		];
	}
}

export async function observeRecord(config: Config, id: number, fetcher = globalThis.fetch) {
	const label = "go-record";
	if (!config.goOrigin) {
		return [
			observation(label, "go-gateway", "unknown", "请配置当前环境的 Go 网关地址后查询记录。"),
		];
	}
	try {
		const response = await fetcher(new URL(`/records/${id}`, config.goOrigin), {
			method: "GET",
			redirect: "error",
			signal: AbortSignal.timeout(config.timeoutMs),
		});
		if (response.status === 404) {
			const payload = z
				.object({ error: z.literal("记录不存在") })
				.safeParse(await readJson(response));
			if (payload.success)
				return [observation(label, "go-gateway", "ok", `网关确认记录 #${id} 不存在。`)];
			return [
				observation(label, "go-gateway", "unknown", "网关返回 404，响应不足以确认记录是否存在。"),
			];
		}
		if (!response.ok) {
			await response.body?.cancel();
			return [
				observation(label, "go-gateway", "unknown", `读取记录时网关返回 HTTP ${response.status}。`),
			];
		}
		const record = z
			.object({ id: z.literal(id), created_at: z.iso.datetime({ offset: true }) })
			.parse(await readJson(response));
		return [
			observation(
				label,
				"go-gateway",
				"ok",
				`记录 #${record.id} 存在，创建时间 ${record.created_at}。`,
			),
		];
	} catch {
		return [
			observation(label, "go-gateway", "unknown", "网关记录查询失败或返回了无法验证的数据。"),
		];
	}
}

type Transport = StdioClientTransport | StreamableHTTPClientTransport;
type ToolCall = (
	transport: Transport,
	tool: string,
	args: Record<string, unknown>,
	timeoutMs: number,
) => Promise<unknown>;

async function callMcp(
	transport: Transport,
	tool: string,
	args: Record<string, unknown>,
	timeoutMs: number,
) {
	const client = new Client({ name: "gitspace-ops", version: "0.2.0" });
	const options = { signal: AbortSignal.timeout(timeoutMs), timeout: timeoutMs };
	try {
		await client.connect(transport, options);
		const result = await client.callTool({ name: tool, arguments: args }, undefined, options);
		if (result.isError) throw new Error("MCP query failed");
		if (result.structuredContent) return result.structuredContent;
		const entries = z
			.array(z.object({ type: z.literal("text"), text: z.string().max(responseLimit) }))
			.safeParse(result.content);
		if (entries.success && entries.data.length === 1 && entries.data[0])
			return JSON.parse(entries.data[0].text);
		return null;
	} finally {
		await client.close();
	}
}

function httpMcp(url: string, token?: string, headers: Record<string, string> = {}) {
	return new StreamableHTTPClientTransport(new URL(url), {
		requestInit: {
			redirect: "error",
			headers: token ? { ...headers, Authorization: `Bearer ${token}` } : headers,
		},
	});
}

const logGroups = {
	api: "/aws/lambda/zyk-aws-admin-api",
	sync: "/aws/lambda/zyk-aws-admin-api-github-sync-worker",
};
const countSchema = z.union([
	z.number().int().nonnegative(),
	z
		.string()
		.regex(/^\d{1,15}$/u)
		.transform(Number),
]);
const logResult = z.object({
	summary: z.object({ failed_chunks: z.number().int(), warnings: z.array(z.string()) }),
	results: z.array(z.object({ error_count: countSchema })).max(1),
});
const countRows = z.object({ issues: z.array(z.unknown()).max(5) });

function awsProcessEnv(config: Config) {
	// Only the AWS tool receives the AWS profile. Provider keys stay in this process.
	const env: Record<string, string> = {
		AWS_REGION: config.awsRegion,
		AWS_DEFAULT_REGION: config.awsRegion,
	};
	for (const key of [
		"PATH",
		"HOME",
		"AWS_PROFILE",
		"AWS_CONFIG_FILE",
		"AWS_SHARED_CREDENTIALS_FILE",
	]) {
		const value = process.env[key];
		if (value) env[key] = value;
	}
	return env;
}

function awsTransport(config: Config) {
	if (config.awsMcpUrl) return httpMcp(config.awsMcpUrl);
	if (!config.awsMcpStdio) return null;
	return new StdioClientTransport({
		command: "awslabs.cloudwatch-mcp-server",
		env: awsProcessEnv(config),
		stderr: "ignore",
	});
}

export async function observeAwsLogs(
	config: Config,
	area: keyof typeof logGroups,
	call: ToolCall = callMcp,
) {
	const label = `cloudwatch-logs-${area}`;
	const missing = (detail: string) => observation(label, "aws-mcp", "unknown", detail);
	if (config.target !== "production") return missing("CloudWatch 日志查询适用于生产环境。");
	const transport = awsTransport(config);
	if (!transport) return missing("AWS CloudWatch MCP 尚未配置。");
	try {
		const end = new Date();
		const start = new Date(end.valueOf() - 30 * 60 * 1000);
		const raw = await call(
			transport,
			"execute_cwl_insights_batch",
			{
				log_group_names: [logGroups[area]],
				regions: [config.awsRegion],
				start_time: start.toISOString(),
				end_time: end.toISOString(),
				max_timeout: Math.max(1, Math.floor(config.timeoutMs / 1000) - 1),
				query_string:
					"filter @message like /(?i)(error|failed|task timed out|就绪检查失败)/ | stats count(*) as error_count",
			},
			config.timeoutMs,
		);
		const parsed = logResult.parse(raw);
		if (parsed.summary.failed_chunks || parsed.summary.warnings.length)
			return missing("Logs Insights 返回了部分结果。");
		const count = parsed.results[0]?.error_count ?? 0;
		return observation(
			label,
			"aws-mcp",
			count > 0 ? "problem" : "ok",
			`${logGroups[area]} 最近 30 分钟内匹配错误关键字的日志为 ${count} 条。`,
		);
	} catch {
		return missing("CloudWatch MCP 查询失败、超时或无法验证返回结构。");
	}
}

export async function observeSentry(config: Config, call: ToolCall = callMcp) {
	const unknown = (detail: string) => observation("sentry-issues", "sentry-mcp", "unknown", detail);
	if (!config.sentryToken || !config.sentryOrg || !config.sentryProject)
		return unknown("Sentry MCP 尚未配置。");
	try {
		const endpoint = `https://mcp.sentry.dev/mcp/${config.sentryOrg}/${config.sentryProject}`;
		const raw = await call(
			httpMcp(endpoint, config.sentryToken),
			"search_issues",
			{
				organizationSlug: config.sentryOrg,
				projectSlugOrId: config.sentryProject,
				query: "is:unresolved level:error",
				sort: "freq",
				period: "24h",
				limit: 5,
			},
			config.timeoutMs,
		);
		const { issues } = countRows.parse(raw);
		return observation(
			"sentry-issues",
			"sentry-mcp",
			issues.length ? "problem" : "ok",
			`过去 24 小时返回 ${issues.length} 个未解决错误组（最多 5 个）。`,
		);
	} catch {
		return unknown("Sentry MCP 查询失败。请核对 OAuth 权限、项目和返回格式。");
	}
}

export async function observePostHog(config: Config, call: ToolCall = callMcp) {
	const unknown = (detail: string) =>
		observation("posthog-issues", "posthog-mcp", "unknown", detail);
	if (!config.posthogToken || !config.posthogProject) return unknown("PostHog MCP 尚未配置。");
	try {
		const endpoint = `https://mcp.posthog.com/mcp?mode=tools&tools=query-error-tracking-issues-list&project_id=${config.posthogProject}`;
		const raw = await call(
			httpMcp(endpoint, config.posthogToken),
			"query-error-tracking-issues-list",
			{ status: "active", dateRange: { date_from: "-24h" }, limit: 5 },
			config.timeoutMs,
		);
		const rows = z.array(z.unknown()).max(5);
		const issues = z
			.union([
				z.object({ results: rows }).transform(({ results }) => results),
				z.object({ data: z.object({ results: rows }) }).transform(({ data }) => data.results),
				z.object({ items: rows }).transform(({ items }) => items),
				rows,
			])
			.parse(raw);
		return observation(
			"posthog-issues",
			"posthog-mcp",
			issues.length ? "problem" : "ok",
			`过去 24 小时返回 ${issues.length} 个活跃错误组（最多 5 个）。`,
		);
	} catch {
		return unknown("PostHog MCP 查询失败。请核对只读权限、项目和返回格式。");
	}
}

export async function observeAwsResources(
	config: Config,
	call: ToolCall = callMcp,
): Promise<Observation[]> {
	const unknown = (id: string, detail: string) => observation(id, "aws-mcp", "unknown", detail);
	if (config.target !== "production")
		return [unknown("aws-resources", "RDS 和 S3 观察适用于生产环境。")];
	const env = {
		...awsProcessEnv(config),
		OPS_RDS_INSTANCE: config.rdsInstance ?? "",
		OPS_S3_BUCKET: config.s3Bucket ?? "",
		OPS_S3_OBJECT: config.s3Object ?? "",
		OPS_TIMEOUT_MS: String(config.timeoutMs),
	};
	const entry = fileURLToPath(
		new URL(
			import.meta.url.endsWith(".ts") ? "./resource-mcp.ts" : "./resource-mcp.js",
			import.meta.url,
		),
	);
	const query = (tool: "rds_status" | "s3_object_metadata") =>
		call(
			new StdioClientTransport({
				command: process.execPath,
				args: [entry],
				env,
				stderr: "ignore",
			}),
			tool,
			{},
			config.timeoutMs,
		);

	const rds = async () => {
		if (!config.rdsInstance) return unknown("rds-instance", "RDS 实例未配置。");
		try {
			const { status } = z
				.object({ status: z.string().regex(/^[a-z-]{1,40}$/u) })
				.parse(await query("rds_status"));
			return observation(
				"rds-instance",
				"aws-mcp",
				status === "available" ? "ok" : "problem",
				`RDS 实例状态为 ${status}。`,
			);
		} catch {
			return unknown("rds-instance", "RDS 元数据查询失败。");
		}
	};
	const s3 = async () => {
		if (!config.s3Bucket || !config.s3Object) return unknown("s3-object", "S3 对象未配置。");
		try {
			const { size, updatedAt } = z
				.object({ size: z.number().int().nonnegative(), updatedAt: z.iso.datetime().optional() })
				.parse(await query("s3_object_metadata"));
			return observation(
				"s3-object",
				"aws-mcp",
				"ok",
				`配置的 S3 对象存在，大小为 ${size} 字节。${updatedAt ? ` 最近更新 ${updatedAt}。` : ""}`,
			);
		} catch {
			return unknown("s3-object", "S3 对象元数据无法确认，请核对对象和读取权限。");
		}
	};
	return Promise.all([rds(), s3()]);
}
