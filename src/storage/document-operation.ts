import { alignTo4Bytes } from "./padding.js";
import { assertCollectionId } from "./collection-operation.js";
import { DOCUMENT_IDENTIFIER_BYTES } from "./constants.js";
import type { DocumentEncoder } from "./encoding/document-encoder.js";
import { decodeU29, encodeU29 } from "./u29.js";

export interface PutDocumentOperation {
  collectionId: Buffer;
  documentId: Buffer;
  document: Record<string, unknown>;
}

export interface DecodedPutDocumentOperation extends DecodedPutDocumentIdentity {
  document: Record<string, unknown>;
}

/** The identity part of a `put1` payload: which document of which collection. */
export interface DecodedPutDocumentIdentity {
  collectionId: Buffer;
  documentId: Buffer;
  documentIdHex: string;
}

export interface DeleteDocumentOperation {
  collectionId: Buffer;
  documentId: Buffer;
}

export interface DecodedDeleteDocumentOperation {
  collectionId: Buffer;
  documentId: Buffer;
  documentIdHex: string;
}

export function encodePutDocumentPayload(operation: PutDocumentOperation, encoder: DocumentEncoder): Buffer {
  assertCollectionId(operation.collectionId);
  assertDocumentId(operation.documentId);

  const documentBytes = encoder.encode(operation.document);
  const encodedDocumentLength = encodeU29(documentBytes.byteLength);
  const unalignedLength =
    operation.collectionId.byteLength +
    operation.documentId.byteLength +
    encodedDocumentLength.byteLength +
    documentBytes.byteLength;
  const payload = Buffer.alloc(alignTo4Bytes(unalignedLength));

  operation.collectionId.copy(payload, 0);
  operation.documentId.copy(payload, operation.collectionId.byteLength);
  encodedDocumentLength.copy(payload, operation.collectionId.byteLength + operation.documentId.byteLength);
  documentBytes.copy(
    payload,
    operation.collectionId.byteLength + operation.documentId.byteLength + encodedDocumentLength.byteLength
  );

  return payload;
}

/**
 * Decodes only the collection id and document id of a `put1` payload (its
 * first 16 bytes), without decoding the document itself.
 *
 * Used where only the identity matters: replay (which builds the primary
 * index and defers index contents to one backfill pass, see ADR 0021),
 * `compact()` and `stats()` liveness checks. The record's CRC has already
 * been verified by the storage layer; the document body is validated when it
 * is decoded with {@link decodePutDocumentPayload}.
 */
export function decodePutDocumentIdentity(payload: Buffer): DecodedPutDocumentIdentity {
  if (payload.byteLength < 4 + DOCUMENT_IDENTIFIER_BYTES) {
    throw new Error("Invalid put document operation: payload too short.");
  }

  const collectionId = Buffer.from(payload.subarray(0, 4));
  const documentId = Buffer.from(payload.subarray(4, 4 + DOCUMENT_IDENTIFIER_BYTES));
  assertCollectionId(collectionId);
  assertDocumentId(documentId);

  return { collectionId, documentId, documentIdHex: documentId.toString("hex") };
}

export function decodePutDocumentPayload(payload: Buffer, encoder: DocumentEncoder): DecodedPutDocumentOperation {
  const collectionId = Buffer.from(payload.subarray(0, 4));
  const documentId = Buffer.from(payload.subarray(4, 4 + DOCUMENT_IDENTIFIER_BYTES));
  assertCollectionId(collectionId);
  assertDocumentId(documentId);

  const encodedDocument = decodeU29(payload, 4 + DOCUMENT_IDENTIFIER_BYTES);
  const documentStart = 4 + DOCUMENT_IDENTIFIER_BYTES + encodedDocument.bytesRead;
  const documentEnd = documentStart + encodedDocument.value;

  if (documentEnd > payload.byteLength) {
    throw new Error("Invalid put document operation: document exceeds payload length.");
  }

  const padding = payload.subarray(documentEnd);

  if (!padding.every((byte) => byte === 0)) {
    throw new Error("Invalid put document operation: non-zero padding.");
  }

  return {
    collectionId,
    documentId,
    documentIdHex: documentId.toString("hex"),
    document: encoder.decode(payload.subarray(documentStart, documentEnd))
  };
}

export function encodeDeleteDocumentPayload(operation: DeleteDocumentOperation): Buffer {
  assertCollectionId(operation.collectionId);
  assertDocumentId(operation.documentId);

  const payload = Buffer.alloc(operation.collectionId.byteLength + operation.documentId.byteLength);

  operation.collectionId.copy(payload, 0);
  operation.documentId.copy(payload, operation.collectionId.byteLength);

  return payload;
}

export function decodeDeleteDocumentPayload(payload: Buffer): DecodedDeleteDocumentOperation {
  const expectedLength = 4 + DOCUMENT_IDENTIFIER_BYTES;

  if (payload.byteLength !== expectedLength) {
    throw new Error(`Invalid delete document operation: payload must be ${expectedLength} bytes.`);
  }

  const collectionId = Buffer.from(payload.subarray(0, 4));
  const documentId = Buffer.from(payload.subarray(4, expectedLength));
  assertCollectionId(collectionId);
  assertDocumentId(documentId);

  return {
    collectionId,
    documentId,
    documentIdHex: documentId.toString("hex")
  };
}

export function assertDocumentId(id: Buffer): void {
  if (id.byteLength !== DOCUMENT_IDENTIFIER_BYTES) {
    throw new Error(`Document identifier must be exactly ${DOCUMENT_IDENTIFIER_BYTES} bytes.`);
  }
}
