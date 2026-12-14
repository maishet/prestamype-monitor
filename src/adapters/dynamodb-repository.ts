import { createHash } from "node:crypto";

import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import type { MonitorRepository, SessionStore } from "../application/ports.js";
import type {
  BlacklistEntry,
  EncryptedSession,
  Evaluation,
  Opportunity,
  OpportunityFingerprintRecord,
  OpportunityPersistenceMetadata,
} from "../domain/types.js";

export type DynamoCommand =
  PutCommand | GetCommand | QueryCommand | UpdateCommand | DeleteCommand;

export interface DynamoDocumentClientLike {
  send(
    command: DynamoCommand,
    options?: { abortSignal?: AbortSignal },
  ): Promise<unknown>;
}

export interface RepositoryLogger {
  info?(message: string): void;
  warn?(message: string): void;
  error?(message: string): void;
}

export interface MonthlyUsageIncrement {
  readonly invocations?: number;
  readonly durationMs?: number;
  readonly scans?: number;
}

export interface MonthlyUsage {
  readonly commandGbSeconds?: number;
  readonly month: string;
  readonly invocations: number;
  readonly durationMs: number;
  readonly scans: number;
}

export class DynamoRepositoryError extends Error {
  readonly metadata?: DynamoErrorMetadata;

  constructor(metadata?: DynamoErrorMetadata) {
    super("DynamoDB repository operation failed");
    this.name = "DynamoRepositoryError";
    if (metadata !== undefined) this.metadata = Object.freeze({ ...metadata });
  }
}

export interface DynamoErrorMetadata {
  readonly name?: string;
  readonly statusCode?: number;
  readonly requestId?: string;
}

export interface DynamoRepositoryOptions {
  readonly client: DynamoDocumentClientLike;
  readonly tableName: string;
  readonly clock?: () => Date;
  readonly logger?: RepositoryLogger;
  readonly opportunityIndexName?: string;
}

const LOCK_KEY = { PK: "LOCK#SCANNER", SK: "LOCK#SCANNER" } as const;
const SESSION_KEY = { PK: "SESSION", SK: "PRESTAMYPE" } as const;
const CONFIG_KEY = { PK: "CONFIG", SK: "MONITOR" } as const;
const MAX_ID_LENGTH = 1_024;
const MAX_ALERT_KEY_LENGTH = 16_384;
const MAX_OWNER_LENGTH = 512;
const MAX_BLACKLIST_ENTRIES = 10_000;
const MAX_ITEM_BYTES = 380 * 1_024;
const MAX_READ_PAGES = 1_000;
const MAX_PK_BYTES = 2_048;
const MAX_SK_BYTES = 1_024;
/** Same shape /analizar accepts; anything else gets no lookup pointer. */
const AUCTION_CODE = /^[A-Za-z0-9]{4,32}$/;

/**
 * GSI1SK = "C#<close date>#<id>", so /oportunidades can read only auctions
 * closing today or later instead of the whole index. Unknown close dates sort
 * first and are never "open". Older records keep the bare id; it never starts
 * with "C#" (ids are lowercase hex), so they stay out of that range query.
 */
export function opportunityIndexSortKey(
  opportunity: Pick<Opportunity, "id" | "closesAt">,
): string {
  const date =
    /^\d{4}-\d{2}-\d{2}/.exec(opportunity.closesAt ?? "")?.[0] ?? "0000-00-00";
  return `C#${date}#${opportunity.id}`;
}
function limaDate(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Lima",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}
const SAFE_AWS_ERROR_NAMES = new Set([
  "AbortError",
  "AccessDeniedException",
  "InternalServerError",
  "ProvisionedThroughputExceededException",
  "ResourceNotFoundException",
  "ThrottlingException",
  "ValidationException",
]);
const RESERVED_ITEM_FIELDS = ["PK", "SK", "GSI1PK", "GSI1SK"] as const;

function invalidInput(): DynamoRepositoryError {
  return new DynamoRepositoryError();
}

function assertBounded(value: string, maximum: number): void {
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    Buffer.byteLength(value, "utf8") > maximum
  )
    throw invalidInput();
}

