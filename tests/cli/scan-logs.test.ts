import { describe, expect, it } from "vitest";

import { describeScans, parseSince } from "../../src/cli/scan-logs.js";

const A = "a25c9ff9-6e41-412e-9f8c-ce9ea5239a29";
const B = "c6a13ebc-c2c0-47aa-b449-f9eb690d70b0";
const at = (iso: string) => Date.parse(iso);
const event = (id: string, iso: string, text: string) => ({
  timestamp: at(iso),
  message: `${iso}\t${id}\tINFO\t${text}\n`,
});
const start = (id: string, iso: string) => ({
  timestamp: at(iso),
  message: `START RequestId: ${id} Version: $LATEST\n`,
});
const report = (id: string, iso: string, ms: number) => ({
  timestamp: at(iso),
  message: `REPORT RequestId: ${id}\tDuration: ${ms} ms\tBilled Duration: ${ms} ms\t\n`,
});

describe("describeScans", () => {
  it("sums up a finished scan in Lima time, even when two overlap", () => {
    const lines = describeScans([
      start(A, "2026-12-14T14:56:00.000Z"),
      event(A, "2026-12-14T14:56:05.000Z", 'Navigated {"path":"/x"}'),
      start(B, "2026-12-14T14:56:40.000Z"),
      report(B, "2026-12-14T14:56:41.000Z", 167.35),
      event(
        A,
        "2026-12-14T14:57:00.000Z",
        'Opportunities scanned {"scanned":48,"detailed":3}',
      ),
      event(
        A,
        "2026-12-14T14:57:01.000Z",
        'Monitor scan completed {"acquired":true,"evaluated":3,"alertsSent":1}',
      ),
      report(A, "2026-12-14T14:57:02.000Z", 62_000.4),
    ]);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(
      /^14\/12 09:56 +62 s +✅ 48 leídas, 3 abiertas, 3 evaluadas, 1 alertas$/u,
    );
    expect(lines[1]).toMatch(/^14\/12 09:56 +0 s +⏸️ no escaneó/u);
  });

  it.each([
    [
      "SessionExpiredError: The Prestamype session is no longer authenticated",
      "auth:capture",
    ],
    ["PageStructureError: A required page field is missing (panel)", "(panel)"],
    [
      "ScanDeadlineError: The safe browser scan deadline was exceeded",
      "se reintenta solo",
    ],
    ["Error: The portfolio table did not render", "did not render"],
  ])("says what to do about %s", (error, expected) => {
    const [line] = describeScans([
      start(A, "2026-12-14T14:56:00.000Z"),
      event(A, "2026-12-14T14:57:00.000Z", `Monitor error ${error}`),
      report(A, "2026-12-14T14:57:02.000Z", 62_000),
    ]);
    expect(line).toContain("❌");
    expect(line).toContain(expected);
  });

  it("shows a scan that is still running", () => {
    const [line] = describeScans([
      start(A, "2026-12-14T14:56:00.000Z"),
      event(A, "2026-12-14T14:56:05.000Z", 'Navigated {"path":"/x"}'),
    ]);
    expect(line).toContain("⏳");
  });
});

describe("parseSince", () => {
  it.each([
    [undefined, 3_600_000],
    ["30m", 1_800_000],
    ["5h", 18_000_000],
    ["2d", 172_800_000],
  ])("reads %s", (value, expected) => {
    expect(parseSince(value)).toBe(expected);
  });

  it("rejects anything else", () => {
    expect(() => parseSince("ayer")).toThrow(/30m/u);
  });
});
