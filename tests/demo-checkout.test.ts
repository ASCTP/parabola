import { signWebhookPayload } from "@asctp/parabola/webhooks";
import { describe, expect, it } from "vitest";
import { createOrderBook } from "../demos/checkout/src/orders.js";

const SECRET = "s3cret";
const NOW = 1_800_000_000;

function setup() {
  const book = createOrderBook(SECRET);
  book.add({ reference: "r1", amount: "10", recipient: "G1", expiresAt: 5000 });
  const send = (
    over: { id?: string; amount?: string; createdAt?: number } = {},
  ) => {
    const body = JSON.stringify({
      id: over.id ?? "e1",
      type: "transfer.minted",
      createdAt: over.createdAt ?? 1000,
      data: {
        amount: over.amount ?? "10.000000",
        recipient: "G1",
        metadata: { reference: "r1" },
      },
    });
    const header = signWebhookPayload(SECRET, NOW, body);
    return book.handleWebhook(body, header, NOW);
  };
  return { book, send };
}

describe("checkout orders", () => {
  it.each([
    [{}, "paid"],
    [{ amount: "9.999999" }, "underpaid"],
    [{ amount: "11" }, "overpaid"],
    [{ createdAt: 6000 }, "paid_late"],
  ])("settles %o as %s", (over, status) => {
    const { book, send } = setup();
    expect(send(over)).toBe("applied");
    expect(book.get("r1")?.status).toBe(status);
  });

  it("ignores a repeated event", () => {
    const { send } = setup();
    send();
    expect(send()).toBe("duplicate");
  });

  it("changes nothing for a bad signature", () => {
    const { book } = setup();
    expect(book.handleWebhook("{}", "t=1,v1=00", NOW)).toBe(
      "invalid_signature",
    );
    expect(book.get("r1")?.status).toBe("open");
  });
});
