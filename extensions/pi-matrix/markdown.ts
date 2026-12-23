/** Markdown subset to Matrix custom-HTML and plain-text fallback. */

const MATRIX_HTML_FORMAT = "org.matrix.custom.html";

interface MatrixMarkdownContent extends Record<string, unknown> {
	msgtype: "m.text";
	body: string;
	format: typeof MATRIX_HTML_FORMAT;
	formatted_body: string;
	"m.relates_to"?: { "m.in_reply_to": { event_id: string } };
}

const INLINE_RULES: ReadonlyArray<[RegExp, string]> = [
	[/\*\*([^*\n]+)\*\*/g, "strong"],
	[/__([^_\n]+)__/g, "strong"],
	[/~~([^~\n]+)~~/g, "del"],
	[/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "em"],
	[/(?<!_)_([^_\n]+)_(?!_)/g, "em"],
];

const escapeHtml = (s: string): string =>
	s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function formatInline(text: string): string {
	return text.split(/(`[^`\n]+`)/g).map((part) => {
		if (part.startsWith("`") && part.endsWith("`")) return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
		let out = escapeHtml(part).replace(/&lt;u&gt;([^\n]*?)&lt;\/u&gt;/g, "<u>$1</u>");
		for (const [re, tag] of INLINE_RULES) out = out.replace(re, `<${tag}>$1</${tag}>`);
		return out;
	}).join("");
}

function stripInline(text: string): string {
	let out = text.replace(/`([^`\n]+)`/g, "$1").replace(/<u>([^\n]*?)<\/u>/g, "$1");
	for (const [re] of INLINE_RULES) out = out.replace(re, "$1");
	return out;
}

type Token =
	| { k: "fence" } | { k: "blank" } | { k: "hr" }
	| { k: "code"; t: string } | { k: "quote"; t: string } | { k: "ul"; t: string } | { k: "text"; t: string }
	| { k: "h"; level: number; t: string }
	| { k: "ol"; num: string; t: string };

function tokenize(text: string): Token[] {
	const tokens: Token[] = [];
	let inCode = false;
	for (const line of text.split(/\r?\n/)) {
		if (/^```/.test(line)) { inCode = !inCode; tokens.push({ k: "fence" }); continue; }
		if (inCode) { tokens.push({ k: "code", t: line }); continue; }
		if (!line.trim()) { tokens.push({ k: "blank" }); continue; }
		const h = line.match(/^(#{1,3})\s+(.+)$/);
		if (h) { tokens.push({ k: "h", level: h[1]?.length ?? 1, t: h[2] ?? "" }); continue; }
		if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) { tokens.push({ k: "hr" }); continue; }
		const q = line.match(/^>\s?(.*)$/);
		if (q) { tokens.push({ k: "quote", t: q[1] ?? "" }); continue; }
		const ul = line.match(/^\s*[-*]\s+(.+)$/);
		if (ul) { tokens.push({ k: "ul", t: ul[1] ?? "" }); continue; }
		const ol = line.match(/^\s*(\d+)[.)]\s+(.+)$/);
		if (ol) { tokens.push({ k: "ol", num: ol[1] ?? "1", t: ol[2] ?? "" }); continue; }
		tokens.push({ k: "text", t: line });
	}
	return tokens;
}

export function markdownToMatrixHtml(text: string): string {
	const parts: string[] = [];
	let listTag: "ul" | "ol" | null = null;
	let listItems: string[] = [];
	let para: string[] = [];
	let code: string[] = [];
	let inCode = false;
	const flushPara = () => { if (para.length) { parts.push(`<p>${para.map(formatInline).join("<br />")}</p>`); para = []; } };
	const flushList = () => { if (listItems.length && listTag) { parts.push(`<${listTag}>${listItems.join("")}</${listTag}>`); listItems = []; listTag = null; } };
	const flushOpen = () => { flushPara(); flushList(); };
	const flushCode = () => { parts.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`); code = []; inCode = false; };

	for (const tok of tokenize(text)) {
		if (tok.k === "fence") { flushOpen(); if (inCode) flushCode(); else inCode = true; }
		else if (tok.k === "code") code.push(tok.t);
		else if (tok.k === "blank") flushOpen();
		else if (tok.k === "h") { flushOpen(); parts.push(`<h${tok.level}>${formatInline(tok.t)}</h${tok.level}>`); }
		else if (tok.k === "hr") { flushOpen(); parts.push("<hr />"); }
		else if (tok.k === "quote") { flushOpen(); parts.push(`<blockquote>${formatInline(tok.t)}</blockquote>`); }
		else if (tok.k === "ul" || tok.k === "ol") {
			flushPara();
			if (listTag && listTag !== tok.k) flushList();
			listTag = tok.k;
			listItems.push(`<li>${formatInline(tok.t)}</li>`);
		} else { flushList(); para.push(tok.t); }
	}
	if (inCode) flushCode();
	flushOpen();
	return parts.join("");
}

export function markdownToMatrixPlainText(text: string): string {
	const out: string[] = [];
	for (const tok of tokenize(text)) {
		if (tok.k === "blank" || tok.k === "fence") continue;
		if (tok.k === "code") out.push(tok.t);
		else if (tok.k === "hr") out.push("──────────");
		else if (tok.k === "quote") out.push(`› ${stripInline(tok.t)}`);
		else if (tok.k === "ul") out.push(`• ${stripInline(tok.t)}`);
		else if (tok.k === "ol") out.push(`${tok.num}. ${stripInline(tok.t)}`);
		else out.push(stripInline(tok.t));
	}
	return out.join("\n");
}

export function markdownToMatrixContent(text: string, options: { inReplyTo?: string } = {}): MatrixMarkdownContent {
	const content: MatrixMarkdownContent = {
		msgtype: "m.text",
		body: markdownToMatrixPlainText(text),
		format: MATRIX_HTML_FORMAT,
		formatted_body: markdownToMatrixHtml(text),
	};
	const replyTo = options.inReplyTo?.trim();
	if (replyTo) content["m.relates_to"] = { "m.in_reply_to": { event_id: replyTo } };
	return content;
}
