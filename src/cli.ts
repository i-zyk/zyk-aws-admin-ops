import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { requestSchema, targetSchema, type Report } from "./contracts.ts";
import { runOps } from "./runtime.ts";

const help = `GitSpace AI OPS Agent

用法
  pnpm ops demo [检查类型] [--record ID] [--json]
  pnpm ops ask "检查本地 API 是否正常" [--env local|production] [--json]
  pnpm ops collect <检查类型> [--env local|production] [--record ID] [--json]
  pnpm ops watch --env production [--interval 300] [--json]

检查类型  health / alarms / incident / runbook / logs / sync / record / github / resources / ticket
默认环境为 local。自然语言分类使用 TYPESAFE_AI_API_KEY。
生产 CloudWatch 查询使用当前 AWS 凭据链。
退出码 0 成功、1 发现异常、2 需要补充或参数错误、3 观测不完整。`;

const statuses = {
	ok: "所查信号正常",
	attention: "发现异常信号",
	unknown: "观测不完整",
	guidance: "排障手册",
	clarify: "需要补充",
};

function printReport(report: Report, json: boolean) {
	if (json) {
		console.log(JSON.stringify(report, null, 2));
		return;
	}
	const { target, simulated, status, decision, observations, guidance, analysis, note } = report;
	const heading = `[${target}${simulated ? " / 模拟" : ""}] ${statuses[status]}`;
	const route = decision.route ?? decision.candidate ?? "待定";
	const probability =
		decision.confidence === undefined ? "" : ` (${Math.round(decision.confidence * 100)}%)`;
	const lines = [heading, `意图 ${route}${probability} · ${decision.source}`];
	for (const item of observations) {
		const duration = item.durationMs === undefined ? "" : ` · ${item.durationMs} ms`;
		const updated = item.stateUpdatedAt ? ` · 状态更新 ${item.stateUpdatedAt}` : "";
		lines.push(
			`- [${item.status}] ${item.id} · ${item.detail}${duration}${updated} · 观测 ${item.observedAt}`,
		);
	}
	if (analysis) {
		lines.push("", `AI 摘要  ${analysis.summary}`);
		lines.push(...analysis.hypotheses.map((item) => `- 待验证假设  ${item}`));
		lines.push(...analysis.nextChecks.map((item) => `- 下一步检查  ${item}`));
	}
	if (guidance.length) {
		lines.push("", ...guidance.map(({ title, detail }) => `- ${title}  ${detail}`));
	}
	if (report.ticket) lines.push("", report.ticket.title, report.ticket.body);
	if (note) {
		lines.push("", note);
	}
	console.log(stripVTControlCharacters(lines.join("\n")));
}

async function watchAlarms(intervalSeconds: number, json: boolean) {
	const stop = new AbortController();
	const cancel = () => stop.abort();
	process.once("SIGINT", cancel);
	process.once("SIGTERM", cancel);
	let previous = "";
	try {
		while (!stop.signal.aborted) {
			const report = await runOps("production", { mode: "collect", route: "alarms" });
			const snapshot = JSON.stringify(
				report.observations.map(({ id, status, detail }) => [id, status, detail]),
			);
			if (snapshot !== previous) {
				printReport(report, json);
				previous = snapshot;
			}
			await delay(intervalSeconds * 1000, undefined, { signal: stop.signal });
		}
	} catch (error) {
		if (!stop.signal.aborted) throw error;
	} finally {
		process.off("SIGINT", cancel);
		process.off("SIGTERM", cancel);
	}
}

async function main() {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			env: { type: "string" },
			json: { type: "boolean" },
			record: { type: "string" },
			interval: { type: "string" },
			help: { type: "boolean", short: "h" },
		},
	});
	const [command, ...args] = positionals;
	if (!command || values.help) {
		console.log(help);
		return;
	}

	if (command === "watch") {
		const interval = Number(values.interval ?? 300);
		if (
			values.env !== "production" ||
			args.length ||
			values.record ||
			!Number.isInteger(interval) ||
			interval < 60 ||
			interval > 3600
		) {
			throw new Error("告警监看需要 --env production。轮询间隔须为 60 到 3600 秒。");
		}
		await watchAlarms(interval, Boolean(values.json));
		return;
	}
	if (values.interval !== undefined) throw new Error("--interval 仅用于告警监看。");

	const isDemo = command === "demo";
	const invalidDemoArgs = isDemo && (args.length > 1 || values.env !== undefined);
	const invalidCollectArgs = command === "collect" && args.length !== 1;
	if (invalidDemoArgs || invalidCollectArgs) {
		throw new Error("参数有误。使用 pnpm ops --help 查看用法。");
	}
	const request = requestSchema.safeParse({
		mode: command,
		route: args[0],
		message: args.join(" "),
		recordId: values.record === undefined ? undefined : Number(values.record),
	});
	const target = targetSchema.safeParse(isDemo ? "production" : (values.env ?? "local"));
	if (!request.success || !target.success) {
		throw new Error("参数有误。使用 pnpm ops --help 查看用法。");
	}

	const report = await runOps(target.data, request.data);
	printReport(report, Boolean(values.json));
	const exitCodes = { ok: 0, guidance: 0, attention: 1, clarify: 2, unknown: 3 };
	process.exitCode = isDemo ? 0 : exitCodes[report.status];
}

try {
	if (existsSync(".env")) {
		loadEnvFile();
	}
	await main();
} catch (error) {
	const message = error instanceof Error ? error.message : "运行失败。";
	console.error(stripVTControlCharacters(message));
	process.exitCode = 2;
}
