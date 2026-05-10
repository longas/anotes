/**
 * Apple Notes Checklist State Layer
 *
 * Reads and writes checklist done/undone state by accessing the NoteStore
 * SQLite database and decoding/encoding protobuf-formatted note content.
 * This bypasses the JXA limitation where `body of note` strips checklist
 * state information.
 *
 * Requires Full Disk Access for the terminal process.
 */

import { execSync } from "node:child_process";
import { randomBytes as cryptoRandomBytes } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { MarkdownChecklistItem } from "./html.js";
import type { ProtoField } from "./protobuf.js";
import {
	bytesValue,
	concatBytes,
	decodeMessage,
	embeddedMessage,
	encodeLengthDelimited,
	encodeMessage,
	encodeVarintField,
	getField,
	getFields,
	stringValue,
	varintValue,
} from "./protobuf.js";

const NOTES_DB_PATH = join(
	homedir(),
	"Library/Group Containers/group.com.apple.notes/NoteStore.sqlite",
);

/** Style type value for checklist items in Apple Notes protobuf format. */
const CHECKLIST_STYLE_TYPE = 103;

export interface ChecklistItem {
	text: string;
	done: boolean;
}

interface ChecklistItemFull extends ChecklistItem {
	uuid: Uint8Array;
}

/**
 * Returns the NoteStore DB path if it is readable, otherwise null.
 */
function getDbPath(): string | null {
	try {
		accessSync(NOTES_DB_PATH, constants.R_OK);
		return NOTES_DB_PATH;
	} catch {
		return null;
	}
}

/**
 * Check whether Full Disk Access is available (i.e. we can read the NoteStore).
 * Exported so callers can decide whether to use protobuf patching or HTML fallback.
 */
export function hasFda(): boolean {
	return getDbPath() !== null;
}

/**
 * Extract the Z_PK integer from a CoreData note ID.
 */
function extractPk(noteId: string): string | null {
	const m = noteId.match(/\/p(\d+)$/);
	return m ? m[1] : null;
}

/**
 * Read the raw decompressed protobuf bytes for a note from SQLite.
 */
function readNoteProtobuf(pk: string): Uint8Array | null {
	const dbPath = getDbPath();
	if (!dbPath) return null;

	const query = `SELECT hex(nd.ZDATA) FROM ZICNOTEDATA nd JOIN ZICCLOUDSYNCINGOBJECT n ON nd.ZNOTE = n.Z_PK WHERE n.Z_PK = ${pk};`;

	let hex: string;
	try {
		hex = execSync(`sqlite3 -readonly "${dbPath}" "${query}"`, {
			encoding: "utf8",
			timeout: 5000,
			stdio: ["pipe", "pipe", "pipe"],
		}).trim();
	} catch {
		return null;
	}

	if (!hex) return null;

	try {
		return new Uint8Array(gunzipSync(Buffer.from(hex, "hex")));
	} catch {
		return null;
	}
}

/**
 * Write patched protobuf bytes back to SQLite (gzip-compressed).
 */
function writeNoteProtobuf(pk: string, data: Uint8Array): boolean {
	const dbPath = getDbPath();
	if (!dbPath) return false;

	const compressed = gzipSync(Buffer.from(data));
	const hex = Buffer.from(compressed).toString("hex").toUpperCase();

	const query = `UPDATE ZICNOTEDATA SET ZDATA = x'${hex}' WHERE ZNOTE = ${pk};`;

	try {
		execSync(`sqlite3 "${dbPath}" "${query}"`, {
			encoding: "utf8",
			timeout: 5000,
			stdio: ["pipe", "pipe", "pipe"],
		});
		return true;
	} catch {
		return false;
	}
}

// --- Protobuf navigation helpers ---

/** Navigate from root protobuf to the NoteBody message fields. */
function getNoteBodyFields(
	data: Uint8Array,
): { docFields: ProtoField[]; noteBodyFields: ProtoField[] } | null {
	const docFields = decodeMessage(data);
	const noteWrapperFields = embeddedMessage(getField(docFields, 2));
	if (!noteWrapperFields) return null;
	const noteBodyFields = embeddedMessage(getField(noteWrapperFields, 3));
	if (!noteBodyFields) return null;
	return { docFields, noteBodyFields };
}

