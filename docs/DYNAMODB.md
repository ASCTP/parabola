# DynamoDB Stores

`@asctp/parabola/dynamodb` keeps transfers, their leases and indexer cursors in one DynamoDB table. It adds no dependency. The stores talk to a small `DynamoClient` interface (`get`, `put`, `update`, `delete` and `query` with plain JavaScript values), and `dynamoClientFromDocumentClient` adapts the AWS SDK v3 document client to it.

## Setup

```ts
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  DynamoIndexerCursorStore,
  DynamoTransferStore,
  dynamoClientFromDocumentClient,
} from "@asctp/parabola/dynamodb";

const client = dynamoClientFromDocumentClient(
  DynamoDBDocumentClient.from(new DynamoDBClient({})),
  { GetCommand, PutCommand, UpdateCommand, DeleteCommand, QueryCommand },
);

const transfers = new DynamoTransferStore(client, { tableName: "parabola" });
const cursors = new DynamoIndexerCursorStore(client, { tableName: "parabola" });
```

Any other client works if it implements `DynamoClient` and rejects a failed condition with an error named `ConditionalCheckFailedException`, as the SDK does.

## Table

One table holds every item type, with string keys `pk` and `sk`:

| Item | `pk` | `sk` |
| --- | --- | --- |
| Transfer record | `TRANSFER#<idempotencyKey>` | `RECORD` |
| Transfer lease | `LEASE#<idempotencyKey>` | `LEASE` |
| Indexer cursor | `CURSOR#<stream>` | `CURSOR` |

A global secondary index on `gsi1pk` and `gsi1sk` (default name `parabola-phase-updated`) holds every transfer, sorted by phase and then update time (`<phase>#<updatedAt>#<key>`). `list()` reads it page by page, and `listByPhase(phase)` returns one phase, least recently updated first. Lease and cursor items have no index keys, so they stay out of the index.

`dynamoTableDefinition(tableName, indexName?)` returns this table as a `CreateTable` input, for tests and scripts. In CloudFormation:

```yaml
ParabolaTable:
  Type: AWS::DynamoDB::Table
  Properties:
    TableName: parabola
    BillingMode: PAY_PER_REQUEST
    AttributeDefinitions:
      - AttributeName: pk
        AttributeType: S
      - AttributeName: sk
        AttributeType: S
      - AttributeName: gsi1pk
        AttributeType: S
      - AttributeName: gsi1sk
        AttributeType: S
    KeySchema:
      - AttributeName: pk
        KeyType: HASH
      - AttributeName: sk
        KeyType: RANGE
    GlobalSecondaryIndexes:
      - IndexName: parabola-phase-updated
        KeySchema:
          - AttributeName: gsi1pk
            KeyType: HASH
          - AttributeName: gsi1sk
            KeyType: RANGE
        Projection:
          ProjectionType: ALL
    PointInTimeRecoverySpecification:
      PointInTimeRecoveryEnabled: true
    SSESpecification:
      SSEEnabled: true
```

Every transfer shares one index partition (`gsi1pk = TRANSFER`), which suits settlement volumes. DynamoDB's per-partition limits apply to index writes at very high transfer rates.

## Consistency

- `create` writes only when the key does not exist.
- `put` is versioned. Each record carries a `version` attribute, and a `put` writes only if the version is unchanged since it read the record. If another writer changed the record in between, `put` throws `DynamoVersionConflictError` instead of overwriting the newer record. Read the record again before retrying.
- Leases are separate items, so a key can be claimed before its record exists. `claim` sets the owner and expiry only if the lease is missing, expired or already held by the caller. `renew` extends only the caller's live lease, and `release` deletes only the caller's lease. Each is one conditional write, so exactly one caller holds a lease. Expiry uses the host clock (`Date.now`, or the `now` option), so keep hosts in sync with NTP.
- `get` and the cursor store read with `ConsistentRead`. `list` and `listByPhase` read the index, which DynamoDB updates eventually, so a record written a moment ago can be missing from a listing for a short time.

## Cursors

Cursors share the table under the `CURSOR#` prefix. Block numbers are stored as decimal strings, so values above `Number.MAX_SAFE_INTEGER` round trip exactly. Validation matches the memory and file stores. A `put` may rewind a cursor for reorg handling, and `previousBlockNumber(stream)` returns the block number the latest write replaced.

## Local testing

CI runs the store suites against DynamoDB Local (`amazon/dynamodb-local`). To run them yourself:

```sh
docker run --rm -p 8000:8000 amazon/dynamodb-local:3.3.2
npm install --no-save --prefix /tmp/dynamodb-driver @aws-sdk/client-dynamodb @aws-sdk/lib-dynamodb
DYNAMODB_ENDPOINT=http://localhost:8000 NODE_PATH=/tmp/dynamodb-driver/node_modules pnpm vitest run tests/dynamodb
```
