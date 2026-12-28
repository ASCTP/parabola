import { describe, expect, it } from "vitest";
import { occurrences, parseCron } from "../../../demos/scheduler/src/cron.js";

const at = (iso: string) => Date.parse(iso);

function fire(expression: string, zone: string, after: string, until: string) {
  return [
    ...occurrences(parseCron(expression), zone, at(after), at(until)),
  ].map((t) => new Date(t).toISOString().slice(0, 16));
}

describe("scheduler cron", () => {
  it("supports lists, ranges and steps", () => {
    expect(
      fire("*/30 9-10 * * *", "UTC", "2027-01-01T00:00Z", "2027-01-01T23:00Z"),
    ).toEqual([
      "2027-01-01T09:00",
      "2027-01-01T09:30",
      "2027-01-01T10:00",
      "2027-01-01T10:30",
    ]);
  });

  it("runs on either day field when both are restricted", () => {
    // 1 January 2027 is a Friday; 4 January is a Monday.
    expect(
      fire("0 0 1 * 1", "UTC", "2026-12-31T00:00Z", "2027-01-05T00:00Z"),
    ).toEqual(["2027-01-01T00:00", "2027-01-04T00:00"]);
  });

  it("excludes the start and includes the end", () => {
    expect(
      fire("0 12 * * *", "UTC", "2027-01-01T12:00Z", "2027-01-02T12:00Z"),
    ).toEqual(["2027-01-02T12:00"]);
  });

  it("keeps local time across a daylight saving change", () => {
    expect(
      fire(
        "0 9 * * *",
        "America/New_York",
        "2027-03-13T00:00Z",
        "2027-03-15T23:00Z",
      ),
    ).toEqual(["2027-03-13T14:00", "2027-03-14T13:00", "2027-03-15T13:00"]);
  });

  it("runs a skipped wall-clock time once, after the gap", () => {
    // 02:30 does not exist in New York on 14 March 2027.
    expect(
      fire(
        "30 2 * * *",
        "America/New_York",
        "2027-03-14T00:00Z",
        "2027-03-14T23:00Z",
      ),
    ).toEqual(["2027-03-14T07:30"]);
    // 02:30 moves onto 03:30, which is also scheduled: still one run.
    expect(
      fire(
        "30 2,3 * * *",
        "America/New_York",
        "2027-03-14T00:00Z",
        "2027-03-14T23:00Z",
      ),
    ).toEqual(["2027-03-14T07:30"]);
  });

  it("runs a repeated wall-clock time once", () => {
    // 01:30 happens twice in New York on 7 November 2027.
    expect(
      fire(
        "30 1 * * *",
        "America/New_York",
        "2027-11-07T00:00Z",
        "2027-11-07T23:00Z",
      ),
    ).toEqual(["2027-11-07T05:30"]);
    // Starting between the two does not produce a second run.
    expect(
      fire(
        "30 1 * * *",
        "America/New_York",
        "2027-11-07T05:45Z",
        "2027-11-07T23:00Z",
      ),
    ).toEqual([]);
  });

  it("rejects expressions and zones it cannot honour", () => {
    for (const bad of ["* * *", "60 * * * *", "a * * * *", "*/0 * * * *"]) {
      expect(() => parseCron(bad)).toThrow();
    }
    expect(() =>
      fire("0 0 * * *", "Mars/Olympus", "2027-01-01Z", "2027-01-02Z"),
    ).toThrow();
  });
});
