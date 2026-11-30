export type RiskGrade = "A+" | "A" | "B" | "C" | "D" | "E" | "PROTEGIDA";
export type InvestmentType = "Factoring" | "Confirming";
export type Currency = "PEN" | "USD";

export interface PaymentHistory {
  totalAuctions: number;
  paidOnTime: number;
  paidLate: number;
  currentOnTime: number;
  overdue: number;
  averageDelayDays: number | null;
  delinquencyPct: number | null;
  historicalAmountCents: number | null;
}

export interface PartyIdentity {
  legalName: string;
  taxId: string | null;
}

export interface BlacklistEntry {
  taxId: string | null;
  normalizedName: string;
  reason: string;
  source: string;
  createdAt: string;
  status?: string;
  evidence?: string | null;
}

export interface CollectionConflict {
  party: PartyIdentity;
  state: string;
  stage: string;
}

export interface OpportunityFingerprintRecord {
  visibleFingerprint: string;
  detailCheckedAt: string;
  alerted?: boolean;
  detailIncomplete?: boolean;
}

export type OpportunityPersistenceMetadata = OpportunityFingerprintRecord;

export interface Opportunity {
  id: string;
  auctionCode: string;
  url: string;
  commercialName: string;
  investmentType: InvestmentType;
  supplier: PartyIdentity;
  debtor: PartyIdentity;
  risk: RiskGrade;
  currency: Currency;
  annualReturnPct: number;
  monthlyReturnPct: number | null;
  totalAmountCents: number;
  fundedAmountCents: number;
  remainingAmountCents: number;
  closesAt: string | null;
  dueAt: string | null;
  debtorHistory: PaymentHistory | null;
  supplierHistory: PaymentHistory | null;
  collectionProblem: boolean;
  /**
   * The table row's fingerprint, as the next scan will compute it. The panel
   * carries the same facts in slightly different form, so a fingerprint built
   * from the panel never matched the row and no auction was ever skipped.
   */
  tableFingerprint?: string;
}

export interface PortfolioSnapshot {
  availableBalanceCents: number | null;
  activeTotalCents: number | null;
  exposureByParty: Readonly<Record<string, number>>;
  collectionConflicts?: readonly CollectionConflict[];
}

export interface MonitorConfig {
  allowedRisks: readonly RiskGrade[];
  minimumAnnualReturnPct: number;
  allowedCurrencies: readonly Currency[];
  minimumInvestmentCents: number;
  highPriorityScore: number;
  reviewScore: number;
  detailRefreshIntervalMs?: number;
  minimumProtectedAnnualReturnPct?: number;
  /** Persisted portfolio snapshot used between weekly refreshes. */
  portfolioSnapshot?: PortfolioSnapshot;
  portfolioSnapshotAt?: string;
  portfolioRefreshRequested?: boolean;
  /** Retry time after a failed non-critical weekly portfolio refresh. */
  portfolioRefreshRetryAt?: string;
}

export interface Evaluation {
  decision: "INVEST" | "REVIEW" | "IGNORE" | "DO_NOT_INVEST";
  score: number;
  components: Readonly<Record<string, number>>;
  reasons: readonly string[];
  warnings: readonly string[];
}

export interface EncryptedSession {
  schemaVersion: 1;
  iv: string;
  ciphertext: string;
  authTag: string;
}
