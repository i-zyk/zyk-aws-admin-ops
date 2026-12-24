# GitSpace AI OPS Agent

独立的 GitSpace 运维聊天台与 CLI。Jev 判断问题意图，Mastra 根据意图调用固定的只读查询，保留观测时间、状态和排障依据。启用生成模型后，可据此整理故障假设和下一步检查。复杂故障可补查工程上下文与最近失败的 GitHub Actions 运行。

## 启动聊天台

需要 Node.js 22.18+ 和 pnpm 12。

```bash
pnpm install
pnpm chat
```

打开 `http://127.0.0.1:4317`。默认进入演示环境。输入框发送的原文交给 Jev 判断意图，然后由 Mastra 选择对应查询。演示环境使用模拟观测，其他环境查询对应的数据源。快捷按钮直接运行选定检查，未配置 Jev 时仍可使用。自然语言查询需要在 `.env` 填写 `TYPESAFE_AI_API_KEY` 后重启，变量示例见 [配置模板](.env.example)。从浏览器到 Hono 的请求留在本机。Jev 接收本轮问题，生成模型启用后也接收本轮问题和结构化观测。请勿粘贴密钥、连接串或带个人信息的日志。

选择使用生成式分析时，设置 `OPS_AGENT_MODEL=openai/gpt-5-mini` 和 `OPENAI_API_KEY`，或配置 Mastra 支持的其他模型。模型不可用时报告保留观测与排障手册。Jev 置信度默认门槛为 `0.72`，按中英文值班样本校准 `OPS_MIN_CONFIDENCE`。会话记录留在当前浏览器页面，本轮输入单独分流。

## 接入 GitSpace 网站

GitSpace API 通过 `POST /api/internal/chat` 调用本服务。双方需要配置相同的 `OPS_AGENT_TOKEN`，至少 32 字符。令牌由两个服务保存。浏览器继续使用 GitSpace 登录会话，网站 API 在转发前检查运维权限。本机聊天台沿用 `/api/chat`。演示环境的自由输入使用 `{ mode: "ask", message, simulate: true }`，固定演示使用 `{ mode: "demo", route }`。

## 业务流程

| 查询 | 实际数据 |
| --- | --- |
| 服务健康 / 故障分诊 | Web `/login`、Hono `/trpc/healthCheck`、`/trpc/readiness`，以及生产告警和可用的日志摘要 |
| GitHub 同步 | CloudWatch Logs Insights 近 30 分钟内 Worker 错误匹配计数、SQS 与 DLQ 排查手册 |
| Go 网关记录 | 固定 `GET /records/{id}`，展示记录存在状态和创建时间，适用于 GitSpace 自身的业务记录 |
| 错误日志 | CloudWatch API 日志近 30 分钟的错误匹配计数，可选 Sentry 与 PostHog 最近 24 小时错误组摘要 |
| GitHub Actions | 指定仓库最近 24 小时的失败运行编号和时间 |
| 告警监看 | 按需查询生产 CloudWatch 告警，或在 CLI 中定时观测并在状态变化时输出 |
| RDS / S3 | 固定 RDS 实例的运行状态、固定 S3 对象的大小和更新时间 |
| 工单 | 根据当次现场证据生成可复制的草稿，影响范围与根因留待值班人员确认 |

工程上下文来自原项目的前端路由、Hono/tRPC、Go 网关、同步 Worker 和部署文档，维护入口为 [project-context.ts](src/project-context.ts) 和 [runbook.ts](src/runbook.ts)。GitSpace 没有订单或支付业务。

## 数据源与权限

聊天台从模拟数据启动。本地固定检查使用 HTTP 探测与 GitHub 只读查询。生产 AWS、Sentry 和 PostHog 均需要对应的有效授权。报告会将缺少数据或权限的来源标为未知。

| 数据源 | 配置与范围 |
| --- | --- |
| GitHub | `OPS_GITHUB_REPO` 默认是 `i-zyk/zyk-aws-admin`。私有仓库在 `OPS_GITHUB_TOKEN` 使用仅授权该仓库的 `Actions: Read` 凭据。[GitHub API](https://docs.github.com/en/rest/actions/workflow-runs) |
| CloudWatch 告警 | `AWS_PROFILE` 或 AWS SDK 默认凭据链，生产默认 `us-east-2`。角色需要 `cloudwatch:DescribeAlarms`。可用 `OPS_ALARM_NAMES` 改为当前栈的准确告警名。[AWS API](https://docs.aws.amazon.com/AmazonCloudWatch/latest/APIReference/API_DescribeAlarms.html) |
| CloudWatch 日志 MCP | 用 `OPS_AWS_MCP_STDIO=true` 启用已安装的官方 `awslabs.cloudwatch-mcp-server`，或在 `OPS_AWS_MCP_URL` 填写本机 Streamable HTTP MCP 地址。Agent 仅调用 `execute_cwl_insights_batch`，范围限定为 GitSpace API 和 GitHub 同步 Worker 的固定日志组。部署者应将 IAM 限定到相关日志组与查询操作。[CloudWatch MCP](https://awslabs.github.io/mcp/servers/cloudwatch-mcp-server) |
| RDS / S3 MCP | 在 `OPS_RDS_INSTANCE` 配置实例名，或用 `OPS_S3_BUCKET` 与 `OPS_S3_OBJECT` 配置单个对象。内置 MCP 执行 `DescribeDBInstances` 或 `HeadObject`。使用专门的只读 AWS 身份并对 S3 授权到指定对象。 [RDS](https://docs.aws.amazon.com/AmazonRDS/latest/APIReference/API_DescribeDBInstances.html) · [S3](https://docs.aws.amazon.com/AmazonS3/latest/API/API_HeadObject.html) |
| Sentry MCP | 配置 `OPS_SENTRY_ORG`、`OPS_SENTRY_PROJECT` 和具备项目读取权限的 OAuth bearer token `OPS_SENTRY_MCP_TOKEN`。仅调用项目级 `search_issues`。[Sentry MCP](https://mcp.sentry.dev/) |
| PostHog MCP | 配置 `OPS_POSTHOG_PROJECT_ID` 和仅对该项目开放 `error_tracking:read` 的 `OPS_POSTHOG_MCP_TOKEN`。连接固定项目并仅开放错误组列表查询。[PostHog MCP](https://posthog.com/docs/model-context-protocol) |
| Go 网关 | `OPS_LOCAL_GO_ORIGIN` 或 `OPS_PROD_GO_ORIGIN` 指向可信 Go 网关。生产网关位于内网，直连需通过已有授权访问路径。地址接受 HTTPS 或回环 HTTP。 |

MCP 结果只提取日志计数、错误组数量、记录状态和元数据。工单是页面内草稿，没有向工单系统提交。Hono 入口只绑定回环地址并检查同源请求。公开部署前需要在主项目加入运维角色鉴权，并使用独立的只读服务身份。

## CLI

```bash
pnpm ops demo ticket
pnpm ops collect health
pnpm ops collect github
pnpm ops collect sync --env production
pnpm ops collect record --record 42
pnpm ops ask "登录页正常但 API 返回 503，帮我排查" --env production
pnpm ops watch --env production --interval 300
```

`watch` 在当前终端运行，首次及告警信号变化时输出，按 Ctrl+C 退出。现有 CloudWatch SNS 负责已配置的告警通知。HTTP 403、429、超时或告警缺失会保留为观测不足。需要机器读取可在单次命令后加 `--json`。

```bash
pnpm check
pnpm test
pnpm build
pnpm start:chat
```
