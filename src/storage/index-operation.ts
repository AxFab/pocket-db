import { alignTo4Bytes } from "./padding.js";
import { assertCollectionId } from "./collection-operation.js";
import { decodeU29, encodeU29 } from "./u29.js";

export type StoredIndexType = "string" | "number";

export interface CreateIndexOperation {
  collectionId: Buffer;
  field: string;
  type: StoredIndexType;
  /** Whether this index rejects writes that would duplicate an existing value. */
  unique: boolean;
  /**
   * Filter expression restricting which documents the index holds (a partial
   * index). Stored as JSON after the field name; absent for ordinary indexes,
   * whose records are byte-for-byte identical to those written before partial
   * indexes existed.
   */
  partialFilterExpression?: Record<string, unknown>;
}

/**
 * Marker byte introducing the optional partial-filter section that may follow
 * the field name: `0x01`, a U29 JSON length, then the JSON bytes. Padding is
 * always zero, so a non-zero byte right after the field unambiguously starts
 * this section.
 */
const PARTIAL_FILTER_MARKER = 1;

const INDEX_TYPE_BYTES: Record<StoredIndexType, number> = {
  string: 1,
  number: 2
};

const INDEX_TYPES_BY_BYTE = new Map<number, StoredIndexType>([
  [1, "string"],
  [2, "number"]
]);

export function encodeCreateIndexPayload(operation: CreateIndexOperation): Buffer {
  assertCollectionId(operation.collectionId);

  const fieldBytes = Buffer.from(operation.field, "utf8");
  const encodedFieldLength = encodeU29(fieldBytes.byteLength);
  const filterBytes =
    operation.partialFilterExpression === undefined
      ? null
      : Buffer.from(JSON.stringify(operation.partialFilterExpression), "utf8");
  const encodedFilterLength = filterBytes === null ? null : encodeU29(filterBytes.byteLength);
  const filterSectionLength =
    filterBytes === null || encodedFilterLength === null
      ? 0
      : 1 /* marker */ + encodedFilterLength.byteLength + filterBytes.byteLength;
  const unalignedLength =
    operation.collectionId.byteLength + 1 /* type */ + 1 /* unique */ + encodedFieldLength.byteLength + fieldBytes.byteLength +
    filterSectionLength;
  const payload = Buffer.alloc(alignTo4Bytes(unalignedLength));

  let offset = operation.collectionId.byteLength;
  operation.collectionId.copy(payload, 0);

  payload.writeUInt8(INDEX_TYPE_BYTES[operation.type], offset);
  offset += 1;

  payload.writeUInt8(operation.unique ? 1 : 0, offset);
  offset += 1;

  encodedFieldLength.copy(payload, offset);
  offset += encodedFieldLength.byteLength;

  fieldBytes.copy(payload, offset);
  offset += fieldBytes.byteLength;

  if (filterBytes !== null && encodedFilterLength !== null) {
    payload.writeUInt8(PARTIAL_FILTER_MARKER, offset);
    offset += 1;
    encodedFilterLength.copy(payload, offset);
    offset += encodedFilterLength.byteLength;
    filterBytes.copy(payload, offset);
  }

  return payload;
}

export interface DropIndexOperation {
  collectionId: Buffer;
  field: string;
}

export function encodeDropIndexPayload(operation: DropIndexOperation): Buffer {
  assertCollectionId(operation.collectionId);

  const fieldBytes = Buffer.from(operation.field, "utf8");
  const encodedFieldLength = encodeU29(fieldBytes.byteLength);
  const unalignedLength = operation.collectionId.byteLength + encodedFieldLength.byteLength + fieldBytes.byteLength;
  const payload = Buffer.alloc(alignTo4Bytes(unalignedLength));

  operation.collectionId.copy(payload, 0);
  encodedFieldLength.copy(payload, operation.collectionId.byteLength);
  fieldBytes.copy(payload, operation.collectionId.byteLength + encodedFieldLength.byteLength);

  return payload;
}

