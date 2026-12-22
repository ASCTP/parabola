import { describe, expect, it } from "vitest";
// @ts-expect-error the health check is plain JavaScript without declarations
import { healthUrl } from "../scripts/container-healthcheck.mjs";

const BIN = ["node", "/usr/local/bin/parabola"];

describe("container health check", () => {
  it("probes each server role on its default port", () => {
    expect(healthUrl([...BIN, "serve"])).toBe("http://127.0.0.1:8787/health");
    expect(healthUrl([...BIN, "store"])).toBe("http://127.0.0.1:8788/health");
  });

  it("follows --host and --port in either form", () => {
    expect(
      healthUrl([...BIN, "serve", "--host", "0.0.0.0", "--port", "9000"]),
    ).toBe("http://127.0.0.1:9000/health");
    expect(healthUrl([...BIN, "store", "--host=::", "--port=9001"])).toBe(
      "http://[::1]:9001/health",
    );
    expect(healthUrl([...BIN, "serve", "--host", "10.0.0.5"])).toBe(
      "http://10.0.0.5:8787/health",
    );
  });

  it("finds the command behind an init process", () => {
    expect(healthUrl(["/run/podman-init", "--", ...BIN, "store"])).toBe(
      "http://127.0.0.1:8788/health",
    );
  });

  it("does not probe commands that open no port", () => {
    expect(healthUrl([...BIN, "sync", "--watch"])).toBeUndefined();
    expect(healthUrl([...BIN, "list"])).toBeUndefined();
    expect(healthUrl([...BIN])).toBeUndefined();
    expect(healthUrl([...BIN, "toString"])).toBeUndefined();
  });
});
