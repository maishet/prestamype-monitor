import type {
  BlacklistEntry,
  EncryptedSession,
  Evaluation,
  MonitorConfig,
  Opportunity,
  OpportunityFingerprintRecord,
  OpportunityPersistenceMetadata,
  PortfolioSnapshot,
} from "../domain/types.js";

export interface OpportunitySource {
  beginScan?(): void;
  availableBalanceCents?(): number | null;
  getPortfolio(): Promise<PortfolioSnapshot>;
  listEligibleOpportunities(
    config: MonitorConfig,
    knownFingerprints: Readonly<Record<string, OpportunityFingerprintRecord>>,
    detailPolicy?: OpportunityDetailPolicy,
  ): Promise<Opportunity[]>;
  close(): Promise<void>;
}

export interface OpportunityDetailPolicy {
  needsDebtor(opportunity: Opportunity): boolean;
  needsSupplier(opportunity: Opportunity): boolean;
}

export interface MonitorRepository {
  acquireLock(owner: string, ttlEpochSeconds: number): Promise<boolean>;
  releaseLock(owner: string): Promise<void>;
  getBlacklist(): Promise<readonly BlacklistEntry[]>;
  getOpportunityFingerprints(): Promise<
    Readonly<Record<string, OpportunityFingerprintRecord>>
  >;
  addBlacklistEntries(entries: readonly BlacklistEntry[]): Promise<void>;
  saveOpportunity(
    opportunity: Opportunity,
    evaluation: Evaluation,
    metadata: OpportunityPersistenceMetadata,
  ): Promise<void>;
  claimAlert(
    alertKey: string,
    owner: string,
    leaseUntilEpochSeconds: number,
  ): Promise<boolean>;
  /** Marks a successfully delivered alert. Telegram delivery remains at-most-once
   * during the lease, not provably exactly-once: a successful send followed by a
   * persistence failure is inherently ambiguous. */
  completeAlert(alertKey: string, owner: string): Promise<void>;
  /** Releases only a claim whose notification definitely failed before delivery. */
  releaseAlertClaim(alertKey: string, owner: string): Promise<void>;
  /** Keeps the latest delivered alert on CONFIG so /oportunidades can show it at no read cost. */
  recordLastAlert?(
    opportunity: Opportunity,
    evaluation: Evaluation,
    alertedAt: Date,
  ): Promise<void>;
}

export interface Notifier {
  send(message: string): Promise<void>;
}

export interface SessionStore {
  loadEncryptedSession(options?: {
    signal: AbortSignal;
  }): Promise<EncryptedSession | null>;
  /** Adapters should honor the signal so cancellation cannot persist a session late. */
  saveEncryptedSession(
    payload: EncryptedSession,
    options?: { signal: AbortSignal },
  ): Promise<void>;
  /** Saves over the session with that iv; false when another one took its place. */
  replaceEncryptedSession?(
    payload: EncryptedSession,
    previousIv: string,
  ): Promise<boolean>;
}
