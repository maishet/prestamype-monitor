import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

import type {
  OpportunityDetailPolicy,
  OpportunitySource,
} from "../application/ports.js";
import type {
  CollectionConflict,
  MonitorConfig,
  Opportunity,
  OpportunityFingerprintRecord,
  PaymentHistory,
  PortfolioSnapshot,
  RiskGrade,
} from "../domain/types.js";
import { normalizeLegalName } from "../domain/normalization.js";
import { withoutCoreDumps } from "../runtime/container.js";
import { redactSensitiveText } from "../security/redaction.js";
import {
  PageStructureError,
  RateLimitError,
  ScanDeadlineError,
  SessionChallengeError,
  SessionExpiredError,
  UnclosableOverlayError,
} from "./errors.js";
import {
  LIVE_SELECTORS,
  OPPORTUNITIES_URL,
  describeOpportunityTable,
  isOpportunityTableLoading,
  isOpportunityTableReady,
  isPanelGone,
  isPanelOpen,
  panelBelongsToRow,
  panelCompanyName,
  parseOpportunityPanel,
  parseOpportunityRows,
  parsePager,
  parsePartyHistory,
  parsePartyProfile,
  parsePercentage,
  parsePortfolioRows,
  type OpportunityPanel,
  type OpportunityRow,
} from "./live-parsers.js";
import { STILL_PAGE_SCRIPT } from "./still-page.js";
import { load } from "cheerio";

export const ORIGIN = "https://www.prestamype.com";
const APEX_ORIGIN = "https://prestamype.com";
/**
 * The whole single-page app is served from CloudFront. Blocking it — which the
 * original resource policy did — aborts every script the page needs, so Vue
 * never boots and the scan evaluates nothing. Analytics vendors stay blocked.
 */
const APPLICATION_ASSET_ORIGIN = "https://d14bodb4yrsx8y.cloudfront.net";

/**
 * The table's rows arrive from here, not from the www host. Blocking it let the
 * app boot and then hang forever on its loading row, which is indistinguishable
 * from a slow page unless the blocked requests are logged.
 */
const APPLICATION_API_ORIGIN = "https://api.prestamype.com";

const OPPORTUNITIES_PATH = "/app/inversionista/oportunidades";
const PORTFOLIO_PATH = "/app/inversionista/mis-inversiones";
const PROTECTED_PATHS = new Set([
  OPPORTUNITIES_PATH,
  PORTFOLIO_PATH,
  "/app/inversionista/estado-cuenta",
  "/app/inversionista/reportes",
  "/app/inversionista/dashboard",
]);
/** Where the board goes while an opportunity's panel is open. */
const OPPORTUNITY_PATH =
  /^\/app\/inversionista\/oportunidades\/[0-9a-f]{24}\/?$/iu;

/**
 * Never click anything that could move money. This is checked against the
 * rendered text of the element about to be clicked, so it also guards clicks
 * made by CSS selector — the opportunities table puts an "Invertir" button in
 * every row, and the detail panel a "Realizar inversión" one.
 */
const PROHIBITED_ACTION =
  /^(?:invertir|realizar inversion|realizar deposito|reservar|pagar|confirmar|depositar|deposito|retirar)$/iu;

const LETTER_RISKS: readonly RiskGrade[] = ["A+", "A", "B", "C", "D", "E"];
const ACTIVE_PORTFOLIO_STATES = /por cobrar|en proceso/iu;
const MAX_PAGES = 5;
/** Holdings on a full portfolio page; fewer means there is no second one. */
const PORTFOLIO_PAGE_ROWS = 10;
/**
 * Read in the board's own order, the best returns can sit on any page and no
 * cutoff ends the walk early: on 2026-12-01 the board held ~65 auctions and
 * five pages left about fifteen of them unread.
 */
const MAX_UNSORTED_PAGES = 7;
/** How long a moved pager may sit under a stuck loading row before it counts. */
const STUCK_PAGE_GRACE_MS = 3_000;
/**
 * Opening a row may require the main panel plus two independently loaded tabs.
 * Keep enough of the scan deadline for that unit of work or return the details
 * already completed; the next scheduled scan will pick up the deferred rows.
 */
const MAX_DETAIL_START_RESERVE_MS = 30_000;
/** Scan time paging may not use: the rows already read still get evaluated. */
const PAGING_RESERVE_MS = 5_000;
/** A second click on "next" waits this long, so it needs that much time left. */
const NEXT_PAGE_RETRY_MS = 8_000;
/** A rendered return cell answers at once; longer means the row is gone. */
const RETURN_CELL_TIMEOUT_MS = 2_000;
/**
 * Panel failures in a row before the rest of that page's details are left to
 * a later scan. On 2026-12-02 panels kept failing on pages shown under a stuck
 * loading row (five 8 s waits in a row) and opened again on the next clean page.
 */
const PANEL_FAILURES_PER_PAGE = 2;
/** Long enough for the panel to finish sliding in under its close button. */
const PANEL_CLOSE_TIMEOUT_MS = 2_000;
/** How long the browser gets to shut itself down before it is killed. */
const CLEANUP_BUDGET_MS = 3_000;
/** How long reading or storing a renewed session may hold the scan up. */
const SESSION_RENEWAL_BUDGET_MS = 2_000;
/** A token this close to its expiry is renewed by the next navigation. */
const SESSION_RENEWAL_MARGIN_MS = 60_000;
/** A navigation that renews the session: cutting it short can lose it. */
const RENEWAL_NAVIGATION_TIMEOUT_MS = 30_000;
/** After that, how often and how long a late answer is still waited for. */
const RENEWAL_WAIT_POLLS = 30;
const RENEWAL_WAIT_POLL_MS = 500;
/** httpOnly cookies that carry the session; a renewal replaces both. */
const SESSION_COOKIES = ["jwt_main", "refresh_token"] as const;
/** A pop-up may render before its close control, or be on its way out. */
const OVERLAY_GRACE_POLLS = 8;
const OVERLAY_GRACE_POLL_MS = 250;
/** How often a page that is neither the app nor the login is read again. */
const AUTHENTICATION_POLLS = 12;
const AUTHENTICATION_POLL_MS = 250;
/** Chromium under @sparticuz ships as either of these. */
const BROWSER_PROCESS = /chrom|headless_shell/iu;

export interface LocatorLike {
  click(options?: {
    force?: boolean;
    position?: { x: number; y: number };
    timeout?: number;
  }): Promise<void>;
  isVisible(): Promise<boolean>;
  isChecked?(): Promise<boolean>;
  textContent(options?: { timeout?: number }): Promise<string | null>;
  count?(): Promise<number>;
  nth?(index: number): LocatorLike;
  first?(): LocatorLike;
  locator?(selector: string): LocatorLike;
  dispatchEvent?(
    type: string,
    eventInit?: undefined,
    options?: { timeout?: number },
  ): Promise<void>;
  evaluate?<T>(
    fn: (
      element: {
        setAttribute(name: string, value: string): void;
        getAttribute(name: string): string | null;
        remove(): void;
      },
      arg: string,
    ) => T,
    arg: string,
  ): Promise<T>;
}

export interface PageLike {
  goto(
    url: string,
    options?: { waitUntil?: "load" | "domcontentloaded"; timeout?: number },
  ): Promise<{ status(): number } | null>;
  close?(): Promise<void>;
  url(): string;
  content(): Promise<string>;
  locator(selector: string): LocatorLike;
  route(
    pattern: string,
    handler: (
      route: { abort(): Promise<void>; continue(): Promise<void> },
      request: { resourceType(): string; url(): string },
    ) => Promise<void>,
  ): Promise<void>;
  setDefaultNavigationTimeout(timeoutMs: number): void;
  setDefaultTimeout?(timeoutMs: number): void;
  on?(event: "dialog", handler: (dialog: DialogLike) => void): void;
  addInitScript?(script: string): Promise<unknown>;
}

export interface DialogLike {
  type(): string;
  accept(): Promise<void>;
  dismiss(): Promise<void>;
}

export interface BrowserContextLike {
  newPage(): Promise<PageLike>;
  close(): Promise<void>;
  cookies?(): Promise<Array<{ name: string; value: string }>>;
  setDefaultTimeout?(timeoutMs: number): void;
}

export interface BrowserLike {
  newContext(options: BrowserContextOptions): Promise<BrowserContextLike>;
  close(): Promise<void>;
}

export interface BrowserLauncher {
  launch(): Promise<BrowserLike>;
}

export interface BrowserContextOptions {
  locale: "es-PE";
  timezoneId: "America/Lima";
  viewport: { width: 1280; height: 720 };
  storageState: object;
}

export interface PrestamypeClientOptions {
  launcher?: BrowserLauncher;
  storageState: object;
  now?: () => number;
  deadlineMs?: number;
  sleep?: (milliseconds: number) => Promise<void>;
  /** Receives the storage state each time the site renews the session. */
  onSessionRenewed?: (storageState: object) => Promise<void>;
}

/**
 * Kills any Chromium still running in this container, and says how many.
 *
 * A graceful close is not something we can insist on. When the shutdown was
 * abandoned mid-way the browser process stayed alive, and because Lambda keeps
 * a warm container between invocations, every abandoned scan stacked another
 * Chromium: eight scans reached the 2 GB ceiling and from there every
 * navigation failed for want of memory. A signal is the one instruction a
 * wedged process cannot ignore.
 *
 * Only this container is visible from here and it runs one invocation at a
 * time, so anything still breathing is ours to reap. It is deliberately inert
 * anywhere but inside Lambda: on a developer machine the same sweep would kill
 * the browser they happen to have open.
 */
export function reapBrowserProcesses(): number {
  if (
    process.platform !== "linux" ||
    process.env.AWS_LAMBDA_FUNCTION_NAME === undefined
  )
    return 0;
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return 0;
  }
  let reaped = 0;
  for (const entry of entries) {
    if (!/^\d+$/u.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid) continue;
    let commandLine: string;
    try {
      commandLine = readFileSync(`/proc/${entry}/cmdline`, "utf8");
    } catch {
      continue; // Exited between listing the directory and reading it.
    }
    if (!BROWSER_PROCESS.test(commandLine)) continue;
    try {
      process.kill(pid, "SIGKILL");
      reaped += 1;
    } catch {
      // Already gone, which is the outcome we wanted anyway.
    }
  }
  return reaped;
}

