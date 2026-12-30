import { afterEach, describe, it, expect, vi } from "vitest";

afterEach(() => {
  vi.restoreAllMocks();
});

export const transferHooks = {
  describe,
  it,
  expect,
  advanceTime(ms: number) {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + ms);
  },
};
