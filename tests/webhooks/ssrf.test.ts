import { describe, expect, it } from "vitest";
import {
  WebhookSsrfError,
  assertSafeWebhookDestination,
  isBlockedIpAddress,
} from "../../src/webhooks/index.js";

describe("Webhook SSRF destination protection", () => {
  it("blocks all private, loopback, link-local, CGNAT, and multicast IPv4 ranges", () => {
    const blocked = [
      "0.0.0.0",
      "10.0.0.1",
      "100.64.0.1",
      "127.0.0.1",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.1.10",
      "224.0.0.1",
      "255.255.255.255",
    ];
    for (const ip of blocked) {
      expect(isBlockedIpAddress(ip), `expected ${ip} to be blocked`).toBe(true);
    }

    expect(isBlockedIpAddress("93.184.216.34")).toBe(false);
    expect(isBlockedIpAddress("1.1.1.1")).toBe(false);
  });

  it("blocks loopback, unique-local, link-local, multicast, and IPv4-mapped IPv6 addresses", () => {
    const blocked = [
      "::",
      "::1",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:7f00:1",
    ];
    for (const ip of blocked) {
      expect(isBlockedIpAddress(ip), `expected ${ip} to be blocked`).toBe(true);
    }

    expect(isBlockedIpAddress("2606:2800:220:1:248:1893:25c8:1946")).toBe(
      false,
    );
  });

  it("detects DNS rebinding when a hostname later resolves to a blocked address", async () => {
    let calls = 0;
    const lookup = async () => {
      calls += 1;
      return calls === 1
        ? [{ address: "93.184.216.34", family: 4 }]
        : [{ address: "127.0.0.1", family: 4 }];
    };

    const first = await assertSafeWebhookDestination(
      "https://rebind.example.com/hook",
      { lookup },
    );
    expect(first.addresses).toEqual(["93.184.216.34"]);

    await expect(
      assertSafeWebhookDestination("https://rebind.example.com/hook", {
        lookup,
      }),
    ).rejects.toBeInstanceOf(WebhookSsrfError);
  });

  it("supports allowPrivateDestinations and allowedHosts overrides", async () => {
    await expect(
      assertSafeWebhookDestination("http://127.0.0.1:8080/hook"),
    ).rejects.toBeInstanceOf(WebhookSsrfError);

    await expect(
      assertSafeWebhookDestination("http://127.0.0.1:8080/hook", {
        allowPrivateDestinations: true,
      }),
    ).resolves.toMatchObject({ hostname: "127.0.0.1" });

    await expect(
      assertSafeWebhookDestination("https://internal.corp/hook", {
        allowedHosts: ["internal.corp"],
        lookup: async () => [{ address: "10.0.0.5", family: 4 }],
      }),
    ).resolves.toMatchObject({ hostname: "internal.corp" });
  });
});