export function shouldBlockResource(
  resourceType: string,
  rawUrl = ORIGIN,
): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return true;
  }
  if (url.origin === APPLICATION_ASSET_ORIGIN)
    return !["script", "stylesheet", "xhr", "fetch"].includes(resourceType);
  // Data only: the API host has no reason to serve documents or scripts here.
  if (url.origin === APPLICATION_API_ORIGIN)
    return !["xhr", "fetch"].includes(resourceType);
  if (["image", "font", "media"].includes(resourceType)) return true;
  if (url.origin === APEX_ORIGIN) return resourceType !== "document";
  if (url.origin !== ORIGIN) return true;
  return !["document", "script", "stylesheet", "xhr", "fetch"].includes(
    resourceType,
  );
}

export function assertAllowedInteraction(interaction: {
  kind: "click";
  name: string;
}): void {
  const normalizedName = interaction.name
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (PROHIBITED_ACTION.test(normalizedName)) {
    throw new PageStructureError("UNSUPPORTED_VALUE", "interaction");
  }
}

function fingerprint(value: object): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/**
 * Identity of a row across scans. The table exposes no id and no link, so this
 * is derived from the fields that do not move while an auction is open.
 */
export function opportunityRowKey(row: OpportunityRow): string {
  return fingerprint({
    currency: row.currency,
    estimatedPaymentAt: row.estimatedPaymentAt,
    investmentType: row.investmentType,
    legalName: normalizeLegalName(row.legalName),
    totalAmountCents: row.totalAmountCents,
  }).slice(0, 32);
}

/**
 * What is visible about an auction, so material progress reopens the panel.
 *
 * The row and the stored opportunity must hash identically or every scan would
 * reopen every panel, so this uses only fields both carry.
 *
 * The funded share is rounded to whole percent — what the table itself prints.
 * At two decimals it moved on essentially every scan of an active auction, so
 * nothing was ever skipped and each scan reopened every eligible panel. The
 * cost of the coarser bucket is bounded: the score does not depend on funding
 * at all, only the projected amount does.
 */
function visibleFingerprint(visible: {
  id: string;
  risk: RiskGrade;
  annualReturnPct: number;
  fundedPct: number;
}): string {
  return fingerprint({
    ...visible,
    fundedPct: Math.round(visible.fundedPct),
  });
}

export function opportunityRowFingerprint(row: OpportunityRow): string {
  return visibleFingerprint({
    id: opportunityRowKey(row),
    risk: rowRisk(row),
    annualReturnPct: row.annualReturnPct,
    fundedPct: row.fundedPct,
  });
}

export function opportunityFingerprint(opportunity: Opportunity): string {
  const total = opportunity.totalAmountCents;
  return visibleFingerprint({
    id: opportunity.id,
    risk: opportunity.risk,
    annualReturnPct: opportunity.annualReturnPct,
    fundedPct: total > 0 ? (opportunity.fundedAmountCents / total) * 100 : 0,
  });
}

export function rowRisk(row: OpportunityRow): RiskGrade {
  return row.protectedCapital ? "PROTEGIDA" : (row.risk ?? "E");
}

function minimumReturnFor(config: MonitorConfig, risk: RiskGrade): number {
  return risk === "PROTEGIDA"
    ? (config.minimumProtectedAnnualReturnPct ?? config.minimumAnnualReturnPct)
    : config.minimumAnnualReturnPct;
}

/** The deepest return worth walking to, across every risk band allowed. */
function walkFloor(config: MonitorConfig): number {
  const floors = config.allowedRisks.map((risk) =>
    minimumReturnFor(config, risk),
  );
  return floors.length === 0
    ? config.minimumAnnualReturnPct
    : Math.min(...floors);
}

export class PrestamypeClient implements OpportunitySource {
  private readonly launcher: BrowserLauncher;
  private readonly now: () => number;
  private readonly deadlineMs: number;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private browser: BrowserLike | null = null;
  private context: BrowserContextLike | null = null;
  private page: PageLike | null = null;
  private closed = false;
  private initialization: Promise<PageLike> | null = null;
  private closePromise: Promise<void> | null = null;
  private operationTail: Promise<void> = Promise.resolve();
  private resourcesClosePromise: Promise<void> | null = null;
  private cleanupScheduled = false;
  private scanDeadline: number | null = null;
  private observedBalanceCents: number | null = null;
  private sessionTokens: string | null;
  private readonly requestCounts = new Map<string, number>();
  constructor(private readonly options: PrestamypeClientOptions) {
    this.launcher = options.launcher ?? productionLauncher;
    const { cookies } = options.storageState as { cookies?: unknown };
    this.sessionTokens = sessionTokens(Array.isArray(cookies) ? cookies : []);
    this.now = options.now ?? Date.now;
    this.deadlineMs = options.deadlineMs ?? 25_000;
    this.sleep =
      options.sleep ??
      ((milliseconds) =>
        new Promise((resolve) => setTimeout(resolve, milliseconds)));
  }

  beginScan(): void {
    if (this.closed)
      throw new PageStructureError("UNSUPPORTED_VALUE", "clientState");
    this.scanDeadline = this.now() + this.deadlineMs;
  }

  availableBalanceCents(): number | null {
    return this.observedBalanceCents;
  }

  private currentScanDeadline(): number {
    this.scanDeadline ??= this.now() + this.deadlineMs;
    return this.scanDeadline;
  }

  async getPortfolio(): Promise<PortfolioSnapshot> {
    const deadline = this.currentScanDeadline();
    const release = await this.acquireOperation(deadline);
    try {
      const page = await this.getPage(deadline);
      await this.navigate(page, PORTFOLIO_PATH, deadline);
      await this.assertAuthenticated(page, deadline);
      // A table that never rendered parses as an empty portfolio, and an empty
      // portfolio reads as no exposure to anybody: concentration would be scored
      // against holdings that were merely unread, and it is worth five points.
      // Failing costs this one scan, and the next tick is three minutes away.
      if (!(await this.waitForRows(page, deadline)))
        throw new Error("The portfolio table did not render");
      // The pager renders after the rows. Read before it, a full first page
      // passes for the whole portfolio: on 2026-12-28, 10 holdings out of 13.
      const firstPage = await this.withDeadline(page.content(), deadline);
      if (parsePortfolioRows(firstPage).length >= PORTFOLIO_PAGE_ROWS)
        await this.waitForContent(
          page,
          "portfolio-pager",
          (html) => parsePager(load(html)) !== null,
          deadline,
          8_000,
        );

      const exposureByParty: Record<string, number> = {};
      const collectionConflicts: CollectionConflict[] = [];
      let activeTotalCents = 0;
      let rowsSeen = 0;

      for (let page_ = 1; page_ <= MAX_PAGES; page_ += 1) {
        const html = await this.withDeadline(page.content(), deadline);
        for (const row of parsePortfolioRows(html)) {
          rowsSeen += 1;
          const party = normalizeLegalName(row.legalName);
          if (ACTIVE_PORTFOLIO_STATES.test(row.state)) {
            activeTotalCents += row.investedAmountCents;
            exposureByParty[party] =
              (exposureByParty[party] ?? 0) + row.investedAmountCents;
          }
          if (row.collectionStage !== null) {
            collectionConflicts.push({
              party: { legalName: row.legalName, taxId: null },
              state: row.state,
              stage: row.collectionStage,
            });
          }
        }
        if (!(await this.goToNextPage(page, html, deadline))) break;
      }

      console.info(
        "Portfolio scanned",
        JSON.stringify({
          rows: rowsSeen,
          parties: Object.keys(exposureByParty).length,
          activeTotalCents,
          collectionConflicts: collectionConflicts.length,
        }),
      );
      return {
        // Only the detail panel renders the balance; the monitor folds in what
        // the opportunity scan observes.
        availableBalanceCents: this.observedBalanceCents,
        activeTotalCents: rowsSeen === 0 ? null : activeTotalCents,
        exposureByParty,
        ...(collectionConflicts.length === 0 ? {} : { collectionConflicts }),
      };
    } catch (error) {
      this.closeOnDeadline(error);
      throw error;
    } finally {
      release();
    }
  }

  async listEligibleOpportunities(
    config: MonitorConfig,
    knownFingerprints: Readonly<Record<string, OpportunityFingerprintRecord>>,
    detailPolicy?: OpportunityDetailPolicy,
  ): Promise<Opportunity[]> {
    const deadline = this.currentScanDeadline();
    const release = await this.acquireOperation(deadline);
    try {
      return await this.scanOpportunities(
        config,
        knownFingerprints,
        deadline,
        detailPolicy,
      );
    } catch (error) {
      this.closeOnDeadline(error);
      throw error;
    } finally {
      release();
    }
  }

