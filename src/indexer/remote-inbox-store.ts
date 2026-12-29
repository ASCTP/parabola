import {
  ensureOk,
  RemoteStoreClient,
  type RemoteStoreOptions,
} from "../store-http.js";
import type { ChainId } from "../types.js";
import {
  deserializeInboxEvent,
  inboxEventId,
  serializeInboxEvent,
  type EventInboxStore,
  type InboxEvent,
} from "./inbox.js";

function pathFor(id: string): string {
  return `/inbox/${encodeURIComponent(id)}`;
}

export class RemoteEventInboxStore implements EventInboxStore {
  private readonly client: RemoteStoreClient;

  constructor(options: RemoteStoreOptions) {
    this.client = new RemoteStoreClient(options);
  }

  async get(id: string): Promise<InboxEvent | undefined> {
    const response = await this.client.request("GET", pathFor(id));
    if (response.status === 404) {
      return undefined;
    }
    const body = ensureOk(response) as { event: unknown };
    return deserializeInboxEvent(body.event);
  }

  async list(): Promise<InboxEvent[]> {
    const response = await this.client.request("GET", "/inbox");
    const body = ensureOk(response) as { events: unknown[] };
    return body.events.map((entry) => deserializeInboxEvent(entry));
  }

  async put(entry: InboxEvent): Promise<boolean> {
    const serialized = serializeInboxEvent(entry);
    const response = await this.client.request(
      "PUT",
      pathFor(serialized.id),
      serialized,
    );
    const body = ensureOk(response) as { created: boolean };
    return Boolean(body.created);
  }

  async delete(id: string): Promise<void> {
    const response = await this.client.request("DELETE", pathFor(id));
    ensureOk(response);
  }

  async deleteByTx(chain: ChainId, transactionHash: string): Promise<void> {
    await this.delete(inboxEventId(chain, transactionHash));
  }
}