/** Find which line index a character position falls on. */
function charPosToLineIdx(
	charPos: number,
	lines: string[],
): number | undefined {
	let lineStart = 0;
	for (let i = 0; i < lines.length; i++) {
		const lineEnd = lineStart + lines[i].length;
		if (charPos >= lineStart && charPos < lineEnd + 1) return i;
		lineStart = lineEnd + 1;
	}
	return undefined;
}

// --- Read path ---

/**
 * Extract checklist items with their UUIDs from decompressed protobuf.
 */
function parseChecklistFull(data: Uint8Array): ChecklistItemFull[] | null {
	try {
		const result = getNoteBodyFields(data);
		if (!result) return null;

		const noteText = stringValue(getField(result.noteBodyFields, 2));
		if (!noteText) return null;

		const attributeRuns = getFields(result.noteBodyFields, 5);
		if (attributeRuns.length === 0) return null;

		const lines = noteText.split("\n");
		const items: ChecklistItemFull[] = [];
		let charPos = 0;
		const seenLines = new Set<number>();

		for (const run of attributeRuns) {
			const runFields = embeddedMessage(run);
			if (!runFields) continue;

			const runLength = varintValue(getField(runFields, 1)) ?? 0;
			const styleFields = embeddedMessage(getField(runFields, 2));

			if (styleFields) {
				const styleType = varintValue(getField(styleFields, 1));

				if (styleType === CHECKLIST_STYLE_TYPE) {
					const checklistFields = embeddedMessage(getField(styleFields, 5));
					const done = checklistFields
						? (varintValue(getField(checklistFields, 2)) ?? 0)
						: 0;
					const uuid = checklistFields
						? (bytesValue(getField(checklistFields, 1)) ?? new Uint8Array(16))
						: new Uint8Array(16);

					const lineIdx = charPosToLineIdx(charPos, lines);
					if (lineIdx !== undefined && !seenLines.has(lineIdx)) {
						seenLines.add(lineIdx);
						items.push({
							text: lines[lineIdx],
							done: done === 1,
							uuid,
						});
					}
				}
			}

			charPos += runLength;
		}

		return items.length > 0 ? items : null;
	} catch {
		return null;
	}
}

/**
 * Resolves checklist items for a note given its CoreData ID (read path).
 */
export function resolveChecklist(noteId: string): ChecklistItem[] | null {
	const pk = extractPk(noteId);
	if (!pk) return null;
	const data = readNoteProtobuf(pk);
	if (!data) return null;
	return parseChecklistFull(data);
}

/**
 * Snapshot checklist state (with UUIDs) before a write operation.
 */
function snapshotChecklist(noteId: string): ChecklistItemFull[] | null {
	const pk = extractPk(noteId);
	if (!pk) return null;
	const data = readNoteProtobuf(pk);
	if (!data) return null;
	return parseChecklistFull(data);
}

// --- Write path: protobuf patching ---

/**
 * Build a checklist paragraph_style sub-message with the given done state and UUID.
 */
function buildChecklistParagraphStyle(
	done: boolean,
	uuid: Uint8Array,
	existingStyleFields?: ProtoField[],
): Uint8Array {
	const fields: ProtoField[] = [];

	if (existingStyleFields) {
		// Copy all existing fields except 1 (style_type) and 5 (checklist)
		for (const f of existingStyleFields) {
			if (f.fieldNumber !== 1 && f.fieldNumber !== 5) {
				fields.push(f);
			}
		}
	}

	// field 1 = style_type = 103
	fields.unshift({ fieldNumber: 1, wireType: 0, value: CHECKLIST_STYLE_TYPE });

	// field 5 = checklist message { field 1 = uuid, field 2 = done }
	const checklistInner = concatBytes(
		encodeLengthDelimited(1, uuid),
		encodeVarintField(2, done ? 1 : 0),
	);
	fields.push({
		fieldNumber: 5,
		wireType: 2,
		value: checklistInner,
	});

	return encodeMessage(fields);
}