  private async scanOpportunities(
    config: MonitorConfig,
    knownFingerprints: Readonly<Record<string, OpportunityFingerprintRecord>>,
    deadline: number,
    detailPolicy?: OpportunityDetailPolicy,
  ): Promise<Opportunity[]> {
    let page = await this.getPage(deadline);
    await this.navigate(page, OPPORTUNITIES_PATH, deadline);
    await this.step("authenticate", () =>
      this.assertAuthenticated(page, deadline),
    );
    // Dismiss first-investment/campaign overlays before waiting for Vue's
    // opportunity request. If the sort control is absent while the overlay is
    // blocking the board, sortByHighestReturn intentionally degrades to the
    // default order and never reaches safeClick(), so the overlay would remain
    // open for both table waits.
    await this.step("dismiss-overlays", () =>
      this.dismissOverlay(page, deadline),
    );
    const reopenBoard = async (): Promise<void> => {
      page = await this.freshPage(deadline);
      await this.navigate(page, OPPORTUNITIES_PATH, deadline);
      await this.assertAuthenticated(page, deadline);
      await this.dismissOverlay(page, deadline);
    };
    if (
      !(await this.step("wait-rows", () =>
        this.waitForOpportunityRows(page, deadline),
      ))
    ) {
      // About one load in a hundred never finishes booting the SPA: the route's
      // lazy chunks are not even requested. A second navigation recovers it,
      // and pausing the monitor for it would need a manual /recuperar.
      console.warn(
        "Opportunity table did not render; reopening the board once",
      );
      await this.step("reload-opportunities", reopenBoard);
      if (
        !(await this.step("wait-reloaded-rows", () =>
          this.waitForOpportunityRows(page, deadline),
        ))
      )
        throw await this.boardNotRendered(page, deadline);
    }
    let sortedByReturn = await this.step("sort", () =>
      this.sortByHighestReturn(page, deadline),
    );
    let sortedRendered = await this.step("wait-sorted-rows", () =>
      this.waitForOpportunityRows(page, deadline),
    );
    if (
      !sortedRendered &&
      (await this.acceptStuckSortedTable(page, deadline))
    ) {
      // Whether those rows are in return order is unknown, so walk them as
      // the reload fallback below does: no cutoff on returns.
      sortedByReturn = false;
      sortedRendered = true;
    }
    if (!sortedRendered) {
      // Selecting a sort option can make the SPA issue a fresh data request.
      // If that request leaves the table in its loading state, reopen the
      // opportunities route once and scan its default order instead. The
      // cutoff below is disabled in that fallback so an unsorted page can
      // never hide valid opportunities on a later page.
      console.warn(
        "Sorted opportunity table did not render; reopening the board once",
      );
      await this.step("reload-opportunities", reopenBoard);
      sortedByReturn = false;
      if (
        !(await this.step("wait-reloaded-rows", () =>
          this.waitForOpportunityRows(page, deadline),
        ))
      )
        throw await this.boardNotRendered(page, deadline);
    }

    const floor = walkFloor(config);
    const currencies = config.allowedCurrencies;
    const results: Opportunity[] = [];
    let scanned = 0;
    let skippedUnchanged = 0;
    let deferredForBudget = 0;
    let deferredForPanel = 0;
    const detailCounts = { investTabs: 0, debtorTabs: 0, supplierTabs: 0 };
    let exhausted = false;
    const seenThisScan = new Set<string>();

    const pageLimit = sortedByReturn ? MAX_PAGES : MAX_UNSORTED_PAGES;
    const pagingDeadline = deadline - PAGING_RESERVE_MS;
    // On 2026-12-02 a scan ran out of time on its way to page seven and threw
    // away the six it had read. Any other error still fails the scan.
    const stopPaging = (error: unknown, pageNumber: number): void => {
      if (!(error instanceof ScanDeadlineError)) throw error;
      console.warn(
        "Out of time for further pages; keeping the pages already read",
        JSON.stringify({ page: pageNumber }),
      );
    };
    for (
      let pageNumber = 1;
      pageNumber <= pageLimit && !exhausted;
      pageNumber += 1
    ) {
      // Page one is the scan itself: running out of time there is a failure.
      const readDeadline = pageNumber === 1 ? deadline : pagingDeadline;
      let html: string;
      let rows: OpportunityRow[];
      try {
        html = await this.withDeadline(page.content(), readDeadline);
        rows = await this.hydrateOpportunityReturns(
          page,
          parseOpportunityRows(html),
          readDeadline,
        );
      } catch (error) {
        if (pageNumber === 1) throw error;
        stopPaging(error, pageNumber);
        break;
      }
      const candidates: Array<{
        index: number;
        row: OpportunityRow;
        id: string;
      }> = [];
      for (const [index, row] of rows.entries()) {
        // A page shown under a stuck loading row still lists the previous
        // page's rows next to its own; read each auction once per scan.
        const seenKey = opportunityRowKey(row);
        if (seenThisScan.has(seenKey)) continue;
        seenThisScan.add(seenKey);
        scanned += 1;
        // Shadow-rendered return badges can be absent from light DOM. Keep
        // those rows in the candidate stream so openAndParseDetail can read
        // the authoritative value from the Invertir panel; only a verified
        // value participates in the sorted-page cutoff.
        const returnKnown = row.annualReturnPct > 0;
        if (sortedByReturn && returnKnown && row.annualReturnPct < floor) {
          exhausted = true;
          break;
        }
        const risk = rowRisk(row);
        if (
          !config.allowedRisks.includes(risk) ||
          !currencies.includes(row.currency) ||
          (returnKnown && row.annualReturnPct < minimumReturnFor(config, risk))
        )
          continue;

        const id = opportunityRowKey(row);
        if (this.isUnchanged(row, id, knownFingerprints)) {
          skippedUnchanged += 1;
          continue;
        }
        candidates.push({ index, row, id });
      }
      candidates.sort(
        (a, b) =>
          Number(knownFingerprints[b.id]?.detailIncomplete === true) -
          Number(knownFingerprints[a.id]?.detailIncomplete === true),
      );
      let panelFailures = 0;
      for (const [position, { index, row, id }] of candidates.entries()) {
        if (panelFailures >= PANEL_FAILURES_PER_PAGE) {
          // Not marked seen: the next scan opens these rows again.
          deferredForPanel += candidates.length - position;
          console.warn(
            "Panels keep failing on this page; leaving its other rows for a later scan",
            JSON.stringify({
              page: pageNumber,
              deferred: candidates.length - position,
            }),
          );
          break;
        }
        if (!this.hasDetailBudget(deadline)) {
          deferredForBudget += 1;
          exhausted = true;
          break;
        }
        try {
          results.push(
            await this.openAndParseDetail(
              page,
              row,
              index,
              id,
              deadline,
              detailCounts,
              detailPolicy,
            ),
          );
          panelFailures = 0;
        } catch (error) {
          if (error instanceof ScanDeadlineError) {
            deferredForBudget += 1;
            exhausted = true;
            break;
          }
          const recoverableDetailError =
            (error instanceof Error && error.name === "TimeoutError") ||
            (error instanceof PageStructureError &&
              /^(interaction\.row|panel(?:\.|$))/u.test(error.field));
          if (!recoverableDetailError) throw error;
          if (
            error instanceof PageStructureError &&
            /^panel(?:\.|$)/u.test(error.field)
          )
            panelFailures += 1;
          // A single row can re-render between the table snapshot and the
          // click. Detail is enrichment, not a reason to pause all monitoring;
          // keep scanning the remaining rows and report only a sanitized cause.
          console.warn(
            "Skipping opportunity detail",
            JSON.stringify({
              row: index,
              code:
                error instanceof PageStructureError
                  ? error.code
                  : error instanceof Error
                    ? error.name
                    : "unknown",
              // Only the fixed interaction/panel field names reach this branch.
              ...(error instanceof PageStructureError
                ? { field: error.field }
                : {}),
            }),
          );
        }
      }
      // No page past the limit is read, so do not wait for one to load.
      if (exhausted || pageNumber === pageLimit) break;
      try {
        if (
          !(await this.goToNextPage(page, html, pagingDeadline, {
            partialOk: true,
          }))
        )
          break;
      } catch (error) {
        stopPaging(error, pageNumber + 1);
        break;
      }
    }

    console.info(
      "Opportunities scanned",
      JSON.stringify({
        scanned,
        skippedUnchanged,
        deferredForBudget,
        deferredForPanel,
        detailed: results.length,
        ...detailCounts,
        floor,
      }),
    );
    return results;
  }

