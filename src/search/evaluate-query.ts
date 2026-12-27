import { compileQuery } from "./compile-query.js";
import { resolveFieldValues } from "./field-path.js";
import type { CanonicalTypeName, CompiledQuery, DocumentRecord, DocumentValue, FieldOperator, Query, QueryValue } from "./types.js";

export function matchesQuery(query: Query, document: DocumentRecord): boolean {
  return evaluateCompiledQuery(compileQuery(query), document);
}

export function evaluateCompiledQuery(query: CompiledQuery, document: DocumentRecord): boolean {
  switch (query.type) {
    case "and":
      return query.predicates.every((p) => evaluateCompiledQuery(p, document));

    case "or":
      return query.predicates.length === 0
        ? false
        : query.predicates.some((p) => evaluateCompiledQuery(p, document));

    case "nor":
      return query.predicates.every((p) => !evaluateCompiledQuery(p, document));

    case "field": {
      if (query.path !== undefined) {
        const values = resolveFieldValues(document, query.field, query.path);
        return query.operators.every((op) => evaluatePathOperator(op, values));
      }

      const hasField = Object.hasOwn(document, query.field);
      const value = document[query.field];
      return query.operators.every((op) => evaluateQueryOperator(op, value, hasField));
    }
  }
}

/**
 * Evaluates one operator of a *query* against a stored field value, with
 * MongoDB-style array semantics: when the stored value is an array,
 * `$eq`, `$in`, `$gt`, `$gte`, `$lt` and `$lte` also match when **any element**
 * of the array matches (`$eq`/`$in` additionally still match the whole array),
 * and `$ne`/`$nin` are their exact negations. Each operator of a field
 * condition is evaluated independently, so `{ $gt: 1, $lt: 5 }` on an array is
 * satisfied when some element is `> 1` and some (possibly other) element is `< 5`.
 *
 * `$exists`, `$regex` and `$type` keep their whole-value meaning (`$type:
 * "array"` must still see the array itself); `$not` negates the array-aware
 * result of its inner operators.
 *
 * Array elements are only matched one level deep (an array nested in an array
 * is compared as a whole value, never flattened).
 *
 * This is what makes multikey indexes sound: an index entry per array element
 * can only narrow candidates if the residual query accepts those same
 * documents. {@link evaluateFieldOperator} keeps the scalar semantics, which
 * `$pull` relies on to test individual elements.
 */
function evaluateQueryOperator(operator: FieldOperator, value: QueryValue, hasField: boolean): boolean {
  if (operator.type === "not") {
    return !operator.operators.every((op) => evaluateQueryOperator(op, value, hasField));
  }

  if (!Array.isArray(value)) {
    return evaluateFieldOperator(operator, value, hasField);
  }

  switch (operator.type) {
    case "eq":
    case "gt":
    case "gte":
    case "lt":
    case "lte":
    case "in":
      return evaluateFieldOperator(operator, value, hasField) || value.some((element) => evaluateFieldOperator(operator, element, true));

    case "ne":
      return !evaluateQueryOperator({ type: "eq", value: operator.value }, value, hasField);

    case "nin":
      return !evaluateQueryOperator({ type: "in", values: operator.values }, value, hasField);

    default:
      return evaluateFieldOperator(operator, value, hasField);
  }
}

/**
 * Evaluates one operator against the values found by a dotted path (ADR 0027).
 *
 * An array of objects on the path gives several values. An operator then matches
 * when one of them matches, and `$ne`, `$nin` and `$not` are the exact negations:
 * the same rules as {@link evaluateQueryOperator} for the elements of an array.
 */
function evaluatePathOperator(operator: FieldOperator, values: QueryValue[]): boolean {
  if (values.length <= 1) {
    return evaluateQueryOperator(operator, values[0], values.length === 1);
  }

  switch (operator.type) {
    case "not":
      return !operator.operators.every((op) => evaluatePathOperator(op, values));

    case "ne":
      return !evaluatePathOperator({ type: "eq", value: operator.value }, values);

    case "nin":
      return !evaluatePathOperator({ type: "in", values: operator.values }, values);

    case "exists":
      return operator.value;

    default:
      return values.some((value) => evaluateQueryOperator(operator, value, true));
  }
}

export function evaluateFieldOperator(operator: FieldOperator, value: QueryValue, hasField: boolean): boolean {
  switch (operator.type) {
    case "exists":
      return hasField === operator.value;

    case "eq":
      return valuesEqual(value, operator.value);

    case "ne":
      return !valuesEqual(value, operator.value);

    case "gt":
      return compareValues(value, operator.value) > 0;

    case "gte":
      return compareValues(value, operator.value) >= 0;

    case "lt":
      return compareValues(value, operator.value) < 0;

    case "lte":
      return compareValues(value, operator.value) <= 0;

    case "in":
      return operator.values.some((candidate) => valuesEqual(value, candidate));

    case "nin":
      return operator.values.every((candidate) => !valuesEqual(value, candidate));

    case "regex":
      // Only string values can match; the compiled RegExp never carries the
      // g/y flags, so `test` is stateless here.
      return typeof value === "string" && operator.regex.test(value);

    case "type": {
      // A missing field has no type and never matches.
      if (!hasField) return false;
      const actual = jsonTypeOf(value);
      return operator.types.includes(actual);
    }

    case "not":
      return !operator.operators.every((op) => evaluateFieldOperator(op, value, hasField));
  }
}

// ---------------------------------------------------------------------------
// Comparison helpers
// ---------------------------------------------------------------------------

function compareValues(left: QueryValue, right: QueryValue): number {
  if (typeof left === "number" && typeof right === "number") {
    return left - right;
  }

  if (typeof left === "string" && typeof right === "string") {
    return left.localeCompare(right);
  }

  return Number.NaN;
}

export function valuesEqual(left: QueryValue, right: QueryValue): boolean {
  if (left === right) {
    return true;
  }

  if (Array.isArray(left) || Array.isArray(right)) {
    return JSON.stringify(left) === JSON.stringify(right);
  }

  if (isDocumentObject(left) && isDocumentObject(right)) {
    return JSON.stringify(left) === JSON.stringify(right);
  }

  return false;
}

function isDocumentObject(value: QueryValue): value is Record<string, DocumentValue> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Resolves the canonical `$type` name of a stored field value. Arrays report
 * `"array"` and plain objects report `"object"`; `null` is its own type. The
 * caller guarantees the field exists, so `undefined` is never passed here.
 */
function jsonTypeOf(value: QueryValue): CanonicalTypeName {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";

  switch (typeof value) {
    case "boolean": return "boolean";
    case "number":  return "number";
    case "string":  return "string";
    default:        return "object";
  }
}