/**
 * Collapse all whitespace (including non-breaking spaces \u00A0, \u2007, \u202F)
 * into single ASCII spaces and trim, so that pre-write and post-write text
 * can be compared reliably despite Apple Notes whitespace normalization.
 */
function normalizeWs(s: string): string {
	return s.replace(/[\s\u00A0\u2007\u202F]+/g, " ").trim();
}

/**
 * Build a map of lineIdx → checklist target for lines that need patching.
 */
function buildChecklistTargetMap(
	lines: string[],
	preWriteItems: ChecklistItemFull[] | null,
	newItems: MarkdownChecklistItem[],
): Map<number, { done: boolean; uuid: Uint8Array }> {
	const targets = new Map<number, { done: boolean; uuid: Uint8Array }>();

	// Pre-write items by normalized text (consumed in order for duplicates)
	const preWriteByText = new Map<string, ChecklistItemFull[]>();
	if (preWriteItems) {
		for (const item of preWriteItems) {
			const key = normalizeWs(item.text);
			const list = preWriteByText.get(key) ?? [];
			list.push(item);
			preWriteByText.set(key, list);
		}
	}

	const newItemQueue = [...newItems];

	for (let i = 0; i < lines.length; i++) {
		const text = lines[i];
		if (!text) continue;

		const normalized = normalizeWs(text);
		const preMatch = preWriteByText.get(normalized);
		if (preMatch && preMatch.length > 0) {
			const original = preMatch.shift();
			if (original) {
				targets.set(i, { done: original.done, uuid: original.uuid });
				continue;
			}
		}

		const newIdx = newItemQueue.findIndex(
			(item) => normalizeWs(item.text) === normalized,
		);
		if (newIdx >= 0) {
			const item = newItemQueue.splice(newIdx, 1)[0];
			targets.set(i, { done: item.done, uuid: cryptoRandomBytes(16) });
		}
	}

	return targets;
}

/**
 * Compute line boundaries: lineStarts[i] = character offset where line i begins.
 */
function computeLineStarts(lines: string[]): number[] {
	const starts: number[] = [];
	let pos = 0;
	for (const line of lines) {
		starts.push(pos);
		pos += line.length + 1; // +1 for \n
	}
	return starts;
}

/**
 * Clone a run's fields with a new length and optionally a new paragraph_style.
 */
function cloneRunWithStyle(
	runFields: ProtoField[],
	newLength: number,
	newStyle?: Uint8Array,
): Uint8Array {
	const fields: ProtoField[] = [];
	for (const f of runFields) {
		if (f.fieldNumber === 1) {
			// Replace length
			fields.push({ fieldNumber: 1, wireType: 0, value: newLength });
		} else if (f.fieldNumber === 2 && newStyle) {
			// Replace paragraph_style
			fields.push({ fieldNumber: 2, wireType: 2, value: newStyle });
		} else {
			fields.push(f);
		}
	}
	// If newStyle provided but no existing field 2, add it
	if (newStyle && !runFields.some((f) => f.fieldNumber === 2)) {
		fields.push({ fieldNumber: 2, wireType: 2, value: newStyle });
	}
	return encodeMessage(fields);
}

/**
 * Patch a protobuf blob to restore/create checklist state on attribute runs.
 *
 * Handles the case where Notes merges multiple lines into a single attribute
 * run by splitting runs at line boundaries when different lines need different
 * checklist states.
 */
