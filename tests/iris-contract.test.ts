import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IrisRequestError } from "../src/errors.js";
import { fetchFastTransferFeeBps, getAttestation } from "../src/iris/poll.js";
import {
  assertIrisErrorResponse,
  assertIrisFeesResponse,
  assertIrisMessagesResponse,
  IrisSchemaError,
  validateIrisErrorResponse,
  validateIrisFeesResponse,
  validateIrisMessagesResponse,
} from "../src/iris/schema.js";

const FIXTURES_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "iris",
);

function loadFixtureBody(filename: string): unknown {
  const parsed = JSON.parse(
    readFileSync(join(FIXTURES_DIR, filename), "utf8"),
  ) as { body: unknown };
  return parsed.body;
}

describe("recorded Iris fixtures conform to schemas", () => {
  for (const filename of [
    "testnet-fees-arc-to-stellar.json",
    "testnet-fees-stellar-to-arc.json",
    "mainnet-fees-arc-to-stellar.json",
    "mainnet-fees-stellar-to-arc.json",
  ]) {
    it(`validates ${filename} against the fees schema`, () => {
      const body = loadFixtureBody(filename);
      expect(validateIrisFeesResponse(body)).toEqual([]);
      expect(assertIrisFeesResponse(body).length).toBeGreaterThanOrEqual(2);
    });
  }

  for (const filename of [
    "testnet-messages-complete.json",
    "testnet-messages-pending.json",
  ]) {
    it(`validates ${filename} against the messages schema`, () => {
      const body = loadFixtureBody(filename);
      expect(validateIrisMessagesResponse(body)).toEqual([]);
      expect(assertIrisMessagesResponse(body).messages).toHaveLength(1);
    });
  }

  for (const filename of [
    "testnet-messages-not-found.json",
    "mainnet-messages-not-found.json",
    "testnet-messages-error-503.json",
  ]) {
    it(`validates ${filename} against the error schema`, () => {
      const body = loadFixtureBody(filename);
      expect(validateIrisErrorResponse(body)).toEqual([]);
      expect(assertIrisErrorResponse(body).error).toBeTruthy();
    });
  }
});

describe("Iris schema violation reporting", () => {
  it("reports readable field-level errors for malformed fee responses", () => {
    expect(() => assertIrisFeesResponse({ data: [] })).toThrow(IrisSchemaError);

    let caught: unknown;
    try {
      assertIrisFeesResponse([
        "not-an-object",
        { finalityThreshold: "1000", minimumFee: -1 },
      ]);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(IrisSchemaError);
    const schemaError = caught as IrisSchemaError;
    expect(schemaError.endpoint).toBe("burn/USDC/fees");
    expect(schemaError.message).toContain("[0]");
    expect(schemaError.message).toContain("[1].finalityThreshold");
    expect(schemaError.message).toContain("[1].minimumFee");
  });

  it("reports readable field-level errors for malformed message responses", () => {
    expect(() => assertIrisMessagesResponse(null)).toThrow(/messages/);
    expect(() => assertIrisMessagesResponse({ messages: "bad" })).toThrow(
      /messages/,
    );

    let caught: unknown;
    try {
      assertIrisMessagesResponse({
        messages: [
          42,
          {
            status: "complete",
            attestation: null,
            message: "not-hex",
            eventNonce: "",
            cctpVersion: 0,
            decodedMessage: {
              sourceDomain: 26,
              destinationDomain: "27",
              nonce: "0x01",
              sender: "0x01",
              recipient: "0x01",
              destinationCaller: "0x01",
            },
          },
          {
            status: "pending_confirmations",
            attestation: 123,
            message: null,
            eventNonce: "0x01",
            cctpVersion: 2,
            decodedMessage: "bad",
          },
        ],
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(IrisSchemaError);
    const schemaError = caught as IrisSchemaError;
    expect(schemaError.message).toContain("messages[0]");
    expect(schemaError.message).toContain("messages[1].attestation");
    expect(schemaError.message).toContain("messages[1].message");
    expect(schemaError.message).toContain("messages[1].eventNonce");
    expect(schemaError.message).toContain("messages[1].cctpVersion");
    expect(schemaError.message).toContain(
      "messages[1].decodedMessage.sourceDomain",
    );
    expect(schemaError.message).toContain("messages[2].attestation");
    expect(schemaError.message).toContain("messages[2].decodedMessage");
  });

  it("reports readable errors for malformed error payloads", () => {
    expect(() => assertIrisErrorResponse("bad")).toThrow(IrisSchemaError);
    expect(() => assertIrisErrorResponse({ error: "", code: "404" })).toThrow(
      /error[\s\S]*code/,
    );
  });

  describe("client surfaces schema drift clearly", () => {
    const originalFetch = global.fetch;

    afterEach(() => {
      global.fetch = originalFetch;
    });

    it("throws IrisSchemaError from fetchFastTransferFeeBps when response drifts", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => [{ finalityThreshold: 1000, feeBps: 2 }],
      }) as unknown as typeof fetch;

      await expect(fetchFastTransferFeeBps(26, 27, true)).rejects.toThrow(
        /\[0\]\.minimumFee/,
      );
    });

    it("throws IrisRequestError naming the violating field from getAttestation when response drifts", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          messages: [
            {
              status: "unknown_status",
              attestation: null,
              message: null,
              eventNonce: "0x01",
              cctpVersion: 2,
            },
          ],
        }),
      }) as unknown as typeof fetch;

      const err = await getAttestation({
        sourceDomain: 26,
        transactionHash: "0xburn",
        useSandbox: true,
      }).catch((e) => e);

      expect(err).toBeInstanceOf(IrisRequestError);
      expect((err as Error).message).toContain("messages[0].status");
    });
  });
});
