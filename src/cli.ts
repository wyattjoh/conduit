import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  ConduitApplication,
  configToJson,
  createDashboardLifecycleLogger,
  defaultApplicationOptions,
  defaultDashboardServerOptions,
  loadConfig,
  parseSourceReceipt,
  serveDashboard,
  FileSecretResolver,
  secretResolverFromEnvironment,
  type DashboardServer,
  type ForgejoWorkflowProvider,
  type GitHubSourceProvider,
  type GitHubWorkflowProvider,
  type SecretResolver,
} from "./index.ts";

/**
 * Runtime dependencies supplied to commands that access external source boundaries.
 */
export interface CliDependencies {
  /** Injected GitHub polling provider, or undefined when polling is unavailable. */
  readonly githubProvider: GitHubSourceProvider | undefined;
  /** Injected GitHub workflow provider, or undefined when dispatch is unavailable. */
  readonly githubWorkflowProvider: GitHubWorkflowProvider | undefined;
  /** Injected Forgejo workflow provider, or undefined when dispatch is unavailable. */
  readonly forgejoWorkflowProvider: ForgejoWorkflowProvider | undefined;
  /** Runtime named-secret resolver for GitHub and compatibility callers. */
  readonly secretResolver: SecretResolver | undefined;
  /** Runtime named-secret resolver scoped to Forgejo actions, or undefined when unavailable. */
  readonly forgejoSecretResolver: SecretResolver | undefined;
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
  dependencies: CliDependencies = {
    githubProvider: undefined,
    githubWorkflowProvider: undefined,
    forgejoWorkflowProvider: undefined,
    secretResolver: undefined,
    forgejoSecretResolver: undefined,
  },
): Promise<number> {
  const [command, ...argumentsAfterCommand] = argv;
  try {
    if (command === "validate") {
      return runValidate(argumentsAfterCommand);
    }
    if (command === "ingest") {
      return await runIngest(argumentsAfterCommand, dependencies);
    }
    if (command === "poll") {
      return await runPoll(argumentsAfterCommand, dependencies);
    }
    if (command === "run") {
      return await runActions(argumentsAfterCommand, dependencies);
    }
    if (command === "inspect") {
      return runInspect(argumentsAfterCommand);
    }
    if (command === "dashboard") {
      return await runDashboard(argumentsAfterCommand);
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
  const command = argv[0];
  let githubProvider: GitHubSourceProvider | undefined;
  let githubWorkflowProvider: GitHubWorkflowProvider | undefined;
  let forgejoWorkflowProvider: ForgejoWorkflowProvider | undefined;
  let secretResolver: SecretResolver | undefined;
  let forgejoSecretResolver: SecretResolver | undefined;

  if (command === "poll") {
    const modulePath = flag(argv, "--provider-module");
    if (modulePath !== undefined) {
      const loaded = await loadModule(modulePath);
      const provider = loaded.githubProvider ?? loaded.default;
      if (!isGitHubSourceProvider(provider)) {
        throw new Error(
          `provider module ${modulePath} must export a GitHubSourceProvider as 'githubProvider' or default`,
        );
      }
      githubProvider = provider;
    }
  }

  if (command === "ingest" || command === "run") {
    const compatibilityModulePath = flag(argv, "--workflow-provider-module");
    if (compatibilityModulePath !== undefined) {
      const loaded = await loadModule(compatibilityModulePath);
      const provider =
        loaded.githubWorkflowProvider ??
        loaded.workflowProvider ??
        loaded.default;
      const forgejoProvider = loaded.forgejoWorkflowProvider;
      if (provider !== undefined && !isWorkflowProvider(provider)) {
        throw new Error(
          `workflow provider module ${compatibilityModulePath} must export a GitHubWorkflowProvider as 'githubWorkflowProvider' or default`,
        );
      }
      if (provider !== undefined) {
        githubWorkflowProvider = provider;
      }
      if (
        forgejoProvider !== undefined &&
        !isWorkflowProvider(forgejoProvider)
      ) {
        throw new Error(
          `workflow provider module ${compatibilityModulePath} must export a ForgejoWorkflowProvider as 'forgejoWorkflowProvider'`,
        );
      }
      if (forgejoProvider !== undefined) {
        forgejoWorkflowProvider = forgejoProvider;
      }
      if (provider === undefined && forgejoProvider === undefined) {
        throw new Error(
          `workflow provider module ${compatibilityModulePath} must export a GitHubWorkflowProvider as 'githubWorkflowProvider' or default`,
        );
      }
    }

    const githubModulePath = flag(argv, "--github-workflow-provider-module");
    if (githubModulePath !== undefined) {
      githubWorkflowProvider = await loadWorkflowProvider(
        githubModulePath,
        "githubWorkflowProvider",
        "GitHubWorkflowProvider",
      );
    }
    const forgejoModulePath = flag(argv, "--forgejo-workflow-provider-module");
    if (forgejoModulePath !== undefined) {
      forgejoWorkflowProvider = await loadWorkflowProvider(
        forgejoModulePath,
        "forgejoWorkflowProvider",
        "ForgejoWorkflowProvider",
      );
    }

    const resolverModulePath = flag(argv, "--secret-resolver-module");
    if (resolverModulePath !== undefined) {
      secretResolver = await loadSecretResolver(
        resolverModulePath,
        "secretResolver",
        "SecretResolver",
      );
    }
    const credentialsDirectory = flag(argv, "--credentials-directory");
    if (secretResolver === undefined) {
      secretResolver =
        credentialsDirectory === undefined
          ? secretResolverFromEnvironment()
          : new FileSecretResolver(credentialsDirectory);
    }
    const forgejoResolverModulePath = flag(
      argv,
      "--forgejo-secret-resolver-module",
    );
    if (forgejoResolverModulePath !== undefined) {
      forgejoSecretResolver = await loadSecretResolver(
        forgejoResolverModulePath,
        "forgejoSecretResolver",
        "Forgejo SecretResolver",
      );
    }
    if (forgejoSecretResolver === undefined) {
      forgejoSecretResolver =
        credentialsDirectory === undefined
          ? secretResolverFromEnvironment()
          : new FileSecretResolver(credentialsDirectory);
    }
  }

  return {
    githubProvider,
    githubWorkflowProvider,
    forgejoWorkflowProvider,
    secretResolver,
    forgejoSecretResolver,
  };
}

async function loadWorkflowProvider(
  modulePath: string,
  exportName: string,
  exportDescription: string,
): Promise<GitHubWorkflowProvider> {
  const loaded = await loadModule(modulePath);
  const provider =
    loaded[exportName] ?? loaded.workflowProvider ?? loaded.default;
  if (!isWorkflowProvider(provider)) {
    throw new Error(
      `workflow provider module ${modulePath} must export a ${exportDescription} as '${exportName}', 'workflowProvider', or default`,
    );
  }
  return provider;
}

async function loadSecretResolver(
  modulePath: string,
  exportName: string,
  exportDescription: string,
): Promise<SecretResolver> {
  const loaded = await loadModule(modulePath);
  const resolver =
    loaded[exportName] ?? loaded.secretResolver ?? loaded.default;
  if (!isSecretResolver(resolver)) {
    throw new Error(
      `secret resolver module ${modulePath} must export a ${exportDescription} as '${exportName}', 'secretResolver', or default`,
    );
  }
  return resolver;
}

async function loadModule(path: string): Promise<Record<string, unknown>> {
  return (await import(pathToFileURL(resolve(path)).href)) as Record<
    string,
    unknown
  >;
}

function isGitHubSourceProvider(value: unknown): value is GitHubSourceProvider {
  return (
    typeof value === "object" &&
    value !== null &&
    "poll" in value &&
    typeof value.poll === "function"
  );
}

function isWorkflowProvider(value: unknown): value is GitHubWorkflowProvider {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  return (
    "getWorkflow" in value &&
    typeof value.getWorkflow === "function" &&
    "dispatch" in value &&
    typeof value.dispatch === "function" &&
    "reconcile" in value &&
    typeof value.reconcile === "function"
  );
}

function isSecretResolver(value: unknown): value is SecretResolver {
  return (
    typeof value === "object" &&
    value !== null &&
    "resolve" in value &&
    typeof value.resolve === "function"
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

async function runIngest(
  argv: readonly string[],
  dependencies: CliDependencies,
): Promise<number> {
  const config = loadConfig(requiredFlag(argv, "--config"));
  const databasePath = flag(argv, "--database") ?? ".conduit.sqlite";
  const receipt = parseSourceReceipt(
    readJsonFile(requiredFlag(argv, "--receipt")),
  );
  const application = new ConduitApplication(config, {
    ...defaultApplicationOptions(databasePath),
    ...(dependencies.githubWorkflowProvider === undefined
      ? {}
      : { githubWorkflowProvider: dependencies.githubWorkflowProvider }),
    ...(dependencies.forgejoWorkflowProvider === undefined
      ? {}
      : { forgejoWorkflowProvider: dependencies.forgejoWorkflowProvider }),
    ...(dependencies.secretResolver === undefined
      ? {}
      : { secretResolver: dependencies.secretResolver }),
    ...(dependencies.forgejoSecretResolver === undefined
      ? {}
      : { forgejoSecretResolver: dependencies.forgejoSecretResolver }),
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
  const forceAll = hasFlag(argv, "--force-all");
  if (forceAll && sourceId !== undefined) {
    throw new Error("--force-all cannot be combined with --source");
  }
  if (forceAll && hasFlag(argv, "--watch")) {
    throw new Error("--force-all cannot be combined with --watch");
  }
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
    const result = forceAll
      ? { polls: await application.pollAllGitHubSources() }
      : sourceId === undefined
        ? { polls: await application.pollDueSources() }
        : { poll: await application.pollGitHubSource(sourceId) };
    console.log(JSON.stringify(result, null, 2));
  } finally {
    application.close();
  }
  return 0;
}

async function runActions(
  argv: readonly string[],
  dependencies: CliDependencies,
): Promise<number> {
  const config = loadConfig(requiredFlag(argv, "--config"));
  const databasePath = flag(argv, "--database") ?? ".conduit.sqlite";
  const application = new ConduitApplication(config, {
    ...defaultApplicationOptions(databasePath),
    ...(dependencies.githubWorkflowProvider === undefined
      ? {}
      : { githubWorkflowProvider: dependencies.githubWorkflowProvider }),
    ...(dependencies.forgejoWorkflowProvider === undefined
      ? {}
      : { forgejoWorkflowProvider: dependencies.forgejoWorkflowProvider }),
    ...(dependencies.secretResolver === undefined
      ? {}
      : { secretResolver: dependencies.secretResolver }),
    ...(dependencies.forgejoSecretResolver === undefined
      ? {}
      : { forgejoSecretResolver: dependencies.forgejoSecretResolver }),
  });
  try {
    const runs = await application.runPendingActions();
    console.log(JSON.stringify({ runs }, null, 2));
  } finally {
    application.close();
  }
  return 0;
}

async function runDashboard(argv: readonly string[]): Promise<number> {
  const config = loadConfig(requiredFlag(argv, "--config"));
  const databasePath = flag(argv, "--database") ?? ".conduit.sqlite";
  const defaults = defaultDashboardServerOptions();
  const portValue = flag(argv, "--port");
  const port = portValue === undefined ? defaults.port : parsePort(portValue);
  const scriptPath = resolve(import.meta.dir, "../dist/dashboard/dashboard.js");
  const application = new ConduitApplication(config, {
    ...defaultApplicationOptions(databasePath),
    acquireProcessLease: false,
  });
  let server: DashboardServer | undefined;
  try {
    server = serveDashboard(application, {
      ...defaults,
      host: flag(argv, "--host") ?? defaults.host,
      port,
      dashboardScript: loadBundledDashboardScript(scriptPath),
      logger: createDashboardLifecycleLogger((line) => console.log(line)),
    });
    console.log(JSON.stringify({ url: server.url }, null, 2));
    await waitForShutdown();
  } finally {
    if (server !== undefined) {
      await server.stop();
    }
    application.close();
  }
  return 0;
}

function loadBundledDashboardScript(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function runInspect(argv: readonly string[]): number {
  const config = loadConfig(requiredFlag(argv, "--config"));
  const databasePath = flag(argv, "--database") ?? ".conduit.sqlite";
  const application = new ConduitApplication(config, {
    ...defaultApplicationOptions(databasePath),
    acquireProcessLease: false,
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

function parsePort(value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new Error("--port must be a decimal TCP port");
  }
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error("--port must be an integer from 1 through 65535");
  }
  return port;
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
  conduit ingest --config <path> --receipt <path> [--database <path>] [--run] [--workflow-provider-module <path>] [--github-workflow-provider-module <path>] [--forgejo-workflow-provider-module <path>] [--secret-resolver-module <path>] [--forgejo-secret-resolver-module <path>] [--credentials-directory <path>]
  conduit poll --config <path> [--source <id>] [--database <path>] [--provider-module <path>] [--watch] [--force-all]
  conduit run --config <path> [--database <path>] [--workflow-provider-module <path>] [--github-workflow-provider-module <path>] [--forgejo-workflow-provider-module <path>] [--secret-resolver-module <path>] [--forgejo-secret-resolver-module <path>] [--credentials-directory <path>]
  conduit inspect --config <path> [--database <path>]
  conduit dashboard --config <path> [--database <path>] [--host <tailnet-address>] [--port <port>]`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