function patchChecklistState(
	data: Uint8Array,
	preWriteItems: ChecklistItemFull[] | null,
	newItems: MarkdownChecklistItem[],
): Uint8Array | null {
	const result = getNoteBodyFields(data);
	if (!result) return null;

	const noteText = stringValue(getField(result.noteBodyFields, 2));
	if (!noteText) return null;

	const lines = noteText.split("\n");
	const attributeRuns = getFields(result.noteBodyFields, 5);
	if (attributeRuns.length === 0) return null;

	const targets = buildChecklistTargetMap(lines, preWriteItems, newItems);
	if (targets.size === 0) return null;

	const lineStarts = computeLineStarts(lines);

	// Build new attribute run list, splitting runs when needed
	const newRuns: ProtoField[] = [];
	let patched = false;
	let charPos = 0;

	for (const run of attributeRuns) {
		const runFields = embeddedMessage(run);
		if (!runFields) {
			newRuns.push(run);
			continue;
		}

		const runLength = varintValue(getField(runFields, 1)) ?? 0;
		const runEnd = charPos + runLength;

		// Find all lines this run covers
		const coveredLines: number[] = [];
		for (let i = 0; i < lines.length; i++) {
			const lStart = lineStarts[i];
			const lEnd = lStart + lines[i].length; // end of text (before \n)
			if (lStart >= runEnd) break;
			if (lEnd >= charPos && lStart < runEnd) {
				coveredLines.push(i);
			}
		}

		// Check if any covered line needs patching
		const needsPatch = coveredLines.some((li) => targets.has(li));

		if (!needsPatch) {
			newRuns.push(run);
		} else if (coveredLines.length <= 1) {
			// Single line run — patch in place
			const target = targets.get(coveredLines[0]);
			if (target) {
				const existingStyle = embeddedMessage(getField(runFields, 2));
				const style = buildChecklistParagraphStyle(
					target.done,
					target.uuid,
					existingStyle ?? undefined,
				);
				newRuns.push({
					fieldNumber: 5,
					wireType: 2,
					value: cloneRunWithStyle(runFields, runLength, style),
				});
				patched = true;
			} else {
				newRuns.push(run);
			}
		} else {
			// Multi-line run — split into per-line sub-runs
			const existingStyle = embeddedMessage(getField(runFields, 2));

			for (const li of coveredLines) {
				const lStart = lineStarts[li];
				const lEnd = lStart + lines[li].length + 1; // include \n
				const subStart = Math.max(lStart, charPos);
				const subEnd = Math.min(lEnd, runEnd);
				const subLen = subEnd - subStart;
				if (subLen <= 0) continue;

				const target = targets.get(li);
				if (target) {
					const style = buildChecklistParagraphStyle(
						target.done,
						target.uuid,
						existingStyle ?? undefined,
					);
					newRuns.push({
						fieldNumber: 5,
						wireType: 2,
						value: cloneRunWithStyle(runFields, subLen, style),
					});
					patched = true;
				} else {
					newRuns.push({
						fieldNumber: 5,
						wireType: 2,
						value: cloneRunWithStyle(runFields, subLen),
					});
				}
			}
		}

		charPos = runEnd;
	}

	if (!patched) return null;

	// Replace field 5 entries in noteBodyFields with new runs
	const nonRunFields = result.noteBodyFields.filter((f) => f.fieldNumber !== 5);
	result.noteBodyFields.length = 0;
	result.noteBodyFields.push(...nonRunFields, ...newRuns);

	// Re-encode the full protobuf tree: noteBody → noteWrapper → document
	const noteWrapperFields = embeddedMessage(getField(result.docFields, 2));
	if (!noteWrapperFields) return null;

	const noteBodyField = getField(noteWrapperFields, 3);
	if (!noteBodyField) return null;
	noteBodyField.value = encodeMessage(result.noteBodyFields);

	const noteWrapperField = getField(result.docFields, 2);
	if (!noteWrapperField) return null;
	noteWrapperField.value = encodeMessage(noteWrapperFields);

	return encodeMessage(result.docFields);
}

// --- Notes process management ---

/**
 * Gracefully quit Notes.app (SIGTERM) so Core Data flushes in-memory
 * state to SQLite before exiting.
 */
function gracefulQuitNotes(): void {
	try {
		execSync("osascript -e 'tell application \"Notes\" to quit' 2>/dev/null", {
			encoding: "utf8",
			timeout: 5000,
			stdio: ["pipe", "pipe", "pipe"],
		});
	} catch {
		// Notes may not be running — that's fine
	}
}

