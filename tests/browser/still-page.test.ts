import { runInNewContext } from "node:vm";

import { describe, expect, it, vi } from "vitest";

import {
  PrestamypeClient,
  type PageLike,
} from "../../src/browser/prestamype-client.js";
import { STILL_PAGE_SCRIPT } from "../../src/browser/still-page.js";

/** A document whose browser has stopped drawing: no frame ever comes. */
function frozenWindow(withStylesheets = true) {
  const rules: string[] = [];
  const existing = { name: "the site's own sheet" };
  const document = withStylesheets
    ? { adoptedStyleSheets: [existing] as unknown[] }
    : {};
  const window: Record<string, unknown> = {
    document,
    performance: { now: () => 42 },
    setTimeout,
    clearTimeout,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => undefined,
  };
  if (withStylesheets)
    window["CSSStyleSheet"] = class {
      replaceSync(css: string) {
        rules.push(css);
      }
    };
  window["window"] = window;
  runInNewContext(STILL_PAGE_SCRIPT, window);
  return { window, document, rules, existing };
}

describe("STILL_PAGE_SCRIPT", () => {
  it("keeps frame callbacks coming when the browser stops drawing", async () => {
    const { window } = frozenWindow();
    const request = window["requestAnimationFrame"] as (
      callback: (time: number) => void,
    ) => number;
    expect(await new Promise((resolve) => request(resolve))).toBe(42);
  });

  it("still lets a frame be cancelled", async () => {
    const { window } = frozenWindow();
    const callback = vi.fn();
    const request = window["requestAnimationFrame"] as (
      callback: () => void,
    ) => number;
    const cancel = window["cancelAnimationFrame"] as (id: number) => void;
    cancel(request(callback));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(callback).not.toHaveBeenCalled();
  });

  it("gives every transition and animation no length, beside the site's styles", () => {
    const { document, rules, existing } = frozenWindow();
    expect(rules).toHaveLength(1);
    for (const property of [
      "transition-duration",
      "transition-delay",
      "animation-duration",
      "animation-delay",
    ])
      expect(rules[0]).toContain(`${property}:0s!important`);
    expect(document.adoptedStyleSheets).toHaveLength(2);
    expect(document.adoptedStyleSheets?.[0]).toBe(existing);
  });

  it("does not break a page without constructable stylesheets", () => {
    expect(() => frozenWindow(false)).not.toThrow();
  });
});

describe("PrestamypeClient", () => {
  it("installs the script in the tab before loading anything", async () => {
    const steps: string[] = [];
    const page = {
      addInitScript: async (script: string) => {
        expect(script).toBe(STILL_PAGE_SCRIPT);
        steps.push("script");
      },
      goto: async () => {
        steps.push("goto");
        throw new Error("stop here");
      },
      route: async () => undefined,
      setDefaultNavigationTimeout: () => undefined,
    } as unknown as PageLike;
    const client = new PrestamypeClient({
      launcher: {
        launch: async () => ({
          newContext: async () => ({
            newPage: async () => page,
            close: async () => undefined,
          }),
          close: async () => undefined,
        }),
      },
      storageState: {},
    });
    await expect(client.getPortfolio()).rejects.toThrow("stop here");
    await client.close();
    expect(steps).toEqual(["script", "goto"]);
  });
});
