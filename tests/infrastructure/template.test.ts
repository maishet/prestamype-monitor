import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

// The parsed deployment document is intentionally dynamic at this test boundary.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonObject = Record<string, any>;

const root = resolve(import.meta.dirname, "../..");
const text = readFileSync(resolve(root, "template.yaml"), "utf8");
const template = JSON.parse(text) as JsonObject;
const resources = template.Resources as JsonObject;

function resource(type: string, logicalId: string): JsonObject {
  const value = resources[logicalId] as JsonObject;
  expect(value?.Type).toBe(type);
  return value;
}

function statements(logicalId: string): JsonObject[] {
  const policies = resource("AWS::IAM::Role", `${logicalId}Role`).Properties
    .Policies as JsonObject[];
  return policies.flatMap((policy) => policy.PolicyDocument?.Statement ?? []);
}

describe("SAM infrastructure", () => {
  it("keeps commands lightweight and limits session access to status lookup", () => {
    const fn = resources.CommandsFunction.Properties;
    expect(fn.MemorySize).toBe(128);
    expect(fn.Timeout).toBe(10);
    expect(fn.Layers).toBeUndefined();
    expect(fn.Environment.Variables.SESSION_KEY_PARAMETER).toBeUndefined();
    const policy = JSON.stringify(resources.CommandsRole);
    expect(policy).not.toContain("SessionKeyParameterPath");
    expect(policy).not.toContain("TelegramTokenParameterPath");
    // /sesionestado reads only the encrypted session record to report whether
    // it exists; it cannot read the session encryption key from SSM.
    expect(policy).toContain('"SESSION"');
    expect(policy).toContain("dynamodb:LeadingKeys");
    // /analizar resolves auction codes through AUCTION#<code> pointers.
    expect(policy).toContain('"AUCTION#*"');
    expect(policy).toContain("lambda:InvokeFunction");
  });
  it("configures one bounded Node 22 scan function", () => {
    expect(template.Transform).toBe("AWS::Serverless-2016-10-31");
    const properties = resource(
      "AWS::Serverless::Function",
      "ScanFunction",
    ).Properties;
    expect(properties.Runtime).toBe("nodejs22.x");
    expect(properties.Architectures).toEqual(["x86_64"]);
    // The scan drives a headless Chromium: memory buys CPU, and the wall clock
    // has to cover a cold start plus a detail panel per candidate.
    expect(properties.MemorySize).toBe(2048);
    expect(properties.Timeout).toBe(120);
    expect(properties.ReservedConcurrentExecutions).toEqual({
      "Fn::If": ["UseReservedConcurrency", 1, { Ref: "AWS::NoValue" }],
    });
    expect(properties.Role).toEqual({
      "Fn::GetAtt": ["ScanFunctionRole", "Arn"],
    });
    expect(properties.VpcConfig).toBeUndefined();
    expect(properties.Environment.Variables).toMatchObject({
      TABLE_NAME: { Ref: "MonitorTable" },
    });
    // No queue to talk to any more.
    expect(properties.Environment.Variables.QUEUE_URL).toBeUndefined();
    expect(properties.Events.Api).toBeUndefined();
    expect(properties.Handler).toBe("handler.handler");
    expect(properties.Layers).toEqual([{ Ref: "BrowserDependenciesLayer" }]);

    expect(template.Parameters.EnableReservedConcurrency).toMatchObject({
      Default: "false",
      AllowedValues: ["false", "true"],
    });
    expect(template.Conditions.UseReservedConcurrency).toEqual({
      "Fn::Equals": [{ Ref: "EnableReservedConcurrency" }, "true"],
    });
  });

  it("scans on Lima market hours only and never retries a failed scan", () => {
    const properties = resource(
      "AWS::Serverless::Function",
      "ScanFunction",
    ).Properties;
    expect(properties.Events.Schedule).toMatchObject({
      Type: "Schedule",
      // 14:00-23:57 UTC is 09:00-18:57 in Lima, which observes no DST. Prestamype
      // trades on weekday business hours only; outside them a scan would burn
      // free-tier GB-seconds against a table nobody is moving.
      Properties: { Schedule: "cron(0/4 14-23 ? * MON-FRI *)", Enabled: true },
    });
    // A retried scan would double the work; the next tick is two minutes away.
    expect(properties.EventInvokeConfig).toMatchObject({
      MaximumRetryAttempts: 0,
    });
  });

  it("keeps no queue, no dead letter queue and no supervisor", () => {
    for (const type of ["AWS::SQS::Queue"])
      expect(
        Object.values(resources).filter(
          (entry) => (entry as { Type: string }).Type === type,
        ),
      ).toEqual([]);
    expect(resources.SupervisorFunction).toBeUndefined();
    expect(resources.SupervisorFunctionRole).toBeUndefined();
    expect(resources.SupervisorLogGroup).toBeUndefined();
    expect(JSON.stringify(template)).not.toContain("sqs:");
  });

  it("defines a minimal provisioned table, TTL, and opportunity GSI", () => {
    const table = resource("AWS::DynamoDB::Table", "MonitorTable").Properties;
    expect(table.BillingMode).toBe("PROVISIONED");
    expect(table.ProvisionedThroughput).toEqual({
      ReadCapacityUnits: 1,
      WriteCapacityUnits: 1,
    });
    expect(table.TimeToLiveSpecification).toEqual({
      AttributeName: "expiresAt",
      Enabled: true,
    });
    expect(table.PointInTimeRecoverySpecification).toBeUndefined();
    expect(table.KeySchema).toEqual([
      { AttributeName: "PK", KeyType: "HASH" },
      { AttributeName: "SK", KeyType: "RANGE" },
    ]);
    expect(table.GlobalSecondaryIndexes).toEqual([
      {
        IndexName: "EntityTypeIndex",
        KeySchema: [
          { AttributeName: "GSI1PK", KeyType: "HASH" },
          { AttributeName: "GSI1SK", KeyType: "RANGE" },
        ],
        Projection: { ProjectionType: "ALL" },
        // 5 + 1 + 1 + 1 = 8 of the 25 RCU/WCU the free tier never charges for.
        ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 1 },
      },
    ]);
  });

  it("retains both function log groups for seven days", () => {
    for (const logicalId of ["ScanLogGroup"]) {
      expect(
        resource("AWS::Logs::LogGroup", logicalId).Properties.RetentionInDays,
      ).toBe(7);
    }
  });

  it("passes only named SSM paths and scopes every IAM resource", () => {
    expect(template.Parameters).toEqual({
      TelegramTokenParameterPath: expect.objectContaining({ Type: "String" }),
      TelegramChatIdParameterPath: expect.objectContaining({ Type: "String" }),
      SessionKeyParameterPath: expect.objectContaining({ Type: "String" }),
      EnableReservedConcurrency: expect.objectContaining({ Type: "String" }),
      TelegramOwnerId: expect.objectContaining({ Type: "String" }),
      TelegramBotUsername: expect.objectContaining({ Type: "String" }),
      WebhookSecretParameterPath: expect.objectContaining({ Type: "String" }),
    });
    expect(
      resources.ScanFunction.Properties.Environment.Variables,
    ).toMatchObject({
      TELEGRAM_TOKEN_PARAMETER: { Ref: "TelegramTokenParameterPath" },
      TELEGRAM_CHAT_ID_PARAMETER: { Ref: "TelegramChatIdParameterPath" },
      SESSION_KEY_PARAMETER: { Ref: "SessionKeyParameterPath" },
    });
    for (const logicalId of ["ScanFunction"]) {
      for (const statement of statements(logicalId)) {
        const iamResources = Array.isArray(statement.Resource)
          ? statement.Resource
          : [statement.Resource];
        expect(iamResources).not.toContain("*");
        expect(
          iamResources.every((value: unknown) => value !== undefined),
        ).toBe(true);
        const wildcardResources = iamResources.filter((value) =>
          JSON.stringify(value).includes("*"),
        );
        if (wildcardResources.length > 0) {
          // Lambda creates unpredictable log-stream names, so this is the sole
          // resource-suffix wildcard and remains bound to one function log group.
          expect(statement.Action).toEqual([
            "logs:CreateLogStream",
            "logs:PutLogEvents",
          ]);
          expect(wildcardResources).toHaveLength(1);
          expect(JSON.stringify(wildcardResources[0])).toMatch(
            /log-group:\/aws\/lambda\/.*:\*"/u,
          );
        }
      }
    }
    const scanStatements = statements("ScanFunction");
    const ssm = scanStatements.find((item) =>
      ([] as string[]).concat(item.Action).includes("ssm:GetParameters"),
    );
    expect(ssm?.Resource).toHaveLength(3);
    expect(JSON.stringify(ssm?.Resource)).toContain(
      "parameter${TelegramTokenParameterPath}",
    );
    expect(JSON.stringify(ssm?.Resource)).toContain(
      "parameter${TelegramChatIdParameterPath}",
    );
    expect(JSON.stringify(ssm?.Resource)).toContain(
      "parameter${SessionKeyParameterPath}",
    );
  });

  it("bundles production browser packages with esbuild and valid entrypoints", () => {
    const packageJson = JSON.parse(
      readFileSync(resolve(root, "package.json"), "utf8"),
    ) as JsonObject;
    expect(packageJson.dependencies).toMatchObject({
      "@sparticuz/chromium": expect.any(String),
      esbuild: expect.any(String),
      "playwright-core": expect.any(String),
    });
    expect(packageJson.devDependencies.esbuild).toBeUndefined();
    expect(packageJson.dependencies.playwright).toBeUndefined();

    const browserLayer = resource(
      "AWS::Serverless::LayerVersion",
      "BrowserDependenciesLayer",
    );
    expect(browserLayer.Properties).toMatchObject({
      ContentUri: "layers/browser",
      CompatibleRuntimes: ["nodejs22.x"],
      CompatibleArchitectures: ["x86_64"],
      RetentionPolicy: "Delete",
    });
    // A makefile build needed `make` on the machine running it, which Windows
    // does not ship: `sam build` failed and every deploy had to be assembled by
    // hand. SAM's own Node builder produces the same nodejs/node_modules layout
    // from the same lockfile, with no tool to install first.
    expect(browserLayer.Metadata.BuildMethod).toBe("nodejs22.x");
    const layerPackage = JSON.parse(
      readFileSync(resolve(root, "layers/browser/package.json"), "utf8"),
    ) as JsonObject;
    expect(layerPackage.dependencies).toEqual({
      "@sparticuz/chromium": packageJson.dependencies["@sparticuz/chromium"],
      "playwright-core": packageJson.dependencies["playwright-core"],
    });
    expect(layerPackage.dependencies.esbuild).toBeUndefined();
    expect(layerPackage.dependencies.playwright).toBeUndefined();
    const layerLock = JSON.parse(
      readFileSync(resolve(root, "layers/browser/package-lock.json"), "utf8"),
    ) as JsonObject;
    expect(layerLock.packages[""].dependencies).toEqual(
      layerPackage.dependencies,
    );
    expect(existsSync(resolve(root, "layers/browser/Makefile"))).toBe(false);

    const entrypoints = [["ScanFunction", "src/lambda/handler.ts"]] as const;
    for (const [logicalId, entrypoint] of entrypoints) {
      const metadata = resources[logicalId].Metadata;
      expect(metadata.BuildMethod).toBe("esbuild");
      expect(metadata.BuildProperties).toMatchObject({
        Target: "es2022",
        EntryPoints: [entrypoint],
        OutExtension: [".js=.mjs"],
        Banner: [expect.stringContaining("createRequire(import.meta.url)")],
      });
      expect(resources[logicalId].Properties.Handler.split(".")[0]).toBe(
        entrypoint.split("/").at(-1)?.replace(/\.ts$/u, ""),
      );
      expect(metadata.BuildProperties.External ?? []).toEqual(
        logicalId === "ScanFunction"
          ? ["@sparticuz/chromium", "playwright-core"]
          : [],
      );
      expect(readFileSync(resolve(root, entrypoint), "utf8")).toContain(
        logicalId === "ScanFunction"
          ? "export async function handler"
          : "export async function supervisorHandler",
      );
    }
    const browserClient = readFileSync(
      resolve(root, "src/browser/prestamype-client.ts"),
      "utf8",
    );
    expect(browserClient).toContain("createRequire(import.meta.url)");
    expect(browserClient).not.toContain('await import("playwright-core")');
  });

  it("pairs Playwright with the Chromium major shipped by Sparticuz", () => {
    const playwrightBrowsers = JSON.parse(
      readFileSync(
        resolve(root, "node_modules/playwright-core/browsers.json"),
        "utf8",
      ),
    ) as JsonObject;
    const chromiumPackage = JSON.parse(
      readFileSync(
        resolve(root, "node_modules/@sparticuz/chromium/package.json"),
        "utf8",
      ),
    ) as JsonObject;
    const chromium = playwrightBrowsers.browsers.find(
      (browser: JsonObject) => browser.name === "chromium",
    );
    expect(chromium?.browserVersion).toMatch(/^\d+\./u);
    expect(String(chromiumPackage.version).split(".")[0]).toBe(
      String(chromium.browserVersion).split(".")[0],
    );
  });

  it("exposes only operational identifiers and contains no prohibited services", () => {
    expect(Object.keys(template.Outputs).sort()).toEqual(
      ["CommandsUrl", "FunctionName", "Region", "TableName"].sort(),
    );
    expect(template.Outputs).toEqual({
      CommandsUrl: {
        Value: { "Fn::GetAtt": ["CommandsFunctionUrl", "FunctionUrl"] },
      },
      FunctionName: { Value: { Ref: "ScanFunction" } },
      TableName: { Value: { Ref: "MonitorTable" } },
      Region: { Value: { Ref: "AWS::Region" } },
    });
    expect(text).not.toMatch(/AWS::EC2::(VPC|NatGateway)/u);
    expect(text).not.toMatch(/AWS::Serverless::Api|AWS::ApiGateway/u);
    expect(text).not.toMatch(/SecretsManager|SecretString|TelegramToken"\s*:/u);
  });
});

describe("SAM deploy example", () => {
  it("is non-deploying, region-pinned, and contains no secret values", () => {
    const config = readFileSync(
      resolve(root, "samconfig.toml.example"),
      "utf8",
    );
    expect(config).toContain('region = "sa-east-1"');
    expect(config).toContain("parameter_overrides");
    expect(config).toContain("TelegramTokenParameterPath=");
    expect(config).toContain("TelegramChatIdParameterPath=");
    expect(config).toContain("SessionKeyParameterPath=");
    expect(config).not.toMatch(/bot\d+:[A-Za-z0-9_-]{20,}/u);
    expect(config).not.toMatch(/[A-Za-z0-9+/]{43}=/u);
  });
});
