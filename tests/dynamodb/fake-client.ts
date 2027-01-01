import type {
  DynamoClient,
  DynamoDeleteInput,
  DynamoGetInput,
  DynamoItem,
  DynamoPutInput,
  DynamoQueryInput,
  DynamoUpdateInput,
} from "../../src/dynamodb/index.js";

export class ConditionalCheckFailedException extends Error {
  constructor() {
    super("The conditional request failed");
    this.name = "ConditionalCheckFailedException";
  }
}

type Token = { kind: "word" | "name" | "value" | "op" | "punct"; text: string };

function tokenize(expression: string): Token[] {
  const tokens: Token[] = [];
  const pattern =
    /\s*(#[A-Za-z0-9_]+|:[A-Za-z0-9_]+|<>|<=|>=|[=<>(),]|[A-Za-z_][A-Za-z0-9_]*)/y;
  let index = 0;
  while (index < expression.length) {
    pattern.lastIndex = index;
    const match = pattern.exec(expression);
    if (!match) {
      if (expression.slice(index).trim() === "") {
        break;
      }
      throw new Error(`Cannot parse expression at: ${expression.slice(index)}`);
    }
    const text = match[1] as string;
    const kind = text.startsWith("#")
      ? "name"
      : text.startsWith(":")
        ? "value"
        : /^[=<>]/.test(text)
          ? "op"
          : /^[(),]$/.test(text)
            ? "punct"
            : "word";
    tokens.push({ kind, text });
    index = pattern.lastIndex;
  }
  return tokens;
}

interface Scope {
  names: Record<string, string>;
  values: DynamoItem;
  used: Set<string>;
}

function attributeName(token: Token, scope: Scope): string {
  if (token.kind === "name") {
    scope.used.add(token.text);
    const name = scope.names[token.text];
    if (name === undefined) {
      throw new Error(`Missing ExpressionAttributeNames entry ${token.text}`);
    }
    return name;
  }
  if (token.kind === "word") {
    return token.text;
  }
  throw new Error(`Expected an attribute name, got ${token.text}`);
}

function placeholderValue(token: Token, scope: Scope): unknown {
  scope.used.add(token.text);
  if (!(token.text in scope.values)) {
    throw new Error(`Missing ExpressionAttributeValues entry ${token.text}`);
  }
  return scope.values[token.text];
}

/** Evaluates a condition or key condition the way DynamoDB does: a missing attribute compares false. */
function evaluateCondition(
  expression: string,
  item: DynamoItem | undefined,
  scope: Scope,
): boolean {
  const tokens = tokenize(expression);
  let position = 0;
  const peek = () => tokens[position];
  const next = () => {
    const token = tokens[position];
    position += 1;
    if (!token) {
      throw new Error(`Unexpected end of ${expression}`);
    }
    return token;
  };
  const expect = (text: string) => {
    const token = next();
    if (token.text !== text) {
      throw new Error(`Expected ${text} in ${expression}`);
    }
  };
  const operand = (): unknown => {
    const token = next();
    return token.kind === "value"
      ? placeholderValue(token, scope)
      : item?.[attributeName(token, scope)];
  };

  const primary = (): boolean => {
    const token = peek();
    if (token?.text === "(") {
      next();
      const result = or();
      expect(")");
      return result;
    }
    if (token?.kind === "word" && tokens[position + 1]?.text === "(") {
      const fn = next().text;
      expect("(");
      const name = attributeName(next(), scope);
      if (fn === "attribute_exists" || fn === "attribute_not_exists") {
        expect(")");
        const exists = item !== undefined && item[name] !== undefined;
        return fn === "attribute_exists" ? exists : !exists;
      }
      if (fn === "begins_with") {
        expect(",");
        const prefix = placeholderValue(next(), scope);
        expect(")");
        const value = item?.[name];
        return typeof value === "string" && value.startsWith(String(prefix));
      }
      throw new Error(`Unsupported function ${fn}`);
    }
    const left = operand();
    const op = next().text;
    const right = operand();
    if (left === undefined || right === undefined) {
      return false;
    }
    const a = left as number | string;
    const b = right as number | string;
    switch (op) {
      case "=":
        return a === b;
      case "<>":
        return a !== b;
      case "<":
        return a < b;
      case "<=":
        return a <= b;
      case ">":
        return a > b;
      case ">=":
        return a >= b;
      default:
        throw new Error(`Unsupported operator ${op}`);
    }
  };
  const not = (): boolean => {
    if (peek()?.text.toUpperCase() === "NOT") {
      next();
      return !not();
    }
    return primary();
  };
  const and = (): boolean => {
    let result = not();
    while (peek()?.text.toUpperCase() === "AND") {
      next();
      const right = not();
      result = result && right;
    }
    return result;
  };
  const or = (): boolean => {
    let result = and();
    while (peek()?.text.toUpperCase() === "OR") {
      next();
      const right = and();
      result = result || right;
    }
    return result;
  };

  const result = or();
  if (position !== tokens.length) {
    throw new Error(`Trailing tokens in ${expression}`);
  }
  return result;
}

/** Applies SET (with if_not_exists) and REMOVE clauses; every operand reads the item before the update. */
function applyUpdate(
  expression: string,
  before: DynamoItem,
  scope: Scope,
): DynamoItem {
  const tokens = tokenize(expression);
  const after: DynamoItem = structuredClone(before);
  let position = 0;
  const next = () => {
    const token = tokens[position];
    position += 1;
    if (!token) {
      throw new Error(`Unexpected end of ${expression}`);
    }
    return token;
  };
  const clause = () => next().text.toUpperCase();
  let action = clause();
  while (position <= tokens.length) {
    if (action === "SET") {
      const name = attributeName(next(), scope);
      if (next().text !== "=") {
        throw new Error(`Expected = in ${expression}`);
      }
      const token = next();
      let value: unknown;
      if (token.kind === "word" && token.text === "if_not_exists") {
        next(); // (
        const existing = before[attributeName(next(), scope)];
        next(); // ,
        const fallback = placeholderValue(next(), scope);
        next(); // )
        value = existing === undefined ? fallback : existing;
      } else {
        value =
          token.kind === "value"
            ? placeholderValue(token, scope)
            : before[attributeName(token, scope)];
      }
      after[name] = structuredClone(value);
    } else if (action === "REMOVE") {
      delete after[attributeName(next(), scope)];
    } else {
      throw new Error(`Unsupported update clause ${action}`);
    }
    const separator = tokens[position];
    if (!separator) {
      break;
    }
    if (separator.text === ",") {
      position += 1;
      continue;
    }
    action = clause();
  }
  return after;
}

function keyOf(item: DynamoItem): string {
  return `${String(item.pk)}\u0000${String(item.sk)}`;
}

function scopeFor(input: {
  ExpressionAttributeNames?: Record<string, string>;
  ExpressionAttributeValues?: DynamoItem;
}): Scope {
  return {
    names: input.ExpressionAttributeNames ?? {},
    values: input.ExpressionAttributeValues ?? {},
    used: new Set(),
  };
}

/** DynamoDB rejects placeholders that no expression uses, so the fake does too. */
function assertAllUsed(scope: Scope): void {
  for (const placeholder of [
    ...Object.keys(scope.names),
    ...Object.keys(scope.values),
  ]) {
    if (!scope.used.has(placeholder)) {
      throw new Error(`Unused expression placeholder ${placeholder}`);
    }
  }
}

/**
 * An in-memory DynamoDB table with one global secondary index on
 * `gsi1pk`/`gsi1sk`. Each call runs to completion before the next, so
 * conditional writes are atomic as they are in DynamoDB.
 */
export class FakeDynamoClient implements DynamoClient {
  readonly items = new Map<string, DynamoItem>();
  queries = 0;

  async get(input: DynamoGetInput): Promise<{ Item?: DynamoItem }> {
    const item = this.items.get(keyOf(input.Key));
    return item ? { Item: structuredClone(item) } : {};
  }

  async put(input: DynamoPutInput): Promise<unknown> {
    this.check(input, input.Item);
    this.items.set(keyOf(input.Item), structuredClone(input.Item));
    return {};
  }

  async update(input: DynamoUpdateInput): Promise<unknown> {
    const key = keyOf(input.Key);
    const before = this.items.get(key);
    const scope = scopeFor(input);
    if (
      input.ConditionExpression !== undefined &&
      !evaluateCondition(input.ConditionExpression, before, scope)
    ) {
      throw new ConditionalCheckFailedException();
    }
    const after = applyUpdate(
      input.UpdateExpression,
      before ?? structuredClone(input.Key),
      scope,
    );
    assertAllUsed(scope);
    this.items.set(key, after);
    return {};
  }

  async delete(input: DynamoDeleteInput): Promise<unknown> {
    this.check(input, input.Key);
    this.items.delete(keyOf(input.Key));
    return {};
  }

  async query(
    input: DynamoQueryInput,
  ): Promise<{ Items?: DynamoItem[]; LastEvaluatedKey?: DynamoItem }> {
    this.queries += 1;
    if (input.IndexName === undefined) {
      throw new Error("The fake only queries the global secondary index");
    }
    const scope = scopeFor(input);
    const matches = [...this.items.values()]
      .filter((item) => item.gsi1pk !== undefined && item.gsi1sk !== undefined)
      .filter((item) =>
        evaluateCondition(input.KeyConditionExpression, item, scope),
      )
      .sort((a, b) => {
        const x = `${String(a.gsi1sk)}\u0000${keyOf(a)}`;
        const y = `${String(b.gsi1sk)}\u0000${keyOf(b)}`;
        return x < y ? -1 : x > y ? 1 : 0;
      });
    assertAllUsed(scope);
    if (input.ScanIndexForward === false) {
      matches.reverse();
    }
    let start = 0;
    if (input.ExclusiveStartKey) {
      const after = keyOf(input.ExclusiveStartKey);
      start = matches.findIndex((item) => keyOf(item) === after) + 1;
    }
    const limit = input.Limit ?? Number.POSITIVE_INFINITY;
    const page = matches.slice(start, start + limit);
    const last = page.at(-1);
    // Like DynamoDB, a page cut by Limit carries a LastEvaluatedKey even when
    // nothing follows, so callers must handle an empty last page.
    return {
      Items: page.map((item) => structuredClone(item)),
      ...(page.length === limit && last
        ? {
            LastEvaluatedKey: {
              pk: last.pk,
              sk: last.sk,
              gsi1pk: last.gsi1pk,
              gsi1sk: last.gsi1sk,
            },
          }
        : {}),
    };
  }

  private check(
    input: {
      ConditionExpression?: string;
      ExpressionAttributeNames?: Record<string, string>;
      ExpressionAttributeValues?: DynamoItem;
    },
    key: DynamoItem,
  ): void {
    const scope = scopeFor(input);
    if (
      input.ConditionExpression !== undefined &&
      !evaluateCondition(
        input.ConditionExpression,
        this.items.get(keyOf(key)),
        scope,
      )
    ) {
      throw new ConditionalCheckFailedException();
    }
    assertAllUsed(scope);
  }
}