export function decodeDropIndexPayload(payload: Buffer): DropIndexOperation {
  const collectionId = Buffer.from(payload.subarray(0, 4));
  assertCollectionId(collectionId);

  const encodedField = decodeU29(payload, 4);
  const fieldStart = 4 + encodedField.bytesRead;
  const fieldEnd = fieldStart + encodedField.value;

  if (fieldEnd > payload.byteLength) {
    throw new Error("Invalid drop index operation: field exceeds payload length.");
  }

  const padding = payload.subarray(fieldEnd);

  if (!padding.every((byte) => byte === 0)) {
    throw new Error("Invalid drop index operation: non-zero padding.");
  }

  return {
    collectionId,
    field: payload.subarray(fieldStart, fieldEnd).toString("utf8")
  };
}

function decodeCreateIndexPayloadCurrent(
  payload: Buffer,
  collectionId: Buffer,
  type: StoredIndexType
): CreateIndexOperation | null {
  // v0.1.4+ layout: collectionId(4) + type(1) + unique(1) + U29 field length + field bytes
  // [+ partial filter section: marker(1) + U29 JSON length + JSON bytes] + zero padding.
  const uniqueByte = payload.readUInt8(5);

  if (uniqueByte !== 0 && uniqueByte !== 1) {
    return null;
  }

  const encodedField = decodeU29(payload, 6);
  const fieldStart = 6 + encodedField.bytesRead;
  const fieldEnd = fieldStart + encodedField.value;

  if (fieldEnd > payload.byteLength) {
    return null;
  }

  let end = fieldEnd;
  let partialFilterExpression: Record<string, unknown> | undefined;

  if (end < payload.byteLength && payload[end] === PARTIAL_FILTER_MARKER) {
    const encodedFilter = decodeU29(payload, end + 1);
    const filterStart = end + 1 + encodedFilter.bytesRead;
    const filterEnd = filterStart + encodedFilter.value;

    if (filterEnd > payload.byteLength) {
      return null;
    }

    try {
      const parsed: unknown = JSON.parse(payload.subarray(filterStart, filterEnd).toString("utf8"));

      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return null;
      }

      partialFilterExpression = parsed as Record<string, unknown>;
    } catch {
      return null;
    }

    end = filterEnd;
  }

  const padding = payload.subarray(end);

  if (!padding.every((byte) => byte === 0)) {
    return null;
  }

  const operation: CreateIndexOperation = {
    collectionId,
    type,
    unique: uniqueByte === 1,
    field: payload.subarray(fieldStart, fieldEnd).toString("utf8")
  };

  if (partialFilterExpression !== undefined) {
    operation.partialFilterExpression = partialFilterExpression;
  }

  return operation;
}

function decodeCreateIndexPayloadLegacy(
  payload: Buffer,
  collectionId: Buffer,
  type: StoredIndexType
): CreateIndexOperation | null {
  // pre-0.1.4 layout (no unique byte): collectionId(4) + type(1) + U29 field length + field bytes.
  // Records written before the "unique" byte was introduced default to unique: false.
  const encodedField = decodeU29(payload, 5);
  const fieldStart = 5 + encodedField.bytesRead;
  const fieldEnd = fieldStart + encodedField.value;

  if (fieldEnd > payload.byteLength) {
    return null;
  }

  const padding = payload.subarray(fieldEnd);

  if (!padding.every((byte) => byte === 0)) {
    return null;
  }

  return {
    collectionId,
    type,
    unique: false,
    field: payload.subarray(fieldStart, fieldEnd).toString("utf8")
  };
}

export function decodeCreateIndexPayload(payload: Buffer): CreateIndexOperation {
  const collectionId = Buffer.from(payload.subarray(0, 4));
  assertCollectionId(collectionId);

  const type = INDEX_TYPES_BY_BYTE.get(payload.readUInt8(4));

  if (!type) {
    throw new Error("Invalid create index operation: unknown index type.");
  }

  const result =
    decodeCreateIndexPayloadCurrent(payload, collectionId, type) ??
    decodeCreateIndexPayloadLegacy(payload, collectionId, type);

  if (!result) {
    throw new Error("Invalid create index operation: unrecognized payload layout.");
  }

  return result;
}
