import { afterEach, describe, expect, it, vi } from "vitest";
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
                message: "0xnewmessage",
                attestation: "0xnewattestation",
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

    expect(result.attestation).toBe("0xnewattestation");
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
});
