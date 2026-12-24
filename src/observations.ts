import { CloudWatchClient, paginateDescribeAlarms } from "@aws-sdk/client-cloudwatch";
import { z } from "zod";
import type { Config } from "./config.ts";
import type { Observation } from "./contracts.ts";

const trpcHealth = z.object({ result: z.object({ data: z.literal("OK") }) });
const ready = z.object({ status: z.literal("ok") });
const trpcReadiness = z.object({ result: z.object({ data: ready }) });
const MAX_PROBE_BYTES = 16 * 1024;

interface Probe {
	id: string;
	origin: string;
	path: string;
	response: "html" | z.ZodType;
}

async function readProbeJson(body: ReadableStream<Uint8Array> | null): Promise<unknown> {
	if (!body) {
		return null;
	}
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let bytes = 0;
	let text = "";
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) {
				return JSON.parse(text + decoder.decode());
			}
			bytes += chunk.value.length;
			if (bytes > MAX_PROBE_BYTES) {
				await reader.cancel();
				return null;
			}
			text += decoder.decode(chunk.value, { stream: true });
		}
	} finally {
		reader.releaseLock();
	}
}

async function runProbe(
	probe: Probe,
	timeoutMs: number,
	fetcher: typeof globalThis.fetch,
): Promise<Observation> {
	const started = performance.now();
	const signal = AbortSignal.timeout(timeoutMs);
	const observation = (
		fields: Pick<Observation, "status" | "detail" | "httpStatus">,
	): Observation => ({
		id: probe.id,
		source: "http",
		observedAt: new Date().toISOString(),
		durationMs: Math.round(performance.now() - started),
		...fields,
	});

	try {
		const response = await fetcher(new URL(probe.path, probe.origin), {
			method: "GET",
			redirect: "manual",
			signal,
		});
		const httpStatus = response.status;
		if (httpStatus !== 200) {
			await response.body?.cancel();
			return observation({
				httpStatus,
				status: httpStatus >= 500 || httpStatus === 404 ? "problem" : "unknown",
				detail: `GET ${probe.path} 返回 HTTP ${httpStatus}。`,
			});
		}
		if (probe.response === "html") {
			const html = response.headers.get("content-type")?.toLowerCase().startsWith("text/html");
			await response.body?.cancel();
			return observation({
				httpStatus,
				status: html ? "ok" : "problem",
				detail: html ? "登录页返回 HTTP 200 和 HTML。" : "登录页响应类型与预期不符。",
			});
		}
		const payload = await readProbeJson(response.body).catch((error: unknown) => {
			if (error instanceof SyntaxError) {
				return null;
			}
			throw error;
		});
		const valid = probe.response.safeParse(payload).success;
		return observation({
			httpStatus,
			status: valid ? "ok" : "problem",
			detail: valid
				? `GET ${probe.path} 返回预期的健康响应。`
				: `GET ${probe.path} 的响应内容与预期不符。`,
		});
	} catch {
		return observation({
			status: "unknown",
			detail: signal.aborted ? "探测超时。" : "从当前运行位置未能读取 HTTP 响应。",
		});
	}
}

export function observeHealth(config: Config, fetcher = globalThis.fetch) {
	const probes: Probe[] = [
		{ id: "web-login", origin: config.webOrigin, path: "/login", response: "html" },
		{ id: "api-health", origin: config.apiOrigin, path: "/trpc/healthCheck", response: trpcHealth },
		{
			id: "api-readiness",
			origin: config.apiOrigin,
			path: "/trpc/readiness",
			response: trpcReadiness,
		},
	];
	if (config.goOrigin) {
		probes.push({ id: "go-readiness", origin: config.goOrigin, path: "/ready", response: ready });
	}
	return Promise.all(probes.map((probe) => runProbe(probe, config.timeoutMs, fetcher)));
}

async function* readAlarmPages(config: Config, signal: AbortSignal) {
	const client = new CloudWatchClient({ region: config.awsRegion, maxAttempts: 1 });
	try {
		yield* paginateDescribeAlarms(
			{ client, pageSize: 100, stopOnSameToken: true },
			{ AlarmTypes: ["MetricAlarm"], AlarmNames: config.alarmNames },
			{ abortSignal: signal },
		);
	} finally {
		client.destroy();
	}
}

export async function observeAlarms(
	config: Config,
	readPages = readAlarmPages,
): Promise<Observation[]> {
	const unknown = (detail: string): Observation[] => [
		{
			id: "cloudwatch",
			source: "cloudwatch",
			status: "unknown",
			detail,
			observedAt: new Date().toISOString(),
		},
	];
	if (config.target !== "production") {
		return unknown("CloudWatch 告警属于生产环境。请使用 --env production 查询。");
	}

	const matched = new Map<string, Observation>();
	const signal = AbortSignal.timeout(config.timeoutMs);
	try {
		for await (const page of readPages(config, signal)) {
			for (const alarm of page.MetricAlarms ?? []) {
				const name = alarm.AlarmName;
				if (!name || !config.alarmNames.includes(name)) {
					continue;
				}
				const state = alarm.StateValue;
				const status = state === "ALARM" ? "problem" : state === "OK" ? "ok" : "unknown";
				matched.set(name, {
					id: name,
					source: "cloudwatch",
					status,
					detail: state ?? "AWS 未返回状态。",
					observedAt: new Date().toISOString(),
					stateUpdatedAt: alarm.StateUpdatedTimestamp?.toISOString(),
				});
			}
		}
	} catch {
		const detail = signal.aborted
			? "CloudWatch 查询超时。"
			: "CloudWatch 查询失败。请核对 AWS 会话、区域和 cloudwatch:DescribeAlarms 权限。";
		return [...matched.values(), ...unknown(detail)];
	}
	return config.alarmNames.map(
		(name) =>
			matched.get(name) ?? {
				id: name,
				source: "cloudwatch",
				status: "unknown",
				detail: "AWS 未返回该告警。请核对账号、区域和名称。",
				observedAt: new Date().toISOString(),
			},
	);
}
