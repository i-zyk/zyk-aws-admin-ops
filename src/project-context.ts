export const projectContext = {
	routes: {
		web: ["/login", "/github-users", "/github-users/new", "/github-users/[id]"],
		api: ["/trpc/healthCheck", "/trpc/readiness", "githubUser.sync", "goGateway.recordById"],
		go: ["/health", "/ready", "/records/{id}"],
	},
	topology:
		"Cloudflare Worker → API Gateway → Hono Lambda → Prisma/RDS 或内网 ALB → Go/Fargate。Web 和移动端共用 tRPC。",
	notes: {
		readiness: "公开 readiness 失败返回 503，仅 API Lambda 日志区分 RDS 查询和 Go 网关失败。",
		sync: "生产资料同步由 SQS 和 GitHub 同步 Worker 异步处理。超过重试上限进入 DLQ。入队成功不能证明资料已更新。",
		records:
			"Go 网关维护独立的 PostgreSQL 数据库。记录只包含 ID、名称和创建时间，没有订单状态字段。",
		auth: "登录问题先区分 Better Auth 会话、Cloudflare 拦截、IP 黑名单和请求限流。",
		access: "GitSpace 没有订单或支付系统，不能用 Go 网关记录代替交易数据。",
	},
	sources: [
		"README.md#架构与数据流",
		"docs/go-gateway-production.md",
		"apps/server/src/app.ts",
		"packages/api/src/routers/",
		"infra/api/template.yaml",
	],
};