  private async hydrateOpportunityReturns(
    page: PageLike,
    rows: readonly OpportunityRow[],
    deadline: number,
  ): Promise<OpportunityRow[]> {
    const renderedRows = page.locator(LIVE_SELECTORS.dataRow);
    const count =
      renderedRows.count === undefined
        ? rows.length
        : await this.withDeadline(renderedRows.count(), deadline);
    const hydrated: OpportunityRow[] = [];
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]!;
      const rendered = index < count ? renderedRows.nth?.(index) : undefined;
      const cell = rendered?.locator?.("td")?.nth?.(4);
      if (cell === undefined) {
        hydrated.push(row);
        continue;
      }
      let raw: string;
      try {
        raw =
          (await this.withDeadline(
            cell.textContent({ timeout: RETURN_CELL_TIMEOUT_MS }),
            Math.min(deadline, this.now() + RETURN_CELL_TIMEOUT_MS),
          )) ?? "";
      } catch (error) {
        if (error instanceof ScanDeadlineError && this.now() >= deadline)
          throw error;
        // 2026-12-02 a stuck table re-rendered between the snapshot and this
        // read, so row 20 vanished and its 12 s wait failed the whole scan.
        // The parsed values stand; any return they lack is read from the panel.
        console.warn(
          "Return cell vanished while reading the table; keeping parsed rows",
          JSON.stringify({ row: index, rendered: count, parsed: rows.length }),
        );
        hydrated.push(...rows.slice(index));
        break;
      }
      try {
        const annualReturnPct = parsePercentage(raw, "annualReturnPct");
        hydrated.push({ ...row, annualReturnPct });
      } catch {
        hydrated.push(row);
      }
    }
    return hydrated;
  }

  private hasDetailBudget(deadline: number): boolean {
    const reserve = Math.min(
      MAX_DETAIL_START_RESERVE_MS,
      Math.max(5_000, Math.floor(this.deadlineMs / 3)),
    );
    return deadline - this.now() >= reserve;
  }

  private isUnchanged(
    row: OpportunityRow,
    id: string,
    knownFingerprints: Readonly<Record<string, OpportunityFingerprintRecord>>,
  ): boolean {
    const known = knownFingerprints[id];
    if (known === undefined) return false;
    // An auction that already sent its one message has nothing left to tell us,
    // however much its funding moves afterwards: a second message is impossible
    // by construction, so its panel never needs opening again.
    if (known.alerted === true) return true;
    // A row whose optional detail tabs were not loaded is never final, even
    // when its visible table fingerprint is unchanged. Revisit it next cycle
    // so missing history can be filled without requiring a manual scan.
    if (known.detailIncomplete === true) return false;
    // Otherwise the table settles it. It carries the risk, the return, the
    // amount and the funded share, so whatever could change a verdict shows up
    // here, and a row that hashes the same is the row already held.
    //
    // A periodic refresh used to reopen the panel regardless, which at a
    // three-minute cadence re-read every eligible auction every five scans. It
    // accounted for nearly all of the 109 panels opened across 60 scans, at
    // about three seconds each, and could only ever re-confirm a verdict that
    // was already delivered or already below the threshold.
    const unchanged =
      known.visibleFingerprint === opportunityRowFingerprint(row);
    if (!unchanged)
      // Only the fingerprint's own inputs, which are table values and carry no
      // identity. Comparing two scans' lines shows which input keeps moving.
      console.info(
        "Row fingerprint moved",
        JSON.stringify({
          id: id.slice(0, 8),
          risk: rowRisk(row),
          annualReturnPct: row.annualReturnPct,
          fundedPct: Math.round(row.fundedPct),
        }),
      );
    return unchanged;
  }

  private async openAndParseDetail(
    page: PageLike,
    row: OpportunityRow,
    index: number,
    id: string,
    deadline: number,
    detailCounts: {
      investTabs: number;
      debtorTabs: number;
      supplierTabs: number;
    },
    detailPolicy?: OpportunityDetailPolicy,
  ): Promise<Opportunity> {
    await this.openRowPanel(page, row, index, deadline);
    try {
      await this.assertAuthenticated(page, deadline);
      const panel = parseOpportunityPanel(
        await this.withDeadline(page.content(), deadline),
      );
      detailCounts.investTabs += 1;
      if (panel.availableBalanceCents !== null)
        this.observedBalanceCents = panel.availableBalanceCents;

      const unavailable = { history: null, profile: null };
      let opportunity = toOpportunity(id, row, panel, unavailable, unavailable);
      if (detailPolicy !== undefined && !detailPolicy.needsDebtor(opportunity))
        return opportunity;

      const debtor = await this.readPartyTab(page, "Deudor", deadline);
      detailCounts.debtorTabs += 1;
      opportunity = toOpportunity(id, row, panel, debtor, unavailable);
      if (
        detailPolicy !== undefined &&
        !detailPolicy.needsSupplier(opportunity)
      )
        return opportunity;

      const supplier = await this.readPartyTab(page, "Proveedor", deadline);
      detailCounts.supplierTabs += 1;
      if (
        debtor.history?.averageDelayDays !== undefined &&
        debtor.history?.averageDelayDays !== null &&
        debtor.history.averageDelayDays > 365
      )
        console.warn(
          "Implausible average delay",
          JSON.stringify({
            auctionCode: panel.auctionCode,
            averageDelayDays: debtor.history.averageDelayDays,
          }),
        );

      return toOpportunity(id, row, panel, debtor, supplier);
    } finally {
      await this.closePanel(page, deadline);
    }
  }

  private async readPartyTab(
    page: PageLike,
    label: "Deudor" | "Proveedor",
    deadline: number,
  ): Promise<{
    history: PaymentHistory | null;
    profile: ReturnType<typeof parsePartyProfile>;
  }> {
    const opened = await this.openPanelTab(page, label, deadline);
    if (!opened) return { history: null, profile: null };
    // The tab's cards arrive on their own request too. A tab that never fills
    // costs this party its history, not the whole opportunity.
    const html = await this.waitForContent(
      page,
      `tab:${label}`,
      (content) => parsePartyHistory(content) !== null,
      deadline,
      8_000,
    );
    if (html === null) return { history: null, profile: null };
    return {
      history: parsePartyHistory(html),
      profile: parsePartyProfile(html),
    };
  }

  // ------------------------------------------------------------ interactions
  private async safeClick(
    locator: LocatorLike,
    purpose: string,
    deadline: number,
    force = false,
    timeout?: number,
  ): Promise<void> {
    this.ensureDeadline(deadline);
    if (purpose !== "overlay.close" && this.page !== null) {
      await this.dismissOverlay(this.page, deadline);
    }
    // Visibility first: it is a non-waiting check, while textContent auto-waits
    // for the full locator timeout on an element that may not exist at all.
    if (!(await this.withDeadline(locator.isVisible(), deadline)))
      throw new PageStructureError("MISSING_FIELD", `interaction.${purpose}`);
    const limit = timeout === undefined ? {} : { timeout };
    const label = await this.withDeadline(locator.textContent(limit), deadline);
    assertAllowedInteraction({ kind: "click", name: label ?? "" });
    await this.withDeadline(
      locator.click(force ? { force: true, ...limit } : limit),
      deadline,
    );
  }

  /** The overlay's text; throws for the screens only a person may answer. */
  private async readDismissibleOverlay(
    modal: LocatorLike,
    deadline: number,
  ): Promise<string> {
    const text = (
      (await this.withDeadline(modal.textContent(), deadline)) ?? ""
    )
      .normalize("NFD")
      .replace(/\p{M}/gu, "");
    // A campaign may mention investing; only authentication/consent screens
    // require manual intervention. Never click their confirm/accept controls.
    if (
      /captcha|verifica.{0,30}(identidad|humano)|codigo de verificacion/iu.test(
        text,
      )
    )
      throw new SessionChallengeError();
    if (/sesion.{0,20}(expir|caduc)|inicia.{0,10}sesion/iu.test(text))
      throw new SessionExpiredError();
    if (
      /acept[ae][rs]?.{0,50}(terminos|condiciones|contrato)|firma.{0,25}contrato/iu.test(
        text,
      )
    )
      throw new PageStructureError(
        "UNSUPPORTED_VALUE",
        "overlay.manual-consent",
      );
    return text;
  }

  /** Whether the overlay left, or showed a way to close it, within the grace. */
  private async overlaySettled(
    modal: LocatorLike,
    icon: LocatorLike,
    close: LocatorLike,
    deadline: number,
  ): Promise<boolean> {
    for (let poll = 0; poll < OVERLAY_GRACE_POLLS; poll += 1) {
      // Optional panel tabs click with a deadline of their own, barely longer
      // than this grace; running into it would end the whole walk.
      if (deadline - this.now() < 4 * OVERLAY_GRACE_POLL_MS) return false;
      await this.withDeadline(this.sleep(OVERLAY_GRACE_POLL_MS), deadline);
      if (
        !(await this.withDeadline(modal.isVisible(), deadline)) ||
        (await this.withDeadline(icon.isVisible(), deadline)) ||
        (await this.withDeadline(close.isVisible(), deadline))
      )
        return true;
    }
    return false;
  }

  /** Best effort: what the pop-up says and which controls it offers. */
  private async logUnclosableOverlay(
    page: PageLike,
    selector: string,
    modal: LocatorLike,
    deadline: number,
  ): Promise<void> {
    const limit = Math.min(deadline, this.now() + 1_000);
    const safe = (value: string | null): string =>
      redactSensitiveText(value ?? "")
        .replace(/\s+/gu, " ")
        .replace(/\d/gu, "#")
        .trim();
    let text = "";
    const controls: string[] = [];
    try {
      text = safe(await this.withDeadline(modal.textContent(), limit));
      const found = page.locator(
        `${selector} :is(button, [role="button"], a, i, svg)`,
      );
      const count =
        found.count === undefined
          ? 0
          : await this.withDeadline(found.count(), limit);
      for (let index = 0; index < Math.min(count, 8); index += 1) {
        const control = found.nth?.(index);
        if (control?.evaluate === undefined) break;
        const attributes = await this.withDeadline(
          control.evaluate(
            (element) =>
              `${element.getAttribute("class") ?? ""} ${element.getAttribute("aria-label") ?? ""}`,
            "",
          ),
          limit,
        );
        const label = await this.withDeadline(control.textContent(), limit);
        controls.push(`${safe(label)} [${safe(attributes)}]`.slice(0, 80));
      }
    } catch {
      // Log what was read; the caller reports the pop-up itself.
    }
    console.warn(
      "Pop-up without a recognisable close control",
      JSON.stringify({ selector, text: text.slice(0, 300), controls }),
    );
  }

  private async dismissOverlay(
    page: PageLike,
    deadline: number,
  ): Promise<void> {
    const overlaySelectors = [
      ".generic-modal-overlay:visible",
      '[role="dialog"][aria-modal="true"]:visible',
      "dialog[open]:visible",
    ] as const;
    const visibleSelector = `:is(${overlaySelectors.join(", ")})`;
    let waited = false;
    for (let dismissed = 0; dismissed < 4; dismissed += 1) {
      let selector = "";
      let modal: LocatorLike | null = null;
      // A campaign may contain an aria-modal dialog inside its full-screen
      // overlay. The outer node owns the backdrop close handler; selecting the
      // last match from a union sometimes chose the inert inner dialog.
      for (const candidateSelector of overlaySelectors) {
        const candidates = page.locator(candidateSelector);
        let candidate = candidates.first?.() ?? candidates;
        if (candidates.count !== undefined && candidates.nth !== undefined) {
          const count = await this.withDeadline(candidates.count(), deadline);
          if (count === 0) continue;
          candidate = candidates.nth(count - 1);
        }
        if (!(await this.withDeadline(candidate.isVisible(), deadline)))
          continue;
        selector = candidateSelector;
        modal = candidate;
        break;
      }
      if (modal === null) return;
      const text = await this.readDismissibleOverlay(modal, deadline);
      // The live page puts an <i class="icon-close"> over its button hitbox.
      // Force the containing close button so the overlay cannot intercept it.
      const icon =
        page.locator(`${selector} i.icon-close`).first?.() ??
        page.locator(`${selector} i.icon-close`);
      const closeSelector = `${selector} :is(button, [role="button"]):visible:is(:has(i.icon-close), [aria-label="Cerrar" i], [aria-label="Close" i], :text-is("Cerrar"), :text-is("Ahora no"), :text-is("Close"), :text-is("\u00d7"), :text-is("X"))`;
      const close =
        page.locator(closeSelector).first?.() ?? page.locator(closeSelector);
      if (await this.withDeadline(icon.isVisible(), deadline)) {
        // Campaign overlays are dismissible by clicking their backdrop. This
        // is more reliable than the nested icon, which can be covered by the
        // overlay itself even when Playwright reports it as visible.
        await this.withDeadline(
          modal.click({ force: true, position: { x: 4, y: 4 } }),
          deadline,
        );
        // A few variants ignore backdrop clicks; force the containing close
        // button as a second attempt before declaring the overlay stuck.
        if (await this.withDeadline(modal.isVisible(), deadline)) {
          // The campaign's Vue handler listens on the overlay itself. A
          // dispatched click preserves that target even when Chromium's hit
          // testing says the overlay covers the pointer coordinate.
          if (modal.dispatchEvent !== undefined) {
            try {
              await this.withDeadline(modal.dispatchEvent("click"), deadline);
            } catch {
              // Continue to the close-button fallback below.
            }
          }
        }
        if (await this.withDeadline(modal.isVisible(), deadline)) {
          try {
            await this.withDeadline(close.click({ force: true }), deadline);
          } catch {
            // A missing wrapper is handled by the icon fallback below.
          }
          // A successful click is not proof of dismissal. Some campaigns bind
          // their handler to the icon only, leaving its wrapper inert.
          if (await this.withDeadline(modal.isVisible(), deadline)) {
            try {
              await this.withDeadline(icon.click({ force: true }), deadline);
            } catch {
              // Leave the normal disappearance check below to report a precise
              // PageStructureError if neither dismissal path worked.
            }
          }
        }
      } else {
        if (!(await this.withDeadline(close.isVisible(), deadline))) {
          if (
            !waited &&
            (await this.overlaySettled(modal, icon, close, deadline))
          ) {
            // Look again from the start, its text included, at no cost to the
            // number of pop-ups this call may dismiss.
            waited = true;
            dismissed -= 1;
            continue;
          }
          // A captcha or consent text may have loaded in the meantime.
          await this.readDismissibleOverlay(modal, deadline);
          await this.logUnclosableOverlay(page, selector, modal, deadline);
          throw new UnclosableOverlayError();
        }
        await this.safeClick(close, "overlay.close", deadline);
      }
      // Do not use locator.evaluate here. Campaigns frequently re-render the
      // overlay immediately after a click; Playwright then waits for the old
      // locator to become attached and consumes the whole scan budget. Re-read
      // a fresh locator and retry the harmless backdrop click instead.
      let stillVisible = await this.withDeadline(modal.isVisible(), deadline);
      for (const position of [
        { x: 4, y: 4 },
        { x: 12, y: 12 },
      ]) {
        if (!stillVisible) break;
        try {
          await this.withDeadline(
            modal.click({ force: true, position }),
            deadline,
          );
        } catch {
          // A detached campaign node is already effectively dismissed.
        }
        const fresh = page.locator(selector);
        stillVisible = await this.withDeadline(
          (fresh.first?.() ?? fresh).isVisible(),
          deadline,
        );
        if (!stillVisible) break;
        await this.withDeadline(this.sleep(100), deadline);
      }
      if (stillVisible) {
        // Some campaign variants keep a transparent wrapper visible even after
        // their content is gone. A final body click clears the pointer trap;
        // if the wrapper still reports visible, treat it as non-blocking rather
        // than pausing the monitor (authentication/consent overlays already
        // returned above as hard failures).
        try {
          await this.withDeadline(
            page
              .locator("body")
              .click({ force: true, position: { x: 1, y: 1 } }),
            deadline,
          );
        } catch {
          // Best effort only; the next interaction remains force-clicked.
        }
        const fresh = page.locator(selector);
        stillVisible = await this.withDeadline(
          (fresh.first?.() ?? fresh).isVisible(),
          deadline,
        );
        // If a known marketing campaign has no working application handler,
        // remove only that verified generic overlay. Challenge and consent
        // screens were rejected above, before this fallback can run.
        if (
          stillVisible &&
          selector === ".generic-modal-overlay:visible" &&
          /conoce una nueva oportunidad/iu.test(text) &&
          modal.evaluate !== undefined
        ) {
          await this.withDeadline(
            modal.evaluate((element) => element.remove(), ""),
            deadline,
          );
          stillVisible = await this.withDeadline(modal.isVisible(), deadline);
        }
        if (stillVisible)
          console.warn(
            "Dismissible overlay remains visible; continuing safely",
          );
      }
      console.info("Dismissible overlay closed");
    }
    const remaining = page.locator(visibleSelector);
    if (
      await this.withDeadline(
        (remaining.first?.() ?? remaining).isVisible(),
        deadline,
      )
    )
      console.warn("Non-blocking overlay remains; continuing scan");
  }

  /**
   * Polls the rendered page until `ready` accepts it, or the budget runs out.
   *
   * Everything on this site arrives after the navigation resolves: the tables,
   * the slide-over panel and each of its tabs. Playwright's own waiting is not
   * usable here because `isVisible` never waits and `textContent` waits for the
   * full locator timeout, so both turn a slow page into a failed scan. Running
   * out of budget returns null and is the caller's problem, never an error.
   */
  private async waitForContent(
    ...args: Parameters<PrestamypeClient["pollContent"]>
  ): Promise<string | null> {
    try {
      return await this.pollContent(...args);
    } finally {
      await this.keepRenewedSession();
    }
  }

  private async pollContent(
    page: PageLike,
    label: string,
    ready: (html: string) => boolean,
    deadline: number,
    budgetMs: number,
    describe?: (html: string) => object,
  ): Promise<string | null> {
    const limit = Math.min(deadline, this.now() + budgetMs);
    const started = this.now();
    let last: string | null = null;
    const outOfBudget = (): null => {
      console.warn(
        "Wait budget ran out",
        JSON.stringify({
          waitingFor: label,
          waitedMs: this.now() - started,
          ...(last !== null && describe !== undefined
            ? { state: describe(last) }
            : {}),
        }),
      );
      this.logRequestSummary(`timeout:${label}`);
      return null;
    };
    // The races below are timed against this wait's own budget, so losing one
    // while the scan still has time left is the budget running out, not the
    // scan deadline: a page busy re-rendering can sit on content() past it.
    const budgetOnly = (error: unknown): boolean =>
      error instanceof ScanDeadlineError && this.now() < deadline;
    for (;;) {
      const remaining = limit - this.now();
      if (remaining <= 0) return outOfBudget();
      let html: string | null;
      try {
        html = await this.readContent(page, limit);
      } catch (error) {
        if (!budgetOnly(error)) throw error;
        return outOfBudget();
      }
      this.assertNotLogin(page);
      last = html ?? last;
      if (html !== null && ready(html)) {
        console.info(
          "Ready",
          JSON.stringify({
            waitingFor: label,
            waitedMs: this.now() - started,
            bytes: html.length,
          }),
        );
        this.logRequestSummary(`ready:${label}`);
        return html;
      }
      try {
        await this.withDeadline(
          this.sleep(Math.min(250, remaining)),
          limit + 50,
        );
      } catch (error) {
        if (!budgetOnly(error)) throw error;
        return outOfBudget();
      }
    }
  }

  /**
   * What to throw once a reopened board still has no readable rows.
   *
   * Rows on screen that no longer parse mean the markup changed, which needs a
   * person and is worth pausing for. Anything else is a board that did not
   * finish loading, and the next tick gets a fresh attempt at it.
   */
  private async boardNotRendered(
    page: PageLike,
    deadline: number,
  ): Promise<Error> {
    const unrendered = new Error("The opportunities table did not render");
    let html: string;
    try {
      html = await this.withDeadline(
        page.content(),
        Math.min(deadline, this.now() + 2_000),
      );
    } catch (error) {
      if (!(error instanceof ScanDeadlineError) || this.now() >= deadline)
        throw error;
      return unrendered;
    }
    const state = describeOpportunityTable(html);
    if (state.dataRows > 0 && state.loadingRows === 0)
      return new PageStructureError("MISSING_FIELD", "opportunitiesTable");
    // The pager only counts auctions once they have arrived, so a settled board
    // that lists some and shows none we recognise has changed its rows.
    if (
      state.dataRows === 0 &&
      state.loadingRows === 0 &&
      (state.listed ?? 0) > 0
    )
      return new PageStructureError("MISSING_FIELD", "opportunitiesTable.rows");
    return unrendered;
  }

  /**
   * After sorting, the board often keeps its loading row for good with the
   * old and new rows rendered together (on 2026-12-01, 7 scans in 9). Reopening
   * the board cost 20-40 s closing the stuck tab and left budget for one page;
   * the rows on screen are usable as they are.
   */
  private async acceptStuckSortedTable(
    page: PageLike,
    deadline: number,
  ): Promise<boolean> {
    let html: string;
    try {
      html = await this.withDeadline(
        page.content(),
        Math.min(deadline, this.now() + 2_000),
      );
    } catch (error) {
      if (!(error instanceof ScanDeadlineError) || this.now() >= deadline)
        throw error;
      return false;
    }
    const state = describeOpportunityTable(html);
    if (state.loadingRows === 0 || safeParseRows(html).length === 0)
      return false;
    console.warn(
      "Sorted table stuck under its loading row; scanning it unsorted",
      JSON.stringify(state),
    );
    return true;
  }

  /** False when the budget ran out with the table still unrendered. */
  private async waitForRows(
    page: PageLike,
    deadline: number,
  ): Promise<boolean> {
    return (
      (await this.waitForContent(
        page,
        "table",
        (html) => !isOpportunityTableLoading(html),
        deadline,
        12_000,
      )) !== null
    );
  }

  private async waitForOpportunityRows(
    page: PageLike,
    deadline: number,
  ): Promise<boolean> {
    return (
      (await this.waitForContent(
        page,
        "table",
        isOpportunityTableReady,
        deadline,
        12_000,
        describeOpportunityTable,
      )) !== null
    );
  }

  private async sortByHighestReturn(
    page: PageLike,
    deadline: number,
  ): Promise<boolean> {
    const trigger = page.locator(
      ".multi-select.select-sort .multi-select-trigger",
    );
    // isVisible does not auto-wait but textContent does, so the check has to
    // come first: asking a missing element for its text blocks for the whole
    // locator timeout and fails the scan instead of degrading it.
    if (!(await this.withDeadline(trigger.isVisible(), deadline))) {
      console.warn("Sort control not rendered; scanning in the default order");
      return false;
    }
    const current =
      (await this.withDeadline(trigger.textContent(), deadline)) ?? "";
    if (/retorno\s+mayor/iu.test(current)) return true;
    await this.safeClick(trigger, "sort.open", deadline, true);
    const option = page.locator(
      ".multi-select-dropdown .multi-select-option:has-text('Retorno mayor')",
    );
    if (!(await this.withDeadline(option.isVisible(), deadline))) {
      console.warn("Sort option 'Retorno mayor' not found");
      return false;
    }
    await this.safeClick(option, "sort.select", deadline, true);
    return true;
  }

  private async openRowPanel(
    page: PageLike,
    row: OpportunityRow,
    index: number,
    deadline: number,
  ): Promise<void> {
    const rows = page.locator(LIVE_SELECTORS.dataRow);
    // The board can re-sort between the snapshot and the click, so prefer the
    // row that carries this company's name and fall back to the position only
    // when the name does not single one out.
    const byName = page.locator(
      `${LIVE_SELECTORS.dataRow}:has(${LIVE_SELECTORS.clientCell} ${LIVE_SELECTORS.clientName}:text-is("${escapeSelectorText(row.commercialName)}"))`,
    );
    const named =
      byName.count !== undefined &&
      (await this.withDeadline(byName.count(), deadline)) === 1;
    const target = named ? byName : rows.nth?.(index);
    if (target?.locator === undefined)
      throw new PageStructureError("MISSING_FIELD", "interaction.row");
    const name = target.locator(
      `${LIVE_SELECTORS.clientCell} ${LIVE_SELECTORS.clientName}`,
    );
    await this.safeClick(name, `row.${index}`, deadline, true);
    // The slide-over mounts and then fills itself from a second request, so it
    // is not enough for it to exist: wait until the auction code is rendered,
    // and until it is this row's. The panel closing for the previous row is
    // still in the DOM at this point, complete with its own auction code.
    const html = await this.waitForContent(
      page,
      "panel",
      (content) =>
        isPanelOpen(content) &&
        /C[oó]digo de subasta/iu.test(content) &&
        panelBelongsToRow(content, row),
      deadline,
      8_000,
      (content) => ({
        open: isPanelOpen(content),
        company: panelCompanyName(content),
      }),
    );
    if (html === null) {
      // It may be open all the same, half-filled or with another row's auction,
      // and would take the clicks meant for the board.
      await this.closePanel(page, deadline);
      throw new PageStructureError("MISSING_FIELD", "panel");
    }
  }

  private async openPanelTab(
    page: PageLike,
    label: string,
    deadline: number,
  ): Promise<boolean> {
    // Party tabs are optional enrichment. Keep a slow/non-rendering tab from
    // consuming the entire scan budget reserved for the Invertir panel.
    const tabDeadline = Math.min(deadline, this.now() + 2_500);
    const tab = page.locator(`${LIVE_SELECTORS.panelTab}:has-text('${label}')`);
    if (!(await this.withDeadline(tab.isVisible(), tabDeadline))) {
      console.warn(`Panel tab not available: ${label}`);
      return false;
    }
    try {
      await this.safeClick(tab, `panel.tab.${label}`, tabDeadline);
    } catch (error) {
      // Party tabs are enrichment. A responsive panel can briefly re-render
      // between the visibility check and the click; do not turn that optional
      // tab race into a monitor-wide pause. The required Invertir tab is parsed
      // before this method and remains fail-closed.
      if (
        (error instanceof PageStructureError &&
          error.field === `interaction.panel.tab.${label}`) ||
        error instanceof UnclosableOverlayError ||
        (error instanceof Error && error.name === "TimeoutError")
      ) {
        console.warn(
          "Optional panel tab unavailable",
          JSON.stringify({
            label,
            code: error instanceof PageStructureError ? error.code : error.name,
          }),
        );
        return false;
      }
      throw error;
    }
    return true;
  }

  private async closePanel(page: PageLike, deadline: number): Promise<void> {
    const close = page.locator(
      ".panel-header .icon-close-im, .panel-header button[aria-label='Cerrar']",
    );
    try {
      if (await this.withDeadline(close.isVisible(), deadline)) {
        try {
          await this.safeClick(
            close,
            "panel.close",
            deadline,
            false,
            PANEL_CLOSE_TIMEOUT_MS,
          );
        } catch (error) {
          // Only for a click that could not land: a label the guard refused, or
          // a pop-up in the way, is no reason to click by other means.
          if (
            close.dispatchEvent === undefined ||
            !(error instanceof Error) ||
            !(
              error.name === "TimeoutError" ||
              /outside of the viewport/iu.test(error.message)
            )
          )
            throw error;
          // Now and then the panel never finishes sliding in and its button
          // stays outside the viewport, where no pointer reaches it. Left open
          // it swallows the next clicks on the board, so the event goes to the
          // button itself.
          console.warn(
            "Panel close button out of reach; dispatching the click",
          );
          await this.withDeadline(
            close.dispatchEvent("click", undefined, {
              timeout: PANEL_CLOSE_TIMEOUT_MS,
            }),
            deadline,
          );
        }
        // The slide-over animates out. Clicking the next row while it is still
        // there lands on its overlay, and its content still parses as a panel.
        // The backdrop outlives the content, so wait for that one.
        if (
          (await this.waitForContent(
            page,
            "panel-close",
            isPanelGone,
            deadline,
            3_000,
          )) === null
        )
          console.warn("Panel still open after close; continuing");
      }
    } catch (error) {
      // Cleanup is idempotent: a failed panel load may already have removed
      // the slide-over before finally{} runs. Whatever else goes wrong here, the
      // opportunity is already read: on 2026-12-14 a button outside the viewport
      // failed the whole scan.
      if (endsScan(error)) throw error;
      console.warn(
        "Panel could not be closed; continuing",
        JSON.stringify({
          error: error instanceof Error ? error.name : "unknown",
        }),
      );
    }
  }

  /** Advances the paginator when the current page is exhausted. */
  /**
   * `partialOk` is for the opportunities board: auctions on a page it could
   * not reach are simply read on a later tick, so a stuck pager ends the walk
   * with a warning instead of failing a scan whose earlier pages already
   * counted. The portfolio keeps failing closed: a partial portfolio would
   * understate exposure.
   */
  private async goToNextPage(
    page: PageLike,
    html: string,
    deadline: number,
    { partialOk = false }: { partialOk?: boolean } = {},
  ): Promise<boolean> {
    const $ = load(html);
    const pager = parsePager($);
    if (pager === null || pager.to >= pager.total) return false;
    // Until 2026-12-01 the board had the same .pager as the portfolio. Its new
    // <neo-pagination> went unnoticed, so every scan stopped at page one.
    const next = page.locator(
      $(LIVE_SELECTORS.neoPager).length > 0
        ? LIVE_SELECTORS.neoPagerNext
        : ".pager .next-button button",
    );
    if (!(await this.withDeadline(next.isVisible(), deadline))) {
      if (partialOk) return false;
      throw new Error("A further page of rows could not be opened");
    }
    try {
      // The neo button never settled as "stable" for Playwright's actionability
      // check on the live board and timed out three scans in a row; the sort
      // control already needs the same forced click.
      await this.safeClick(next, "pager.next", deadline, partialOk);
    } catch (error) {
      if (!partialOk || error instanceof ScanDeadlineError) throw error;
      console.warn(
        "Next page could not be opened; keeping the pages already read",
        JSON.stringify({
          error: error instanceof Error ? error.name : "unknown",
          to: pager.to,
          total: pager.total,
        }),
      );
      return false;
    }
    // The pager said there are more rows, so stopping quietly here would report
    // a partial list as if it were the whole of it. Wait for the next range
    // itself: the previous page's rows stay rendered until it arrives.
    //
    // On the board the pager often moves but the table keeps its "loading" row
    // for good, with the new page's rows rendered next to the old ones: on
    // 2026-12-01 most scans stopped at page one waiting for that row to go
    // (logged as from 11, 20 data rows, 1 loading row). After a short grace the
    // board accepts that state as long as it shows rows the previous page did
    // not; the scan loop skips the ones it already read.
    const previousKeys = new Set(
      safeParseRows(html).map((row) => opportunityRowKey(row)),
    );
    const newRows = (current: string): number =>
      safeParseRows(current).filter(
        (row) => !previousKeys.has(opportunityRowKey(row)),
      ).length;
    let started = this.now();
    let stuck = false;
    let lastSeen: string | null = null;
    const waitForNextRange = (budgetMs: number): Promise<string | null> =>
      this.waitForContent(
        page,
        "next-page",
        (current) => {
          lastSeen = current;
          const moved = parsePager(load(current));
          if (moved === null || moved.from <= pager.from) return false;
          if (!isOpportunityTableLoading(current)) return true;
          stuck =
            partialOk &&
            this.now() - started >= STUCK_PAGE_GRACE_MS &&
            newRows(current) > 0;
          return stuck;
        },
        deadline,
        budgetMs,
        (current) => ({
          from: parsePager(load(current))?.from ?? null,
          previousFrom: pager.from,
          newRows: newRows(current),
          ...describeOpportunityTable(current),
        }),
      );
    let advanced = await waitForNextRange(12_000);
    const pagerStayed = (): boolean => {
      if (lastSeen === null) return true;
      const moved = parsePager(load(lastSeen));
      return moved !== null && moved.from <= pager.from;
    };
    if (
      advanced === null &&
      partialOk &&
      pagerStayed() &&
      deadline - this.now() >= NEXT_PAGE_RETRY_MS
    ) {
      // Now and then the pager does not move at all and the table sits on the
      // same rows with nothing loading (twice on 2026-12-01): the click was
      // lost. One more costs little next to losing the remaining pages.
      console.warn(
        "Next page click did not register; clicking once more",
        JSON.stringify({ to: pager.to, total: pager.total }),
      );
      try {
        await this.safeClick(next, "pager.next.retry", deadline, true);
        started = this.now();
        advanced = await waitForNextRange(NEXT_PAGE_RETRY_MS);
      } catch (error) {
        if (error instanceof ScanDeadlineError) throw error;
      }
    }
    if (advanced !== null && stuck)
      console.warn(
        "Next page shown under a stuck loading row; reading its new rows",
        JSON.stringify({
          from: parsePager(load(advanced))?.from ?? null,
          newRows: newRows(advanced),
          ...describeOpportunityTable(advanced),
        }),
      );
    if (advanced === null) {
      if (!partialOk) throw new Error("A further page of rows did not render");
      console.warn(
        "Next page did not render; keeping the pages already read",
        JSON.stringify({ to: pager.to, total: pager.total }),
      );
      return false;
    }
    return true;
  }

  // -------------------------------------------------------------- lifecycle

  async close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise;
    this.closed = true;
    this.closePromise = this.performClose();
    return this.closePromise;
  }

  private async performClose(): Promise<void> {
    const cleanupDeadline = this.now() + 12_000;
    const pending = Promise.allSettled([
      this.operationTail,
      this.initialization ?? Promise.resolve(),
    ]).then(() => undefined);
    try {
      await this.withDeadline(pending, cleanupDeadline);
    } catch (error) {
      if (error instanceof ScanDeadlineError) {
        this.scheduleEventualCleanup();
        return;
      }
      throw error;
    }
    await this.closeResources();
  }

  private async closeResources(): Promise<void> {
    if (this.resourcesClosePromise !== null) return this.resourcesClosePromise;
    const browser = this.browser;
    const context = this.context;
    this.page = null;
    this.context = null;
    this.browser = null;
    this.resourcesClosePromise = (async () => {
      await this.keepRenewedSession(context);
      // Closing the browser closes its contexts and pages with it, so this is
      // the only step worth taking. Closing them separately first was not
      // merely redundant: the context close is what hangs, and abandoning the
      // shutdown there left the browser process behind for the warm container
      // to inherit. Whatever survives the budget is killed outright.
      const started = this.now();
      let unexpected: unknown;
      let closedItself = true;
      if (browser !== null) {
        try {
          await this.withDeadline(
            browser.close(),
            this.now() + CLEANUP_BUDGET_MS,
          );
        } catch (error) {
          closedItself = false;
          const message =
            error instanceof Error ? error.message : String(error);
          if (
            !(error instanceof ScanDeadlineError) &&
            !/context|target.*closed|failed to find context/iu.test(message)
          )
            unexpected = error;
        }
      }
      const reaped = reapBrowserProcesses();
      const detail = JSON.stringify({
        elapsedMs: this.now() - started,
        reaped,
      });
      if (closedItself) console.info("Browser closed", detail);
      else console.warn("Browser had to be killed to close", detail);
      if (unexpected !== undefined) throw unexpected;
    })();
    return this.resourcesClosePromise;
  }
  private async getPage(deadline: number): Promise<PageLike> {
    if (this.closed)
      throw new PageStructureError("UNSUPPORTED_VALUE", "clientState");
    if (this.page !== null) return this.page;
    this.initialization ??= this.initialize();
    const page = await this.withDeadline(this.initialization, deadline);
    if (this.closed)
      throw new PageStructureError("UNSUPPORTED_VALUE", "clientState");
    return page;
  }

  private async initialize(): Promise<PageLike> {
    try {
      this.browser = await this.launcher.launch();
      this.assertInitializationOpen();
      this.context = await this.browser.newContext({
        locale: "es-PE",
        timezoneId: "America/Lima",
        viewport: { width: 1280, height: 720 },
        storageState: this.options.storageState,
      });
      this.assertInitializationOpen();
      this.context.setDefaultTimeout?.(12_000);
      this.page = await this.context.newPage();
      this.assertInitializationOpen();
      await this.preparePage(this.page);
      this.assertInitializationOpen();
      return this.page;
    } catch (error) {
      if (this.closed) await this.closeResources().catch(() => undefined);
      throw error;
    }
  }

  private async preparePage(page: PageLike): Promise<void> {
    page.setDefaultNavigationTimeout(12_000);
    page.setDefaultTimeout?.(12_000);
    // Playwright dismisses unhandled dialogs, and a dismissed beforeunload
    // prompt cancels the navigation that raised it. Leaving is always intended.
    page.on?.("dialog", (dialog) => {
      const leave = dialog.type() === "beforeunload";
      if (leave) console.info("Accepted beforeunload prompt");
      void (leave ? dialog.accept() : dialog.dismiss()).catch(() => undefined);
    });
    await page.addInitScript?.(STILL_PAGE_SCRIPT);
    await page.route("**/*", async (route, request) => {
      const routeDeadline = this.now() + 12_000;
      const blocked = shouldBlockResource(
        request.resourceType(),
        request.url(),
      );
      this.recordRequest(request.url(), request.resourceType(), blocked);
      if (blocked) await this.withDeadline(route.abort(), routeDeadline);
      else await this.withDeadline(route.continue(), routeDeadline);
    });
  }

  /**
   * Replaces the scan's tab with a new one in the same signed-in context.
   *
   * Navigating the stuck tab again timed out in 33 of 45 attempts, and so did
   * a new tab opened while the stuck one stayed alive: on a ~1 vCPU Lambda the
   * wedged board keeps the browser busy enough that the next document never
   * reaches DOMContentLoaded. The stuck tab is closed first, for at most a few
   * seconds, before the new one starts loading.
   */
  private async freshPage(deadline: number): Promise<PageLike> {
    const context = this.context;
    if (context === null || this.closed)
      throw new PageStructureError("UNSUPPORTED_VALUE", "clientState");
    const stale = this.page;
    this.page = null;
    const closeStarted = this.now();
    let staleClosed = stale === null;
    if (stale !== null && stale.close !== undefined) {
      try {
        await this.withDeadline(
          stale.close(),
          Math.min(deadline, this.now() + 3_000),
        );
        staleClosed = true;
      } catch (error) {
        if (this.now() >= deadline) throw error;
      }
    }
    const page = await this.withDeadline(context.newPage(), deadline);
    await this.withDeadline(this.preparePage(page), deadline);
    this.page = page;
    console.info(
      "Opened a fresh tab for the board",
      JSON.stringify({ staleClosed, closeMs: this.now() - closeStarted }),
    );
    return page;
  }

  private async navigate(
    page: PageLike,
    path: string,
    deadline: number,
  ): Promise<void> {
    this.ensureDeadline(deadline);
    const url = new URL(path, ORIGIN);
    if (!isAllowedNavigation(url))
      throw new PageStructureError("INVALID_URL", "navigation");
    // The SPA renders after DOMContentLoaded and every caller waits for its own
    // content. Waiting for `load` as well made a slow third-party resource
    // burn the whole 12 s navigation budget before the table could appear.
    const renewing =
      this.options.onSessionRenewed !== undefined &&
      renewalDue(this.sessionTokens, this.now());
    const options = {
      waitUntil: "domcontentloaded",
      ...(renewing ? { timeout: RENEWAL_NAVIGATION_TIMEOUT_MS } : {}),
    } as const;
    let response: Awaited<ReturnType<PageLike["goto"]>>;
    try {
      response = await this.withDeadline(
        page.goto(url.href, options),
        deadline,
      );
    } catch (error) {
      if (renewing && error instanceof Error && error.name === "TimeoutError")
        await this.awaitLateRenewal(deadline);
      throw error;
    } finally {
      // The site may renew the session on the document request itself.
      await this.keepRenewedSession();
    }
    let status = response?.status();
    console.info("Navigated", JSON.stringify({ path, status: status ?? null }));
    if (status !== undefined && status >= 500) {
      // The site itself failed. Its error page has none of the app's markup,
      // which used to read as a changed page and pause the monitor until a
      // person sent /recuperar. One retry, then leave it to the next tick.
      await this.withDeadline(this.sleep(2_000), deadline);
      response = await this.withDeadline(
        page.goto(url.href, options),
        deadline,
      );
      status = response?.status();
      console.info(
        "Navigated",
        JSON.stringify({ path, status: status ?? null, retry: true }),
      );
      if (status !== undefined && status >= 500)
        throw new Error(`Prestamype responded with HTTP ${status}`);
    }
    if (status === 403 || status === 429) throw new RateLimitError(status);
    const landed = new URL(page.url());
    if (isLoginPath(landed)) throw new SessionExpiredError();
    if (!isAllowedNavigation(landed))
      throw new PageStructureError("INVALID_URL", "navigationResult");
  }

  private async assertAuthenticated(
    page: PageLike,
    deadline: number,
  ): Promise<void> {
    if (
      await this.withDeadline(
        page.locator('[data-challenge="captcha"]').isVisible(),
        deadline,
      )
    )
      throw new SessionChallengeError();
    // A session the server revoked still paints the app: its data calls then
    // get a 401 and the app loads the login page. A read in between sees the
    // old address with a half-loaded login, which on 2026-12-11 was reported as
    // a changed page. So look at the address again after every read, and only
    // blame the page once it has stayed unrecognisable for a while.
    for (let poll = 0; ; poll += 1) {
      this.assertNotLogin(page);
      if (!isProtectedPath(new URL(page.url()).pathname))
        throw new PageStructureError("MISSING_FIELD", "authenticatedPage");
      const html = await this.readContent(page, deadline);
      this.assertNotLogin(page);
      if (
        html !== null &&
        /class="[^"]*\brow_table\b|class="[^"]*\bheader_table\b|Inversionista/iu.test(
          html,
        )
      )
        return;
      if (poll >= AUTHENTICATION_POLLS)
        throw new PageStructureError("MISSING_FIELD", "authenticatedPage");
      await this.withDeadline(this.sleep(AUTHENTICATION_POLL_MS), deadline);
    }
  }

  /**
   * Hands over the session when the site has renewed it.
   *
   * Since 2026-12-14 the access token lasts 15 minutes and each refresh token
   * works once, so the stored session is spent by the first scan that renews
   * it. Called after every navigation and wait rather than only on close: a
   * hard timeout leaves the close running behind a Lambda that may freeze.
   * Never fails the scan, which can finish on the session it has.
   */
  private async keepRenewedSession(
    context: BrowserContextLike | null = this.context,
  ): Promise<void> {
    const { onSessionRenewed, storageState } = this.options;
    if (onSessionRenewed === undefined || context?.cookies === undefined)
      return;
    try {
      const cookies = await this.withDeadline(
        context.cookies(),
        this.now() + SESSION_RENEWAL_BUDGET_MS,
      );
      const tokens = sessionTokens(cookies);
      // Signed out: what is stored is at least no worse.
      if (tokens === null || tokens === this.sessionTokens) return;
      const { origins } = storageState as { origins?: unknown };
      await this.withDeadline(
        onSessionRenewed({ cookies, origins: origins ?? [] }),
        this.now() + SESSION_RENEWAL_BUDGET_MS,
      );
      this.sessionTokens = tokens;
      console.info("Renewed session stored");
    } catch (error) {
      // The name only: a message could quote what was being stored.
      console.error(
        "Renewed session could not be stored",
        JSON.stringify({
          error: error instanceof Error ? error.name : "unknown",
        }),
      );
    }
  }

  /**
   * Waits for the session a timed-out navigation may still bring.
   *
   * The timeout only stops our waiting: the browser keeps loading, and the
   * site may already have spent the one-time refresh token. On 2026-12-28 the
   * browser was closed at that point, the new session was lost and the next
   * scan found the stored one rejected.
   */
  private async awaitLateRenewal(deadline: number): Promise<void> {
    const started = this.now();
    const before = this.sessionTokens;
    for (
      let poll = 0;
      this.sessionTokens === before &&
      poll < RENEWAL_WAIT_POLLS &&
      !this.closed &&
      this.now() + RENEWAL_WAIT_POLL_MS < deadline;
      poll += 1
    ) {
      await this.sleep(RENEWAL_WAIT_POLL_MS);
      await this.keepRenewedSession();
    }
    console.warn(
      "Navigation timed out while the session was due for renewal",
      JSON.stringify({
        renewed: this.sessionTokens !== before,
        waitedMs: this.now() - started,
      }),
    );
  }

  private assertNotLogin(page: PageLike): void {
    if (isLoginPath(new URL(page.url()))) throw new SessionExpiredError();
  }

  /** The page's HTML, or null when it was navigating and had none to give. */
  private async readContent(
    page: PageLike,
    deadline: number,
  ): Promise<string | null> {
    try {
      return await this.withDeadline(page.content(), deadline);
    } catch (error) {
      if (
        error instanceof Error &&
        /page is navigating and changing the content/iu.test(error.message)
      )
        return null;
      throw error;
    }
  }

  private recordRequest(
    rawUrl: string,
    resourceType: string,
    blocked: boolean,
  ): void {
    let origin: string;
    try {
      origin = new URL(rawUrl).origin;
    } catch {
      origin = "invalid";
    }
    const key = `${blocked ? "blocked" : "allowed"} ${origin} ${resourceType}`;
    this.requestCounts.set(key, (this.requestCounts.get(key) ?? 0) + 1);
  }

  /** Dumps and clears the request tally; called once per page milestone. */
  private logRequestSummary(phase: string): void {
    if (this.requestCounts.size === 0) return;
    const summary = Object.fromEntries(
      [...this.requestCounts.entries()].sort(
        ([, left], [, right]) => right - left,
      ),
    );
    console.info("Requests", JSON.stringify({ phase, summary }));
    this.requestCounts.clear();
  }

  /** Wraps a scan phase so a failure names the phase instead of the stack. */
  private async step<T>(phase: string, run: () => Promise<T>): Promise<T> {
    const started = this.now();
    try {
      return await run();
    } catch (error) {
      console.error(
        "Scan phase failed",
        JSON.stringify({
          phase,
          elapsedMs: this.now() - started,
          error: error instanceof Error ? error.name : "unknown",
        }),
      );
      this.logRequestSummary(`failed:${phase}`);
      throw error;
    }
  }

  private ensureDeadline(deadline: number): void {
    if (this.now() >= deadline) throw new ScanDeadlineError();
  }

  private async withDeadline<T>(
    operation: Promise<T>,
    deadline: number,
  ): Promise<T> {
    const remaining = deadline - this.now();
    if (remaining <= 0) throw new ScanDeadlineError();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            const error = new ScanDeadlineError() as ScanDeadlineError & {
              hardTimeout?: boolean;
            };
            error.hardTimeout = true;
            reject(error);
          }, remaining);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private closeOnDeadline(error: unknown): void {
    if (
      !(error instanceof ScanDeadlineError) ||
      !(error as ScanDeadlineError & { hardTimeout?: boolean }).hardTimeout
    )
      return;
    this.closed = true;
    this.closePromise ??= Promise.resolve();
    this.scheduleEventualCleanup();
  }

  private async acquireOperation(deadline: number): Promise<() => void> {
    if (this.closed)
      throw new PageStructureError("UNSUPPORTED_VALUE", "clientState");
    const predecessor = this.operationTail.catch(() => undefined);
    let release!: () => void;
    const own = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.operationTail = predecessor.then(() => own);
    try {
      await this.withDeadline(predecessor, deadline);
    } catch (error) {
      release();
      this.closeOnDeadline(error);
      throw error;
    }
    if (this.closed) {
      release();
      throw new PageStructureError("UNSUPPORTED_VALUE", "clientState");
    }
    return release;
  }

  private assertInitializationOpen(): void {
    if (this.closed)
      throw new PageStructureError("UNSUPPORTED_VALUE", "clientState");
  }

  private scheduleEventualCleanup(): void {
    if (this.cleanupScheduled) return;
    this.cleanupScheduled = true;
    void Promise.allSettled([
      this.operationTail,
      this.initialization ?? Promise.resolve(),
    ])
      .then(() => this.closeResources())
      .catch(() => undefined);
  }
}

