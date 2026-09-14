import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  ConduitApplication,
  configToJson,
  defaultApplicationOptions,
  loadConfig,
  parseSourceReceipt,
  type GitHubSourceProvider,
} from "./index.ts";

/**
 * Runtime dependencies supplied to commands that access external source boundaries.
 */
export interface CliDependencies {
  /** Injected GitHub polling provider, or undefined when polling is unavailable. */
  readonly githubProvider: GitHubSourceProvider | undefined;
}

/**
 * Run the Conduit operator command line interface.
 *
 * @param argv Arguments after the executable name.
 * @param dependencies Injected external boundaries used by source commands.
 * @returns Process exit code, where zero indicates success.
 */
export async function runCli(
  argv: readonly string[],
  dependencies: CliDependencies = { githubProvider: undefined },
): Promise<number> {
  const [command, ...argumentsAfterCommand] = argv;
  try {
    if (command === "validate") {
      return runValidate(argumentsAfterCommand);
    }
    if (command === "ingest") {
      return await runIngest(argumentsAfterCommand);
    }
    if (command === "poll") {
      return await runPoll(argumentsAfterCommand, dependencies);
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
  const argv = process.argv.slice(2);
  try {
    process.exitCode = await runCli(argv, await loadCliDependencies(argv));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

async function loadCliDependencies(
  argv: readonly string[],
): Promise<CliDependencies> {
  if (argv[0] !== "poll") {
    return { githubProvider: undefined };
  }
  const modulePath = flag(argv, "--provider-module");
  if (modulePath === undefined) {
    return { githubProvider: undefined };
  }
  const loaded = (await import(
    pathToFileURL(resolve(modulePath)).href
  )) as Record<string, unknown>;
  const provider = loaded.githubProvider ?? loaded.default;
  if (!isGitHubSourceProvider(provider)) {
    throw new Error(
      `provider module ${modulePath} must export a GitHubSourceProvider as 'githubProvider' or default`,
    );
  }
  return { githubProvider: provider };
}

function isGitHubSourceProvider(value: unknown): value is GitHubSourceProvider {
  return (
    typeof value === "object" &&
    value !== null &&
    "poll" in value &&
    typeof value.poll === "function"
  );
}

function waitForShutdown(): Promise<void> {
  return new Promise((resolve) => {
    const shutdown = (): void => resolve();
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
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

async function runPoll(
  argv: readonly string[],
  dependencies: CliDependencies,
): Promise<number> {
  const config = loadConfig(requiredFlag(argv, "--config"));
  const databasePath = flag(argv, "--database") ?? ".conduit.sqlite";
  const sourceId = flag(argv, "--source");
  if (dependencies.githubProvider === undefined) {
    throw new Error(
      "poll requires an injected GitHubSourceProvider; use --provider-module when running the executable",
    );
  }
  const application = new ConduitApplication(config, {
    ...defaultApplicationOptions(databasePath),
    githubProvider: dependencies.githubProvider,
  });
  try {
    if (hasFlag(argv, "--watch")) {
      if (sourceId !== undefined) {
        throw new Error("--watch cannot be combined with --source");
      }
      const schedule = application.startPolling();
      try {
        await waitForShutdown();
      } finally {
        await schedule.stop();
      }
      return 0;
    }
    const result =
      sourceId === undefined
        ? { polls: await application.pollDueSources() }
        : { poll: await application.pollGitHubSource(sourceId) };
    console.log(JSON.stringify(result, null, 2));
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
  conduit poll --config <path> [--source <id>] [--database <path>] [--provider-module <path>] [--watch]
  conduit run --config <path> [--database <path>]
  conduit inspect --config <path> [--database <path>]`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
