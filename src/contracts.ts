import { z } from "zod";

export const targetSchema = z.enum(["local", "production"]);
export type Target = z.infer<typeof targetSchema>;

export const routeSchema = z.enum([
	"health",
	"alarms",
	"incident",
	"runbook",
	"logs",
	"sync",
	"record",
	"github",
	"ticket",
	"resources",
]);
export type Route = z.infer<typeof routeSchema>;

export const recordIdSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const requestSchema = z.discriminatedUnion("mode", [
	z.object({
		mode: z.literal("ask"),
		message: z.string().trim().min(1).max(1200),
		simulate: z.literal(true).optional(),
	}),
	z.object({ mode: z.literal("collect"), route: routeSchema, recordId: recordIdSchema.optional() }),
	z.object({
		mode: z.literal("demo"),
		route: routeSchema.optional(),
		recordId: recordIdSchema.optional(),
	}),
]);
export type Request = z.infer<typeof requestSchema>;

export function usesSimulatedObservations(request: Request) {
	return request.mode === "demo" || (request.mode === "ask" && request.simulate === true);
}

export const decisionSchema = z.object({
	source: z.enum(["jev", "manual", "fixture"]),
	route: routeSchema.nullable(),
	candidate: z.union([routeSchema, z.literal("other")]).optional(),
	confidence: z.number().min(0).max(1).optional(),
	reason: z.enum(["other", "uncertain", "refused", "unavailable"]).optional(),
});
export type Decision = z.infer<typeof decisionSchema>;

export const observationSchema = z.object({
	id: z.string(),
	source: z.enum([
		"http",
		"cloudwatch",
		"aws-mcp",
		"sentry-mcp",
		"posthog-mcp",
		"github",
		"go-gateway",
	]),
	status: z.enum(["ok", "problem", "unknown"]),
	detail: z.string(),
	observedAt: z.iso.datetime(),
	httpStatus: z.number().int().optional(),
	durationMs: z.number().int().optional(),
	stateUpdatedAt: z.iso.datetime().optional(),
});
export type Observation = z.infer<typeof observationSchema>;

export const guidanceSchema = z.object({
	title: z.string(),
	detail: z.string(),
});
export type Guidance = z.infer<typeof guidanceSchema>;

export const analysisSchema = z.object({
	summary: z.string().max(500),
	hypotheses: z.array(z.string().max(300)).max(4),
	nextChecks: z.array(z.string().max(300)).max(4),
});
export type Analysis = z.infer<typeof analysisSchema>;

export const reportSchema = z.object({
	project: z.literal("zyk-aws-admin"),
	target: targetSchema,
	simulated: z.boolean(),
	decision: decisionSchema,
	status: z.enum(["ok", "attention", "unknown", "guidance", "clarify"]),
	observations: z.array(observationSchema),
	guidance: z.array(guidanceSchema),
	analysis: analysisSchema.optional(),
	ticket: z.object({ title: z.string(), body: z.string() }).optional(),
	note: z.string().optional(),
});
export type Report = z.infer<typeof reportSchema>;