/** Quotes a company name for a Playwright `:text-is("...")` selector. */
/** Rows a half-rendered table already shows; none while it shows none. */
function safeParseRows(html: string): OpportunityRow[] {
  try {
    return parseOpportunityRows(html, { logSkipped: false });
  } catch {
    return [];
  }
}

function escapeSelectorText(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function toOpportunity(
  id: string,
  row: OpportunityRow,
  panel: OpportunityPanel,
  debtor: {
    history: PaymentHistory | null;
    profile: {
      legalName: string;
      taxId: string | null;
      risk: RiskGrade | null;
    } | null;
  },
  supplier: {
    history: PaymentHistory | null;
    profile: {
      legalName: string;
      taxId: string | null;
      risk: RiskGrade | null;
    } | null;
  },
): Opportunity {
  const risk = panel.protectedCapital
    ? "PROTEGIDA"
    : (panel.risk ?? debtor.profile?.risk ?? rowRisk(row));
  return {
    id,
    auctionCode: panel.auctionCode,
    url: OPPORTUNITIES_URL,
    commercialName: panel.commercialName || row.commercialName,
    investmentType: row.investmentType,
    // Prestamype never publishes the supplier's name or tax id: its tab shows
    // only industry and economic activity. Falling back to the panel heading
    // would silently label the debtor as the supplier, so leave it empty.
    supplier: {
      legalName: supplier.profile?.legalName ?? "",
      taxId: supplier.profile?.taxId ?? null,
    },
    debtor: {
      legalName: debtor.profile?.legalName ?? panel.legalName,
      taxId: debtor.profile?.taxId ?? null,
    },
    risk: LETTER_RISKS.includes(risk) || risk === "PROTEGIDA" ? risk : "E",
    currency: panel.currency,
    annualReturnPct: panel.annualReturnPct,
    monthlyReturnPct: panel.monthlyReturnPct,
    totalAmountCents: panel.totalAmountCents,
    fundedAmountCents: panel.fundedAmountCents,
    remainingAmountCents: panel.remainingAmountCents,
    closesAt: panel.closesAt,
    dueAt: panel.dueAt ?? row.estimatedPaymentAt,
    debtorHistory: debtor.history,
    supplierHistory: supplier.history,
    collectionProblem: false,
    tableFingerprint: opportunityRowFingerprint(row),
  };
}

function isAllowedNavigation(url: URL): boolean {
  if (url.origin !== ORIGIN || url.username !== "" || url.password !== "")
    return false;
  return isProtectedPath(url.pathname) || isLoginPath(url);
}

/** Errors no later row or page can recover from. */
function endsScan(error: unknown): boolean {
  return (
    error instanceof ScanDeadlineError ||
    error instanceof SessionExpiredError ||
    error instanceof SessionChallengeError ||
    error instanceof RateLimitError
  );
}

function isProtectedPath(pathname: string): boolean {
  return PROTECTED_PATHS.has(pathname) || OPPORTUNITY_PATH.test(pathname);
}

/** The session cookies' values as one comparable string; null without both. */
function sessionTokens(
  cookies: ReadonlyArray<{ name: string; value: string }>,
): string | null {
  const values = SESSION_COOKIES.map(
    (name) => cookies.find((cookie) => cookie.name === name)?.value ?? "",
  );
  return values.includes("") ? null : JSON.stringify(values);
}

/** Whether the access token is spent; one that cannot be read counts as such. */
function renewalDue(tokens: string | null, now: number): boolean {
  if (tokens === null) return false;
  try {
    const [jwt] = JSON.parse(tokens) as [string];
    const payload = Buffer.from(jwt.split(".")[1] ?? "", "base64url");
    const { exp } = JSON.parse(payload.toString("utf8")) as { exp?: unknown };
    return (
      typeof exp !== "number" || exp * 1_000 <= now + SESSION_RENEWAL_MARGIN_MS
    );
  } catch {
    return true;
  }
}

function isLoginPath(url: URL): boolean {
  return url.origin === ORIGIN && /^\/iniciar-sesion\/?$/.test(url.pathname);
}

const productionLauncher: BrowserLauncher = {
  async launch(): Promise<BrowserLike> {
    // Lambda exposes layer packages through NODE_PATH. Node's ESM resolver does
    // not search NODE_PATH, while createRequire does and also preserves the
    // CommonJS default export used by @sparticuz/chromium.
    const runtimeRequire = createRequire(import.meta.url);
    const { chromium: playwrightChromium } = runtimeRequire(
      "playwright-core",
    ) as typeof import("playwright-core");
    const chromiumModule = await import(
      pathToFileURL(runtimeRequire.resolve("@sparticuz/chromium")).href
    );
    const chromiumBinary = chromiumModule as {
      default: typeof import("@sparticuz/chromium").default;
    };
    const browser = await playwrightChromium.launch({
      args: chromiumBinary.default.args,
      executablePath: withoutCoreDumps(
        await chromiumBinary.default.executablePath(),
      ),
      headless: true,
    });
    return browser as unknown as BrowserLike;
  },
};
