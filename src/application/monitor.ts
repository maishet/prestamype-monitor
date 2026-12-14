import { canReachReview, evaluateOpportunity } from "../domain/evaluate.js";
import type {
  BlacklistEntry,
  Evaluation,
  MonitorConfig,
  Opportunity,
  PortfolioSnapshot,
} from "../domain/types.js";
import { normalizeLegalName } from "../domain/normalization.js";
import { opportunityFingerprint } from "../browser/prestamype-client.js";
import { redactSensitiveText } from "../security/redaction.js";
import { formatOpportunityAlert } from "../notifications/telegram-message.js";
import {
  RateLimitError,
  ScanDeadlineError,
  SessionChallengeError,
  SessionExpiredError,
} from "../browser/errors.js";
import type {
  MonitorRepository,
  OpportunityDetailPolicy,
  Notifier,
  OpportunitySource,
} from "./ports.js";

export interface MonitorDependencies {
  readonly repository: MonitorRepository;
  readonly notifier: Notifier;
  readonly createSource: () => Promise<OpportunitySource>;
  readonly config: MonitorConfig;
  readonly clock?: () => Date;
  readonly evaluate?: (input: {
    opportunity: Opportunity;
    portfolio: PortfolioSnapshot;
    blacklistEntries: readonly BlacklistEntry[];
    config: MonitorConfig;
  }) => Evaluation;
  readonly formatAlert?: typeof formatOpportunityAlert;
  readonly cachedPortfolio?: {
    readonly snapshot: PortfolioSnapshot;
    readonly refreshedAt: string;
  };
  readonly refreshPortfolio?: boolean;
  readonly portfolioRefreshRetryAt?: string;
  readonly deferPortfolioRefresh: (
    retryAfter: string,
    consumeManualRequest: boolean,
  ) => Promise<void>;
  readonly savePortfolioCache?: (
    snapshot: PortfolioSnapshot,
    refreshedAt: string,
  ) => Promise<void>;
}

const PORTFOLIO_REFRESH_RETRY_DELAY_MS = 24 * 60 * 60 * 1_000;
/** A busy scan left no time for it; a quieter one soon will. */
const PORTFOLIO_DEADLINE_RETRY_DELAY_MS = 60 * 60 * 1_000;

export interface MonitorRunInput {
  readonly owner: string;
  readonly lockTtlSeconds: number;
  readonly alertLeaseSeconds: number;
}

export interface MonitorRunResult {
  readonly acquired: boolean;
  readonly evaluated: number;
  readonly alertsSent: number;
}

/**
 * What makes an alert a different alert: nothing but the auction itself.
 *
 * Every number on a live auction moves while it is open — each investor who
 * puts money in changes the funded and remaining amounts — so keying the alert
 * on the auction state resent the same card every time the detail cache
 * expired, differing only in the cents already taken. One auction now earns
 * exactly one message, for good: a changed verdict, a new conflict or a
 * worsened payment history will not reopen one that already went out.
 */
export function alertIdentityKeys(opportunity: Opportunity): readonly string[] {
  // The row-derived id can change when Prestamype re-renders a row (for
  // example, when its payment date or legal-name cell changes). The auction
  // code is the stable identity shown in the detail panel and must own the
  // one-alert guarantee.
  return [JSON.stringify([opportunity.auctionCode])];
}

function safeCollectionText(value: string): string {
  return redactSensitiveText(value).replace(/\s+/g, " ").trim().slice(0, 200);
}

function hasBlacklistIdentity(
  party: Opportunity["supplier"],
  entries: readonly BlacklistEntry[],
): boolean {
  if (party.taxId !== null)
    return entries.some((entry) => entry.taxId === party.taxId);
  const name = normalizeLegalName(party.legalName);
  return entries.some(
    (entry) => normalizeLegalName(entry.normalizedName) === name,
  );
}

