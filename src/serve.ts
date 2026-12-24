import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { serve } from "@hono/node-server";
import { createOpsApp } from "./app.ts";

if (existsSync(".env")) loadEnvFile();
const port = Number(process.env.OPS_CHAT_PORT ?? 4317);
if (!Number.isInteger(port) || port < 1024 || port > 65535) {
	throw new Error("OPS_CHAT_PORT 必须是 1024 到 65535 之间的整数。");
}
serve({ fetch: createOpsApp(process.env, port).fetch, port, hostname: "127.0.0.1" }, (info) => {
	console.log(`GitSpace Ops 聊天台 http://127.0.0.1:${info.port}`);
});
