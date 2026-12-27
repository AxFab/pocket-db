import {
  compileQuery,
  type CompiledQuery,
  type FieldOperator,
  type Query
} from "../search/index.js";

/**
 * Helpers for partial indexes: indexes that only contain the documents
 * matching a filter expression (`partialFilterExpression`).
 *
 * A partial index is only a valid *candidate source* for a query when every
 * document matching the query is guaranteed to match the filter too (otherwise
 * a matching document could be missing from the index). See
 * {@link isFilterImpliedBy} for the (deliberately conservative) rule.
 */

/** A validated partial filter: the JSON-normalised expression and its compiled form. */
export interface PartialFilter {
  /**
   * The expression exactly as it round-trips through JSON, i.e. exactly what
   * is persisted in the `idx1` record and restored on replay.
   */
  expression: Query;
  /** Compiled form, evaluated against documents on the index write path. */
  compiled: CompiledQuery;
}

/**
 * Validates and compiles a `partialFilterExpression`.
 *
 * The expression is persisted as JSON in the log, so it must survive a JSON
 * round trip unchanged: `RegExp` instances (which `JSON.stringify` would
 * silently turn into `{}`) and `undefined` values are rejected. Use
 * `{ $regex: "pattern", $options: "i" }` instead of a `RegExp`.
 *
 * @throws if the expression is not a non-empty plain object, is not
 *   serialisable, or does not compile as a query.
 */
export function compilePartialFilter(expression: unknown): PartialFilter {
  if (expression === null || typeof expression !== "object" || Array.isArray(expression)) {
    throw new Error("partialFilterExpression must be a query object.");
  }

  if (Object.keys(expression).length === 0) {
    throw new Error("partialFilterExpression must not be empty; omit it to index every document.");
  }

  assertJsonSerializable(expression, "partialFilterExpression");

  const normalised = JSON.parse(JSON.stringify(expression)) as Query;

  // An expression can come from a file written before unknown top-level operators
  // were refused: it must not prevent the file from opening. New expressions are
  // checked by `Collection.createIndex()`.
  return { expression: normalised, compiled: compileQuery(normalised, { allowUnknownOperators: true }) };
}

/** Whether a compiled query reads at least one field through dot notation (ADR 0027). */
export function usesFieldPath(query: CompiledQuery): boolean {
  return query.type === "field" ? query.path !== undefined : query.predicates.some((predicate) => usesFieldPath(predicate));
}

function assertJsonSerializable(value: unknown, path: string): void {
  if (value === undefined) {
    throw new Error(`${path} must be JSON-serialisable: undefined is not allowed.`);
  }

  if (value instanceof RegExp) {
    throw new Error(
      `${path} must be JSON-serialisable: use { $regex: "<pattern>", $options: "<flags>" } instead of a RegExp.`
    );
  }

  if (typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") {
    throw new Error(`${path} must be JSON-serialisable: unsupported ${typeof value}.`);
  }

  if (Array.isArray(value)) {
    value.forEach((entry, position) => assertJsonSerializable(entry, `${path}[${position}]`));
    return;
  }

  if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      assertJsonSerializable(entry, `${path}.${key}`);
    }
  }
}

/**
 * Whether two partial filter expressions are the same filter (object key
 * order does not matter). `undefined` means "no filter" and only equals
 * `undefined`.
 */
export function partialFiltersEqual(a: Query | undefined, b: Query | undefined): boolean {
  if (a === undefined || b === undefined) {
    return a === b;
  }

  return stableStringify(a) === stableStringify(b);
}

/**
 * Decides whether a partial index with `filter` may be used to answer `query`:
 * returns `true` only when every document matching `query` is guaranteed to
 * match `filter`, i.e. every document the query can return is in the index.
 *
 * The rule is deliberately simple and conservative. The top-level `$and`
 * conjuncts of the filter must each be *contained* in the query's top-level
 * conjuncts:
 *
 * - a field condition of the filter (e.g. `status: { $ne: "archived" }`) is
 *   contained when the query has conditions on the same field that include
 *   every one of its operators, compared structurally (same operator, same
 *   operand). `{ status: "a" }` does **not** imply `{ status: { $in: ["a", "b"] } }`
 *   and a narrower range does not imply a wider one — those fall back to a
 *   full scan (or another index), never to a wrong answer;
 * - any other conjunct (`$or`, `$nor`) is contained when the query has a
 *   structurally identical conjunct.
 *
 * Conditions nested inside a query's `$or`/`$nor` never count, since they do
 * not hold for every matching document.
 */
export function isFilterImpliedBy(filter: CompiledQuery, query: CompiledQuery): boolean {
  const queryConjuncts = conjuncts(query);
  const operatorsByField = new Map<string, FieldOperator[]>();

  for (const conjunct of queryConjuncts) {
    if (conjunct.type === "field") {
      const operators = operatorsByField.get(conjunct.field) ?? [];
      operators.push(...conjunct.operators);
      operatorsByField.set(conjunct.field, operators);
    }
  }

  for (const required of conjuncts(filter)) {
    if (required.type === "field") {
      const available = operatorsByField.get(required.field) ?? [];
      const contained = required.operators.every((operator) =>
        available.some((candidate) => stableStringify(candidate) === stableStringify(operator))
      );

      if (!contained) {
        return false;
      }
    } else {
      const key = stableStringify(required);

      if (!queryConjuncts.some((candidate) => stableStringify(candidate) === key)) {
        return false;
      }
    }
  }

  return true;
}

/** Flattens nested top-level `and` nodes into the list of conditions that must all hold. */
function conjuncts(query: CompiledQuery): CompiledQuery[] {
  return query.type === "and" ? query.predicates.flatMap((predicate) => conjuncts(predicate)) : [query];
}

/**
 * Deterministic serialisation used for structural comparison: object keys are
 * sorted and `RegExp` values are serialised by source and flags.
 */
function stableStringify(value: unknown): string {
  if (value instanceof RegExp) {
    return `/${value.source}/${value.flags}`;
  }

  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  }

  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`);

    return `{${entries.join(",")}}`;
  }

  return value === undefined ? "undefined" : JSON.stringify(value);
}