function dynamoKey(PK: string, SK: string): { PK: string; SK: string } {
  assertBounded(PK, MAX_PK_BYTES);
  assertBounded(SK, MAX_SK_BYTES);
  return { PK, SK };
}

function rejectReservedFields(
  value: object,
  fields: readonly string[] = RESERVED_ITEM_FIELDS,
): void {
  for (const field of fields) {
    if (Object.getOwnPropertyDescriptor(value, field) !== undefined)
      throw invalidInput();
  }
}

function assertFinalItemKeys(item: Record<string, unknown>): void {
  if (typeof item.PK !== "string" || typeof item.SK !== "string")
    throw invalidInput();
  dynamoKey(item.PK, item.SK);
  if (item.GSI1PK !== undefined || item.GSI1SK !== undefined) {
    if (typeof item.GSI1PK !== "string" || typeof item.GSI1SK !== "string")
      throw invalidInput();
    dynamoKey(item.GSI1PK, item.GSI1SK);
  }
}

function assertEpoch(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw invalidInput();
}

function assertSerializable(value: unknown, seen = new Set<object>()): void {
  if (
    value === undefined ||
    typeof value === "function" ||
    typeof value === "symbol" ||
    typeof value === "bigint"
  )
    throw invalidInput();
  if (typeof value === "number" && !Number.isFinite(value))
    throw invalidInput();
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) throw invalidInput();
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertSerializable(item, seen);
  } else {
    for (const item of Object.values(value)) assertSerializable(item, seen);
  }
  seen.delete(value);
}

function assertDynamoSerializable(value: unknown): void {
  assertSerializable(value);
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_ITEM_BYTES)
    throw invalidInput();
}

function assertNonnegativeInteger(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw invalidInput();
}

function assertOpportunityIntegers(opportunity: Opportunity): void {
  for (const value of [
    opportunity.totalAmountCents,
    opportunity.fundedAmountCents,
    opportunity.remainingAmountCents,
  ])
    assertNonnegativeInteger(value);
  for (const history of [
    opportunity.debtorHistory,
    opportunity.supplierHistory,
  ]) {
    if (history === null) continue;
    for (const value of [
      history.totalAuctions,
      history.paidOnTime,
      history.paidLate,
      history.currentOnTime,
      history.overdue,
    ])
      assertNonnegativeInteger(value);
    if (history.historicalAmountCents !== null)
      assertNonnegativeInteger(history.historicalAmountCents);
  }
}

function sessionItem(payload: EncryptedSession) {
  rejectReservedFields(payload);
  const sessionPayload = { ...payload };
  assertDynamoSerializable(sessionPayload);
  if (payload.schemaVersion !== 1) throw invalidInput();
  const item = { ...sessionPayload, ...SESSION_KEY };
  assertDynamoSerializable(item);
  assertFinalItemKeys(item);
  return item;
}

function isConditionalFailure(error: unknown): boolean {
  try {
    return (
      typeof error === "object" &&
      error !== null &&
      "name" in error &&
      error.name === "ConditionalCheckFailedException"
    );
  } catch {
    return false;
  }
}

function wrap(error: unknown): never {
  try {
    if (error instanceof DynamoRepositoryError) throw error;
  } catch (candidate) {
    if (candidate instanceof DynamoRepositoryError) throw candidate;
    throw new DynamoRepositoryError();
  }
  const ownData = (
    value: unknown,
    key: string,
  ): { safe: boolean; value?: unknown } => {
    try {
      if (typeof value !== "object" || value === null) return { safe: true };
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined) return { safe: true };
      if (!("value" in descriptor)) return { safe: false };
      return { safe: true, value: descriptor.value };
    } catch {
      return { safe: false };
    }
  };
  const nameRead = ownData(error, "name");
  const metadataRead = ownData(error, "$metadata");
  if (!nameRead.safe || !metadataRead.safe) throw new DynamoRepositoryError();
  const statusRead = ownData(metadataRead.value, "httpStatusCode");
  const requestRead = ownData(metadataRead.value, "requestId");
  if (!statusRead.safe || !requestRead.safe) throw new DynamoRepositoryError();
  const name = nameRead.value;
  const status = statusRead.value;
  const requestId = requestRead.value;
  const metadata: DynamoErrorMetadata = {
    ...(typeof name === "string" && SAFE_AWS_ERROR_NAMES.has(name)
      ? { name }
      : {}),
    ...(typeof status === "number" &&
    Number.isInteger(status) &&
    status >= 100 &&
    status <= 599
      ? { statusCode: status }
      : {}),
    ...(typeof requestId === "string" && /^[A-Za-z0-9-]{1,128}$/.test(requestId)
      ? { requestId }
      : {}),
  };
  throw new DynamoRepositoryError(
    Object.keys(metadata).length ? metadata : undefined,
  );
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function outputItem(value: unknown): Record<string, unknown> | undefined {
  return record(record(value)?.Item);
}

