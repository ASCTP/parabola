import { signWebhookPayload } from "@asctp/parabola/webhooks";
import { describe, expect, it, vi } from "vitest";
import { createBot } from "../demos/chat-bot/src/bot.js";

const SECRET = "s3cret";
const NOW = 1_800_000_000;
const body = (id: string, amount = "50") =>
  JSON.stringify({
    id,
    type: "transfer.minted",
    createdAt: 1,
    data: {
      idempotencyKey: "k",
      amount,
      from: "arc",
      to: "stellar",
      network: "testnet",
    },
  });
const sign = (text: string) => signWebhookPayload(SECRET, NOW, text);

function setup() {
  const chat = { post: vi.fn().mockResolvedValue("m1") };
  const bot = createBot({
    secret: SECRET,
    chat,
    rules: [{ channel: "all" }, { channel: "large", minAmount: 1000 }],
  });
  return {
    chat,
    send: (text: string, header = sign(text)) => bot(text, header, NOW),
  };
}

describe("chat bot", () => {
  it("routes by amount and threads later updates", async () => {
    const { chat, send } = setup();
    await send(body("e1"));
    await send(body("e2"));
    expect(chat.post.mock.calls.map((c) => [c[0], c[2]])).toEqual([
      ["all", undefined],
      ["all", "m1"],
    ]);
  });

  it("posts a repeated event once", async () => {
    const { chat, send } = setup();
    await send(body("e1"));
    await send(body("e1"));
    expect(chat.post).toHaveBeenCalledTimes(1);
  });

  it("sends nothing for a bad signature", async () => {
    const { chat, send } = setup();
    expect(await send(body("e1"), "t=1,v1=00")).toBe(false);
    expect(chat.post).not.toHaveBeenCalled();
  });

  it("retries a failed post when the webhook is sent again", async () => {
    const { chat, send } = setup();
    chat.post.mockRejectedValueOnce(new Error("429"));
    await expect(send(body("e1"))).rejects.toThrow("429");
    await send(body("e1"));
    expect(chat.post).toHaveBeenCalledTimes(2);
  });
});
