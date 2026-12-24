import type { Guidance } from "./contracts.ts";

export const runbook: Guidance[] = [
	{
		title: "Web 与 API",
		detail:
			"对照 /login、/trpc/healthCheck 和 /trpc/readiness。仅登录页异常时，优先检查 Cloudflare Worker 和 Web 发布记录。仅 API 异常时，对照 API Gateway 5xx、API Lambda Errors 和最近一次发布。",
	},
	{
		title: "数据库与 Go 网关",
		detail:
			"readiness 返回 503 时，到 API Lambda 日志按探测时间查看「就绪检查失败」，区分数据库查询与 Go 网关。数据库方向核对 RDS 连接告警和容量。网关方向核对 ECS 任务、ALB 目标健康及容器日志。",
	},
	{
		title: "生产巡检",
		detail:
			"在 CloudWatch Synthetics 打开 zyk-admin-site，定位失败的登录页、API 存活或就绪步骤。桌面探测遇到 403 或 429 时，对照现有巡检和 Cloudflare 事件。",
	},
	{
		title: "GitHub 同步",
		detail:
			"同步停滞时核对 zyk-aws-admin-api-github-sync 的积压和最老消息年龄，再查看对应 DLQ 与 /aws/lambda/zyk-aws-admin-api-github-sync-worker 日志。",
	},
	{
		title: "发布验收",
		detail:
			"Web 和 API 发布后核对三项巡检与 CloudWatch 告警。Go 网关发布后核对 ECS 稳定状态、ALB 目标组及应用的已登录读取流程。对照原项目 README.md 和 docs/go-gateway-production.md。",
	},
];