function outputItems(value: unknown): readonly Record<string, unknown>[] {
  const items = record(value)?.Items;
  return Array.isArray(items)
    ? items.flatMap((item) => {
        const candidate = record(item);
        return candidate === undefined ? [] : [candidate];
      })
    : [];
}

function alertKey(alertKey: string): { PK: string; SK: string } {
  assertBounded(alertKey, MAX_ALERT_KEY_LENGTH);
  return dynamoKey(
    "ALERT",
    `KEY#${createHash("sha256").update(alertKey, "utf8").digest("hex")}`,
  );
}

function blacklistEntry(
  item: Record<string, unknown>,
): BlacklistEntry | undefined {
  if (
    !(typeof item.taxId === "string" || item.taxId === null) ||
    typeof item.normalizedName !== "string" ||
    typeof item.reason !== "string" ||
    typeof item.source !== "string" ||
    typeof item.createdAt !== "string" ||
    !(item.status === undefined || typeof item.status === "string") ||
    !(
      item.evidence === undefined ||
      item.evidence === null ||
      typeof item.evidence === "string"
    )
  )
    return undefined;
  return {
    taxId: item.taxId,
    normalizedName: item.normalizedName,
    reason: item.reason,
    source: item.source,
    createdAt: item.createdAt,
    ...(item.status === undefined ? {} : { status: item.status }),
    ...(item.evidence === undefined ? {} : { evidence: item.evidence }),
  };
}

export class DynamoRepository implements MonitorRepository, SessionStore {
  readonly #client: DynamoDocumentClientLike;
  readonly #tableName: string;
  readonly #clock: () => Date;
  readonly #opportunityIndexName: string;

  constructor(options: DynamoRepositoryOptions) {
    if (!/^[A-Za-z0-9_.-]{3,255}$/.test(options.tableName))
      throw invalidInput();
    this.#client = options.client;
    this.#tableName = options.tableName;
    this.#clock = options.clock ?? (() => new Date());
    this.#opportunityIndexName =
      options.opportunityIndexName ?? "EntityTypeIndex";
    if (!/^[A-Za-z0-9_.-]{3,255}$/.test(this.#opportunityIndexName))
      throw invalidInput();
    void options.logger;
  }

  async #send(command: DynamoCommand, signal?: AbortSignal): Promise<unknown> {
    return await this.#client.send(
      command,
      signal === undefined ? undefined : { abortSignal: signal },
    );
  }

  async acquireLock(owner: string, ttlEpochSeconds: number): Promise<boolean> {
    assertBounded(owner, MAX_OWNER_LENGTH);
    assertEpoch(ttlEpochSeconds);
    const now = Math.floor(this.#clock().getTime() / 1_000);
    try {
      await this.#send(
        new PutCommand({
          TableName: this.#tableName,
          Item: { ...LOCK_KEY, owner, expiresAt: ttlEpochSeconds },
          ConditionExpression: "attribute_not_exists(PK) OR expiresAt <= :now",
          ExpressionAttributeValues: { ":now": now },
        }),
      );
      return true;
    } catch (error) {
      if (isConditionalFailure(error)) return false;
      return wrap(error);
    }
  }

