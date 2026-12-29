import { afterEach, describe, expect, it, vi } from "vitest";
import { ROUTE_CAPABILITIES, estimateFee } from "../src/estimate.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Solana route fee estimation and fast-transfer capability table", () => {
  it("quotes fees for all four Solana direction pairs using 6-decimal Solana USDC precision", async () => {
    const routes = [
      { from: "solana", to: "arc", expectedUrlPart: "/fees/5/26" },
      { from: "arc", to: "solana", expectedUrlPart: "/fees/26/5" },
      { from: "solana", to: "stellar", expectedUrlPart: "/fees/5/27" },
      { from: "stellar", to: "solana", expectedUrlPart: "/fees/27/5" },
    ] as const;

    for (const route of routes) {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify([{ finalityThreshold: 1000, minimumFee: 10 }]),
            { status: 200 },
          ),
        );

      const quote = await estimateFee({
        from: route.from,
        to: route.to,
        amount: "100.00",
        speed: "fast",
        network: "testnet",
      });

      expect(quote.transferMode).toBe("fast");
      expect(quote.protocolFee).toBe("0.1");
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining(route.expectedUrlPart),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      fetchSpy.mockRestore();
    }
  });

  it("falls back to standard mode with a reason when fast transfer is unavailable", async () => {
    const original = ROUTE_CAPABILITIES.solana.supportsFastTransfer;
    ROUTE_CAPABILITIES.solana.supportsFastTransfer = false;
    try {
      const quote = await estimateFee({
        from: "solana",
        to: "arc",
        amount: "50.00",
        speed: "fast",
      });
      expect(quote.transferMode).toBe("standard");
      expect(quote.protocolFee).toBe("0");
      expect(quote.fallbackReason).toMatch(/not supported/i);
    } finally {
      ROUTE_CAPABILITIES.solana.supportsFastTransfer = original;
    }
  });
});
