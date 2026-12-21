# Amazon SQS Webhook Transport

`SqsWebhookTransport` delivers signed Parabola webhook events to standard or FIFO Amazon SQS queues without adding any AWS SDK runtime dependency.

## Sender Adapter (AWS SDK v3)

```ts
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { SqsWebhookTransport } from "@asctp/parabola/webhooks";

const sqs = new SQSClient({ region: "us-east-1" });

const transport = new SqsWebhookTransport({
  client: {
    sendMessage: (input) => sqs.send(new SendMessageCommand(input)),
  },
});
```

On FIFO queues (`*.fifo`), `SqsWebhookTransport` automatically sets:
- `MessageDeduplicationId`: `delivery.id`
- `MessageGroupId`: `endpoint.id`

## Receiver-Side Signature Verification

Every SQS message carries the raw event JSON in `Message.Body` and the signature metadata in `Message.MessageAttributes`:

```ts
import { verifyWebhookSignature } from "@asctp/parabola/webhooks";

export function handleSqsRecord(
  record: {
    body: string;
    messageAttributes?: Record<string, { stringValue?: string }>;
  },
  secret: string,
) {
  const signatureHeader =
    record.messageAttributes?.["x-parabola-signature"]?.stringValue;

  const valid = verifyWebhookSignature({
    secret,
    header: signatureHeader,
    body: record.body,
  });

  if (!valid) {
    throw new Error("Invalid Parabola webhook signature");
  }

  return JSON.parse(record.body);
}
```
