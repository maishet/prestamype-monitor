import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { load } from "cheerio";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  PrestamypeClient,
  assertAllowedInteraction,
  opportunityFingerprint,
  opportunityRowFingerprint,
  opportunityRowKey,
  rowRisk,
  shouldBlockResource,
  type BrowserLauncher,
  type DialogLike,
  type LocatorLike,
  type PageLike,
  reapBrowserProcesses,
} from "../../src/browser/prestamype-client.js";
import { parseOpportunityRows } from "../../src/browser/live-parsers.js";
import {
  PageStructureError,
  SessionExpiredError,
} from "../../src/browser/errors.js";
import type { MonitorConfig } from "../../src/domain/types.js";
import { runtimeErrorKind } from "../../src/runtime/errors.js";
import { LIVE_SELECTORS } from "../../src/browser/live-parsers.js";

const fixture = (name: string): string =>
  readFileSync(resolve("tests/fixtures/live", name), "utf8");

const TABLE = fixture("opportunities-table.html");
const PANEL = fixture("panel-invertir-riesgo-letra.html");
const DEUDOR = fixture("panel-deudor.html");
const PROVEEDOR = fixture("panel-proveedor.html");
const PORTFOLIO = fixture("mis-inversiones.html");

const config: MonitorConfig = {
  allowedRisks: ["A+", "A", "B", "C", "PROTEGIDA"],
  minimumAnnualReturnPct: 12,
  allowedCurrencies: ["PEN", "USD"],
  minimumInvestmentCents: 10_000,
  highPriorityScore: 80,
  reviewScore: 70,
};

interface FakePageOptions {
  readonly onClick?: (selector: string) => void;
  readonly html?: () => string;
  readonly table?: string;
}

/**
 * A page whose content is the captured markup. Clicks are recorded and drive
 * the same state transitions the real slide-over does.
 */
const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

/** The captured panel, re-headed as if it had been opened for this row. */
function panelFor(row: { commercialName: string; legalName: string }): string {
  return PANEL.replace(
    /<p class="title">[^<]*<\/p>/u,
    `<p class="title">${escapeHtml(row.commercialName)}</p>`,
  ).replace(
    /<p class="sub-title">[^<]*<\/p>/u,
    `<p class="sub-title">${escapeHtml(row.legalName)}</p>`,
  );
}

/** Page two of the captured portfolio: its last two holdings, one party. */
const PORTFOLIO_PAGE_2 = (() => {
  const $ = load(PORTFOLIO);
  const rows = $("table.table tr:has([data-name])");
  rows.slice(2).remove();
  rows.find("p.title, p.subtitle").text("EMPRESA DE LA PAGINA DOS S.A.C.");
  rows.find(".state-badge-label").text("Por cobrar");
  rows.find(".collection-stage-badge-label").remove();
  $(".pager").attr({ from: "11", to: "12" });
  return $.html();
})();

/** A capture taken with the slide-over open, as the board shows it closed. */
function withoutPanel(html: string): string {
  if (!html.includes('class="panel-main"')) return html;
  const $ = load(html);
  $(".container-panel").remove();
  return $.html();
}

function createFakePage(options: FakePageOptions = {}) {
  const clicks: string[] = [];
  const table = withoutPanel(options.table ?? TABLE);
  const rows = parseOpportunityRows(table, { logSkipped: false });
  let current = table;
  let url = "https://www.prestamype.com/app/inversionista/oportunidades";

  const setHtml = (html: string): void => {
    current = html;
  };

  // The row a click selector points at: by the company name the client asks
  // for, else by position, else the panel fixture's own row.
  const rowFor = (selector: string) => {
    const named = /text-is\("((?:[^"\\]|\\.)*)"\)/u.exec(selector);
    if (named !== null) {
      const name = named[1]!.replaceAll('\\"', '"').replaceAll("\\\\", "\\");
      return rows.find((row) => row.commercialName === name);
    }
    const position = /nth=(\d+)/u.exec(selector);
    return position === null ? rows[1] : rows[Number(position[1])];
  };

  const locator = (selector: string): LocatorLike => {
    const self: LocatorLike = {
      async click() {
        clicks.push(selector);
        options.onClick?.(selector);
        if (selector.includes("cell-content"))
          setHtml(panelFor(rowFor(selector) ?? rows[1]!));
        else if (selector.includes("Deudor")) setHtml(DEUDOR);
        else if (selector.includes("Proveedor")) setHtml(PROVEEDOR);
        else if (selector.includes("icon-close")) setHtml(table);
        else if (selector.includes("next-button")) setHtml(PORTFOLIO_PAGE_2);
      },
      async isVisible() {
        if (
          selector.includes("generic-modal-overlay") ||
          selector.includes("slider-modal--first-investment") ||
          selector.includes('[role="dialog"]') ||
          selector.includes("dialog[open]")
        )
          return false;
        if (selector.includes("captcha")) return false;
        if (selector.includes("next-button"))
          return url.includes("mis-inversiones");
        if (selector.includes("panel-main"))
          return current.includes('class="panel-main"');
        return true;
      },
      async textContent() {
        if (selector.includes("multi-select-trigger"))
          return "Ordenar por: Retorno mayor";
        if (selector.includes("cell-content")) return "METALVAL";
        if (selector.includes("tab-item")) return "Deudor";
        return "";
      },
      nth: (index: number) => locator(`${selector} >> nth=${index}`),
      first: () => self,
      locator: (nested: string) => locator(`${selector} ${nested}`),
    };
    return self;
  };

  const page: PageLike = {
    async goto(target: string) {
      url = target;
      setHtml(target.includes("mis-inversiones") ? PORTFOLIO : table);
      return { status: () => 200 };
    },
    url: () => url,
    content: async () => options.html?.() ?? current,
    locator,
    route: async () => undefined,
    setDefaultNavigationTimeout: () => undefined,
    setDefaultTimeout: () => undefined,
  };
  return { page, clicks, setUrl: (value: string) => (url = value) };
}

function createLauncher(page: PageLike): BrowserLauncher {
  return {
    launch: async () => ({
      newContext: async () => ({
        newPage: async () => page,
        close: async () => undefined,
        setDefaultTimeout: () => undefined,
      }),
      close: async () => undefined,
    }),
  };
}

function createClient(page: PageLike, overrides: object = {}) {
  return new PrestamypeClient({
    launcher: createLauncher(page),
    storageState: {},
    deadlineMs: 60_000,
    sleep: async () => undefined,
    ...overrides,
  });
}

describe("shouldBlockResource", () => {
  it("allows the CloudFront bundle the single-page app is served from", () => {
    const asset = "https://d14bodb4yrsx8y.cloudfront.net/assets/e893ef9.js";
    // This is the regression that made every production scan evaluate zero
    // opportunities: blocking it stops Vue from ever rendering the table.
    expect(shouldBlockResource("script", asset)).toBe(false);
    expect(
      shouldBlockResource(
        "stylesheet",
        "https://d14bodb4yrsx8y.cloudfront.net/assets/css/d74978f.css",
      ),
    ).toBe(false);
    expect(shouldBlockResource("image", asset)).toBe(true);
  });

  it("allows the API host the table's rows actually come from", () => {
    // The app booted fine once CloudFront was allowed and then hung forever on
    // its loading row, because every data call goes to this other subdomain.
    for (const type of ["xhr", "fetch"])
      expect(
        shouldBlockResource(type, "https://api.prestamype.com/v1/auctions"),
      ).toBe(false);
    // Data only: no documents or scripts from the API host.
    for (const type of ["document", "script", "stylesheet"])
      expect(
        shouldBlockResource(type, "https://api.prestamype.com/whatever"),
      ).toBe(true);
  });

  it("blocks other prestamype subdomains that are not the app or its API", () => {
    expect(
      shouldBlockResource(
        "script",
        "https://creditos-hipotecarios.prestamype.com/x.js",
      ),
    ).toBe(true);
  });

  it("still allows the application's own documents and data calls", () => {
    for (const type of ["document", "script", "xhr", "fetch"])
      expect(shouldBlockResource(type, "https://www.prestamype.com/app")).toBe(
        false,
      );
    expect(
      shouldBlockResource("image", "https://www.prestamype.com/x.png"),
    ).toBe(true);
  });

  it("blocks every analytics and consent vendor on the page", () => {
    for (const vendor of [
      "https://www.hotjar.com/x.js",
      "https://www.facebook.com/tr",
      "https://consent.cookiebot.com/uc.js",
      "https://display.popt.in/x.js",
      "https://evil.example/x.js",
    ])
      expect(shouldBlockResource("script", vendor)).toBe(true);
  });
});

describe("assertAllowedInteraction", () => {
  it("refuses anything that could move money", () => {
    for (const name of [
      "Invertir",
      "Realizar inversión",
      "Realizar depósito",
      "Confirmar",
      "Pagar",
      "Retirar",
    ])
      expect(() => assertAllowedInteraction({ kind: "click", name })).toThrow(
        PageStructureError,
      );
  });

  it("allows the navigation controls the scan needs", () => {
    for (const name of ["Filtros", "Retorno mayor", "Deudor", "METALVAL", ""])
      expect(() =>
        assertAllowedInteraction({ kind: "click", name }),
      ).not.toThrow();
  });

  it("allows company names containing investment words but blocks exact money actions", () => {
    expect(() =>
      assertAllowedInteraction({
        kind: "click",
        name: "INVERSIONES JORDIE S.A.",
      }),
    ).not.toThrow();
    for (const name of ["Invertir", "Realizar inversión", "Depositar"]) {
      expect(() => assertAllowedInteraction({ kind: "click", name })).toThrow(
        PageStructureError,
      );
    }
  });
});

describe("row identity", () => {
  const rows = parseOpportunityRows(TABLE);

  it("gives every row on the page a distinct stable key", () => {
    const keys = rows.map(opportunityRowKey);
    expect(new Set(keys).size).toBe(rows.length);
  });

  it("ignores funding moves too small for the site to even display", () => {
    const row = rows[0]!;
    // The table prints whole percent; re-opening a panel because funding went
    // from 34.31% to 34.34% was what kept the scan from ever skipping a row.
    const nudged = { ...row, fundedPct: row.fundedPct + 0.03 };
    expect(opportunityRowFingerprint(nudged)).toBe(
      opportunityRowFingerprint(row),
    );
    const moved = { ...row, fundedPct: row.fundedPct + 1.5 };
    expect(opportunityRowFingerprint(moved)).not.toBe(
      opportunityRowFingerprint(row),
    );
  });

  it("keeps the key stable while funding progresses", () => {
    const row = rows[0]!;
    const advanced = { ...row, fundedPct: row.fundedPct + 10 };
    expect(opportunityRowKey(advanced)).toBe(opportunityRowKey(row));
    expect(opportunityRowFingerprint(advanced)).not.toBe(
      opportunityRowFingerprint(row),
    );
  });

  it("reports protected rows as their own grade", () => {
    expect(rowRisk({ ...rows[0]!, protectedCapital: true, risk: null })).toBe(
      "PROTEGIDA",
    );
    expect(rowRisk(rows[0]!)).toBe("C");
  });
});

