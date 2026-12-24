import { z } from "zod";
import type { Target } from "./contracts.ts";

export const alarmNames = [
	"zyk-aws-admin-monitoring-site-canary-failing",
	"zyk-aws-admin-monitoring-db-connections-high",
	"zyk-aws-admin-api-live-lambda-errors",
	"zyk-aws-admin-api-http-api-5xx",
	"zyk-aws-admin-security-blocklist-function-errors",
	"zyk-aws-admin-security-event-delivery-failed",
];

const originSchema = z.url().transform((value, context) => {
	const url = new URL(value);
	const isLoopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	if (
		(url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		url.pathname !== "/"
	) {
		context.addIssue({
			code: "custom",
			message: "请填写 HTTPS origin，或 localhost 的 HTTP origin。仅填写协议、主机和可选端口。",
		});
		return z.NEVER;
	}
	return url.origin;
});

const slug = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/iu);
const mcpLoopbackUrl = z.url().refine((value) => {
	const url = new URL(value);
	return (
		["http:", "https:"].includes(url.protocol) &&
		["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
		!url.username &&
		!url.password &&
		!url.search &&
		!url.hash
	);
});

const modelSchema = z.custom<`${string}/${string}`>(
	(value) => typeof value === "string" && /^[^/\s]+\/\S+$/u.test(value),
	"请使用 provider/model 格式。",
);

export function loadConfig(target: Target, env = process.env) {
	const prefix = target === "local" ? "OPS_LOCAL" : "OPS_PROD";
	const webKey = `${prefix}_WEB_ORIGIN`;
	const apiKey = `${prefix}_API_ORIGIN`;
	const goKey = `${prefix}_GO_ORIGIN`;
	const schema = z.object({
		webOrigin: originSchema,
		apiOrigin: originSchema,
		goOrigin: originSchema.optional(),
		TYPESAFE_AI_API_KEY: z.string().optional(),
		OPS_JEV_MODEL: z.string().min(1).default("jev-latest"),
		OPS_AGENT_MODEL: modelSchema.optional(),
		OPS_GITHUB_REPO: z
			.string()
			.regex(/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/iu)
			.default("i-zyk/zyk-aws-admin"),
		OPS_GITHUB_TOKEN: z.string().optional(),
		OPS_AWS_MCP_URL: mcpLoopbackUrl.optional(),
		OPS_RDS_INSTANCE: z
			.string()
			.regex(/^[a-z][a-z0-9-]{0,62}$/iu)
			.optional(),
		OPS_S3_BUCKET: z
			.string()
			.regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u)
			.optional(),
		OPS_S3_OBJECT: z.string().min(1).max(512).optional(),
		OPS_AWS_MCP_STDIO: z.enum(["true", "false"]).default("false"),
		OPS_SENTRY_ORG: slug.optional(),
		OPS_SENTRY_PROJECT: slug.optional(),
		OPS_SENTRY_MCP_TOKEN: z.string().optional(),
		OPS_POSTHOG_PROJECT_ID: z
			.string()
			.regex(/^\d{1,15}$/u)
			.optional(),
		OPS_POSTHOG_MCP_TOKEN: z.string().optional(),
		OPS_MIN_CONFIDENCE: z.coerce.number().min(0.5).max(1).default(0.72),
		OPS_TIMEOUT_MS: z.coerce.number().int().min(1000).max(30000).default(8000),
		AWS_REGION: z
			.string()
			.regex(/^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/u)
			.default("us-east-2"),
		OPS_ALARM_NAMES: z
			.array(z.string().regex(/^[\w.-]{1,255}$/u))
			.min(1)
			.max(100),
	});
	const value = (key: string) => env[key]?.trim() || undefined;
	const productionOrigin = "https://admin.izyk.online";
	const parsed = schema.safeParse({
		webOrigin: value(webKey) ?? (target === "local" ? "http://localhost:3001" : productionOrigin),
		apiOrigin: value(apiKey) ?? (target === "local" ? "http://localhost:3000" : productionOrigin),
		goOrigin: value(goKey),
		TYPESAFE_AI_API_KEY: value("TYPESAFE_AI_API_KEY"),
		OPS_JEV_MODEL: value("OPS_JEV_MODEL"),
		OPS_AGENT_MODEL: value("OPS_AGENT_MODEL"),
		OPS_GITHUB_REPO: value("OPS_GITHUB_REPO"),
		OPS_GITHUB_TOKEN: value("OPS_GITHUB_TOKEN"),
		OPS_AWS_MCP_URL: value("OPS_AWS_MCP_URL"),
		OPS_RDS_INSTANCE: value("OPS_RDS_INSTANCE"),
		OPS_S3_BUCKET: value("OPS_S3_BUCKET"),
		OPS_S3_OBJECT: value("OPS_S3_OBJECT"),
		OPS_AWS_MCP_STDIO: value("OPS_AWS_MCP_STDIO"),
		OPS_SENTRY_ORG: value("OPS_SENTRY_ORG"),
		OPS_SENTRY_PROJECT: value("OPS_SENTRY_PROJECT"),
		OPS_SENTRY_MCP_TOKEN: value("OPS_SENTRY_MCP_TOKEN"),
		OPS_POSTHOG_PROJECT_ID: value("OPS_POSTHOG_PROJECT_ID"),
		OPS_POSTHOG_MCP_TOKEN: value("OPS_POSTHOG_MCP_TOKEN"),
		OPS_MIN_CONFIDENCE: value("OPS_MIN_CONFIDENCE"),
		OPS_TIMEOUT_MS: value("OPS_TIMEOUT_MS"),
		AWS_REGION: value("AWS_REGION"),
		OPS_ALARM_NAMES:
			value("OPS_ALARM_NAMES")
				?.split(",")
				.map((name) => name.trim()) ?? alarmNames,
	});
	if (!parsed.success) {
		const originKeys: Record<string, string> = {
			webOrigin: webKey,
			apiOrigin: apiKey,
			goOrigin: goKey,
		};
		const fields = parsed.error.issues.map((issue) => {
			const field = issue.path.join(".");
			return originKeys[field] ?? field;
		});
		throw new Error(`请检查配置项 ${fields.join("、")}。`);
	}
	return {
		target,
		webOrigin: parsed.data.webOrigin,
		apiOrigin: parsed.data.apiOrigin,
		goOrigin: parsed.data.goOrigin,
		jevKey: parsed.data.TYPESAFE_AI_API_KEY,
		jevModel: parsed.data.OPS_JEV_MODEL,
		agentModel: parsed.data.OPS_AGENT_MODEL,
		githubRepo: parsed.data.OPS_GITHUB_REPO,
		githubToken: parsed.data.OPS_GITHUB_TOKEN,
		awsMcpUrl: parsed.data.OPS_AWS_MCP_URL,
		rdsInstance: parsed.data.OPS_RDS_INSTANCE,
		s3Bucket: parsed.data.OPS_S3_BUCKET,
		s3Object: parsed.data.OPS_S3_OBJECT,
		awsMcpStdio: parsed.data.OPS_AWS_MCP_STDIO === "true",
		sentryOrg: parsed.data.OPS_SENTRY_ORG,
		sentryProject: parsed.data.OPS_SENTRY_PROJECT,
		sentryToken: parsed.data.OPS_SENTRY_MCP_TOKEN,
		posthogProject: parsed.data.OPS_POSTHOG_PROJECT_ID,
		posthogToken: parsed.data.OPS_POSTHOG_MCP_TOKEN,
		minConfidence: parsed.data.OPS_MIN_CONFIDENCE,
		timeoutMs: parsed.data.OPS_TIMEOUT_MS,
		awsRegion: parsed.data.AWS_REGION,
		alarmNames: [...new Set(parsed.data.OPS_ALARM_NAMES)],
	};
}

export type Config = ReturnType<typeof loadConfig>;
