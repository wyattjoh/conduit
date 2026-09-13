import { readFileSync } from "node:fs";
import {
  ConduitApplication,
  configToJson,
  defaultApplicationOptions,
  loadConfig,
  parseSourceReceipt,
} from "./index.ts";

/**
 * Run the Conduit operator command line interface.
 *
 * @param argv Arguments after the executable name.
 * @returns Process exit code, where zero indicates success.
 */
export async function runCli(argv: readonly string[]): Promise<number> {
  const [command, ...argumentsAfterCommand] = argv;
  try {
    if (command === "validate") {
      return runValidate(argumentsAfterCommand);
    }
    if (command === "ingest") {
      return await runIngest(argumentsAfterCommand);
    }
    if (command === "run") {
      return await runActions(argumentsAfterCommand);
    }
    if (command === "inspect") {
      return runInspect(argumentsAfterCommand);
    }
    printUsage();
    return 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await runCli(process.argv.slice(2));
}

function runValidate(argv: readonly string[]): number {
  const config = loadConfig(requiredFlag(argv, "--config"));
  console.log(
    JSON.stringify(
      {
        valid: true,
        revision: config.revision,
        config: JSON.parse(configToJson(config)) as unknown,
      },
      null,
      2,
    ),
  );
  return 0;
}

async function runIngest(argv: readonly string[]): Promise<number> {
  const config = loadConfig(requiredFlag(argv, "--config"));
  const databasePath = flag(argv, "--database") ?? ".conduit.sqlite";
  const receipt = parseSourceReceipt(
    readJsonFile(requiredFlag(argv, "--receipt")),
  );
  const application = new ConduitApplication(config, {
    ...defaultApplicationOptions(databasePath),
  });
  try {
    const ingestion = application.ingestReceipt(receipt);
    const runs = hasFlag(argv, "--run")
      ? await application.runPendingActions()
      : [];
    console.log(JSON.stringify({ ingestion, runs }, null, 2));
  } finally {
    application.close();
  }
  return 0;
}

async function runActions(argv: readonly string[]): Promise<number> {
  const config = loadConfig(requiredFlag(argv, "--config"));
  const databasePath = flag(argv, "--database") ?? ".conduit.sqlite";
  const application = new ConduitApplication(config, {
    ...defaultApplicationOptions(databasePath),
  });
  try {
    const runs = await application.runPendingActions();
    console.log(JSON.stringify({ runs }, null, 2));
  } finally {
    application.close();
  }
  return 0;
}

function runInspect(argv: readonly string[]): number {
  const config = loadConfig(requiredFlag(argv, "--config"));
  const databasePath = flag(argv, "--database") ?? ".conduit.sqlite";
  const application = new ConduitApplication(config, {
    ...defaultApplicationOptions(databasePath),
  });
  try {
    console.log(JSON.stringify(application.inspect(), null, 2));
  } finally {
    application.close();
  }
  return 0;
}

function requiredFlag(argv: readonly string[], name: string): string {
  const value = flag(argv, name);
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function flag(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index === -1) {
    return undefined;
  }
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    return undefined;
  }
  return value;
}

function hasFlag(argv: readonly string[], name: string): boolean {
  return argv.includes(name);
}

function readJsonFile(path: string): unknown {
  let contents: string;
  try {
    contents = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`cannot read ${path}: ${errorMessage(error)}`);
  }
  try {
    return JSON.parse(contents) as unknown;
  } catch (error) {
    throw new Error(`cannot parse ${path} as JSON: ${errorMessage(error)}`);
  }
}

function printUsage(): void {
  console.error(`Usage:
  conduit validate --config <path>
  conduit ingest --config <path> --receipt <path> [--database <path>] [--run]
  conduit run --config <path> [--database <path>]
  conduit inspect --config <path> [--database <path>]`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