/**
 * Hard-kill Notes.app to prevent Core Data from flushing its in-memory
 * cache back to SQLite (which would overwrite our protobuf patch).
 * Uses SIGKILL (-9) so Notes has no chance to write.
 */
function killNotes(): void {
	try {
		execSync("killall -9 Notes 2>/dev/null", {
			encoding: "utf8",
			timeout: 5000,
			stdio: ["pipe", "pipe", "pipe"],
		});
	} catch {
		// Notes may not be running — that's fine
	}
}

/**
 * Relaunch Notes.app after patching SQLite so the user sees the updated state.
 */
function relaunchNotes(): void {
	try {
		execSync("open -a Notes", {
			encoding: "utf8",
			timeout: 5000,
			stdio: ["pipe", "pipe", "pipe"],
		});
	} catch {
		// Best-effort — user can reopen manually
	}
}

// --- Unified wrapper ---

/**
 * Wraps a write operation with checklist state preservation.
 *
 * Before writing: snapshots existing checklist state from SQLite.
 * After writing: patches the protobuf in SQLite to restore existing
 * checklists and convert new `- [x]`/`- [ ]` items to native checkboxes.
 *
 * Falls back silently if FDA is unavailable or any step fails.
 */
export async function withChecklistPreservation<T extends { id: string }>(
	noteId: string | null,
	newChecklistItems: MarkdownChecklistItem[],
	executeWrite: () => Promise<T>,
): Promise<T> {
	// Pre-write: snapshot existing checklist state
	let preWriteItems: ChecklistItemFull[] | null = null;
	const prePk = noteId ? extractPk(noteId) : null;
	if (noteId) {
		try {
			preWriteItems = snapshotChecklist(noteId);
		} catch (e) {
			console.error(
				`[checklist] snapshot failed for ${noteId}: ${e instanceof Error ? e.message : e}`,
			);
		}
	}

	const hasWork =
		(preWriteItems && preWriteItems.length > 0) || newChecklistItems.length > 0;

	// Execute the JXA write — may fail (e.g. note renamed mid-write)
	let result: T | undefined;
	let writeError: unknown;
	try {
		result = await executeWrite();
	} catch (e) {
		writeError = e;
	}

	// Post-write: patch the protobuf if we have work to do.
	// Use the result ID if available, otherwise fall back to pre-write PK.
	if (hasWork) {
		try {
			const pk = result ? extractPk(result.id) : prePk;
			if (pk) {
				// Step 1: Gracefully quit Notes so Core Data flushes to SQLite
				gracefulQuitNotes();
				await new Promise((resolve) => setTimeout(resolve, 1500));

				// Step 2: Read the now-flushed protobuf
				const freshProtobuf = readNoteProtobuf(pk);
				if (freshProtobuf) {
					const patched = patchChecklistState(
						freshProtobuf,
						preWriteItems,
						newChecklistItems,
					);
					if (patched) {
						// Step 3: SIGKILL any Notes remnant to prevent re-flush
						killNotes();
						const written = writeNoteProtobuf(pk, patched);
						if (written) {
							relaunchNotes();
						} else {
							console.error("[checklist] writeNoteProtobuf failed");
						}
					} else {
						console.error(
							`[checklist] patchChecklistState returned null — no targets matched (pre-write items: ${preWriteItems?.length ?? 0}, new items: ${newChecklistItems.length})`,
						);
						// Relaunch Notes since we quit it but couldn't patch
						relaunchNotes();
					}
				} else {
					console.error(
						"[checklist] readNoteProtobuf returned null post-write",
					);
					relaunchNotes();
				}
			} else {
				console.error("[checklist] no PK available for post-write patching");
			}
		} catch (e) {
			console.error(
				`[checklist] post-write patching failed: ${e instanceof Error ? e.message : e}`,
			);
		}
	}

	// Re-throw the original error if the write failed
	if (writeError) throw writeError;
	return result as T;
}
