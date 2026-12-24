import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { secureHeaders } from "hono/secure-headers";
import { z } from "zod";
import { requestSchema, targetSchema } from "./contracts.ts";
import { runOps } from "./runtime.ts";

const chatInput = z.object({ target: targetSchema, request: requestSchema });
const defaultPort = 4317;

export function createOpsApp(env = process.env, port = defaultPort) {
	const app = new Hono();
	const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

	const assets = [
		["/", "index.html", "text/html; charset=utf-8"],
		["/app.css", "app.css", "text/css; charset=utf-8"],
		["/chat.js", "chat.js", "text/javascript; charset=utf-8"],
	] as const;

	app.use(
		"*",
		secureHeaders({
			contentSecurityPolicy: {
				defaultSrc: ["'none'"],
				styleSrc: ["'self'"],
				scriptSrc: ["'self'"],
				connectSrc: ["'self'"],
				imgSrc: ["'self'", "data:"],
				frameAncestors: ["'none'"],
				formAction: ["'self'"],
				baseUri: ["'none'"],
			},
		}),
	);
	app.use("*", async (c, next) => {
		if (!hosts.has(c.req.header("Host") ?? new URL(c.req.url).host))
			return c.json({ error: "此服务只接受本地连接。" }, 403);
		c.header("Cache-Control", "no-store");
		await next();
	});
	for (const [route, file, type] of assets) {
		app.get(route, (c) =>
			c.body(readFileSync(new URL(`../public/${file}`, import.meta.url), "utf8"), 200, {
				"Content-Type": type,
			}),
		);
	}

	app.get("/api/status", (c) =>
		c.json({ jevConfigured: Boolean(env.TYPESAFE_AI_API_KEY?.trim()) }),
	);
	let activeRequests = 0;
	app.post("/api/chat", bodyLimit({ maxSize: 8192 }), async (c) => {
		const origin = c.req.header("Origin");
		const host = c.req.header("Host") ?? new URL(c.req.url).host;
		if (
			origin !== `http://${host}` ||
			!c.req.header("Content-Type")?.includes("application/json")
		) {
			return c.json({ error: "请从本地聊天台发起 JSON 请求。" }, 403);
		}
		const parsed = chatInput.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return c.json({ error: "请检查环境、查询类型和输入长度。" }, 400);
		const { target, request } = parsed.data;
		if (request.mode === "ask" && !env.TYPESAFE_AI_API_KEY?.trim()) {
			return c.json(
				{ error: "请在 .env 中配置 TYPESAFE_AI_API_KEY 并重启，或选择固定检查。" },
				503,
			);
		}
		if (activeRequests >= 2) return c.json({ error: "当前有查询正在执行，请稍后重试。" }, 429);
		activeRequests += 1;
		try {
			return c.json(await runOps(target, request, env));
		} catch {
			return c.json({ error: "运维查询失败，请核对本地配置后重试。" }, 500);
		} finally {
			activeRequests -= 1;
		}
	});
	return app;
}

export default createOpsApp();