describe("PrestamypeClient scan", () => {
  it("accepts beforeunload so reopening the board is never cancelled", async () => {
    const fake = createFakePage();
    let handler: ((dialog: DialogLike) => void) | undefined;
    fake.page.on = (_event, listener) => {
      handler = listener;
    };
    const client = createClient(fake.page);
    try {
      client.beginScan();
      await client.listEligibleOpportunities(config, {});
      expect(handler).toBeDefined();
      const dialog = (type: string) => ({
        type: () => type,
        accept: vi.fn(async () => undefined),
        dismiss: vi.fn(async () => undefined),
      });
      const leave = dialog("beforeunload");
      handler!(leave);
      expect(leave.accept).toHaveBeenCalledOnce();
      expect(leave.dismiss).not.toHaveBeenCalled();
      // Any other prompt keeps Playwright's default: never confirm it.
      const confirm = dialog("confirm");
      handler!(confirm);
      expect(confirm.dismiss).toHaveBeenCalledOnce();
      expect(confirm.accept).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it.each([
    ["CAPTCHA", true],
    ["Inicia sesión", true],
    ["Aceptar términos y condiciones", true],
    ["Campaña sin cierre", false],
  ])("does not interact with blocking screen %s", async (message, hasClose) => {
    const fake = createFakePage();
    const original = fake.page.locator;
    const click = vi.fn();
    fake.page.locator = (selector) => {
      if (!selector.includes("generic-modal-overlay"))
        return original(selector);
      return {
        isVisible: async () =>
          selector.includes("icon-close") || selector.includes("button")
            ? hasClose
            : true,
        textContent: async () => message,
        click,
      };
    };
    const client = createClient(fake.page);
    try {
      await expect(
        client.listEligibleOpportunities(config, {}),
      ).rejects.toThrow();
      expect(click).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  // 2026-12-11: the server had revoked the session. The app paints the board,
  // gets a 401 and then loads the login page, and a check that landed in
  // between was reported as a changed page.
  describe("when the app redirects to the login page while it is read", () => {
    const LOGIN = "https://www.prestamype.com/iniciar-sesion";
    const navigating = new Error(
      "page.content: Unable to retrieve content because the page is navigating and changing the content.",
    );

    it.each([
      ["the login page, half loaded", async () => "<html><body></body></html>"],
      ["a navigation error", () => Promise.reject(navigating)],
    ])("reports an expired session after reading %s", async (_name, read) => {
      const fake = createFakePage();
      fake.page.content = () => {
        fake.setUrl(LOGIN);
        return read();
      };
      const client = createClient(fake.page);
      try {
        await expect(
          client.listEligibleOpportunities(config, {}),
        ).rejects.toBeInstanceOf(SessionExpiredError);
      } finally {
        await client.close();
      }
    });

    it("reports an expired session when the URL changes after the read", async () => {
      const fake = createFakePage();
      fake.page.content = async () => "<html><body></body></html>";
      const client = createClient(fake.page, {
        sleep: async () => {
          fake.setUrl(LOGIN);
        },
      });
      try {
        await expect(
          client.listEligibleOpportunities(config, {}),
        ).rejects.toBeInstanceOf(SessionExpiredError);
      } finally {
        await client.close();
      }
    });

    it("stops waiting for the table once the login page is up", async () => {
      const fake = createFakePage();
      fake.page.content = async () =>
        '<div class="header_table">Inversionista</div>';
      const sleep = vi.fn(async () => {
        fake.setUrl(LOGIN);
      });
      const client = createClient(fake.page, { sleep });
      try {
        await expect(
          client.listEligibleOpportunities(config, {}),
        ).rejects.toBeInstanceOf(SessionExpiredError);
        expect(sleep).toHaveBeenCalledOnce();
      } finally {
        await client.close();
      }
    });

    it("goes on when a read collides with a navigation that stays in", async () => {
      const fake = createFakePage();
      const content = fake.page.content;
      let reads = 0;
      fake.page.content = () => {
        reads += 1;
        return reads === 1 || reads === 3
          ? Promise.reject(navigating)
          : content();
      };
      const client = createClient(fake.page);
      try {
        expect(
          (await client.listEligibleOpportunities(config, {})).length,
        ).toBeGreaterThan(0);
      } finally {
        await client.close();
      }
    });

    it("still reports a changed page when it never shows the app", async () => {
      const fake = createFakePage();
      fake.page.content = async () => "<html><body>Otra cosa</body></html>";
      const client = createClient(fake.page);
      try {
        await expect(
          client.listEligibleOpportunities(config, {}),
        ).rejects.toMatchObject({
          name: "PageStructureError",
          field: "authenticatedPage",
        });
      } finally {
        await client.close();
      }
    });
  });

  // The panel slides in, and one close in four or five found its button still
  // outside the viewport: 12 s lost, and a panel left covering the board.
  describe("closing the panel", () => {
    const outside = new Error(
      "locator.click: Element is outside of the viewport",
    );

    function withCloseButton(
      fake: ReturnType<typeof createFakePage>,
      click: (real: LocatorLike) => Promise<void>,
      dispatch: (real: LocatorLike) => Promise<void>,
    ) {
      const original = fake.page.locator;
      const clicks: unknown[] = [];
      const dispatched: string[] = [];
      fake.page.locator = (selector) => {
        const real = original(selector);
        if (!selector.includes("panel-header")) return real;
        return {
          ...real,
          click: async (options) => {
            clicks.push(options);
            await click(real);
          },
          dispatchEvent: async (type) => {
            dispatched.push(type);
            await dispatch(real);
          },
        };
      };
      return { clicks, dispatched };
    }

    it("gives an ordinary click two seconds to find the button settled", async () => {
      const fake = createFakePage();
      const { clicks, dispatched } = withCloseButton(
        fake,
        (real) => real.click(),
        async () => undefined,
      );
      const client = createClient(fake.page);
      try {
        await client.listEligibleOpportunities(config, {});
        expect(clicks.length).toBeGreaterThan(0);
        // Not forced: that skips the wait for the slide-in to end.
        for (const options of clicks)
          expect(options).toEqual({ timeout: 2_000 });
        expect(dispatched).toEqual([]);
      } finally {
        await client.close();
      }
    });

    it("sends the click straight to a button that is out of reach", async () => {
      const fake = createFakePage();
      const { clicks, dispatched } = withCloseButton(
        fake,
        () => Promise.reject(outside),
        (real) => real.click(),
      );
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const client = createClient(fake.page);
      try {
        expect(
          (await client.listEligibleOpportunities(config, {})).length,
        ).toBeGreaterThan(0);
        expect(dispatched).toEqual(clicks.map(() => "click"));
        // Still waits for the panel to go before touching the next row.
        expect(
          info.mock.calls.filter(([, detail]) =>
            String(detail).includes('"waitingFor":"panel-close"'),
          ),
        ).toHaveLength(clicks.length);
      } finally {
        info.mockRestore();
        await client.close();
      }
    });

    it("keeps the opportunity when the panel cannot be closed at all", async () => {
      const fake = createFakePage();
      withCloseButton(
        fake,
        () => Promise.reject(outside),
        () => Promise.reject(new Error("locator.dispatchEvent: detached")),
      );
      const client = createClient(fake.page);
      try {
        expect(
          (await client.listEligibleOpportunities(config, {})).length,
        ).toBeGreaterThan(0);
      } finally {
        await client.close();
      }
    });

    it("closes a panel that opened without its contents before going on", async () => {
      const fake = createFakePage();
      let now = 0;
      const content = fake.page.content;
      // Every panel comes up as some other company's.
      fake.page.content = async () =>
        (await content()).replace(
          /<p class="(title|sub-title)">[^<]*<\/p>/gu,
          '<p class="$1">OTRA EMPRESA</p>',
        );
      const client = createClient(fake.page, {
        now: () => now,
        sleep: async (ms: number) => {
          now += ms;
        },
      });
      try {
        await client.listEligibleOpportunities(config, {});
        const order = fake.clicks.flatMap((selector) =>
          selector.includes("panel-header")
            ? ["close"]
            : selector.includes("cell-content")
              ? ["open"]
              : [],
        );
        expect(order.slice(0, 2)).toEqual(["open", "close"]);
      } finally {
        await client.close();
      }
    });

    it("never dispatches a click the label guard refused", async () => {
      const fake = createFakePage();
      const { clicks, dispatched } = withCloseButton(
        fake,
        (real) => real.click(),
        (real) => real.click(),
      );
      const wrapped = fake.page.locator;
      fake.page.locator = (selector) =>
        selector.includes("panel-header")
          ? { ...wrapped(selector), textContent: async () => "Invertir" }
          : wrapped(selector);
      const client = createClient(fake.page);
      await client.listEligibleOpportunities(config, {}).catch(() => undefined);
      await client.close();
      expect(clicks).toEqual([]);
      expect(dispatched).toEqual([]);
    });

    it("still reports a session that expired while closing", async () => {
      const fake = createFakePage();
      withCloseButton(
        fake,
        () => Promise.reject(new SessionExpiredError()),
        async () => undefined,
      );
      const client = createClient(fake.page);
      try {
        await expect(
          client.listEligibleOpportunities(config, {}),
        ).rejects.toBeInstanceOf(SessionExpiredError);
      } finally {
        await client.close();
      }
    });
  });

  // 2026-12-14: opening a panel began to put the auction's id in the address.
  it("reads a panel that moves the address to the opportunity's own path", async () => {
    const board = "https://www.prestamype.com/app/inversionista/oportunidades";
    const fake = createFakePage({
      onClick: (selector) => {
        if (selector.includes("cell-content"))
          fake.setUrl(`${board}/64b7f0c2a1d3e4f5a6b7c8d9`);
        else if (selector.includes("icon-close")) fake.setUrl(board);
      },
    });
    const client = createClient(fake.page);
    try {
      expect(
        (await client.listEligibleOpportunities(config, {})).length,
      ).toBeGreaterThan(0);
    } finally {
      await client.close();
    }
  });

  it("still rejects an address under the board that is no opportunity", async () => {
    const fake = createFakePage({
      onClick: (selector) => {
        if (selector.includes("cell-content"))
          fake.setUrl(
            "https://www.prestamype.com/app/inversionista/oportunidades/otra-cosa",
          );
      },
    });
    const client = createClient(fake.page);
    try {
      await expect(
        client.listEligibleOpportunities(config, {}),
      ).rejects.toMatchObject({ field: "authenticatedPage" });
    } finally {
      await client.close();
    }
  });

  // Since 2026-12-14 the access token lasts 15 minutes and each refresh token
  // works once: a renewal that is not stored signs the monitor out for good.
  describe("when the site renews the session", () => {
    const cookie = (name: string, value: string) => ({ name, value });
    const origins = [
      { origin: "https://www.prestamype.com", localStorage: [] },
    ];

    function renewingClient(
      cookies: () => Array<{ name: string; value: string }>,
      onSessionRenewed: (state: object) => Promise<void>,
      page = createFakePage().page,
      stored: {
        jwt?: string;
        sleep?: (milliseconds: number) => Promise<void>;
      } = {},
    ) {
      return new PrestamypeClient({
        launcher: {
          launch: async () => ({
            newContext: async () => ({
              newPage: async () => page,
              close: async () => undefined,
              cookies: async () => cookies(),
            }),
            close: async () => undefined,
          }),
        },
        storageState: {
          cookies: [
            cookie("jwt_main", stored.jwt ?? "old"),
            cookie("refresh_token", "old"),
          ],
          origins,
        },
        deadlineMs: 60_000,
        sleep: stored.sleep ?? (async () => undefined),
        onSessionRenewed,
      });
    }

    it("stores each renewal once, as soon as it happens", async () => {
      let value = "old";
      const fake = createFakePage({
        onClick: (selector) => {
          if (selector.includes("cell-content")) value = "third";
        },
      });
      const goto = fake.page.goto;
      fake.page.goto = async (...args) => {
        value = "second";
        return goto(...args);
      };
      const renewed = vi.fn(async (_state: object) => void _state);
      const client = renewingClient(
        () => [cookie("jwt_main", value), cookie("refresh_token", value)],
        renewed,
        fake.page,
      );
      await client.listEligibleOpportunities(config, {});
      // Both already stored before close, which a hard timeout can skip.
      expect(renewed.mock.calls.map(([state]) => state)).toEqual(
        ["second", "third"].map((stored) => ({
          cookies: [
            cookie("jwt_main", stored),
            cookie("refresh_token", stored),
          ],
          origins,
        })),
      );
      await client.close();
      expect(renewed).toHaveBeenCalledTimes(2);
    });

    it("stores a renewal even when the navigation that brought it fails", async () => {
      let value = "old";
      const fake = createFakePage();
      fake.page.goto = async () => {
        value = "second";
        throw new Error("navigation failed");
      };
      const renewed = vi.fn(async () => undefined);
      const client = renewingClient(
        () => [cookie("jwt_main", value), cookie("refresh_token", value)],
        renewed,
        fake.page,
      );
      await expect(
        client.listEligibleOpportunities(config, {}),
      ).rejects.toThrow("navigation failed");
      expect(renewed).toHaveBeenCalledOnce();
      await client.close();
    });

    const jwt = (expiresInMs: number) =>
      [
        "header",
        Buffer.from(
          JSON.stringify({
            exp: Math.floor((Date.now() + expiresInMs) / 1000),
          }),
        ).toString("base64url"),
        "signature",
      ].join(".");
    const timeout = () =>
      Object.assign(new Error("page.goto: Timeout exceeded."), {
        name: "TimeoutError",
      });

    // 2026-12-28 17:48: the site answered after the navigation had timed out.
    // The new session was dropped and the stored one was already spent.
    it("waits for a renewal that arrives after the navigation timed out", async () => {
      let value = jwt(-60_000);
      let sleeps = 0;
      const fake = createFakePage();
      fake.page.goto = async () => {
        throw timeout();
      };
      const renewed = vi.fn(async () => undefined);
      const client = renewingClient(
        () => [cookie("jwt_main", value), cookie("refresh_token", "old")],
        renewed,
        fake.page,
        {
          jwt: value,
          sleep: async () => {
            sleeps += 1;
            if (sleeps === 3) value = jwt(900_000);
          },
        },
      );
      await expect(
        client.listEligibleOpportunities(config, {}),
      ).rejects.toThrow("Timeout exceeded");
      expect(renewed).toHaveBeenCalledOnce();
      expect(sleeps).toBe(3);
      await client.close();
    });

    it("gives up waiting for a renewal that never arrives", async () => {
      const value = jwt(-60_000);
      const sleep = vi.fn(async () => undefined);
      const fake = createFakePage();
      fake.page.goto = async () => {
        throw timeout();
      };
      const renewed = vi.fn(async () => undefined);
      const client = renewingClient(
        () => [cookie("jwt_main", value), cookie("refresh_token", "old")],
        renewed,
        fake.page,
        { jwt: value, sleep },
      );
      await expect(
        client.listEligibleOpportunities(config, {}),
      ).rejects.toThrow("Timeout exceeded");
      expect(sleep).toHaveBeenCalledTimes(30);
      expect(renewed).not.toHaveBeenCalled();
      await client.close();
    });

    it.each([
      ["has expired", -60_000, 30_000],
      ["is about to expire", 30_000, 30_000],
      ["is still valid", 600_000, undefined],
    ])(
      "gives the navigation the right time when the token %s",
      async (_name, expiresInMs, expected) => {
        const value = jwt(expiresInMs);
        const sleep = vi.fn(async () => undefined);
        const fake = createFakePage();
        const goto = vi.fn<typeof fake.page.goto>(async () => {
          throw timeout();
        });
        fake.page.goto = goto;
        const client = renewingClient(
          () => [cookie("jwt_main", value), cookie("refresh_token", "old")],
          async () => undefined,
          fake.page,
          { jwt: value, sleep },
        );
        await expect(
          client.listEligibleOpportunities(config, {}),
        ).rejects.toThrow("Timeout exceeded");
        expect(goto.mock.calls[0]?.[1]?.timeout).toBe(expected);
        // With a valid token there is no renewal to wait for.
        if (expected === undefined) expect(sleep).not.toHaveBeenCalled();
        await client.close();
      },
    );

    it.each([
      [
        "it did not change",
        [cookie("jwt_main", "old"), cookie("refresh_token", "old")],
      ],
      ["the site signed it out", []],
    ])("stores nothing when %s", async (_name, cookies) => {
      const renewed = vi.fn(async () => undefined);
      const client = renewingClient(() => cookies, renewed);
      await client.listEligibleOpportunities(config, {});
      await client.close();
      expect(renewed).not.toHaveBeenCalled();
    });

    it("keeps scanning, and tries again, when storing fails", async () => {
      const renewed = vi
        .fn(async () => undefined)
        .mockRejectedValueOnce(new Error("refresh=SECRET"));
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const client = renewingClient(
        () => [cookie("jwt_main", "new"), cookie("refresh_token", "new")],
        renewed,
      );
      try {
        expect(
          (await client.listEligibleOpportunities(config, {})).length,
        ).toBeGreaterThan(0);
        expect(renewed).toHaveBeenCalledTimes(2);
        expect(JSON.stringify(error.mock.calls)).not.toContain("SECRET");
      } finally {
        error.mockRestore();
        await client.close();
      }
    });
  });

  // 2026-12-03: a pop-up without a close control paused the monitor.
  describe("with a pop-up that has no recognisable close control", () => {
    function withPopUp(
      fake: ReturnType<typeof createFakePage>,
      state: { open: boolean; closable: boolean; text: string },
    ) {
      const original = fake.page.locator;
      const click = vi.fn(async () => {
        state.open = false;
      });
      fake.page.locator = (selector) => {
        if (!selector.includes("generic-modal-overlay"))
          return original(selector);
        const control =
          selector.includes("icon-close") || selector.includes("button");
        return {
          isVisible: async () => state.open && (!control || state.closable),
          textContent: async () => (control ? "Cerrar" : state.text),
          click,
        };
      };
      return click;
    }

    it("goes on when the pop-up leaves by itself", async () => {
      const fake = createFakePage();
      const state = { open: true, closable: false, text: "Cargando" };
      const click = withPopUp(fake, state);
      const client = createClient(fake.page, {
        sleep: async () => {
          state.open = false;
        },
      });
      try {
        expect(
          (await client.listEligibleOpportunities(config, {})).length,
        ).toBeGreaterThan(0);
        expect(click).not.toHaveBeenCalled();
      } finally {
        await client.close();
      }
    });

    it("closes the pop-up once its close control renders", async () => {
      const fake = createFakePage();
      const state = { open: true, closable: false, text: "Campaña" };
      const click = withPopUp(fake, state);
      const client = createClient(fake.page, {
        sleep: async () => {
          state.closable = true;
        },
      });
      try {
        expect(
          (await client.listEligibleOpportunities(config, {})).length,
        ).toBeGreaterThan(0);
        expect(click).toHaveBeenCalled();
      } finally {
        await client.close();
      }
    });

    it("fails only this scan, and logs the pop-up, when it stays", async () => {
      const fake = createFakePage();
      const click = withPopUp(fake, {
        open: true,
        closable: false,
        text: "Aviso nuevo",
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const client = createClient(fake.page);
      try {
        const error: unknown = await client
          .listEligibleOpportunities(config, {})
          .catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(Error);
        // PageStructureError would pause the monitor until a manual /recuperar.
        expect(runtimeErrorKind(error)).toBe("RuntimeError");
        expect(click).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(
          "Pop-up without a recognisable close control",
          expect.stringContaining("Aviso nuevo"),
        );
      } finally {
        warn.mockRestore();
        await client.close();
      }
    });

    it("still stops for a captcha that loads inside the pop-up", async () => {
      const fake = createFakePage();
      const state = { open: true, closable: false, text: "" };
      withPopUp(fake, state);
      const client = createClient(fake.page, {
        sleep: async () => {
          state.text = "Resuelve el captcha";
        },
      });
      try {
        await expect(
          client.listEligibleOpportunities(config, {}),
        ).rejects.toMatchObject({ name: "SessionChallengeError" });
      } finally {
        await client.close();
      }
    });

    it.each([["panel-header"], ["Deudor"]])(
      "keeps the opportunity when the pop-up appears before clicking %s",
      async (target) => {
        const fake = createFakePage();
        const state = { open: false, closable: false, text: "Aviso nuevo" };
        withPopUp(fake, state);
        const locate = fake.page.locator;
        let shown = false;
        fake.page.locator = (selector) => {
          const locator = locate(selector);
          if (!selector.includes(target)) return locator;
          return {
            ...locator,
            isVisible: async () => {
              const visible = await locator.isVisible();
              // Up for this click only.
              if (visible && !shown) state.open = shown = true;
              return visible;
            },
          };
        };
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {
          state.open = false;
        });
        const client = createClient(fake.page);
        try {
          expect(
            (await client.listEligibleOpportunities(config, {})).length,
          ).toBeGreaterThan(0);
          expect(shown).toBe(true);
          expect(warn).toHaveBeenCalledWith(
            "Pop-up without a recognisable close control",
            expect.any(String),
          );
        } finally {
          warn.mockRestore();
          await client.close();
        }
      },
    );
  });

  it.each(["Campa�a de septiembre", "Campa�a X", "Aviso informativo"])(
    "dismisses %s before interacting with the table",
    async (title) => {
      let open = true;
      const fake = createFakePage();
      const content = fake.page.content;
      fake.page.content = async () =>
        (await content()) +
        (open
          ? '<div class="slider-modal--first-investment"><button class="actions-button"><i class="icon-close"></i></button><button>¡Participa ahora!</button></div>'
          : "");
      const original = fake.page.locator;
      const actions: string[] = [];
      fake.page.locator = (selector) => {
        const locator = original(selector);
        delete locator.first;
        if (selector.includes("generic-modal-overlay")) {
          return {
            ...locator,
            isVisible: async () => open,
            textContent: async () =>
              selector.includes("button") ? "Cerrar" : title,
            click: async () => {
              actions.push(selector);
              open = false;
            },
          };
        }
        return {
          ...locator,
          click: async () => {
            if (open) throw new Error("Campaign intercepts pointer events");
            await locator.click();
          },
        };
      };
      const client = createClient(fake.page);
      try {
        await client.listEligibleOpportunities(config, {});
        expect(open).toBe(false);
        expect(actions).toHaveLength(1);
        // The production path first clicks the campaign backdrop; this also
        // covers the real page variant where the nested icon is intercepted.
        expect(actions[0]).toContain("generic-modal-overlay");
      } finally {
        await client.close();
      }
    },
  );

  let fake: ReturnType<typeof createFakePage>;

  beforeEach(() => {
    fake = createFakePage();
  });

  it("opens the client name, never the row or its Invertir button", async () => {
    const client = createClient(fake.page);
    client.beginScan();
    await client.listEligibleOpportunities(config, {});
    await client.close();
    const rowClicks = fake.clicks.filter((selector) =>
      selector.includes(LIVE_SELECTORS.dataRow),
    );
    expect(rowClicks.length).toBeGreaterThan(0);
    for (const selector of rowClicks) {
      expect(selector).toContain(".cell-content.client .label");
      expect(selector).not.toContain("action-column");
    }
  });

  it("returns opportunities built from the row and its panel", async () => {
    const client = createClient(fake.page);
    client.beginScan();
    const opportunities = await client.listEligibleOpportunities(config, {});
    await client.close();

    expect(opportunities.length).toBeGreaterThan(0);
    const first = opportunities[0]!;
    expect(first).toMatchObject({
      auctionCode: "M5dGmP0G",
      url: "https://www.prestamype.com/app/inversionista/oportunidades",
      currency: "PEN",
      annualReturnPct: 14.16,
      risk: "C",
      investmentType: "Factoring",
    });
    expect(first.debtorHistory).toMatchObject({ totalAuctions: 51 });
    expect(first.debtor.taxId).toBe("20123456789");
  });

  it("treats a re-rendered Deudor tab as optional enrichment", async () => {
    const original = fake.page.locator;
    fake.page.locator = (selector) => {
      const locator = original(selector);
      if (!selector.includes(":has-text('Deudor')")) return locator;
      return {
        ...locator,
        async click() {
          throw new PageStructureError(
            "MISSING_FIELD",
            "interaction.panel.tab.Deudor",
          );
        },
      };
    };
    const client = createClient(fake.page);
    client.beginScan();
    const opportunities = await client.listEligibleOpportunities(config, {});
    await client.close();

    expect(opportunities.length).toBeGreaterThan(0);
    expect(opportunities[0]?.debtorHistory).toBeNull();
  });

  it("stops after Invertir when the detail policy rejects further enrichment", async () => {
    const client = createClient(fake.page);
    client.beginScan();
    const opportunities = await client.listEligibleOpportunities(
      config,
      {},
      {
        needsDebtor: () => false,
        needsSupplier: () => false,
      },
    );
    await client.close();

    expect(opportunities.length).toBeGreaterThan(0);
    expect(fake.clicks.some((selector) => selector.includes("Deudor"))).toBe(
      false,
    );
    expect(fake.clicks.some((selector) => selector.includes("Proveedor"))).toBe(
      false,
    );
    expect(opportunities.every((item) => item.debtorHistory === null)).toBe(
      true,
    );
  });

  it("loads Deudor but skips Proveedor when its maximum cannot change the decision", async () => {
    const client = createClient(fake.page);
    client.beginScan();
    const opportunities = await client.listEligibleOpportunities(
      config,
      {},
      {
        needsDebtor: () => true,
        needsSupplier: () => false,
      },
    );
    await client.close();

    expect(fake.clicks.some((selector) => selector.includes("Deudor"))).toBe(
      true,
    );
    expect(fake.clicks.some((selector) => selector.includes("Proveedor"))).toBe(
      false,
    );
    expect(opportunities[0]?.debtorHistory).not.toBeNull();
    expect(opportunities[0]?.supplierHistory).toBeNull();
  });

  it("returns completed details before the remaining scan budget becomes unsafe", async () => {
    let clock = 0;
    let closedPanels = 0;
    const page = createFakePage({
      onClick: (selector) => {
        if (!selector.includes("icon-close")) return;
        closedPanels += 1;
        if (closedPanels === 1) clock = 41_000;
      },
    });
    const client = createClient(page.page, {
      now: () => clock,
      deadlineMs: 60_000,
    });
    client.beginScan();

    const opportunities = await client.listEligibleOpportunities(config, {});
    await client.close();

    expect(opportunities).toHaveLength(1);
    expect(closedPanels).toBe(1);
  });

  it("stops walking once returns drop below the configured floor", async () => {
    const client = createClient(fake.page);
    client.beginScan();
    const opportunities = await client.listEligibleOpportunities(
      { ...config, minimumAnnualReturnPct: 14 },
      {},
    );
    await client.close();
    // Only the 14.84% and the two 14.16% rows clear a 14% floor.
    expect(opportunities).toHaveLength(3);
  });

  it("reaches protected auctions only when they get their own floor", async () => {
    // The unfiltered table mixes protected rows (5-9%) among lettered ones.
    const unfiltered = fixture("panel-invertir-protegida.html");
    const rows = parseOpportunityRows(unfiltered);
    expect(rows.some((row) => row.protectedCapital)).toBe(true);

    const scan = async (extra: Partial<MonitorConfig>) => {
      const page = createFakePage({ table: unfiltered });
      const client = createClient(page.page);
      client.beginScan();
      const found = await client.listEligibleOpportunities(
        { ...config, minimumAnnualReturnPct: 14, ...extra },
        {},
      );
      await client.close();
      return { found, clicks: page.clicks };
    };

    const strict = await scan({});
    const lenient = await scan({ minimumProtectedAnnualReturnPct: 5 });
    // A single floor stops the walk early; the protected floor reads deeper.
    expect(lenient.clicks.length).toBeGreaterThan(strict.clicks.length);
  });

  it("skips a row whose visible values have not changed", async () => {
    const rows = parseOpportunityRows(TABLE);
    const known = Object.fromEntries(
      rows.map((row) => [
        opportunityRowKey(row),
        {
          visibleFingerprint: opportunityRowFingerprint(row),
          detailCheckedAt: new Date().toISOString(),
        },
      ]),
    );
    const client = createClient(fake.page);
    client.beginScan();
    const opportunities = await client.listEligibleOpportunities(config, known);
    await client.close();
    expect(opportunities).toEqual([]);
    expect(
      fake.clicks.filter((s) => s.includes(LIVE_SELECTORS.dataRow)),
    ).toEqual([]);
  });

  it("skips on the next scan exactly what this scan stores", async () => {
    // Round trip through what the monitor persists. Building the stored
    // fingerprint from the panel instead never matched the row in production:
    // in a week of scans not one auction was skipped.
    const first = createClient(fake.page);
    first.beginScan();
    const opportunities = await first.listEligibleOpportunities(config, {});
    await first.close();
    expect(opportunities.length).toBeGreaterThan(0);
    const known = Object.fromEntries(
      opportunities.map((opportunity) => [
        opportunity.id,
        {
          visibleFingerprint: opportunity.tableFingerprint!,
          detailCheckedAt: new Date().toISOString(),
          alerted: false,
        },
      ]),
    );
    fake.clicks.length = 0;
    const second = createClient(fake.page);
    second.beginScan();
    const again = await second.listEligibleOpportunities(config, known);
    await second.close();
    expect(again).toEqual([]);
    expect(
      fake.clicks.filter((s) => s.includes(LIVE_SELECTORS.dataRow)),
    ).toEqual([]);
  });

  it("walks the board's new neo-pagination to the next page", async () => {
    // Since 2026-12-01 the board pages with <neo-pagination>; looking only for
    // the old .pager, every scan silently stopped after page one.
    const board = fixture("opportunities-table-sin-tipo.html").replace(
      'total="64" from="1" to="10"',
      'total="20" from="1" to="10"',
    );
    const second = board.replace(
      'total="20" from="1" to="10"',
      'total="20" from="11" to="20"',
    );
    let current = board;
    const fake = createFakePage({
      table: board,
      html: () => current,
      onClick: (selector) => {
        if (selector.includes('aria-label="Página siguiente"'))
          current = second;
      },
    });
    // Every row already alerted, so the walk opens no panel and only pages.
    const known = Object.fromEntries(
      parseOpportunityRows(board, { logSkipped: false }).map((row) => [
        opportunityRowKey(row),
        {
          visibleFingerprint: "x",
          detailCheckedAt: new Date().toISOString(),
          alerted: true,
        },
      ]),
    );
    const client = createClient(fake.page);
    client.beginScan();
    try {
      await client.listEligibleOpportunities(
        {
          ...config,
          minimumAnnualReturnPct: 1,
          minimumProtectedAnnualReturnPct: 1,
        },
        known,
      );
    } finally {
      await client.close();
    }
    expect(
      fake.clicks.filter((s) => s.includes('aria-label="Página siguiente"')),
    ).toHaveLength(1);
  });

  it("reads the next page even when its loading row never goes away", async () => {
    // Live 2026-12-01: the pager moved to rows 11-20 but the table kept its
    // loading row for good, showing the old page's rows next to the new ones,
    // and most scans gave up on page one.
    const board = fixture("opportunities-table-sin-tipo.html").replace(
      'total="64" from="1" to="10"',
      'total="20" from="1" to="10"',
    );
    const open = board.indexOf("<tbody>") + "<tbody>".length;
    const close = board.indexOf("</tbody>");
    const pageOneRows = board.slice(open, close);
    const pageTwoRows = pageOneRows.replace(
      /class="sublabel">([^<]*)</gu,
      'class="sublabel">P2 $1<',
    );
    const stuck = (
      board.slice(0, open) +
      '<tr class="row_table row_table--loading"><td>Buscando</td></tr>' +
      pageOneRows +
      pageTwoRows +
      board.slice(close)
    ).replace('total="20" from="1" to="10"', 'total="20" from="11" to="20"');
    let current = board;
    const fake = createFakePage({
      table: board,
      html: () => current,
      onClick: (selector) => {
        if (selector.includes('aria-label="Página siguiente"')) current = stuck;
      },
    });
    const known = Object.fromEntries(
      parseOpportunityRows(stuck, { logSkipped: false }).map((row) => [
        opportunityRowKey(row),
        {
          visibleFingerprint: "x",
          detailCheckedAt: new Date().toISOString(),
          alerted: true,
        },
      ]),
    );
    let clock = 1_000_000;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const client = createClient(fake.page, {
      now: () => clock,
      sleep: async (milliseconds: number) => {
        clock += milliseconds;
      },
      deadlineMs: 90_000,
    });
    client.beginScan();
    try {
      await client.listEligibleOpportunities(
        {
          ...config,
          minimumAnnualReturnPct: 1,
          minimumProtectedAnnualReturnPct: 1,
        },
        known,
      );
      expect(warn).not.toHaveBeenCalledWith(
        "Next page did not render; keeping the pages already read",
        expect.anything(),
      );
      // Ten rows from each page, each read once.
      expect(info).toHaveBeenCalledWith(
        "Opportunities scanned",
        expect.stringContaining('"scanned":20,'),
      );
    } finally {
      await client.close();
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it("scans a sorted table stuck under its loading row instead of reopening the board", async () => {
    // Live 2026-12-01: 7 scans in 9 reopened the board here, losing 20-40 s
    // closing the stuck tab and reading a single page as a result.
    const board = fixture("opportunities-table-sin-tipo.html").replace(
      'total="64" from="1" to="10"',
      'total="10" from="1" to="10"',
    );
    const stuck = board.replace(
      "<tbody>",
      '<tbody><tr class="row_table row_table--loading"><td>Buscando</td></tr>',
    );
    let current = board;
    let navigations = 0;
    const fake = createFakePage({ table: board, html: () => current });
    const goto = fake.page.goto;
    fake.page.goto = async (...args) => {
      navigations += 1;
      return goto(...args);
    };
    const original = fake.page.locator;
    fake.page.locator = (selector) => {
      if (selector.includes("multi-select-trigger"))
        return {
          ...original(selector),
          textContent: async () => "Ordenar por: Recomendado",
        };
      if (selector.includes("multi-select-option"))
        return {
          ...original(selector),
          click: async () => {
            current = stuck;
          },
        };
      return original(selector);
    };
    let clock = 1_000_000;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const client = createClient(fake.page, {
      now: () => clock,
      sleep: async (milliseconds: number) => {
        clock += milliseconds;
      },
      deadlineMs: 90_000,
    });
    client.beginScan();
    try {
      await client.listEligibleOpportunities(
        { ...config, allowedRisks: [] },
        {},
      );
      expect(navigations).toBe(1);
      expect(warn).toHaveBeenCalledWith(
        "Sorted table stuck under its loading row; scanning it unsorted",
        expect.stringContaining('"loadingRows":1'),
      );
    } finally {
      await client.close();
      warn.mockRestore();
    }
  });

  it("leaves a page's details after two panels fail and moves to the next page", async () => {
    // Live 2026-12-02: on pages under a stuck loading row panels kept failing,
    // five 8 s waits in a row, and the scan ran out of time on page one while
    // panels opened fine again on the next clean page.
    const board = fixture("opportunities-table-sin-tipo.html").replace(
      'total="64" from="1" to="10"',
      'total="20" from="1" to="10"',
    );
    const second = board
      .replace('total="20" from="1" to="10"', 'total="20" from="11" to="20"')
      .replace(/class="sublabel">([^<]*)</gu, 'class="sublabel">P2 $1<');
    let current = board;
    const panelClicks = [0, 0];
    let pageIndex = 0;
    // content() never shows a panel, so every row's panel times out.
    const fake = createFakePage({
      table: board,
      html: () => current,
      onClick: (selector) => {
        if (selector.includes('aria-label="Página siguiente"')) {
          current = second;
          pageIndex = 1;
        } else if (selector.includes("cell-content"))
          panelClicks[pageIndex]! += 1;
      },
    });
    let clock = 1_000_000;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const client = createClient(fake.page, {
      now: () => clock,
      sleep: async (milliseconds: number) => {
        clock += milliseconds;
      },
      deadlineMs: 90_000,
    });
    client.beginScan();
    try {
      await client.listEligibleOpportunities(
        {
          ...config,
          minimumAnnualReturnPct: 1,
          minimumProtectedAnnualReturnPct: 1,
        },
        {},
      );
      expect(panelClicks).toEqual([2, 2]);
      expect(warn).toHaveBeenCalledWith(
        "Panels keep failing on this page; leaving its other rows for a later scan",
        expect.stringContaining('"page":1'),
      );
      expect(info).toHaveBeenCalledWith(
        "Opportunities scanned",
        expect.stringContaining('"scanned":20,'),
      );
    } finally {
      await client.close();
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it("keeps scanning when a return cell vanishes while the table is read", async () => {
    // Live 2026-12-02, twice: a stuck table re-rendered mid-read, the cell of
    // row 20 was gone and its 12 s wait failed the whole scan.
    const fake = createFakePage({
      table: fixture("opportunities-table-sin-tipo.html"),
    });
    const original = fake.page.locator;
    fake.page.locator = (selector) => {
      const locator = original(selector);
      const wrap = (inner: LocatorLike, path: string): LocatorLike => ({
        ...inner,
        nth: (index: number) =>
          wrap(inner.nth!(index), `${path} >> nth=${index}`),
        locator: (nested: string) =>
          wrap(inner.locator!(nested), `${path} ${nested}`),
        async textContent(options?: { timeout?: number }) {
          const row = /nth-child\(5\)\) >> nth=(\d+) td >> nth=4$/u.exec(path);
          if (row !== null && Number(row[1]) >= 3)
            throw Object.assign(
              new Error("locator.textContent: Timeout 2000ms exceeded."),
              { name: "TimeoutError" },
            );
          return inner.textContent(options);
        },
      });
      return wrap(locator, selector);
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const client = createClient(fake.page);
    client.beginScan();
    try {
      await client.listEligibleOpportunities(
        { ...config, allowedRisks: [] },
        {},
      );
      expect(warn).toHaveBeenCalledWith(
        "Return cell vanished while reading the table; keeping parsed rows",
        expect.stringContaining('"row":3'),
      );
    } finally {
      await client.close();
      warn.mockRestore();
    }
  });

  it("walks seven pages when the board could not be sorted", async () => {
    // Unsorted, the best returns can be on any page; five pages left about
    // fifteen auctions of ~65 unread on 2026-12-01.
    const pageAt = (from: number): string =>
      fixture("opportunities-table-sin-tipo.html").replace(
        'total="64" from="1" to="10"',
        `total="90" from="${from}" to="${from + 9}"`,
      );
    let from = 1;
    let nextClicks = 0;
    const fake = createFakePage({
      table: pageAt(1),
      html: () => pageAt(from),
      onClick: (selector) => {
        if (!selector.includes('aria-label="Página siguiente"')) return;
        nextClicks += 1;
        from += 10;
      },
    });
    const original = fake.page.locator;
    fake.page.locator = (selector) =>
      selector.includes("multi-select-trigger")
        ? { ...original(selector), isVisible: async () => false }
        : original(selector);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const client = createClient(fake.page);
    client.beginScan();
    try {
      await client.listEligibleOpportunities(
        { ...config, allowedRisks: [] },
        {},
      );
      expect(nextClicks).toBe(6);
    } finally {
      await client.close();
      warn.mockRestore();
    }
  });

  it.each([
    {
      late: "the click on next",
      nextClickCostMs: 60_000,
      warning: "Out of time for further pages; keeping the pages already read",
    },
    {
      // 38 s + the 12 s wait leaves 5 s for paging: too little to click again.
      late: "the wait for a pager that never moves",
      nextClickCostMs: 38_000,
      warning: "Next page did not render; keeping the pages already read",
    },
  ])(
    "keeps the rows already read when time runs out during $late",
    async ({ nextClickCostMs, warning }) => {
      // Live 2026-12-02: the retry for page seven started with 5 s left, hit the
      // scan deadline and threw away the 60 rows already read.
      const board = fixture("opportunities-table-sin-tipo.html");
      let clock = 1_000_000;
      let nextClicks = 0;
      const fake = createFakePage({
        table: board,
        onClick: (selector) => {
          if (!selector.includes('aria-label="Página siguiente"')) return;
          nextClicks += 1;
          clock += nextClickCostMs;
        },
      });
      const warn = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      const info = vi
        .spyOn(console, "info")
        .mockImplementation(() => undefined);
      const client = createClient(fake.page, {
        now: () => clock,
        sleep: async (milliseconds: number) => {
          clock += milliseconds;
        },
        deadlineMs: 60_000,
      });
      client.beginScan();
      try {
        await expect(
          client.listEligibleOpportunities(
            {
              ...config,
              allowedRisks: [],
              minimumAnnualReturnPct: 1,
              minimumProtectedAnnualReturnPct: 1,
            },
            {},
          ),
        ).resolves.toEqual([]);
        expect(nextClicks).toBe(1);
        expect(info).toHaveBeenCalledWith(
          "Opportunities scanned",
          expect.stringContaining('"scanned":10,'),
        );
        expect(warn).toHaveBeenCalledWith(warning, expect.anything());
      } finally {
        await client.close();
        warn.mockRestore();
        info.mockRestore();
      }
    },
  );

  it("clicks next once more when the pager did not move at all", async () => {
    // Live 2026-12-01: twice the pager stayed on its rows with nothing loading.
    const board = fixture("opportunities-table-sin-tipo.html").replace(
      'total="64" from="1" to="10"',
      'total="20" from="1" to="10"',
    );
    const second = board.replace(
      'total="20" from="1" to="10"',
      'total="20" from="11" to="20"',
    );
    let current = board;
    let nextClicks = 0;
    const fake = createFakePage({
      table: board,
      html: () => current,
      onClick: (selector) => {
        if (!selector.includes('aria-label="Página siguiente"')) return;
        nextClicks += 1;
        if (nextClicks === 2) current = second;
      },
    });
    const known = Object.fromEntries(
      parseOpportunityRows(board, { logSkipped: false }).map((row) => [
        opportunityRowKey(row),
        {
          visibleFingerprint: "x",
          detailCheckedAt: new Date().toISOString(),
          alerted: true,
        },
      ]),
    );
    let clock = 1_000_000;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const client = createClient(fake.page, {
      now: () => clock,
      sleep: async (milliseconds: number) => {
        clock += milliseconds;
      },
      deadlineMs: 90_000,
    });
    client.beginScan();
    try {
      await client.listEligibleOpportunities(
        {
          ...config,
          minimumAnnualReturnPct: 1,
          minimumProtectedAnnualReturnPct: 1,
        },
        known,
      );
      expect(nextClicks).toBe(2);
      expect(warn).not.toHaveBeenCalledWith(
        "Next page did not render; keeping the pages already read",
        expect.anything(),
      );
    } finally {
      await client.close();
      warn.mockRestore();
    }
  });

  it("keeps the pages already read when the next-page button never settles", async () => {
    // Live 2026-12-01: three scans in a row failed on a click timeout here.
    const board = fixture("opportunities-table-sin-tipo.html");
    const fake = createFakePage({ table: board, html: () => board });
    const locate = fake.page.locator;
    fake.page.locator = (selector) => {
      const located = locate(selector);
      if (!selector.includes('aria-label="Página siguiente"')) return located;
      return {
        ...located,
        click: async () => {
          const timeout = new Error("locator.click: Timeout 12000ms exceeded");
          timeout.name = "TimeoutError";
          throw timeout;
        },
      };
    };
    const known = Object.fromEntries(
      parseOpportunityRows(board, { logSkipped: false }).map((row) => [
        opportunityRowKey(row),
        {
          visibleFingerprint: "x",
          detailCheckedAt: new Date().toISOString(),
          alerted: true,
        },
      ]),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const client = createClient(fake.page);
    client.beginScan();
    try {
      await expect(
        client.listEligibleOpportunities(
          {
            ...config,
            minimumAnnualReturnPct: 1,
            minimumProtectedAnnualReturnPct: 1,
          },
          known,
        ),
      ).resolves.toBeInstanceOf(Array);
      expect(warn).toHaveBeenCalledWith(
        "Next page could not be opened; keeping the pages already read",
        expect.stringContaining('"total":64'),
      );
    } finally {
      await client.close();
      warn.mockRestore();
    }
  });

  it("reopens an unchanged row marked with incomplete detail", async () => {
    const row = parseOpportunityRows(TABLE)[0]!;
    const known = {
      [opportunityRowKey(row)]: {
        visibleFingerprint: opportunityRowFingerprint(row),
        detailCheckedAt: new Date().toISOString(),
        alerted: false,
        detailIncomplete: true,
      },
    };
    const client = createClient(fake.page);
    client.beginScan();
    const opportunities = await client.listEligibleOpportunities(config, known);
    await client.close();
    expect(opportunities.length).toBeGreaterThan(0);
    expect(fake.clicks.some((s) => s.includes(LIVE_SELECTORS.dataRow))).toBe(
      true,
    );
  });

  it("waits for this row's panel instead of reading the one still closing", async () => {
    // Live sequence: the slide-over for row A is still in the DOM, auction
    // code and all, when row B is clicked. Reading it stored A's auction
    // under B's key, so B was never evaluated and A was saved several times.
    const rows = parseOpportunityRows(TABLE, { logSkipped: false });
    let opened: (typeof rows)[number] | undefined;
    let closing: string | null = null;
    let lingeringReads = 0;
    const fake = createFakePage({
      onClick: (selector) => {
        if (selector.includes("cell-content")) {
          const position = /nth=(\d+)/u.exec(selector);
          opened = position === null ? undefined : rows[Number(position[1])];
        } else if (selector.includes("icon-close") && opened !== undefined) {
          // The Invertir panel stays in the DOM for a while after its close
          // is clicked, whatever else gets clicked meanwhile.
          closing = panelFor(opened);
          lingeringReads = 3;
        }
      },
    });
    const content = fake.page.content;
    fake.page.content = async () => {
      if (closing !== null && lingeringReads > 0) {
        lingeringReads -= 1;
        return closing;
      }
      return content();
    };
    const client = createClient(fake.page);
    client.beginScan();
    const opportunities = await client.listEligibleOpportunities(
      { ...config, minimumAnnualReturnPct: 14 },
      {},
    );
    await client.close();
    const expected = rows
      .filter((row) => row.annualReturnPct >= 14)
      .map((row) => row.commercialName);
    expect(opportunities.map((item) => item.commercialName)).toEqual(expected);
  });

  it("lets the closing panel leave before clicking the next row", async () => {
    const events: string[] = [];
    let closingReads = 0;
    const fake = createFakePage({
      onClick: (selector) => {
        if (selector.includes("icon-close")) {
          events.push("click:close");
          closingReads = 2;
        } else if (selector.includes("cell-content")) events.push("click:row");
      },
    });
    const content = fake.page.content;
    fake.page.content = async () => {
      if (closingReads > 0) {
        closingReads -= 1;
        events.push("read:panel");
        return PANEL;
      }
      const html = await content();
      events.push(
        html.includes('class="panel-main"') ? "read:panel" : "read:table",
      );
      return html;
    };
    const client = createClient(fake.page);
    client.beginScan();
    await client.listEligibleOpportunities(
      { ...config, minimumAnnualReturnPct: 14 },
      {},
    );
    await client.close();
    const close = events.indexOf("click:close");
    const next = events.indexOf("click:row", close);
    expect(close).toBeGreaterThan(-1);
    expect(next).toBeGreaterThan(close);
    // The two stale reads and then the table, all before the next click.
    expect(events.slice(close + 1, next)).toEqual([
      "read:panel",
      "read:panel",
      "read:table",
    ]);
  });

  it("does not fail when a panel already disappeared before cleanup", async () => {
    const client = createClient(fake.page);
    client.beginScan();
    let visibilityChecks = 0;
    const page = {
      locator: () => ({
        isVisible: async () => visibilityChecks++ === 0,
        textContent: async () => "Cerrar",
        click: async () => undefined,
      }),
    } as unknown as PageLike;
    await expect(
      (
        client as unknown as {
          closePanel: (page: PageLike, deadline: number) => Promise<void>;
        }
      ).closePanel(page, Date.now() + 1_000),
    ).resolves.toBeUndefined();
    await client.close();
  });

  it("does not reopen an unchanged row however stale the detail is", async () => {
    const rows = parseOpportunityRows(TABLE);
    const known = Object.fromEntries(
      rows.map((row) => [
        opportunityRowKey(row),
        {
          visibleFingerprint: opportunityRowFingerprint(row),
          detailCheckedAt: new Date(Date.now() - 3_600_000).toISOString(),
        },
      ]),
    );
    const client = createClient(fake.page);
    client.beginScan();
    const opportunities = await client.listEligibleOpportunities(config, known);
    await client.close();
    // Age alone used to reopen the panel. Nothing the panel holds can move
    // without the table moving too, so the clock was buying nothing.
    expect(opportunities).toEqual([]);
    expect(
      fake.clicks.filter((s) => s.includes(LIVE_SELECTORS.dataRow)),
    ).toEqual([]);
  });

  it("never reopens a row that already sent its one alert", async () => {
    const rows = parseOpportunityRows(TABLE);
    const known = Object.fromEntries(
      rows.map((row) => [
        opportunityRowKey(row),
        {
          visibleFingerprint: opportunityRowFingerprint(row),
          // Long past the refresh interval, which used to be enough on its own
          // to reopen every panel: at a three-minute cadence that reopened one
          // in five scans for auctions whose message had already gone out.
          detailCheckedAt: new Date(Date.now() - 3_600_000).toISOString(),
          alerted: true,
        },
      ]),
    );
    const client = createClient(fake.page);
    client.beginScan();
    const opportunities = await client.listEligibleOpportunities(config, known);
    await client.close();
    expect(opportunities).toEqual([]);
    expect(
      fake.clicks.filter((s) => s.includes(LIVE_SELECTORS.dataRow)),
    ).toEqual([]);
  });

  it("leaves an alerted row shut even when its funding moves", async () => {
    const rows = parseOpportunityRows(TABLE);
    const known = Object.fromEntries(
      rows.map((row) => [
        opportunityRowKey(row),
        // A stale hash means the table moved, which normally reopens the panel.
        // It cannot help here: the one message this auction gets has been sent,
        // so re-reading it only delays the scan.
        { visibleFingerprint: "stale", detailCheckedAt: "", alerted: true },
      ]),
    );
    const client = createClient(fake.page);
    client.beginScan();
    const opportunities = await client.listEligibleOpportunities(config, known);
    await client.close();
    expect(opportunities).toEqual([]);
  });

  it("reopens a row that moved and has never alerted", async () => {
    const rows = parseOpportunityRows(TABLE);
    const known = Object.fromEntries(
      rows.map((row) => [
        opportunityRowKey(row),
        { visibleFingerprint: "stale", detailCheckedAt: "", alerted: false },
      ]),
    );
    const client = createClient(fake.page);
    client.beginScan();
    const opportunities = await client.listEligibleOpportunities(config, known);
    await client.close();
    expect(opportunities.length).toBeGreaterThan(0);
  });

  it("hashes a stored opportunity the same way as the row it came from", async () => {
    // C & M SERVICENTROS: the row the panel fixture belongs to. Its bar width
    // (26.13%) has to hash the same as collected/total from the panel.
    const row = parseOpportunityRows(TABLE).find(
      (candidate) => candidate.commercialName === "C & M SERVICENTROS",
    )!;
    const opportunity = {
      id: opportunityRowKey(row),
      risk: rowRisk(row),
      annualReturnPct: row.annualReturnPct,
      fundedAmountCents: 4_677_257,
      totalAmountCents: 17_900_810,
    } as Parameters<typeof opportunityFingerprint>[0];
    // If these drifted apart the scan would reopen every panel forever.
    expect(opportunityFingerprint(opportunity)).toBe(
      opportunityRowFingerprint(row),
    );
  });

  it("leaves the supplier anonymous instead of copying the debtor", async () => {
    const client = createClient(fake.page);
    client.beginScan();
    const [opportunity] = await client.listEligibleOpportunities(config, {});
    await client.close();
    // The site publishes the debtor's name and RUC but only the supplier's
    // industry, so labelling the debtor as supplier would be a real mistake.
    expect(opportunity!.debtor.legalName).not.toBe("");
    expect(opportunity!.debtor.taxId).toBe("20123456789");
    expect(opportunity!.supplier.legalName).toBe("");
    expect(opportunity!.supplier.taxId).toBeNull();
    // The supplier's history is published even though its identity is not.
    expect(opportunity!.supplierHistory).toMatchObject({ paidOnTime: 260 });
  });

  it("reads the available balance out of the detail panel", async () => {
    const client = createClient(fake.page);
    client.beginScan();
    expect(client.availableBalanceCents()).toBeNull();
    await client.listEligibleOpportunities(config, {});
    await client.close();
    expect(client.availableBalanceCents()).toBe(0);
  });
});

describe("PrestamypeClient portfolio", () => {
  it("sums active exposure by normalized party and flags collections", async () => {
    const fake = createFakePage();
    const client = createClient(fake.page);
    client.beginScan();
    const portfolio = await client.getPortfolio();
    await client.close();

    expect(portfolio.collectionConflicts).toEqual([
      {
        party: { legalName: "CORPORACION LERIBE S.A.C.", taxId: null },
        state: "Por cobrar",
        stage: "Cobranza administrativa I",
      },
    ]);
    // Only "Por cobrar" and "En proceso" positions are still at risk.
    expect(portfolio.exposureByParty["SUPERDEPORTE PLUS PERU SAC"]).toBe(
      680_752,
    );
    expect(portfolio.exposureByParty["HAUG S A"]).toBeUndefined();
    expect(portfolio.activeTotalCents).toBeGreaterThan(0);
  });
});

describe("PrestamypeClient portfolio beyond its first page", () => {
  // 2026-12-28: 13 holdings on two pages, and only the first ten were read.
  const portfolioOf = async (html?: (current: string) => string) => {
    const fake = createFakePage();
    const content = fake.page.content;
    if (html !== undefined)
      fake.page.content = async () => html(await content());
    let clock = 0;
    const client = createClient(fake.page, {
      now: () => clock,
      sleep: async (milliseconds: number) => {
        clock += milliseconds;
      },
      deadlineMs: 60_000,
    });
    client.beginScan();
    try {
      return await client.getPortfolio();
    } finally {
      await client.close();
    }
  };

  it("adds up the holdings on the second page", async () => {
    const { exposureByParty } = await portfolioOf();
    expect(exposureByParty["EMPRESA DE LA PAGINA DOS SAC"]).toBeGreaterThan(0);
  });

  it("waits for a pager that renders after the rows", async () => {
    let reads = 0;
    const { exposureByParty } = await portfolioOf((html) => {
      reads += 1;
      return reads > 5 ? html : html.replace('class="pager"', 'class="later"');
    });
    expect(exposureByParty["EMPRESA DE LA PAGINA DOS SAC"]).toBeGreaterThan(0);
  });

  it("fails rather than report a partial portfolio as the whole", async () => {
    const fake = createFakePage();
    const locator = fake.page.locator;
    fake.page.locator = (selector) =>
      selector.includes("next-button")
        ? { ...locator(selector), isVisible: async () => false }
        : locator(selector);
    const client = createClient(fake.page);
    client.beginScan();
    try {
      await expect(client.getPortfolio()).rejects.toThrow(
        "A further page of rows could not be opened",
      );
    } finally {
      await client.close();
    }
  });
});

describe("PrestamypeClient failure handling", () => {
  it("reports an expired session when the app redirects to the login page", async () => {
    const fake = createFakePage();
    fake.page.goto = async () => {
      fake.setUrl("https://www.prestamype.com/iniciar-sesion");
      return { status: () => 200 };
    };
    const client = createClient(fake.page);
    client.beginScan();
    await expect(client.listEligibleOpportunities(config, {})).rejects.toThrow(
      SessionExpiredError,
    );
    await client.close();
  });

  it("checks visibility before reading text, which auto-waits", async () => {
    // textContent() blocks for the whole locator timeout on a missing element.
    // Asking for it first turned an absent sort control into a failed scan.
    const order: string[] = [];
    const fake = createFakePage();
    const original = fake.page.locator;
    fake.page.locator = (selector: string) => {
      const inner = original(selector);
      return {
        ...inner,
        isVisible: async () => {
          order.push(`isVisible:${selector}`);
          return inner.isVisible();
        },
        textContent: async () => {
          order.push(`textContent:${selector}`);
          return inner.textContent();
        },
      };
    };
    const client = createClient(fake.page);
    client.beginScan();
    await client.listEligibleOpportunities(config, {});
    await client.close();
    const sortCalls = order.filter((entry) => entry.includes("select-sort"));
    expect(sortCalls[0]).toMatch(/^isVisible:/u);
  });

  it("forces the safe sort controls after overlays have been dismissed", async () => {
    const fake = createFakePage();
    const original = fake.page.locator;
    fake.page.locator = (selector: string) => {
      const inner = original(selector);
      if (
        !selector.includes("select-sort") &&
        !selector.includes("multi-select-option")
      )
        return inner;
      return {
        ...inner,
        textContent: async () =>
          selector.includes("select-sort")
            ? "Ordenar por: Recomendado"
            : "Retorno mayor",
        click: async (options) => {
          if (options?.force !== true) throw new Error("element is not stable");
          await inner.click(options);
        },
      };
    };
    const client = createClient(fake.page);
    client.beginScan();
    await expect(
      client.listEligibleOpportunities(config, {}),
    ).resolves.toBeDefined();
    await client.close();
  });

  it("dismisses a blocking campaign before waiting for opportunity rows", async () => {
    let campaignOpen = true;
    const loading = fixture("opportunities-table-loading.html");
    const fake = createFakePage({
      html: () => (campaignOpen ? loading : TABLE),
    });
    const original = fake.page.locator;
    fake.page.locator = (selector) => {
      if (selector.includes("generic-modal-overlay"))
        return {
          isVisible: async () => campaignOpen,
          textContent: async () => "Aviso de campaña",
          click: async () => {
            campaignOpen = false;
          },
          first: () => fake.page.locator(selector),
          nth: () => fake.page.locator(selector),
        };
      const locator = original(selector);
      if (selector.includes("select-sort"))
        return {
          ...locator,
          isVisible: async () => !campaignOpen,
        };
      return locator;
    };

    const client = createClient(fake.page);
    client.beginScan();
    try {
      await client.listEligibleOpportunities(
        { ...config, allowedRisks: [] },
        {},
      );
      expect(campaignOpen).toBe(false);
    } finally {
      await client.close();
    }
  });

  it("reloads opportunities once if sorting leaves the refreshed table unready", async () => {
    const loading = fixture("opportunities-table-loading.html");
    let currentHtml = loading;
    const fake = createFakePage({ html: () => currentHtml });
    let navigations = 0;
    let sorted = false;
    fake.page.goto = async (target) => {
      fake.setUrl(target);
      navigations += 1;
      currentHtml = TABLE;
      return { status: () => 200 };
    };
    const original = fake.page.locator;
    fake.page.locator = (selector) => {
      if (selector.includes("multi-select-trigger")) {
        const locator = original(selector);
        return {
          ...locator,
          isVisible: async () => true,
          textContent: async () =>
            sorted ? "Ordenar por: Retorno mayor" : "Ordenar por: Recomendado",
        };
      }
      if (selector.includes("multi-select-option"))
        return {
          ...original(selector),
          isVisible: async () => true,
          textContent: async () => "Retorno mayor",
          click: async () => {
            sorted = true;
            currentHtml = loading;
          },
        };
      return original(selector);
    };

    let clock = 0;
    const client = createClient(fake.page, {
      now: () => clock,
      sleep: async (milliseconds: number) => {
        clock += milliseconds;
      },
    });
    client.beginScan();
    try {
      await client.listEligibleOpportunities(
        { ...config, allowedRisks: [] },
        {},
      );
      expect(navigations).toBe(2);
    } finally {
      await client.close();
    }
  });

  it("reports a changed page when the pager counts auctions but no row is readable", async () => {
    // 2026-12-23: 94 auctions on the pager, none recognised, and 542 scans in
    // a row reported it as a slow load.
    const unreadable = fixture(
      "opportunities-table-sin-clickable.html",
    ).replace(/<(\/?)td\b/gu, "<$1th");
    const fake = createFakePage({ html: () => unreadable });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let clock = 0;
    const client = createClient(fake.page, {
      now: () => clock,
      sleep: async () => {
        clock += 250;
      },
      deadlineMs: 60_000,
    });
    client.beginScan();
    try {
      await expect(
        client.listEligibleOpportunities(config, {}),
      ).rejects.toMatchObject({
        name: "PageStructureError",
        field: "opportunitiesTable.rows",
      });
      expect(warn).toHaveBeenCalledWith(
        "Wait budget ran out",
        expect.stringContaining('"listed":94'),
      );
    } finally {
      await client.close();
      warn.mockRestore();
    }
  });

  it("waits for a closing panel's backdrop before clicking the next row", async () => {
    // 2026-12-28: the panel's content went first and its backdrop a moment
    // later, so the next row's click landed on the backdrop and that auction
    // was skipped.
    let backdropReads = 0;
    let clicksOnBackdrop = 0;
    const fake = createFakePage({
      onClick: (selector) => {
        if (selector.includes("icon-close")) backdropReads = 3;
        else if (selector.includes("cell-content") && backdropReads > 0)
          clicksOnBackdrop += 1;
      },
    });
    const content = fake.page.content;
    fake.page.content = async () => {
      const html = await content();
      if (backdropReads === 0) return html;
      backdropReads -= 1;
      return html.replace(
        "</body>",
        '<div class="container-panel"></div></body>',
      );
    };
    const client = createClient(fake.page, { sleep: async () => undefined });
    client.beginScan();
    try {
      await client.listEligibleOpportunities(
        {
          ...config,
          minimumAnnualReturnPct: 1,
          minimumProtectedAnnualReturnPct: 1,
        },
        {},
      );
      expect(
        fake.clicks.filter((s) => s.includes("icon-close")).length,
      ).toBeGreaterThan(1);
      expect(clicksOnBackdrop).toBe(0);
    } finally {
      await client.close();
    }
  });

  it("does not hang when the table never stops loading", async () => {
    const loading = fixture("opportunities-table-loading.html");
    const fake = createFakePage({ html: () => loading });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const now = vi.fn(() => 0);
    let clock = 0;
    now.mockImplementation(() => clock);
    const client = createClient(fake.page, {
      now,
      sleep: async () => {
        clock += 250;
      },
      deadlineMs: 60_000,
    });
    client.beginScan();
    // An unread board must fail closed rather than be mistaken for an empty
    // opportunity list or continue into sorting without a rendered control.
    // It is not a changed page either: that would pause the monitor for a load
    // the next tick gets through.
    const failure = await client
      .listEligibleOpportunities(config, {})
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(PageStructureError);
    expect((failure as Error).message).toBe(
      "The opportunities table did not render",
    );
    await client.close();
    expect(warn).toHaveBeenCalledWith(
      "Wait budget ran out",
      expect.stringContaining('"loadingRows":'),
    );
    warn.mockRestore();
  });

  it("reopens the board once when the first load never renders the table", async () => {
    const loading = fixture("opportunities-table-loading.html");
    let currentHtml = loading;
    const fake = createFakePage({ html: () => currentHtml });
    let navigations = 0;
    fake.page.goto = async (target) => {
      fake.setUrl(target);
      navigations += 1;
      if (navigations === 2) currentHtml = TABLE;
      return { status: () => 200 };
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let clock = 0;
    const client = createClient(fake.page, {
      now: () => clock,
      sleep: async (milliseconds: number) => {
        clock += milliseconds;
      },
    });
    client.beginScan();
    try {
      await client.listEligibleOpportunities(
        { ...config, allowedRisks: [] },
        {},
      );
      expect(navigations).toBe(2);
    } finally {
      await client.close();
      warn.mockRestore();
    }
  });

  it("reopens the board in a new tab and lets the stuck one go", async () => {
    // Navigating the stuck tab again timed out in 33 of 45 production attempts,
    // and so did a new tab opened while the stuck one was still alive.
    const stuck = createFakePage({
      html: () => fixture("opportunities-table-loading.html"),
    });
    const stuckGoto = vi.fn(stuck.page.goto);
    stuck.page.goto = stuckGoto;
    const order: string[] = [];
    stuck.page.close = vi.fn(async () => {
      order.push("close stuck");
    });
    const fresh = createFakePage();
    const pages = [stuck.page, fresh.page];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let clock = 0;
    const client = new PrestamypeClient({
      launcher: {
        launch: async () => ({
          newContext: async () => ({
            newPage: async () => {
              order.push("new page");
              return pages.shift()!;
            },
            close: async () => undefined,
            setDefaultTimeout: () => undefined,
          }),
          close: async () => undefined,
        }),
      },
      storageState: {},
      deadlineMs: 60_000,
      now: () => clock,
      sleep: async (milliseconds: number) => {
        clock += milliseconds;
      },
    });
    client.beginScan();
    try {
      const opportunities = await client.listEligibleOpportunities(config, {});
      expect(opportunities.length).toBeGreaterThan(0);
      expect(stuckGoto).toHaveBeenCalledTimes(1);
      expect(stuck.page.close).toHaveBeenCalledOnce();
      // The stuck board must be gone before the new one starts loading.
      expect(order).toEqual(["new page", "close stuck", "new page"]);
      expect(pages).toEqual([]);
    } finally {
      await client.close();
      warn.mockRestore();
    }
  });

  it("still reports a changed page when rendered rows no longer parse", async () => {
    const changed = TABLE.replaceAll("<td", "<div").replaceAll(
      "</td>",
      "</div>",
    );
    const fake = createFakePage({ html: () => changed });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let clock = 0;
    const client = createClient(fake.page, {
      now: () => clock,
      sleep: async (milliseconds: number) => {
        clock += milliseconds;
      },
    });
    client.beginScan();
    await expect(
      client.listEligibleOpportunities(config, {}),
    ).rejects.toBeInstanceOf(PageStructureError);
    await client.close();
    warn.mockRestore();
  });

  it("treats a page that stops answering mid-wait as an unrendered table", async () => {
    let navigations = 0;
    let hung = false;
    const fake = createFakePage({ html: () => TABLE });
    const content = fake.page.content;
    fake.page.content = () =>
      hung ? new Promise<string>(() => undefined) : content();
    fake.page.goto = async (target) => {
      fake.setUrl(target);
      navigations += 1;
      hung = false;
      return { status: () => 200 };
    };
    const original = fake.page.locator;
    fake.page.locator = (selector) => {
      if (selector.includes("multi-select-trigger"))
        return {
          ...original(selector),
          textContent: async () => "Ordenar por: Recomendado",
        };
      if (selector.includes("multi-select-option"))
        return {
          ...original(selector),
          click: async () => {
            hung = true;
          },
        };
      return original(selector);
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const client = createClient(fake.page, {
      now: () => Date.now(),
      sleep: (milliseconds: number) =>
        new Promise<void>((resolve) => setTimeout(resolve, milliseconds)),
    });
    client.beginScan();
    try {
      const scan = client.listEligibleOpportunities(
        { ...config, allowedRisks: [] },
        {},
      );
      // Two more seconds: the stuck-sorted-table check asks the page once more.
      await vi.advanceTimersByTimeAsync(15_000);
      // The wait's own twelve seconds ran out, not the scan's deadline: this
      // used to surface as ScanDeadlineError and skip the reload below.
      await expect(scan).resolves.toEqual([]);
      expect(navigations).toBe(2);
    } finally {
      vi.useRealTimers();
      await client.close();
      warn.mockRestore();
    }
  });

  it("refuses to report an unrendered portfolio as an empty one", async () => {
    const loading = fixture("opportunities-table-loading.html");
    const fake = createFakePage({ html: () => loading });
    let clock = 0;
    const client = createClient(fake.page, {
      now: () => clock,
      sleep: async () => {
        clock += 250;
      },
      deadlineMs: 60_000,
    });
    client.beginScan();
    // Zero rows would read as no exposure to anybody, and the concentration
    // score is worth five points of a recommendation to invest.
    await expect(client.getPortfolio()).rejects.toThrow(
      "The portfolio table did not render",
    );
    await client.close();
  });
  it("closes only the browser and lets it take its context along", async () => {
    const order: string[] = [];
    const fake = createFakePage();
    fake.page.close = async () => {
      order.push("page");
    };
    const launcher: BrowserLauncher = {
      launch: async () => ({
        newContext: async () => ({
          newPage: async () => fake.page,
          close: async () => {
            order.push("context");
          },
          setDefaultTimeout: () => undefined,
        }),
        close: async () => {
          order.push("browser");
        },
      }),
    };
    const client = new PrestamypeClient({
      launcher,
      storageState: {},
      deadlineMs: 60_000,
      sleep: async () => undefined,
    });
    client.beginScan();
    await client.getPortfolio();
    await client.close();
    // Closing the context first is the step that hung on Lambda, and when it
    // hung the browser process was never closed at all.
    expect(order).toEqual(["browser"]);
  });
  it("reports the kill when the browser will not close in time", async () => {
    const fake = createFakePage();
    const launcher: BrowserLauncher = {
      launch: async () => ({
        newContext: async () => ({
          newPage: async () => fake.page,
          close: async () => undefined,
          setDefaultTimeout: () => undefined,
        }),
        close: () => new Promise<void>(() => undefined),
      }),
    };
    let clock = 0;
    const client = new PrestamypeClient({
      launcher,
      storageState: {},
      deadlineMs: 60_000,
      now: () => clock,
      sleep: async () => {
        clock += 250;
      },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    client.beginScan();
    await client.getPortfolio();
    clock += 60_000;
    vi.useFakeTimers();
    try {
      const closing = client.close();
      await vi.advanceTimersByTimeAsync(4_000);
      await expect(closing).resolves.toBeUndefined();
      // The scan must never end believing a wedged Chromium shut itself down:
      // that belief is what let eight of them pile up into the 2 GB ceiling.
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("had to be killed"),
        expect.stringContaining("reaped"),
      );
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });
  it("never reaps anything outside Lambda", () => {
    // The sweep matches any Chromium in the container. On a developer machine
    // that is the browser they have open, so the guard is not a nicety.
    expect(process.env.AWS_LAMBDA_FUNCTION_NAME).toBeUndefined();
    expect(reapBrowserProcesses()).toBe(0);
  });
  it("still closes the browser when context close throws", async () => {
    const fake = createFakePage();
    const launcher: BrowserLauncher = {
      launch: async () => ({
        newContext: async () => ({
          newPage: async () => fake.page,
          close: async () => {
            throw new Error("Target page, context or browser has been closed");
          },
          setDefaultTimeout: () => undefined,
        }),
        close: async () => undefined,
      }),
    };
    const client = new PrestamypeClient({
      launcher,
      storageState: {},
      deadlineMs: 60_000,
      sleep: async () => undefined,
    });
    client.beginScan();
    await client.getPortfolio();
    await expect(client.close()).resolves.toBeUndefined();
  });

  it("retries a 5xx once and then fails without pausing the monitor", async () => {
    const fake = createFakePage();
    const goto = fake.page.goto;
    const statuses = [500, 503, 200];
    let navigations = 0;
    fake.page.goto = async (target) => {
      await goto(target);
      navigations += 1;
      return {
        status: () => statuses[Math.min(navigations, statuses.length) - 1]!,
      };
    };
    const client = createClient(fake.page);
    client.beginScan();
    // The site's own error page has none of the app's markup. Reading that as
    // a changed page paused the monitor until someone sent /recuperar.
    const failure = await client
      .listEligibleOpportunities(config, {})
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(PageStructureError);
    expect((failure as Error).message).toBe(
      "Prestamype responded with HTTP 503",
    );
    expect(navigations).toBe(2);
    await client.close();
  });

  it("carries on when the retry after a 5xx succeeds", async () => {
    const fake = createFakePage();
    const goto = fake.page.goto;
    let navigations = 0;
    fake.page.goto = async (target) => {
      await goto(target);
      navigations += 1;
      return { status: () => (navigations === 1 ? 502 : 200) };
    };
    const client = createClient(fake.page);
    client.beginScan();
    await expect(
      client.listEligibleOpportunities(config, {}),
    ).resolves.not.toHaveLength(0);
    await client.close();
  });

  it("refuses to work after it has been closed", async () => {
    const fake = createFakePage();
    const client = createClient(fake.page);
    await client.close();
    await expect(client.getPortfolio()).rejects.toThrow(PageStructureError);
  });
});
