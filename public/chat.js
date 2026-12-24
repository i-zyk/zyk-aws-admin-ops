const environment = document.querySelector("#environment");
const classificationLabel = document.querySelector("#classification-label");
const prompt = document.querySelector("#prompt");
const messages = document.querySelector("#messages");
const welcome = document.querySelector("#welcome");
const form = document.querySelector("#chat");
const send = document.querySelector("#send");
const hint = document.querySelector("#hint");
const lastRun = document.querySelector("#last-run");
const buttons = [...document.querySelectorAll("button[data-route]")];
let jevConfigured = false;
let working = false;

const statusText = {
	ok: "所查信号正常",
	attention: "发现异常信号",
	unknown: "观测不完整",
	guidance: "排障手册",
	clarify: "需要补充",
};
const observationText = { ok: "正常", problem: "异常", unknown: "未知" };
const routeText = {
	incident: "故障分诊",
	health: "健康探测",
	alarms: "CloudWatch 告警",
	logs: "错误日志",
	sync: "资料同步",
	record: "网关记录",
	resources: "RDS / S3",
	github: "GitHub Actions",
	ticket: "工单草稿",
	runbook: "排障手册",
};
const decisionSource = { jev: "Jev 意图识别", manual: "快捷检查", fixture: "固定演示" };

function element(tag, text, className) {
	const item = document.createElement(tag);
	if (text !== undefined) item.textContent = text;
	if (className) item.className = className;
	return item;
}

function addMessage(role, text) {
	welcome.hidden = true;
	const article = element("article", undefined, `message ${role}`);
	if (text) article.append(element("p", text));
	messages.append(article);
	article.scrollIntoView({ block: "nearest" });
	return article;
}

function updateHint() {
	const simulated = environment.value === "demo";
	classificationLabel.textContent = jevConfigured ? "发送时由 Jev 识别意图" : "Jev 尚未配置";
	if (!jevConfigured) {
		hint.textContent = simulated
			? "快捷检查可体验模拟观测。自由输入需要 Jev 密钥。"
			: "自由输入需要 Jev 密钥。快捷检查可直接运行。";
		return;
	}
	hint.textContent = simulated
		? "演示模式保留真实意图识别，查询结果使用模拟观测。"
		: "请勿输入密钥、连接串或含个人信息的日志。";
}

function renderReport(article, report) {
	article.replaceChildren(element("h3", statusText[report.status]));
	const { decision } = report;
	const probability =
		decision.source !== "jev" || decision.confidence === undefined
			? ""
			: ` · ${Math.round(decision.confidence * 100)}%`;
	const target = report.simulated ? "模拟数据" : report.target === "production" ? "生产" : "本地";
	article.append(
		element(
			"p",
			`${target} · ${routeText[decision.route] ?? "待确认"} · ${decisionSource[decision.source]}${probability}`,
			"report-meta",
		),
	);
	if (report.analysis) {
		article.append(element("p", report.analysis.summary));
		for (const hypothesis of report.analysis.hypotheses)
			article.append(element("p", `待验证假设  ${hypothesis}`));
		for (const check of report.analysis.nextChecks)
			article.append(element("p", `下一步检查  ${check}`));
	}
	if (report.note) article.append(element("p", report.note));
	if (report.observations.length) {
		const list = element("ul");
		for (const item of report.observations) {
			const entry = element("li");
			entry.title = new Date(item.observedAt).toLocaleString();
			entry.append(
				element("span", observationText[item.status], `badge ${item.status}`),
				element("strong", item.id),
				element("p", item.detail),
			);
			list.append(entry);
		}
		article.append(list);
	}
	if (report.ticket) {
		const draft = element("details");
		draft.open = true;
		draft.append(
			element("summary", report.ticket.title),
			element("pre", report.ticket.body, "draft"),
		);
		const copy = element("button", "复制草稿", "copy");
		copy.type = "button";
		copy.addEventListener("click", async () => {
			try {
				await navigator.clipboard.writeText(`${report.ticket.title}\n\n${report.ticket.body}`);
				copy.textContent = "已复制";
			} catch {
				copy.textContent = "请选中文本复制";
			}
		});
		draft.append(copy);
		article.append(draft);
	}
	if (report.guidance.length) {
		const notes = element("details");
		notes.open = report.observations.length === 0;
		notes.append(element("summary", "排障手册"));
		for (const item of report.guidance) {
			notes.append(element("strong", item.title), element("p", item.detail));
		}
		article.append(notes);
	}
	const [route, evidence, status] = lastRun.querySelectorAll("dd");
	route.textContent = routeText[decision.route] ?? "待确认";
	evidence.textContent = String(report.observations.length);
	status.textContent = statusText[report.status];
}

async function submit(text, shortcut) {
	if (working || !text.trim()) return;
	const simulated = environment.value === "demo";
	const target = environment.value === "local" ? "local" : "production";
	const request = shortcut
		? { mode: simulated ? "demo" : "collect", route: shortcut }
		: { mode: "ask", message: text, ...(simulated ? { simulate: true } : {}) };

	working = true;
	send.disabled = true;
	for (const button of buttons) button.disabled = true;
	prompt.value = "";
	addMessage("user", text);
	const pending = addMessage("assistant", "正在查询…");
	try {
		const response = await fetch("/api/chat", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ target, request }),
		});
		const report = await response.json();
		if (!response.ok) throw new Error(report.error ?? "查询失败。");
		renderReport(pending, report);
	} catch (error) {
		pending.replaceChildren(element("h3", "查询未完成"), element("p", error.message));
	} finally {
		working = false;
		send.disabled = false;
		for (const button of buttons) button.disabled = false;
		if (pending.isConnected) pending.scrollIntoView({ block: "nearest" });
	}
}

form.addEventListener("submit", (event) => {
	event.preventDefault();
	void submit(prompt.value);
});
for (const button of buttons) {
	button.addEventListener("click", () => {
		if (button.dataset.fill) {
			prompt.value = button.dataset.fill;
			prompt.focus();
			return;
		}
		void submit(button.dataset.query, button.dataset.route);
	});
}
environment.addEventListener("change", updateHint);
document.querySelector("#new-chat").addEventListener("click", () => {
	if (working) return;
	messages.replaceChildren();
	welcome.hidden = false;
	const [route, evidence, status] = lastRun.querySelectorAll("dd");
	route.textContent = "等待检查";
	evidence.textContent = "—";
	status.textContent = "就绪";
	prompt.focus();
});
fetch("/api/status")
	.then((response) => response.json())
	.then((status) => {
		jevConfigured = status.jevConfigured;
		updateHint();
	})
	.catch(updateHint);
