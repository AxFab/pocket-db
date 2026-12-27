import type { DocumentRecord, DocumentValue } from "./types.js";

/**
 * Dot notation (ADR 0027): how a field name such as `"address.city"` is
 * resolved against a document.
 *
 * Every reader of a field (query evaluation, index keys, sort, distinct) and
 * every update operator goes through this module, so they always agree on what
 * a name designates. Two rules apply everywhere:
 *
 * - a top-level key equal to the whole name wins over the path, so documents
 *   holding a literal `"address.city"` key keep behaving as they did before
 *   paths existed;
 * - only own properties are read, so a path never reaches `Object.prototype`.
 */

/** Segments of a dotted field name. */
export type FieldPath = readonly string[];

type Container = Record<string, DocumentValue | undefined> | Array<DocumentValue | undefined>;

/** Splits a field name into its segments, or returns `undefined` for a plain (undotted) name. */
export function parseFieldPath(field: string): FieldPath | undefined {
  return field.includes(".") ? field.split(".") : undefined;
}

/**
 * Every value `field` designates in `document`; empty when the field is missing.
 *
 * A plain name gives at most one value. A path gives several when it crosses an
 * array of objects without naming a position: `"items.price"` on
 * `{ items: [{ price: 1 }, { price: 2 }] }` gives `[1, 2]`.
 *
 * @param path `parseFieldPath(field)`, computed once by the caller.
 */
export function resolveFieldValues(
  document: DocumentRecord,
  field: string,
  path: FieldPath | undefined
): Array<DocumentValue | undefined> {
  if (Object.hasOwn(document, field)) {
    return [document[field]];
  }

  if (path === undefined) {
    return [];
  }

  const values: DocumentValue[] = [];
  collectValues(document, path, 0, values);
  return values;
}

function collectValues(value: DocumentRecord | DocumentValue | undefined, path: FieldPath, depth: number, values: DocumentValue[]): void {
  if (value === undefined) {
    return;
  }

  if (depth === path.length) {
    values.push(value as DocumentValue);
    return;
  }

  const segment = path[depth];

  if (Array.isArray(value)) {
    if (isArrayPosition(segment)) {
      collectValues(value[Number(segment)], path, depth + 1, values);
      return;
    }

    for (const element of value) {
      if (isObject(element)) {
        collectValues(element, path, depth, values);
      }
    }

    return;
  }

  if (isObject(value) && Object.hasOwn(value, segment)) {
    collectValues(value[segment], path, depth + 1, values);
  }
}

/**
 * The single value `sort()` compares for `field`, or `undefined` when missing.
 *
 * When the path has to search an array of objects, there is no single value: the
 * array itself is returned, which makes the comparison fail with the usual
 * "array sort is not supported" error.
 */
export function resolveSortValue(document: Record<string, unknown>, field: string, path: FieldPath | undefined): unknown {
  if (path === undefined || Object.hasOwn(document, field)) {
    return document[field];
  }

  let value: unknown = document;

  for (const segment of path) {
    if (Array.isArray(value)) {
      if (!isArrayPosition(segment)) {
        return value;
      }

      value = value[Number(segment)];
    } else if (isObject(value) && Object.hasOwn(value, segment)) {
      value = value[segment];
    } else {
      return undefined;
    }
  }

  return value;
}

// ---------------------------------------------------------------------------
// Updates: a name designates exactly one place
// ---------------------------------------------------------------------------

/**
 * Value an update operator finds at `field`, or `undefined` when it is missing.
 * @throws if the path crosses an array without a position, or is malformed.
 */
export function readField(document: DocumentRecord, field: string, operator: string): DocumentValue | undefined {
  const path = parseUpdatePath(document, field, operator);

  if (path === undefined) {
    return Object.hasOwn(document, field) ? document[field] : undefined;
  }

  let value: DocumentRecord | DocumentValue | undefined = document;

  for (let depth = 0; depth < path.length; depth += 1) {
    if (!isContainer(value)) {
      return undefined;
    }

    assertPositionInArray(value, path, depth, field, operator);

    if (!Object.hasOwn(value, path[depth])) {
      return undefined;
    }

    value = (value as Record<string, DocumentValue | undefined>)[path[depth]];
  }

  return value as DocumentValue | undefined;
}

