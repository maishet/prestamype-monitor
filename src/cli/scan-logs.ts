import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const LOG_GROUP = "/aws/lambda/prestamype-monitor-scan";
const REGION = "sa-east-1";
const UNITS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

export interface LogEvent {
  readonly timestamp: number;
  readonly message: string;
}

/** "30m", "5h" or "2d" in milliseconds; an hour when nothing was asked for. */
export function parseSince(value: string | undefined): number {
  if (value === undefined) return UNITS.h;
  const match = /^(\d{1,3})([mhd])$/u.exec(value);
  if (match === null)
    throw new Error("Indica cuánto tiempo mirar, por ejemplo: 30m, 5h o 2d");
  return Number(match[1]) * UNITS[match[2] as keyof typeof UNITS];
}

function explainError(error: string): string {
  if (error.startsWith("SessionExpiredError"))
    return "sesión vencida → npm run auth:capture y luego /recuperar";
  if (error.startsWith("SessionChallengeError"))
    return "Prestamype pide verificación → npm run auth:capture y luego /recuperar";
  if (error.startsWith("RateLimitError"))
    return "Prestamype limitó las solicitudes → espera a que venza la pausa";
  if (error.startsWith("PageStructureError"))
    return `la página no es como se esperaba; hay que revisar el código → ${error}`;
  if (error.startsWith("ScanDeadlineError"))
    return "se acabó el tiempo; se reintenta solo";
  return `${error} (se reintenta solo)`;
}

function data(messages: readonly string[], label: string) {
  const line = messages.find((message) => message.includes(`\t${label} {`));
  if (line === undefined) return null;
  return JSON.parse(line.slice(line.indexOf("{"))) as Record<string, unknown>;
}

/** One line per scan, oldest first. */
export function describeScans(events: readonly LogEvent[]): string[] {
  const scans = new Map<string, LogEvent[]>();
  for (const event of events) {
    const id = /(?:RequestId: |\t)([0-9a-f]{8}-[0-9a-f-]{27})\b/u.exec(
      event.message,
    )?.[1];
    if (id === undefined) continue;
    scans.set(id, [...(scans.get(id) ?? []), event]);
  }
  return [...scans.values()].map((scan) => {
    const messages = scan.map(({ message }) => message);
    const started = new Intl.DateTimeFormat("es-PE", {
      timeZone: "America/Lima",
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .format(scan[0]!.timestamp)
      .replace(",", "");
    const duration = messages
      .map((message) => /^REPORT .*?\tDuration: ([\d.]+) ms/u.exec(message))
      .find((match) => match !== null)?.[1];
    const error = messages
      .map((message) => /\tMonitor error (.*)/u.exec(message)?.[1])
      .find((match) => match !== undefined);
    const read = data(messages, "Opportunities scanned");
    const done = data(messages, "Monitor scan completed");
    let outcome: string;
    if (error !== undefined) outcome = `❌ ${explainError(error)}`;
    else if (done?.acquired === true)
      outcome = `✅ ${read?.scanned ?? 0} leídas, ${read?.detailed ?? 0} abiertas, ${done.evaluated} evaluadas, ${done.alertsSent} alertas`;
    else if (duration === undefined) outcome = "⏳ en curso";
    else if (messages.some((message) => message.includes("\tNavigated ")))
      outcome = "❌ se cortó sin terminar";
    else outcome = "⏸️ no escaneó (en pausa, desactivado o con otro en curso)";
    const seconds =
      duration === undefined
        ? "-"
        : `${Math.round(Number(duration) / 1_000)} s`;
    return `${started}  ${seconds.padStart(5)}  ${outcome}`;
  });
}

function main(): void {
  const args = process.argv.slice(2);
  const detailed = args.includes("detalle");
  const since = parseSince(args.find((arg) => arg !== "detalle"));
  const output = execFileSync(
    "aws",
    [
      "logs",
      "filter-log-events",
      "--log-group-name",
      LOG_GROUP,
      "--region",
      REGION,
      "--start-time",
      String(Date.now() - since),
      "--output",
      "json",
    ],
    {
      encoding: "utf8",
      maxBuffer: 512 * 1_024 * 1_024,
      env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  const { events } = JSON.parse(output) as { events: LogEvent[] };
  const lines = detailed
    ? events.map(({ message }) => message.trimEnd())
    : describeScans(events);
  console.log(
    lines.length === 0 ? "No hay escaneos en ese periodo." : lines.join("\n"),
  );
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    main();
  } catch (error) {
    const fromAws = error instanceof Error && "status" in error;
    console.error(
      fromAws
        ? "No se pudieron leer los logs. Si tu sesión de AWS venció, ejecuta aws login."
        : error instanceof Error
          ? error.message
          : String(error),
    );
    process.exitCode = 1;
  }
}
