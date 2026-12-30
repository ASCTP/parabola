import {
  ensureOk,
  RemoteStoreClient,
  type RemoteStoreOptions,
} from "../store-http.js";
import type {
  AuditEntry,
  AuditEntryInput,
  AuditFilter,
  AuditListResult,
  AuditLog,
  AuditPage,
  AuditVerificationResult,
} from "./audit.js";

function buildQuery(filter?: AuditFilter, page?: AuditPage): string {
  const params = new URLSearchParams();
  if (filter?.action !== undefined) {
    params.set("action", filter.action);
  }
  if (filter?.actor !== undefined) {
    params.set("actor", filter.actor);
  }
  if (filter?.target !== undefined) {
    params.set("target", filter.target);
  }
  if (filter?.outcome !== undefined) {
    params.set("outcome", filter.outcome);
  }
  if (filter?.since !== undefined) {
    params.set("since", String(filter.since));
  }
  if (filter?.until !== undefined) {
    params.set("until", String(filter.until));
  }
  if (page?.limit !== undefined) {
    params.set("limit", String(page.limit));
  }
  if (page?.offset !== undefined) {
    params.set("offset", String(page.offset));
  }
  const query = params.toString();
  return query ? `?${query}` : "";
}

export class RemoteAuditLog implements AuditLog {
  private readonly client: RemoteStoreClient;

  constructor(options: RemoteStoreOptions) {
    this.client = new RemoteStoreClient(options);
  }

  async append(entry: AuditEntryInput): Promise<AuditEntry> {
    const response = await this.client.request("POST", "/audit", entry);
    const body = ensureOk(response) as { entry: AuditEntry };
    return body.entry;
  }

  async list(filter?: AuditFilter, page?: AuditPage): Promise<AuditListResult> {
    const response = await this.client.request(
      "GET",
      `/audit${buildQuery(filter, page)}`,
    );
    return ensureOk(response) as AuditListResult;
  }

  async verify(): Promise<AuditVerificationResult> {
    const response = await this.client.request("GET", "/audit/verify");
    return ensureOk(response) as AuditVerificationResult;
  }
}