  async releaseLock(owner: string): Promise<void> {
    assertBounded(owner, MAX_OWNER_LENGTH);
    try {
      await this.#send(
        new DeleteCommand({
          TableName: this.#tableName,
          Key: LOCK_KEY,
          ConditionExpression: "#owner = :owner",
          ExpressionAttributeNames: { "#owner": "owner" },
          ExpressionAttributeValues: { ":owner": owner },
        }),
      );
    } catch (error) {
      if (isConditionalFailure(error)) return;
      wrap(error);
    }
  }

  async getBlacklist(): Promise<readonly BlacklistEntry[]> {
    try {
      const unique = new Map<string, BlacklistEntry>();
      let exclusiveStartKey: Record<string, unknown> | undefined;
      let pageCount = 0;
      do {
        if (++pageCount > MAX_READ_PAGES) throw invalidInput();
        const result = await this.#send(
          new QueryCommand({
            TableName: this.#tableName,
            KeyConditionExpression: "PK = :pk",
            ExpressionAttributeValues: { ":pk": "BLACKLIST" },
            ConsistentRead: false,
            ...(exclusiveStartKey === undefined
              ? {}
              : { ExclusiveStartKey: exclusiveStartKey }),
          }),
        );
        for (const item of outputItems(result)) {
          const entry = blacklistEntry(item);
          if (entry === undefined) continue;
          const identity =
            entry.taxId === null
              ? `NAME#${entry.normalizedName}`
              : `RUC#${entry.taxId}`;
          if (!unique.has(identity)) unique.set(identity, entry);
        }
        exclusiveStartKey = record(record(result)?.LastEvaluatedKey);
      } while (exclusiveStartKey !== undefined);
      return [...unique.values()];
    } catch (error) {
      return wrap(error);
    }
  }

  async addBlacklistEntries(entries: readonly BlacklistEntry[]): Promise<void> {
    if (entries.length > MAX_BLACKLIST_ENTRIES) throw invalidInput();
    try {
      const prepared = entries.map((entry) => {
        rejectReservedFields(entry);
        const payload = { ...entry };
        assertDynamoSerializable(payload);
        assertBounded(entry.normalizedName, MAX_ID_LENGTH);
        const identities = [
          ...(entry.taxId === null ? [] : [`RUC#${entry.taxId}`]),
          `NAME#${entry.normalizedName}`,
        ];
        const items = identities.map((SK) => {
          const item = { ...payload, ...dynamoKey("BLACKLIST", SK) };
          assertDynamoSerializable(item);
          assertFinalItemKeys(item);
          return item;
        });
        return items;
      });
      for (const items of prepared) {
        for (const item of items) {
          assertFinalItemKeys(item);
          await this.#send(
            new PutCommand({
              TableName: this.#tableName,
              Item: item,
              ConditionExpression: "attribute_not_exists(PK)",
            }),
          ).catch((error: unknown) => {
            if (!isConditionalFailure(error)) throw error;
          });
        }
      }
    } catch (error) {
      wrap(error);
    }
  }

  /**
   * Only auctions the board can still show need a fingerprint: ones closing
   * yesterday (Lima) or later, plus the few with an unknown close date. Reading
   * the whole index every scan grew past what its small provisioned read
   * budget refills between ticks and throttled the scan.
   */
  async getOpportunityFingerprints(): Promise<
    Readonly<Record<string, OpportunityFingerprintRecord>>
  > {
    try {
      const fingerprints: Record<string, OpportunityFingerprintRecord> =
        Object.create(null) as Record<string, OpportunityFingerprintRecord>;
      const yesterday = new Date(this.#clock().getTime() - 86_400_000);
      await this.#collectFingerprints(
        fingerprints,
        "GSI1PK = :opportunity AND GSI1SK BETWEEN :from AND :to",
        { ":from": `C#${limaDate(yesterday)}`, ":to": "C#9999" },
      );
      await this.#collectFingerprints(
        fingerprints,
        "GSI1PK = :opportunity AND begins_with(GSI1SK, :unknown)",
        { ":unknown": "C#0000-00-00#" },
      );
      return fingerprints;
    } catch (error) {
      return wrap(error);
    }
  }

  async #collectFingerprints(
    fingerprints: Record<string, OpportunityFingerprintRecord>,
    keyCondition: string,
    values: Record<string, string>,
  ): Promise<void> {
    let exclusiveStartKey: Record<string, unknown> | undefined;
    let pageCount = 0;
    do {
      if (++pageCount > MAX_READ_PAGES) throw invalidInput();
      const result = await this.#send(
        new QueryCommand({
          TableName: this.#tableName,
          IndexName: this.#opportunityIndexName,
          KeyConditionExpression: keyCondition,
          ExpressionAttributeValues: {
            ":opportunity": "OPPORTUNITY",
            ...values,
          },
          ProjectionExpression:
            "id, visibleFingerprint, detailCheckedAt, alerted, detailIncomplete, opportunity.debtorHistory, opportunity.supplierHistory",
          ...(exclusiveStartKey === undefined
            ? {}
            : { ExclusiveStartKey: exclusiveStartKey }),
        }),
      );
      for (const item of outputItems(result)) {
        if (
          typeof item.id === "string" &&
          typeof item.visibleFingerprint === "string" &&
          typeof item.detailCheckedAt === "string"
        ) {
          const fingerprint: OpportunityFingerprintRecord = {
            visibleFingerprint: item.visibleFingerprint,
            detailCheckedAt: item.detailCheckedAt,
            // Absent on every record written before this field existed, which
            // reads as "not alerted" and simply costs one more detail read.
            alerted: item.alerted === true,
          };
          // The stored flag is authoritative: the monitor leaves a history
          // null on purpose when the auction cannot reach review. Re-deriving
          // "incomplete" from null histories here overrode that and reopened
          // every such panel on every scan. Only records written before the
          // flag existed fall back to the histories.
          const storedOpportunity = record(item.opportunity);
          if (
            typeof item.detailIncomplete === "boolean"
              ? item.detailIncomplete
              : storedOpportunity?.debtorHistory === null ||
                storedOpportunity?.supplierHistory === null
          )
            fingerprint.detailIncomplete = true;
          fingerprints[item.id] = fingerprint;
        }
      }
      exclusiveStartKey = record(record(result)?.LastEvaluatedKey);
    } while (exclusiveStartKey !== undefined);
  }

  async saveOpportunity(
    opportunity: Opportunity,
    evaluation: Evaluation,
    metadata: OpportunityPersistenceMetadata,
  ): Promise<void> {
    try {
      assertBounded(opportunity.id, MAX_ID_LENGTH);
      assertOpportunityIntegers(opportunity);
      const primaryKey = dynamoKey(
        `OPPORTUNITY#${opportunity.id}`,
        `OPPORTUNITY#${opportunity.id}`,
      );
      const indexKey = dynamoKey(
        "OPPORTUNITY",
        opportunityIndexSortKey(opportunity),
      );
      const item = {
        ...primaryKey,
        GSI1PK: indexKey.PK,
        GSI1SK: indexKey.SK,
        id: opportunity.id,
        opportunity,
        evaluation,
        visibleFingerprint: metadata.visibleFingerprint,
        detailCheckedAt: metadata.detailCheckedAt,
        alerted: metadata.alerted === true,
        detailIncomplete: metadata.detailIncomplete === true,
      };
      assertDynamoSerializable(item);
      assertFinalItemKeys(item);
      await this.#send(
        new PutCommand({
          TableName: this.#tableName,
          Item: item,
        }),
      );
    } catch (error) {
      wrap(error);
    }
    await this.#saveAuctionLookup(opportunity);
  }

  /**
   * Small code→id pointer so /analizar resolves an auction code with two key
   * reads instead of filtering the whole 1-RCU index. It carries no GSI keys,
   * so it never consumes index capacity. Best effort: the opportunity is
   * already saved, and a missing pointer only falls back to the slow lookup.
   */
  async #saveAuctionLookup(opportunity: Opportunity): Promise<void> {
    if (!AUCTION_CODE.test(opportunity.auctionCode)) return;
    try {
      await this.#send(
        new PutCommand({
          TableName: this.#tableName,
          Item: {
            ...dynamoKey(
              `AUCTION#${opportunity.auctionCode}`,
              `AUCTION#${opportunity.auctionCode}`,
            ),
            id: opportunity.id,
          },
        }),
      );
    } catch {
      // Intentionally ignored; see method comment.
    }
  }

  async claimAlert(
    key: string,
    owner: string,
    leaseUntilEpochSeconds: number,
  ): Promise<boolean> {
    assertBounded(owner, MAX_OWNER_LENGTH);
    assertEpoch(leaseUntilEpochSeconds);
    const keys = alertKey(key);
    const now = Math.floor(this.#clock().getTime() / 1_000);
    try {
      await this.#send(
        new PutCommand({
          TableName: this.#tableName,
          Item: {
            ...keys,
            alertKey: key,
            owner,
            leaseUntil: leaseUntilEpochSeconds,
          },
          ConditionExpression:
            "attribute_not_exists(PK) OR (attribute_not_exists(completedAt) AND leaseUntil <= :now)",
          ExpressionAttributeValues: { ":now": now },
        }),
      );
      return true;
    } catch (error) {
      if (isConditionalFailure(error)) return false;
      return wrap(error);
    }
  }

  async completeAlert(key: string, owner: string): Promise<void> {
    assertBounded(owner, MAX_OWNER_LENGTH);
    try {
      await this.#send(
        new UpdateCommand({
          TableName: this.#tableName,
          Key: alertKey(key),
          UpdateExpression: "SET completedAt = :completedAt REMOVE leaseUntil",
          ConditionExpression:
            "#owner = :owner AND attribute_not_exists(completedAt)",
          ExpressionAttributeNames: { "#owner": "owner" },
          ExpressionAttributeValues: {
            ":owner": owner,
            ":completedAt": this.#clock().toISOString(),
          },
        }),
      );
    } catch (error) {
      if (isConditionalFailure(error)) return;
      wrap(error);
    }
  }

  async releaseAlertClaim(key: string, owner: string): Promise<void> {
    assertBounded(owner, MAX_OWNER_LENGTH);
    try {
      await this.#send(
        new DeleteCommand({
          TableName: this.#tableName,
          Key: alertKey(key),
          ConditionExpression:
            "#owner = :owner AND attribute_not_exists(completedAt)",
          ExpressionAttributeNames: { "#owner": "owner" },
          ExpressionAttributeValues: { ":owner": owner },
        }),
      );
    } catch (error) {
      if (isConditionalFailure(error)) return;
      wrap(error);
    }
  }

  async loadEncryptedSession(options?: {
    signal: AbortSignal;
  }): Promise<EncryptedSession | null> {
    try {
      const result = await this.#send(
        new GetCommand({
          TableName: this.#tableName,
          Key: SESSION_KEY,
          ConsistentRead: true,
        }),
        options?.signal,
      );
      const item = outputItem(result);
      if (item === undefined) return null;
      if (
        item.schemaVersion !== 1 ||
        typeof item.iv !== "string" ||
        typeof item.ciphertext !== "string" ||
        typeof item.authTag !== "string"
      )
        throw invalidInput();
      return {
        schemaVersion: 1,
        iv: item.iv,
        ciphertext: item.ciphertext,
        authTag: item.authTag,
      };
    } catch (error) {
      return wrap(error);
    }
  }

  async saveEncryptedSession(
    payload: EncryptedSession,
    options?: { signal: AbortSignal },
  ): Promise<void> {
    try {
      await this.#send(
        new PutCommand({
          TableName: this.#tableName,
          Item: sessionItem(payload),
        }),
        options?.signal,
      );
    } catch (error) {
      wrap(error);
    }
  }

  async replaceEncryptedSession(
    payload: EncryptedSession,
    previousIv: string,
  ): Promise<boolean> {
    try {
      await this.#send(
        new PutCommand({
          TableName: this.#tableName,
          Item: sessionItem(payload),
          ConditionExpression: "iv = :previous",
          ExpressionAttributeValues: { ":previous": previousIv },
        }),
      );
      return true;
    } catch (error) {
      if (isConditionalFailure(error)) return false;
      return wrap(error);
    }
  }

  async loadConfig<T extends object>(): Promise<T | null> {
    try {
      const item = outputItem(
        await this.#send(
          new GetCommand({ TableName: this.#tableName, Key: CONFIG_KEY }),
        ),
      );
      if (item === undefined) return null;
      const { PK: _pk, SK: _sk, ...config } = item;
      void _pk;
      void _sk;
      return config as T;
    } catch (error) {
      return wrap(error);
    }
  }

  async saveConfig<T extends object>(config: T): Promise<void> {
    try {
      rejectReservedFields(config);
      const configPayload = { ...config };
      assertDynamoSerializable(configPayload);
      const item = { ...configPayload, ...CONFIG_KEY };
      assertDynamoSerializable(item);
      assertFinalItemKeys(item);
      await this.#send(
        new PutCommand({
          TableName: this.#tableName,
          Item: item,
        }),
      );
    } catch (error) {
      wrap(error);
    }
  }

  async incrementMonthlyUsage(
    month: string,
    increment: MonthlyUsageIncrement,
  ): Promise<MonthlyUsage> {
    if (!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month)) throw invalidInput();
    const invocations = increment.invocations ?? 0;
    const durationMs = increment.durationMs ?? 0;
    const scans = increment.scans ?? 0;
    for (const value of [invocations, durationMs, scans]) assertEpoch(value);
    try {
      const result = record(
        await this.#send(
          new UpdateCommand({
            TableName: this.#tableName,
            Key: { PK: `USAGE#${month}`, SK: `USAGE#${month}` },
            UpdateExpression:
              "ADD invocations :invocations, durationMs :durationMs, scans :scans",
            ExpressionAttributeValues: {
              ":invocations": invocations,
              ":durationMs": durationMs,
              ":scans": scans,
            },
            ReturnValues: "ALL_NEW",
          }),
        ),
      );
      const attributes = record(result?.Attributes) ?? {};
      return {
        month,
        commandGbSeconds:
          typeof attributes.commandGbSeconds === "number"
            ? attributes.commandGbSeconds
            : 0,
        invocations:
          typeof attributes.invocations === "number"
            ? attributes.invocations
            : 0,
        durationMs:
          typeof attributes.durationMs === "number" ? attributes.durationMs : 0,
        scans: typeof attributes.scans === "number" ? attributes.scans : 0,
      };
    } catch (error) {
      return wrap(error);
    }
  }

  async loadMonthlyUsage(month: string): Promise<MonthlyUsage> {
    if (!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month)) throw invalidInput();
    try {
      const item =
        outputItem(
          await this.#send(
            new GetCommand({
              TableName: this.#tableName,
              Key: { PK: `USAGE#${month}`, SK: `USAGE#${month}` },
            }),
          ),
        ) ?? {};
      return {
        month,
        commandGbSeconds:
          typeof item.commandGbSeconds === "number" ? item.commandGbSeconds : 0,
        invocations:
          typeof item.invocations === "number" ? item.invocations : 0,
        durationMs: typeof item.durationMs === "number" ? item.durationMs : 0,
        scans: typeof item.scans === "number" ? item.scans : 0,
      };
    } catch (error) {
      return wrap(error);
    }
  }

  async recordLastAlert(
    opportunity: Opportunity,
    evaluation: Evaluation,
    alertedAt: Date,
  ): Promise<void> {
    await this.#send(
      new UpdateCommand({
        TableName: this.#tableName,
        Key: { PK: "CONFIG", SK: "MONITOR" },
        UpdateExpression: "SET last_alert = :alert",
        ConditionExpression: "attribute_exists(PK)",
        ExpressionAttributeValues: {
          ":alert": {
            opportunity,
            evaluation,
            alertedAt: alertedAt.toISOString(),
          },
        },
      }),
    );
  }

  async recordScanResult(summary: string): Promise<void> {
    await this.#send(
      new UpdateCommand({
        TableName: this.#tableName,
        Key: { PK: "CONFIG", SK: "MONITOR" },
        UpdateExpression:
          "SET last_scan_at = :at, last_scan_summary = :summary",
        ConditionExpression: "attribute_exists(PK)",
        ExpressionAttributeValues: {
          ":at": this.#clock().toISOString(),
          ":summary": summary,
        },
      }),
    );
  }
}
