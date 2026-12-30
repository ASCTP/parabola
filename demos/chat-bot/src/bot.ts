import {
  type TransferWebhookEvent,
  verifyWebhookSignature,
} from "@asctp/parabola/webhooks";

/** Posts transfer updates to chat. The chat client is passed in, so any provider fits. */
export interface ChatClient {
  post(channel: string, text: string, threadId?: string): Promise<string>;
}

export interface RoutingRule {
  channel: string;
  types?: TransferWebhookEvent["type"][];
  from?: string;
  to?: string;
  /** Inclusive, in whole USDC. */
  minAmount?: number;
}

export function channelsFor(event: TransferWebhookEvent, rules: RoutingRule[]): string[] {
  const { from, to, amount } = event.data;
  const matches = rules.filter(
    (rule) =>
      (!rule.types || rule.types.includes(event.type)) &&
      (!rule.from || rule.from === from) &&
      (!rule.to || rule.to === to) &&
      (rule.minAmount === undefined || Number(amount) >= rule.minAmount),
  );
  return [...new Set(matches.map((rule) => rule.channel))];
}

export function formatMessage(event: TransferWebhookEvent): string {
  const { amount, from, to, network, burnTxHash, mintTxHash, error } = event.data;
  return [
    `${event.type}: ${amount} USDC from ${from} to ${to} (${network})`,
    burnTxHash && `Burn: ${burnTxHash}`,
    mintTxHash && `Mint: ${mintTxHash}`,
    error && `Reason: ${error}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export function createBot(options: {
  secret: string;
  rules: RoutingRule[];
  chat: ChatClient;
}) {
  const { secret, rules, chat } = options;
  const delivered = new Set<string>();
  const threads = new Map<string, string>();

  return async (body: string, header: string | undefined, now?: number) => {
    if (!header || !verifyWebhookSignature({ secret, body, header, now })) return false;
    const event = JSON.parse(body) as TransferWebhookEvent;

    for (const channel of channelsFor(event, rules)) {
      const key = `${event.id}:${channel}`;
      if (delivered.has(key)) continue;
      const thread = `${event.data.idempotencyKey}:${channel}`;
      const id = await chat.post(channel, formatMessage(event), threads.get(thread));
      // Marked only after the post worked, so a sender's retry reaches the failed channel.
      delivered.add(key);
      if (!threads.has(thread)) threads.set(thread, id);
    }
    return true;
  };
}
