/**
 * Minimal Protobuf Wire Format Codec
 *
 * Decodes and encodes raw protobuf binary data without requiring a .proto schema.
 * Implements the subset of wire types found in Apple Notes NoteStore protobuf format.
 *
 * Wire types supported:
 * - 0: Varint (integers, booleans)
 * - 1: 64-bit fixed (stored as raw 8 bytes)
 * - 2: Length-delimited (strings, bytes, embedded messages)
 * - 5: 32-bit fixed (stored as raw 4 bytes)
 */

export interface ProtoField {
	fieldNumber: number;
	wireType: number;
	value: number | Uint8Array;
}

export function decodeVarint(
	buf: Uint8Array,
	offset: number,
): [number, number] {
	let result = 0;
	let shift = 0;
	let pos = offset;

	while (pos < buf.length) {
		const byte = buf[pos];
		result |= (byte & 0x7f) << shift;
		pos++;
		if ((byte & 0x80) === 0) {
			return [result, pos];
		}
		shift += 7;
		if (shift > 35) {
			throw new Error(`Varint too long at offset ${offset}`);
		}
	}

	throw new Error(
		`Unexpected end of buffer reading varint at offset ${offset}`,
	);
}

export function decodeMessage(buf: Uint8Array): ProtoField[] {
	const fields: ProtoField[] = [];
	let offset = 0;

	while (offset < buf.length) {
		let tag: number;
		[tag, offset] = decodeVarint(buf, offset);

		const fieldNumber = tag >>> 3;
		const wireType = tag & 0x07;

		if (wireType === 0) {
			let value: number;
			[value, offset] = decodeVarint(buf, offset);
			fields.push({ fieldNumber, wireType, value });
		} else if (wireType === 2) {
			let length: number;
			[length, offset] = decodeVarint(buf, offset);
			if (offset + length > buf.length) {
				break;
			}
			const value = buf.slice(offset, offset + length);
			fields.push({ fieldNumber, wireType, value });
			offset += length;
		} else if (wireType === 5) {
			if (offset + 4 > buf.length) break;
			const value = buf.slice(offset, offset + 4);
			fields.push({ fieldNumber, wireType, value });
			offset += 4;
		} else if (wireType === 1) {
			if (offset + 8 > buf.length) break;
			const value = buf.slice(offset, offset + 8);
			fields.push({ fieldNumber, wireType, value });
			offset += 8;
		} else {
			break;
		}
	}

	return fields;
}

export function getField(
	fields: ProtoField[],
	fieldNumber: number,
): ProtoField | undefined {
	return fields.find((f) => f.fieldNumber === fieldNumber);
}

export function getFields(
	fields: ProtoField[],
	fieldNumber: number,
): ProtoField[] {
	return fields.filter((f) => f.fieldNumber === fieldNumber);
}

export function varintValue(field: ProtoField | undefined): number | undefined {
	if (!field || typeof field.value !== "number") return undefined;
	return field.value;
}

export function bytesValue(
	field: ProtoField | undefined,
): Uint8Array | undefined {
	if (!field || !(field.value instanceof Uint8Array)) return undefined;
	return field.value;
}

export function stringValue(field: ProtoField | undefined): string | undefined {
	const bytes = bytesValue(field);
	if (!bytes) return undefined;
	return new TextDecoder().decode(bytes);
}

export function embeddedMessage(
	field: ProtoField | undefined,
): ProtoField[] | undefined {
	const bytes = bytesValue(field);
	if (!bytes) return undefined;
	return decodeMessage(bytes);
}

// --- Encoder ---

export function concatBytes(...arrays: Uint8Array[]): Uint8Array {
	let total = 0;
	for (const a of arrays) total += a.length;
	const result = new Uint8Array(total);
	let offset = 0;
	for (const a of arrays) {
		result.set(a, offset);
		offset += a.length;
	}
	return result;
}

export function encodeVarint(value: number): Uint8Array {
	const bytes: number[] = [];
	let v = value >>> 0; // ensure unsigned 32-bit
	while (v > 0x7f) {
		bytes.push((v & 0x7f) | 0x80);
		v >>>= 7;
	}
	bytes.push(v & 0x7f);
	return new Uint8Array(bytes);
}

export function encodeVarintField(
	fieldNumber: number,
	value: number,
): Uint8Array {
	const tag = encodeVarint((fieldNumber << 3) | 0);
	return concatBytes(tag, encodeVarint(value));
}

export function encodeLengthDelimited(
	fieldNumber: number,
	data: Uint8Array,
): Uint8Array {
	const tag = encodeVarint((fieldNumber << 3) | 2);
	return concatBytes(tag, encodeVarint(data.length), data);
}

/**
 * Re-encode a ProtoField[] back to binary.
 * For unmodified data, encodeMessage(decodeMessage(buf)) === buf.
 */
export function encodeMessage(fields: ProtoField[]): Uint8Array {
	const parts: Uint8Array[] = [];
	for (const f of fields) {
		const tag = encodeVarint((f.fieldNumber << 3) | f.wireType);
		if (f.wireType === 0) {
			parts.push(concatBytes(tag, encodeVarint(f.value as number)));
		} else if (f.wireType === 2) {
			const data = f.value as Uint8Array;
			parts.push(concatBytes(tag, encodeVarint(data.length), data));
		} else if (f.wireType === 1 || f.wireType === 5) {
			// Fixed-width: raw bytes already stored
			parts.push(concatBytes(tag, f.value as Uint8Array));
		}
	}
	return concatBytes(...parts);
}