/**
 * Stores `value` at `field`, creating the missing parent objects.
 *
 * `document` is modified, but every nested object on the path is copied first:
 * the caller only has to own the top level (a shallow copy).
 *
 * @throws if a parent is not an object, if an array is addressed without a
 *   position or past its end, or if the path is malformed.
 */
export function writeField(document: DocumentRecord, field: string, value: DocumentValue, operator: string): void {
  const path = parseUpdatePath(document, field, operator);

  if (path === undefined) {
    document[field] = value;
    return;
  }

  const last = path.length - 1;
  let container: Container = document;

  for (let depth = 0; depth < last; depth += 1) {
    container = enterForWrite(container, path, depth, field, operator);
  }

  assertWritablePosition(container, path, last, field, operator);
  (container as Record<string, DocumentValue | undefined>)[path[last]] = value;
}

/**
 * Removes `field`; does nothing when it is missing. An element of an array is
 * replaced by `null`, like MongoDB, so the other elements keep their position.
 */
export function removeField(document: DocumentRecord, field: string, operator: string): void {
  const path = parseUpdatePath(document, field, operator);

  if (path === undefined) {
    delete document[field];
    return;
  }

  if (readField(document, field, operator) === undefined) {
    return;
  }

  const last = path.length - 1;
  let container: Container = document;

  for (let depth = 0; depth < last; depth += 1) {
    container = enterForWrite(container, path, depth, field, operator);
  }

  if (Array.isArray(container)) {
    container[Number(path[last])] = null;
  } else {
    delete container[path[last]];
  }
}

/** Replaces the child designated by `path[depth]` with a copy (or a new object) and returns it. */
function enterForWrite(container: Container, path: FieldPath, depth: number, field: string, operator: string): Container {
  assertWritablePosition(container, path, depth, field, operator);

  const parent = container as Record<string, DocumentValue | undefined>;
  const segment = path[depth];
  const child = Object.hasOwn(parent, segment) ? parent[segment] : undefined;

  if (child !== undefined && !isContainer(child)) {
    throw updateError(
      operator,
      field,
      `"${prefix(path, depth)}" holds ${child === null ? "null" : `a ${typeof child}`}, not an object.`
    );
  }

  const copy: Container = child === undefined ? {} : Array.isArray(child) ? [...child] : { ...child };
  parent[segment] = copy as DocumentValue;
  return copy;
}

/**
 * Segments of the path an update has to follow, or `undefined` when `field` is a
 * top-level key: a plain name, or a dotted name the document holds literally.
 */
function parseUpdatePath(document: DocumentRecord, field: string, operator: string): FieldPath | undefined {
  const path = Object.hasOwn(document, field) ? undefined : parseFieldPath(field);

  for (const segment of path ?? []) {
    if (segment.length === 0) {
      throw updateError(operator, field, "a path cannot contain an empty name.");
    }

    if (segment === "__proto__") {
      throw updateError(operator, field, "__proto__ is not a valid field name.");
    }

    if (/^\$(?:\[.*\])?$/.test(segment)) {
      throw updateError(operator, field, `positional operators ("${segment}") are not supported.`);
    }
  }

  return path;
}

function assertPositionInArray(container: Container, path: FieldPath, depth: number, field: string, operator: string): void {
  if (Array.isArray(container) && !isArrayPosition(path[depth])) {
    const array = prefix(path, depth - 1);
    const example = [array, "0", ...path.slice(depth)].join(".");
    throw updateError(operator, field, `"${array}" is an array, give the position of the element (e.g. "${example}").`);
  }
}

function assertWritablePosition(container: Container, path: FieldPath, depth: number, field: string, operator: string): void {
  assertPositionInArray(container, path, depth, field, operator);

  if (Array.isArray(container) && Number(path[depth]) > container.length) {
    throw updateError(
      operator,
      field,
      `position ${path[depth]} is past the end of "${prefix(path, depth - 1)}" (${container.length} element(s)).`
    );
  }
}

/** The path up to and including `path[depth]`, as written by the user. */
function prefix(path: FieldPath, depth: number): string {
  return path.slice(0, depth + 1).join(".");
}

function updateError(operator: string, field: string, reason: string): Error {
  return new Error(`Cannot apply ${operator} to "${field}": ${reason}`);
}

function isArrayPosition(segment: string): boolean {
  return /^(?:0|[1-9]\d*)$/.test(segment);
}

function isObject(value: unknown): value is Record<string, DocumentValue | undefined> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isContainer(value: unknown): value is Container {
  return value !== null && typeof value === "object";
}
