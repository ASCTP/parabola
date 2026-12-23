import { afterEach, describe, expect, it, vi } from "vitest";
import { REATTESTATION_TIMEOUT_MS } from "../src/constants.js";
import {
  ReattestationError,
  isAttestationExpired,
  reattestAndPoll,
  requestReattestation,
} from "../src/iris/reattest.js";

const SAMPLE_NONCE = `0x${"12".repeat(32)}`;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Iris reattestation for expired fast transfers", () => {
  it("detects expired vs non-expired attestations from expirationBlockRaw", () => {
    expect(isAttestationExpired(0n, 999_999n)).toBe(false);
    expect(isAttestationExpired(1000n, 999n)).toBe(false);
    expect(isAttestationExpired(1000n, 1000n)).toBe(true);
    expect(isAttestationExpired(1000n, 1500n)).toBe(true);
  });

  it("requests reattestation and polls for the refreshed attestation", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: "reattestation queued" }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            messages: [
              {
                message: "0x1a2b3c",
                attestation: "0x4d5e6f",
                eventNonce:
                  "0x57b2f1abb6cd742baaaeae7667bf6b2200336cccfa63812fd025c0ed21151c44",
                cctpVersion: 2,
                decodedMessage: {
                  sourceDomain: "26",
                  destinationDomain: "27",
                  nonce:
                    "0x57b2f1abb6cd742baaaeae7667bf6b2200336cccfa63812fd025c0ed21151c44",
                  sender:
                    "0x0000000000000000000000008fe6b999dc680ccfdd5bf7eb0974218be2542daa",
                  recipient:
                    "0xda6f9ee0786c812344d82817ef19b648b4af120f8bd10bf658e6b99eacff24b8",
                  destinationCaller:
                    "0x0000000000000000000000000000000000000000000000000000000000000000",
                },
                status: "complete",
              },
            ],
          }),
          { status: 200 },
        ),
      );

    const onReattested = vi.fn();
    const result = await reattestAndPoll({
      sourceDomain: 26,
      transactionHash: "0xburn1",
      nonce: SAMPLE_NONCE,
      useSandbox: true,
      pollInterval: 10,
      pollTimeout: 1000,
      onReattested,
    });

    expect(result.attestation).toBe("0x4d5e6f");
    expect(onReattested).toHaveBeenCalledWith({
      nonce: SAMPLE_NONCE,
      transactionHash: "0xburn1",
    });
    expect(fetchSpy).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining(`/reattest/${encodeURIComponent(SAMPLE_NONCE)}`),
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("returns the refreshed attestation rather than the expired one", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: "reattestation queued" }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            messages: [
              {
                message: "0x7a8b9c",
                attestation: "0xdeadbeef",
                eventNonce:
                  "0x57b2f1abb6cd742baaaeae7667bf6b2200336cccfa63812fd025c0ed21151c44",
                cctpVersion: 2,
                decodedMessage: {
                  sourceDomain: "26",
                  destinationDomain: "27",
                  nonce:
                    "0x57b2f1abb6cd742baaaeae7667bf6b2200336cccfa63812fd025c0ed21151c44",
                  sender:
                    "0x0000000000000000000000008fe6b999dc680ccfdd5bf7eb0974218be2542daa",
                  recipient:
                    "0xda6f9ee0786c812344d82817ef19b648b4af120f8bd10bf658e6b99eacff24b8",
                  destinationCaller:
                    "0x0000000000000000000000000000000000000000000000000000000000000000",
                },
                status: "pending_confirmations",
              },
            ],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            messages: [
              {
                message: "0x1a2b3c",
                attestation: "0x4d5e6f",
                eventNonce:
                  "0x57b2f1abb6cd742baaaeae7667bf6b2200336cccfa63812fd025c0ed21151c44",
                cctpVersion: 2,
                decodedMessage: {
                  sourceDomain: "26",
                  destinationDomain: "27",
                  nonce:
                    "0x57b2f1abb6cd742baaaeae7667bf6b2200336cccfa63812fd025c0ed21151c44",
                  sender:
                    "0x0000000000000000000000008fe6b999dc680ccfdd5bf7eb0974218be2542daa",
                  recipient:
                    "0xda6f9ee0786c812344d82817ef19b648b4af120f8bd10bf658e6b99eacff24b8",
                  destinationCaller:
                    "0x0000000000000000000000000000000000000000000000000000000000000000",
                },
                status: "complete",
              },
            ],
          }),
          { status: 200 },
        ),
      );

    const result = await reattestAndPoll({
      sourceDomain: 26,
      transactionHash: "0xburn1",
      nonce: SAMPLE_NONCE,
      useSandbox: true,
      pollInterval: 10,
      pollTimeout: 1000,
    });

    expect(result.attestation).toBe("0x4d5e6f");
    expect(result.attestation).not.toBe("0xdeadbeef");
  });

  it("keeps polling when the onReattested callback throws", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: "reattestation queued" }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            messages: [
              {
                message: "0x1a2b3c",
                attestation: "0x4d5e6f",
                eventNonce:
                  "0x57b2f1abb6cd742baaaeae7667bf6b2200336cccfa63812fd025c0ed21151c44",
                cctpVersion: 2,
                decodedMessage: {
                  sourceDomain: "26",
                  destinationDomain: "27",
                  nonce:
                    "0x57b2f1abb6cd742baaaeae7667bf6b2200336cccfa63812fd025c0ed21151c44",
                  sender:
                    "0x0000000000000000000000008fe6b999dc680ccfdd5bf7eb0974218be2542daa",
                  recipient:
                    "0xda6f9ee0786c812344d82817ef19b648b4af120f8bd10bf658e6b99eacff24b8",
                  destinationCaller:
                    "0x0000000000000000000000000000000000000000000000000000000000000000",
                },
                status: "complete",
              },
            ],
          }),
          { status: 200 },
        ),
      );

    const onReattested = vi.fn(() => {
      throw new Error("observer failed");
    });
    const result = await reattestAndPoll({
      sourceDomain: 26,
      transactionHash: "0xburn1",
      nonce: SAMPLE_NONCE,
      useSandbox: true,
      pollInterval: 10,
      pollTimeout: 1000,
      onReattested,
    });

    expect(onReattested).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(result.attestation).toBe("0x4d5e6f");
  });

  it("throws ReattestationError on non-2xx responses or empty nonce", async () => {
    await expect(
      requestReattestation({ nonce: "   ", useSandbox: true }),
    ).rejects.toBeInstanceOf(ReattestationError);

    const failFetch = vi.fn(
      async () =>
        new Response("not found", { status: 404, statusText: "Not Found" }),
    );

    await expect(
      requestReattestation({
        nonce: SAMPLE_NONCE,
        useSandbox: true,
        fetchFn: failFetch as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({
      name: "ReattestationError",
      status: 404,
      nonce: SAMPLE_NONCE,
    });
  });

  it("maps a network failure to ReattestationError without a status", async () => {
    const networkFailFetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });

    const failure = requestReattestation({
      nonce: SAMPLE_NONCE,
      useSandbox: true,
      fetchFn: networkFailFetch as unknown as typeof fetch,
    });

    await expect(failure).rejects.toBeInstanceOf(ReattestationError);
    await expect(failure).rejects.toMatchObject({
      name: "ReattestationError",
      status: undefined,
      nonce: SAMPLE_NONCE,
      message: expect.stringContaining("fetch failed"),
    });
  });

  it("returns an undefined message when the 200 response body is null", async () => {
    const nullBodyFetch = vi.fn(
      async () =>
        new Response("null", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const result = await requestReattestation({
      nonce: SAMPLE_NONCE,
      useSandbox: true,
      fetchFn: nullBodyFetch as unknown as typeof fetch,
    });

    expect(result).toEqual({
      nonce: SAMPLE_NONCE,
      accepted: true,
      message: undefined,
    });
  });

  it("maps a stalled request that hits the timeout to ReattestationError", async () => {
    const controller = new AbortController();
    const timeoutSpy = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(controller.signal);

    // Honors the signal: the request stays pending until the signal aborts.
    const stalledFetch = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );

    const pending = requestReattestation({
      nonce: SAMPLE_NONCE,
      useSandbox: true,
      fetchFn: stalledFetch as unknown as typeof fetch,
    });
    controller.abort(new DOMException("timed out", "TimeoutError"));

    await expect(pending).rejects.toBeInstanceOf(ReattestationError);
    await expect(pending).rejects.toMatchObject({
      name: "ReattestationError",
      status: undefined,
      nonce: SAMPLE_NONCE,
      message: expect.stringContaining("timed out"),
    });
    expect(timeoutSpy).toHaveBeenCalledWith(REATTESTATION_TIMEOUT_MS);
  });
});