// Sanitised AWS error metadata (name, statusCode, requestId) that adapters
// attach to their errors; without it a transient DynamoDB failure is opaque.
function describeError(item: unknown): string {
  if (!(item instanceof Error)) return String(item);
  const metadata = (item as { metadata?: unknown }).metadata;
  const suffix =
    typeof metadata === "object" && metadata !== null
      ? ` ${JSON.stringify(metadata)}`
      : "";
  return `${item.name}: ${item.message}${suffix}`;
}

function collectError(errors: unknown[], error: unknown): void {
  errors.push(error);
  const detail =
    error instanceof AggregateError
      ? error.errors.map(describeError)
      : describeError(error);
  console.error("Monitor error", detail);
}

function errorWithCause(error: unknown, fallback: string): Error {
  return new Error(error instanceof Error ? error.message : fallback, {
    cause: error,
  });
}

function isCriticalPortfolioRefreshError(error: unknown): boolean {
  return (
    error instanceof SessionChallengeError ||
    error instanceof SessionExpiredError ||
    error instanceof RateLimitError
  );
}

export async function runMonitor(
  dependencies: MonitorDependencies,
  input: MonitorRunInput,
): Promise<MonitorRunResult> {
  const now = dependencies.clock?.() ?? new Date();
  const acquired = await dependencies.repository.acquireLock(
    input.owner,
    Math.floor(now.getTime() / 1_000) + input.lockTtlSeconds,
  );
  if (!acquired) return { acquired: false, evaluated: 0, alertsSent: 0 };

  let source: OpportunitySource | undefined;
  let evaluated = 0;
  let alertsSent = 0;
  const errors: unknown[] = [];
  let result: MonitorRunResult | undefined;
  try {
    const persistedBlacklist = await dependencies.repository.getBlacklist();
    const fingerprints =
      await dependencies.repository.getOpportunityFingerprints();
    source = await dependencies.createSource();
    source.beginScan?.();
    const cachedPortfolio = dependencies.cachedPortfolio;
    const cacheAgeMs =
      cachedPortfolio === undefined
        ? Number.POSITIVE_INFINITY
        : now.getTime() - Date.parse(cachedPortfolio.refreshedAt);
    const retryAtMs =
      dependencies.portfolioRefreshRetryAt === undefined
        ? Number.NaN
        : Date.parse(dependencies.portfolioRefreshRetryAt);
    const refreshBackoffActive =
      Number.isFinite(retryAtMs) && now.getTime() < retryAtMs;
    const refreshPortfolio =
      dependencies.refreshPortfolio === true ||
      (!refreshBackoffActive &&
        (!Number.isFinite(cacheAgeMs) ||
          cacheAgeMs >= 7 * 24 * 60 * 60 * 1_000));
    const emptyPortfolio: PortfolioSnapshot = {
      availableBalanceCents: null,
      activeTotalCents: null,
      exposureByParty: {},
    };
    let portfolio = cachedPortfolio?.snapshot ?? emptyPortfolio;
    const detectedEntries: BlacklistEntry[] = [];
    for (const conflict of portfolio.collectionConflicts ?? []) {
      const party = conflict.party;
      if (
        hasBlacklistIdentity(party, [...persistedBlacklist, ...detectedEntries])
      )
        continue;
      detectedEntries.push({
        taxId: party.taxId,
        normalizedName: normalizeLegalName(party.legalName),
        reason: `Cobranza en curso: ${safeCollectionText(conflict.stage)}`,
        source: "portfolio-collection",
        createdAt: now.toISOString(),
        status: safeCollectionText(conflict.state),
        evidence: safeCollectionText(conflict.stage),
      });
    }
    if (detectedEntries.length > 0)
      await dependencies.repository.addBlacklistEntries(detectedEntries);
    let blacklistEntries = [...persistedBlacklist, ...detectedEntries];
    // Opportunities are intentionally scanned first. A cached portfolio is
    // sufficient for scoring and detail policy until the weekly refresh runs.
    const detailPolicy: OpportunityDetailPolicy | undefined =
      cachedPortfolio === undefined
        ? undefined
        : {
            needsDebtor: (opportunity) =>
              canReachReview(
                {
                  opportunity,
                  portfolio,
                  blacklistEntries,
                  config: dependencies.config,
                },
                { debtorHistory: true, supplierHistory: true },
              ),
            needsSupplier: (opportunity) =>
              canReachReview(
                {
                  opportunity,
                  portfolio,
                  blacklistEntries,
                  config: dependencies.config,
                },
                { debtorHistory: false, supplierHistory: true },
              ),
          };
    const candidates = await source.listEligibleOpportunities(
      dependencies.config,
      fingerprints,
      detailPolicy,
    );
    if (refreshPortfolio) {
      let portfolioRefreshed = false;
      try {
        portfolio = await source.getPortfolio();
        portfolioRefreshed = true;
      } catch (error) {
        if (isCriticalPortfolioRefreshError(error)) throw error;
        // The opportunities were read before this and need no more browser, so
        // running out of time here must not discard them: unsaved, the next
        // scan would open them all again and run out of time again.
        const outOfTime = error instanceof ScanDeadlineError;
        const retryAfter = new Date(
          now.getTime() +
            (outOfTime
              ? PORTFOLIO_DEADLINE_RETRY_DELAY_MS
              : PORTFOLIO_REFRESH_RETRY_DELAY_MS),
        ).toISOString();
        const errorType =
          error instanceof Error &&
          /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(error.name)
            ? error.name
            : "UnknownError";
        console.warn(
          "Portfolio refresh failed; continuing with cached data",
          JSON.stringify({ errorType, retryAfter }),
        );
        try {
          await dependencies.deferPortfolioRefresh(
            retryAfter,
            dependencies.refreshPortfolio === true && !outOfTime,
          );
        } catch {
          console.warn("Could not persist portfolio refresh backoff");
        }
      }
      if (portfolioRefreshed) {
        const refreshedAt = now.toISOString();
        await dependencies.savePortfolioCache?.(portfolio, refreshedAt);
        const refreshedEntries: BlacklistEntry[] = [];
        for (const conflict of portfolio.collectionConflicts ?? []) {
          const party = conflict.party;
          if (
            hasBlacklistIdentity(party, [
              ...persistedBlacklist,
              ...detectedEntries,
              ...refreshedEntries,
            ])
          )
            continue;
          refreshedEntries.push({
            taxId: party.taxId,
            normalizedName: normalizeLegalName(party.legalName),
            reason: `Cobranza en curso: ${safeCollectionText(conflict.stage)}`,
            source: "portfolio-collection",
            createdAt: now.toISOString(),
            status: safeCollectionText(conflict.state),
            evidence: safeCollectionText(conflict.stage),
          });
        }
        if (refreshedEntries.length > 0)
          await dependencies.repository.addBlacklistEntries(refreshedEntries);
        blacklistEntries = [
          ...persistedBlacklist,
          ...detectedEntries,
          ...refreshedEntries,
        ];
      }
    }
    const observedBalance = source.availableBalanceCents?.() ?? null;
    const effectivePortfolio: PortfolioSnapshot =
      observedBalance === null
        ? portfolio
        : { ...portfolio, availableBalanceCents: observedBalance };
    // Phase one deliberately has no persistence or notification side effects. A
    // structural failure in any candidate therefore cannot leak a recommendation.
    const records = candidates.map((opportunity) => ({
      opportunity,
      evaluation: (dependencies.evaluate ?? evaluateOpportunity)({
        opportunity,
        portfolio: effectivePortfolio,
        blacklistEntries,
        config: dependencies.config,
      }),
    }));
    for (const { opportunity, evaluation } of records) {
      evaluated += 1;
      const detailCheckedAt = now.toISOString();
      // Sticky: an auction that has ever alerted has alerted for good, and a
      // later scan finding it below the threshold does not undo that.
      const alreadyAlerted = fingerprints[opportunity.id]?.alerted === true;
      const save = (alerted = alreadyAlerted) =>
        dependencies.repository.saveOpportunity(opportunity, evaluation, {
          visibleFingerprint:
            opportunity.tableFingerprint ?? opportunityFingerprint(opportunity),
          detailCheckedAt,
          alerted,
          // A tab the detail policy skipped on purpose is not missing: the
          // auction cannot reach review whatever it holds. Counting it as
          // incomplete reopened every such panel on every scan, forever.
          detailIncomplete:
            !alerted &&
            ((opportunity.debtorHistory === null &&
              (detailPolicy?.needsDebtor(opportunity) ?? true)) ||
              (opportunity.supplierHistory === null &&
                (detailPolicy?.needsSupplier(opportunity) ?? true))),
        });
      if (evaluation.decision === "IGNORE") {
        await save();
        continue;
      }

      let detectedAt: Date | undefined;
      const claimedKeys: string[] = [];
      try {
        for (const alertKey of alertIdentityKeys(opportunity)) {
          const claimAt = dependencies.clock?.() ?? new Date();
          detectedAt ??= claimAt;
          const claimed = await dependencies.repository.claimAlert(
            alertKey,
            input.owner,
            Math.floor(claimAt.getTime() / 1_000) + input.alertLeaseSeconds,
          );
          if (claimed) claimedKeys.push(alertKey);
        }
        if (claimedKeys.length === 0) {
          // Every key was already taken, so the message went out on an earlier
          // scan: record that, and the panel need never open for it again.
          await save(true);
          continue;
        }
        const message = (dependencies.formatAlert ?? formatOpportunityAlert)(
          opportunity,
          evaluation,
          effectivePortfolio,
          detectedAt ?? new Date(),
        );
        await dependencies.notifier.send(message);
        alertsSent += 1;
      } catch (preDeliveryError) {
        const releaseErrors: unknown[] = [];
        for (const alertKey of claimedKeys) {
          try {
            await dependencies.repository.releaseAlertClaim(
              alertKey,
              input.owner,
            );
          } catch (releaseClaimError) {
            releaseErrors.push(releaseClaimError);
          }
        }
        if (releaseErrors.length > 0) {
          throw new AggregateError(
            [preDeliveryError, ...releaseErrors],
            "Alert preparation and claim release failed",
            { cause: preDeliveryError },
          );
        }
        throw errorWithCause(preDeliveryError, "Alert delivery failed");
      }
      const completionErrors: unknown[] = [];
      for (const alertKey of claimedKeys) {
        try {
          await dependencies.repository.completeAlert(alertKey, input.owner);
        } catch (completionError) {
          completionErrors.push(completionError);
        }
      }
      if (completionErrors.length === 1) {
        throw errorWithCause(completionErrors[0], "Alert completion failed");
      }
      if (completionErrors.length > 1) {
        throw new AggregateError(
          completionErrors,
          "Multiple alert claims could not be completed",
          { cause: completionErrors[0] },
        );
      }
      await save(true);
      try {
        await dependencies.repository.recordLastAlert?.(
          opportunity,
          evaluation,
          detectedAt ?? now,
        );
      } catch {
        // Convenience for /oportunidades only: never fail a delivered alert over it.
      }
    }
    result = { acquired: true, evaluated, alertsSent };
    console.info("Monitor scan completed", JSON.stringify(result));
  } catch (error) {
    collectError(errors, error);
  }
  if (source !== undefined) {
    try {
      await source.close();
    } catch (error) {
      collectError(errors, error);
    }
  }
  try {
    await dependencies.repository.releaseLock(input.owner);
  } catch (error) {
    collectError(errors, error);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(errors, "Monitor run and cleanup failed", {
      cause: errors[0],
    });
  }
  return result as MonitorRunResult;
}
