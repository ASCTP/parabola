export type DynamoItem = Record<string, unknown>;

interface DynamoExpressionInput {
  ExpressionAttributeNames?: Record<string, string>;
  ExpressionAttributeValues?: DynamoItem;
}

export interface DynamoGetInput {
  TableName: string;
  Key: DynamoItem;
  ConsistentRead?: boolean;
}

export interface DynamoPutInput extends DynamoExpressionInput {
  TableName: string;
  Item: DynamoItem;
  ConditionExpression?: string;
}

export interface DynamoUpdateInput extends DynamoExpressionInput {
  TableName: string;
  Key: DynamoItem;
  UpdateExpression: string;
  ConditionExpression?: string;
}

export interface DynamoDeleteInput extends DynamoExpressionInput {
  TableName: string;
  Key: DynamoItem;
  ConditionExpression?: string;
}

export interface DynamoQueryInput extends DynamoExpressionInput {
  TableName: string;
  IndexName?: string;
  KeyConditionExpression: string;
  ExclusiveStartKey?: DynamoItem;
  Limit?: number;
  ScanIndexForward?: boolean;
}

/**
 * The five document operations the DynamoDB stores use. Plain JavaScript
 * values in, plain values out, as with the AWS SDK's document client;
 * `dynamoClientFromDocumentClient` adapts that client in one call. A failed
 * condition must reject with an error named `ConditionalCheckFailedException`,
 * as the SDK does.
 */
export interface DynamoClient {
  get(input: DynamoGetInput): Promise<{ Item?: DynamoItem }>;
  put(input: DynamoPutInput): Promise<unknown>;
  update(input: DynamoUpdateInput): Promise<unknown>;
  delete(input: DynamoDeleteInput): Promise<unknown>;
  query(
    input: DynamoQueryInput,
  ): Promise<{ Items?: DynamoItem[]; LastEvaluatedKey?: DynamoItem }>;
}

type CommandClass = new (input: never) => unknown;

/** The command classes from `@aws-sdk/lib-dynamodb`, passed in so Parabola does not depend on the SDK. */
export interface DynamoDocumentCommands {
  GetCommand: CommandClass;
  PutCommand: CommandClass;
  UpdateCommand: CommandClass;
  DeleteCommand: CommandClass;
  QueryCommand: CommandClass;
}

/**
 * Adapts an AWS SDK v3 `DynamoDBDocumentClient` to `DynamoClient`:
 *
 * ```ts
 * const client = dynamoClientFromDocumentClient(
 *   DynamoDBDocumentClient.from(new DynamoDBClient({})),
 *   { GetCommand, PutCommand, UpdateCommand, DeleteCommand, QueryCommand },
 * );
 * ```
 */
export function dynamoClientFromDocumentClient(
  documentClient: { send(command: never): Promise<unknown> },
  commands: DynamoDocumentCommands,
): DynamoClient {
  const send = <T>(Command: CommandClass, input: unknown) =>
    documentClient.send(new Command(input as never) as never) as Promise<T>;
  return {
    get: (input) => send(commands.GetCommand, input),
    put: (input) => send(commands.PutCommand, input),
    update: (input) => send(commands.UpdateCommand, input),
    delete: (input) => send(commands.DeleteCommand, input),
    query: (input) => send(commands.QueryCommand, input),
  };
}

export const DEFAULT_DYNAMO_INDEX_NAME = "parabola-phase-updated";

export interface DynamoStoreOptions {
  /** The table from `dynamoTableDefinition`. */
  tableName: string;
  /** The phase and update time index (default `"parabola-phase-updated"`). */
  indexName?: string;
  /** Items per `query` page; leave unset for DynamoDB's 1 MB pages. */
  pageSize?: number;
}

/**
 * The table the stores expect, as a `CreateTable` input: string keys `pk` and
 * `sk`, and a global secondary index on `gsi1pk` and `gsi1sk` that holds every
 * transfer, sorted by phase and then update time. Cursor and lease items have
 * no index keys, so the index stays transfer-only.
 */
export function dynamoTableDefinition(
  tableName: string,
  indexName: string = DEFAULT_DYNAMO_INDEX_NAME,
) {
  return {
    TableName: tableName,
    BillingMode: "PAY_PER_REQUEST" as const,
    AttributeDefinitions: [
      { AttributeName: "pk", AttributeType: "S" as const },
      { AttributeName: "sk", AttributeType: "S" as const },
      { AttributeName: "gsi1pk", AttributeType: "S" as const },
      { AttributeName: "gsi1sk", AttributeType: "S" as const },
    ],
    KeySchema: [
      { AttributeName: "pk", KeyType: "HASH" as const },
      { AttributeName: "sk", KeyType: "RANGE" as const },
    ],
    GlobalSecondaryIndexes: [
      {
        IndexName: indexName,
        KeySchema: [
          { AttributeName: "gsi1pk", KeyType: "HASH" as const },
          { AttributeName: "gsi1sk", KeyType: "RANGE" as const },
        ],
        Projection: { ProjectionType: "ALL" as const },
      },
    ],
  };
}

/** A `put` that would overwrite a record changed since it was read. */
export class DynamoVersionConflictError extends Error {
  readonly idempotencyKey: string;

  constructor(idempotencyKey: string) {
    super(
      `Transfer ${JSON.stringify(idempotencyKey)} was changed by another writer; read it again before writing`,
    );
    this.name = "DynamoVersionConflictError";
    this.idempotencyKey = idempotencyKey;
  }
}

export function isConditionalCheckFailed(err: unknown): boolean {
  return err instanceof Error && err.name === "ConditionalCheckFailedException";
}

export function resolveDynamoOptions(options: DynamoStoreOptions) {
  if (typeof options.tableName !== "string" || options.tableName === "") {
    throw new RangeError("tableName must not be empty");
  }
  const pageSize = options.pageSize;
  if (pageSize !== undefined && (!Number.isInteger(pageSize) || pageSize < 1)) {
    throw new RangeError("pageSize must be a positive integer");
  }
  return {
    tableName: options.tableName,
    indexName: options.indexName ?? DEFAULT_DYNAMO_INDEX_NAME,
    pageSize,
  };
}
