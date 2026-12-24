import { DescribeDBInstancesCommand, RDSClient } from "@aws-sdk/client-rds";
import { HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.ts";

const config = loadConfig("production");
const server = new McpServer({ name: "gitspace-aws-resources", version: "0.2.0" });
const readOnly = { readOnlyHint: true, destructiveHint: false };

function result(data: Record<string, unknown>) {
	return {
		structuredContent: data,
		content: [{ type: "text" as const, text: JSON.stringify(data) }],
	};
}

server.registerTool(
	"rds_status",
	{
		description: "Read the configured RDS instance's status.",
		inputSchema: {},
		annotations: readOnly,
	},
	async () => {
		const client = new RDSClient({ region: config.awsRegion, maxAttempts: 1 });
		try {
			if (!config.rdsInstance) throw new Error("RDS instance is not configured");
			const response = await client.send(
				new DescribeDBInstancesCommand({ DBInstanceIdentifier: config.rdsInstance }),
				{ abortSignal: AbortSignal.timeout(config.timeoutMs) },
			);
			const status = response.DBInstances?.[0]?.DBInstanceStatus;
			if (!status) throw new Error("Missing RDS status");
			return result({ status });
		} catch {
			return {
				isError: true,
				content: [{ type: "text", text: "Unable to read the configured RDS instance." }],
			};
		} finally {
			client.destroy();
		}
	},
);

server.registerTool(
	"s3_object_metadata",
	{
		description: "Read size and timestamp for the configured S3 object.",
		inputSchema: {},
		annotations: readOnly,
	},
	async () => {
		const client = new S3Client({ region: config.awsRegion, maxAttempts: 1 });
		try {
			if (!config.s3Bucket || !config.s3Object) throw new Error("S3 object is not configured");
			const response = await client.send(
				new HeadObjectCommand({ Bucket: config.s3Bucket, Key: config.s3Object }),
				{ abortSignal: AbortSignal.timeout(config.timeoutMs) },
			);
			return result({
				size: response.ContentLength,
				updatedAt: response.LastModified?.toISOString(),
			});
		} catch {
			return {
				isError: true,
				content: [{ type: "text", text: "Unable to read the configured S3 object." }],
			};
		} finally {
			client.destroy();
		}
	},
);

await server.connect(new StdioServerTransport());
