import { marked } from "marked";
import TurndownService from "turndown";
import type { ChecklistItem } from "./checklist.js";

const turndown = new TurndownService({
	headingStyle: "atx",
	bulletListMarker: "-",
	codeBlockStyle: "fenced",
});

/**
 * Convert Apple Notes HTML body to Markdown.
 */
export function htmlToMarkdown(html: string): string {
	return turndown.turndown(html);
}

/**
 * Replace plain `- text` list items in Markdown with `- [x] text` or `- [ ] text`
 * based on resolved checklist state from the SQLite database.
 *
 * Only replaces lines that match a checklist item's text. Lines not found in
 * the checklist items are left unchanged.
 */
export function applyChecklistState(
	markdown: string,
	items: ChecklistItem[],
): string {
	if (items.length === 0) return markdown;

	const lines = markdown.split("\n");
	const result = lines.map((line) => {
		const match = line.match(/^(\s*)-\s+(.+)$/);
		if (!match) return line;

		const [, indent, text] = match;
		const item = items.find((it) => it.text === text);
		if (!item) return line;

		return `${indent}- [${item.done ? "x" : " "}] ${text}`;
	});

	return result.join("\n");
}

export interface MarkdownChecklistItem {
	text: string;
	done: boolean;
}

/**
 * Parse `- [x]` / `- [ ]` checklist items from markdown.
 * Returns items in document order.
 */
export function parseMarkdownChecklists(md: string): MarkdownChecklistItem[] {
	const items: MarkdownChecklistItem[] = [];
	for (const line of md.split("\n")) {
		const m = line.match(/^\s*-\s+\[(x| )\]\s+(.+)$/i);
		if (m) {
			items.push({ text: m[2], done: m[1].toLowerCase() === "x" });
		}
	}
	return items;
}

/**
 * Strip `[x]` / `[ ]` checkbox syntax from markdown so that `marked`
 * produces plain `<li>text</li>` instead of `<li><input type="checkbox"> text</li>`.
 */
function stripCheckboxSyntax(md: string): string {
	return md.replace(/^(\s*-\s+)\[(x| )\]\s+/gim, "$1");
}

/**
 * Convert Markdown to HTML suitable for Apple Notes.
 * Inserts <br> between block elements since Apple Notes
 * doesn't render CSS margins between blocks.
 *
 * When `keepCheckboxes` is false (default), strips checkbox syntax because
 * checklist state is handled via SQLite protobuf patching.
 * When `keepCheckboxes` is true, preserves `[x]`/`[ ]` so `marked` emits
 * `<input type="checkbox">` elements — used as fallback when Full Disk
 * Access is unavailable and protobuf patching can't run.
 */
export function markdownToHtml(
	md: string,
	{ keepCheckboxes = false }: { keepCheckboxes?: boolean } = {},
): string {
	const source = keepCheckboxes ? md : stripCheckboxSyntax(md);
	const html = marked.parse(source, {
		async: false,
	}) as string;
	// Add spacing between block elements, but not before lists
	// since Apple Notes already spaces paragraph-to-list transitions.
	return html.replace(
		/(<\/(h[1-6]|p|ul|ol|blockquote|pre|hr|table)>)\s*(<(?!ul|ol|li))/gi,
		"$1<br>$3",
	);
}
