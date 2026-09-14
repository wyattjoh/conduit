import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type {
  ActionConfig,
  ConduitConfig,
  EventPredicate,
  EventState,
  ObservationMode,
  RouteConfig,
  SecretConfig,
  SourceConfig,
  SourceProvider,
  WorkflowDispatchActionConfig,
  WorkflowInputs,
  WorkflowProviderName,
} from "./types.ts";

const CONFIG_VERSION = 1 as const;

/**
 * Default interval for scheduled GitHub source polling.
 */
export const DEFAULT_POLL_INTERVAL_MS = 5 * 60 * 1_000;
const DEFAULT_OUTCOME_BYTES = 4_096;
const MIN_OUTCOME_BYTES = 128;
const MAX_OUTCOME_BYTES = 1_048_576;
const MAX_WORKFLOW_INPUTS = 64;
const MAX_WORKFLOW_INPUT_KEY_BYTES = 128;
const MAX_WORKFLOW_INPUT_VALUE_BYTES = 1_024;
const MAX_WORKFLOW_INPUTS_BYTES = 8_192;
const MAX_WORKFLOW_FIELD_BYTES = 512;
const SOURCE_PROVIDERS = new Set<SourceProvider>(["synthetic", "github"]);
const WORKFLOW_PROVIDERS = new Set<WorkflowProviderName>(["github", "forgejo"]);
const OBSERVATION_MODES = new Set<ObservationMode>([
  "synthetic",
  "poll",
  "webhook",
]);
const EVENT_STATES = new Set<EventState>(["green", "not-green"]);
const SECRET_VALUE_KEYS = new Set([
  "value",
  "secret",
  "secretValue",
  "token",
  "credential",
  "path",
  "filePath",
]);

type RawRecord = Record<string, unknown>;

/**
 * A structured validation failure raised before Conduit opens its processing loop.
 */
export class ConfigValidationError extends Error {
  /** Individual validation messages in document order. */
  readonly issues: readonly string[];

  /**
   * Create a configuration validation error.
   *
   * @param issues Validation messages collected from the configuration document.
   */
  constructor(issues: readonly string[]) {
    super(
      `Invalid Conduit configuration:\n${issues.map((issue) => `- ${issue}`).join("\n")}`,
    );
    this.name = "ConfigValidationError";
    this.issues = issues;
  }
}

/**
 * Parse and validate a versioned Conduit configuration document.
 *
 * @param document JSON-compatible configuration input.
 * @returns A normalized configuration with resolved defaults and a deterministic revision.
 * @throws ConfigValidationError when the version, values, or cross-references are invalid.
 */
export function parseConfig(document: unknown): ConduitConfig {
  const issues: string[] = [];
  const root = asRecord(document, "configuration", issues);

  if (root === undefined) {
    throw new ConfigValidationError(issues);
  }

  assertKnownKeys(
    root,
    ["$schema", "version", "secrets", "sources", "routes", "actions"],
    "configuration",
    issues,
  );
  if (root.version !== CONFIG_VERSION) {
    issues.push(`configuration.version must be ${CONFIG_VERSION}`);
  }

  const secrets = parseSecrets(root.secrets, issues);
  const sources = parseSources(root.sources, issues);
  const routes = parseRoutes(root.routes, issues);
  const actions = parseActions(root.actions, issues);

  const secretNames = new Set(secrets.map((secret) => secret.name));
  const sourceIds = new Set(sources.map((source) => source.id));
  const actionIds = new Set(actions.map((action) => action.id));

  for (const source of sources) {
    if (source.secretRef !== undefined && !secretNames.has(source.secretRef)) {
      issues.push(
        `sources.${source.id}.secretRef references unknown secret '${source.secretRef}'`,
      );
    }
  }

  for (const route of routes) {
    if (!sourceIds.has(route.sourceId)) {
      issues.push(
        `routes.${route.id}.sourceId references unknown source '${route.sourceId}'`,
      );
    }
    for (const actionId of route.actionIds) {
      if (!actionIds.has(actionId)) {
        issues.push(
          `routes.${route.id}.actionIds references unknown action '${actionId}'`,
        );
      }
    }
  }

  for (const action of actions) {
    if (action.secretRef !== undefined && !secretNames.has(action.secretRef)) {
      issues.push(
        `actions.${action.id}.secretRef references unknown secret '${action.secretRef}'`,
      );
    }
  }

  if (issues.length > 0) {
    throw new ConfigValidationError(issues);
  }

  const withoutRevision = {
    version: CONFIG_VERSION,
    secrets,
    sources,
    routes,
    actions,
  } satisfies Omit<ConduitConfig, "revision">;

  return {
    ...withoutRevision,
    revision: createHash("sha256")
      .update(JSON.stringify(withoutRevision))
      .digest("hex"),
  };
}

/**
 * Read, parse, and validate a JSON configuration file.
 *
 * @param path Filesystem path to the JSON document.
 * @returns A normalized configuration ready for application startup.
 * @throws ConfigValidationError when the file cannot be parsed or fails validation.
 */
export function loadConfig(path: string): ConduitConfig {
  let contents: string;
  try {
    contents = readFileSync(path, "utf8");
  } catch (error) {
    throw new ConfigValidationError([
      `cannot read ${path}: ${errorMessage(error)}`,
    ]);
  }

  let document: unknown;
  try {
    document = JSON.parse(contents) as unknown;
  } catch (error) {
    throw new ConfigValidationError([
      `cannot parse ${path} as JSON: ${errorMessage(error)}`,
    ]);
  }

  return parseConfig(document);
}

/**
 * Serialize the effective configuration for read-only operator inspection.
 *
 * @param config Normalized configuration to display.
 * @returns Pretty-printed JSON containing secret names but no secret values.
 */
export function configToJson(config: ConduitConfig): string {
  return JSON.stringify(config, null, 2);
}

function parseSecrets(value: unknown, issues: string[]): SecretConfig[] {
  const values = asArray(value, "configuration.secrets", issues);
  if (values === undefined) {
    return [];
  }

  const secrets: SecretConfig[] = [];
  for (const [index, entry] of values.entries()) {
    const path = `secrets[${index}]`;
    const record = asRecord(entry, path, issues);
    if (record === undefined) {
      continue;
    }

    assertKnownKeys(record, ["name"], path, issues);
    for (const key of SECRET_VALUE_KEYS) {
      if (key in record) {
        issues.push(
          `${path}.${key} is not allowed; configuration may contain only a secret name`,
        );
      }
    }

    const name = requiredString(record.name, `${path}.name`, issues);
    if (name !== undefined) {
      secrets.push({ name });
    }
  }

  assertUnique(
    secrets.map((secret) => secret.name),
    "secret name",
    "secrets",
    issues,
  );
  return secrets;
}

function parseSources(value: unknown, issues: string[]): SourceConfig[] {
  const values = asArray(value, "configuration.sources", issues);
  if (values === undefined) {
    return [];
  }

  const sources: SourceConfig[] = [];
  for (const [index, entry] of values.entries()) {
    const path = `sources[${index}]`;
    const record = asRecord(entry, path, issues);
    if (record === undefined) {
      continue;
    }

    assertKnownKeys(
      record,
      [
        "id",
        "provider",
        "repository",
        "ref",
        "observationModes",
        "pollIntervalMs",
        "secretRef",
      ],
      path,
      issues,
    );
    const id = requiredString(record.id, `${path}.id`, issues);
    const provider = enumValue(
      record.provider,
      SOURCE_PROVIDERS,
      `${path}.provider`,
      issues,
    );
    const repository = requiredString(
      record.repository,
      `${path}.repository`,
      issues,
    );
    const ref = requiredString(record.ref, `${path}.ref`, issues);
    const observationModes = parseObservationModes(
      record.observationModes,
      path,
      issues,
    );
    const pollIntervalMs = optionalPositiveInteger(
      record.pollIntervalMs,
      `${path}.pollIntervalMs`,
      issues,
    );
    const secretRef = optionalString(
      record.secretRef,
      `${path}.secretRef`,
      issues,
    );

    if (
      id !== undefined &&
      provider !== undefined &&
      repository !== undefined &&
      ref !== undefined &&
      observationModes !== undefined
    ) {
      if (provider === "synthetic") {
        if (!observationModes.includes("synthetic")) {
          issues.push(
            `${path}.observationModes must include 'synthetic' for a synthetic source`,
          );
        }
        if (observationModes.includes("poll")) {
          issues.push(
            `${path}.observationModes cannot include 'poll' for a synthetic source`,
          );
        }
        if (observationModes.includes("webhook")) {
          issues.push(
            `${path}.observationModes cannot include 'webhook' for a synthetic source`,
          );
        }
        if (pollIntervalMs !== undefined) {
          issues.push(
            `${path}.pollIntervalMs is only supported for GitHub sources`,
          );
        }
      }
      if (provider === "github") {
        if (!observationModes.includes("poll")) {
          issues.push(
            `${path}.observationModes must include 'poll' for a GitHub source`,
          );
        }
        if (observationModes.includes("synthetic")) {
          issues.push(
            `${path}.observationModes cannot include 'synthetic' for a GitHub source`,
          );
        }
      }
      sources.push({
        id,
        provider,
        repository,
        ref,
        observationModes,
        pollIntervalMs:
          provider === "github"
            ? (pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS)
            : pollIntervalMs,
        secretRef,
      });
    }
  }

  assertUnique(
    sources.map((source) => source.id),
    "source id",
    "sources",
    issues,
  );
  assertUnique(
    sources
      .filter((source) => source.provider === "github")
      .map((source) => JSON.stringify([source.repository, source.ref])),
    "GitHub source repository/ref",
    "sources",
    issues,
  );
  return sources;
}

function parseObservationModes(
  value: unknown,
  path: string,
  issues: string[],
): ObservationMode[] | undefined {
  const values = asArray(value, `${path}.observationModes`, issues);
  if (values === undefined) {
    return undefined;
  }

  const modes: ObservationMode[] = [];
  for (const [index, entry] of values.entries()) {
    const mode = enumValue(
      entry,
      OBSERVATION_MODES,
      `${path}.observationModes[${index}]`,
      issues,
    );
    if (mode !== undefined) {
      modes.push(mode);
    }
  }

  if (modes.length === 0) {
    issues.push(
      `${path}.observationModes must contain at least one valid mode`,
    );
  }
  assertUnique(modes, "observation mode", `${path}.observationModes`, issues);
  return modes;
}

function parseRoutes(value: unknown, issues: string[]): RouteConfig[] {
  const values = asArray(value, "configuration.routes", issues);
  if (values === undefined) {
    return [];
  }

  const routes: RouteConfig[] = [];
  for (const [index, entry] of values.entries()) {
    const path = `routes[${index}]`;
    const record = asRecord(entry, path, issues);
    if (record === undefined) {
      continue;
    }

    assertKnownKeys(
      record,
      ["id", "sourceId", "predicate", "actionIds"],
      path,
      issues,
    );
    const id = requiredString(record.id, `${path}.id`, issues);
    const sourceId = requiredString(
      record.sourceId,
      `${path}.sourceId`,
      issues,
    );
    const predicate = parsePredicate(record.predicate, path, issues);
    const actionIds = parseStringArray(
      record.actionIds,
      `${path}.actionIds`,
      issues,
    );

    if (
      id !== undefined &&
      sourceId !== undefined &&
      predicate !== undefined &&
      actionIds !== undefined
    ) {
      if (actionIds.length === 0) {
        issues.push(`${path}.actionIds must contain at least one action`);
      }
      routes.push({ id, sourceId, predicate, actionIds });
    }
  }

  assertUnique(
    routes.map((route) => route.id),
    "route id",
    "routes",
    issues,
  );
  return routes;
}

function parsePredicate(
  value: unknown,
  path: string,
  issues: string[],
): EventPredicate | undefined {
  const record = asRecord(value, `${path}.predicate`, issues);
  if (record === undefined) {
    return undefined;
  }

  assertKnownKeys(
    record,
    ["state", "provider", "repository", "ref", "sha"],
    `${path}.predicate`,
    issues,
  );
  const state = optionalEnum(
    record.state,
    EVENT_STATES,
    `${path}.predicate.state`,
    issues,
  );
  const provider = optionalEnum(
    record.provider,
    SOURCE_PROVIDERS,
    `${path}.predicate.provider`,
    issues,
  );
  const repository = optionalString(
    record.repository,
    `${path}.predicate.repository`,
    issues,
  );
  const ref = optionalString(record.ref, `${path}.predicate.ref`, issues);
  const sha = optionalString(record.sha, `${path}.predicate.sha`, issues);

  return { state, provider, repository, ref, sha };
}

function parseActions(value: unknown, issues: string[]): ActionConfig[] {
  const values = asArray(value, "configuration.actions", issues);
  if (values === undefined) {
    return [];
  }

  const actions: ActionConfig[] = [];
  for (const [index, entry] of values.entries()) {
    const path = `actions[${index}]`;
    const record = asRecord(entry, path, issues);
    if (record === undefined) {
      continue;
    }

    const id = requiredString(record.id, `${path}.id`, issues);
    const kind = record.kind;
    const label = optionalString(record.label, `${path}.label`, issues) ?? id;
    const maxOutcomeBytes = positiveInteger(
      record.maxOutcomeBytes,
      `${path}.maxOutcomeBytes`,
      DEFAULT_OUTCOME_BYTES,
      issues,
    );

    if (kind === "record") {
      assertKnownKeys(
        record,
        ["id", "kind", "label", "secretRef", "maxOutcomeBytes"],
        path,
        issues,
      );
      const secretRef = optionalString(
        record.secretRef,
        `${path}.secretRef`,
        issues,
      );
      if (
        id !== undefined &&
        label !== undefined &&
        maxOutcomeBytes !== undefined
      ) {
        actions.push({ id, kind, label, secretRef, maxOutcomeBytes });
      }
      continue;
    }

    if (kind === "workflow-dispatch") {
      assertKnownKeys(
        record,
        [
          "id",
          "kind",
          "label",
          "provider",
          "repository",
          "workflow",
          "ref",
          "inputs",
          "secretRef",
          "maxOutcomeBytes",
        ],
        path,
        issues,
      );
      const provider = enumValue(
        record.provider,
        WORKFLOW_PROVIDERS,
        `${path}.provider`,
        issues,
      );
      const repository = boundedRequiredString(
        record.repository,
        `${path}.repository`,
        MAX_WORKFLOW_FIELD_BYTES,
        issues,
      );
      const workflow = boundedRequiredString(
        record.workflow,
        `${path}.workflow`,
        MAX_WORKFLOW_FIELD_BYTES,
        issues,
      );
      const ref = boundedRequiredString(
        record.ref,
        `${path}.ref`,
        MAX_WORKFLOW_FIELD_BYTES,
        issues,
      );
      const inputs = parseWorkflowInputs(record.inputs, path, issues);
      const secretRef = requiredString(
        record.secretRef,
        `${path}.secretRef`,
        issues,
      );

      if (
        id !== undefined &&
        label !== undefined &&
        maxOutcomeBytes !== undefined &&
        repository !== undefined &&
        workflow !== undefined &&
        ref !== undefined &&
        inputs !== undefined &&
        secretRef !== undefined &&
        provider !== undefined
      ) {
        actions.push({
          id,
          kind,
          label,
          provider,
          repository,
          workflow,
          ref,
          inputs,
          secretRef,
          maxOutcomeBytes,
        } satisfies WorkflowDispatchActionConfig);
      }
      continue;
    }

    assertKnownKeys(
      record,
      ["id", "kind", "label", "secretRef", "maxOutcomeBytes"],
      path,
      issues,
    );
    issues.push(
      `${path}.kind must be 'record' or 'workflow-dispatch' in this phase`,
    );
  }

  assertUnique(
    actions.map((action) => action.id),
    "action id",
    "actions",
    issues,
  );
  return actions;
}

function parseWorkflowInputs(
  value: unknown,
  path: string,
  issues: string[],
): WorkflowInputs | undefined {
  if (value === undefined) {
    return {};
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    issues.push(`${path}.inputs must be an object of string values`);
    return undefined;
  }

  const inputs = Object.create(null) as Record<string, string>;
  const entries = Object.entries(value);
  if (entries.length > MAX_WORKFLOW_INPUTS) {
    issues.push(
      `${path}.inputs must contain no more than ${MAX_WORKFLOW_INPUTS} values`,
    );
  }
  for (const [name, input] of entries.slice(0, MAX_WORKFLOW_INPUTS)) {
    if (
      byteLength(name) === 0 ||
      byteLength(name) > MAX_WORKFLOW_INPUT_KEY_BYTES
    ) {
      issues.push(
        `${path}.inputs key '${name}' must be from 1 through ${MAX_WORKFLOW_INPUT_KEY_BYTES} bytes`,
      );
      continue;
    }
    if (
      typeof input !== "string" ||
      byteLength(input) > MAX_WORKFLOW_INPUT_VALUE_BYTES
    ) {
      issues.push(
        `${path}.inputs.${name} must be a string of at most ${MAX_WORKFLOW_INPUT_VALUE_BYTES} bytes`,
      );
      continue;
    }
    inputs[name] = input;
  }

  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(inputs);
  } catch {
    serialized = undefined;
  }
  if (
    serialized === undefined ||
    byteLength(serialized) > MAX_WORKFLOW_INPUTS_BYTES
  ) {
    issues.push(
      `${path}.inputs must serialize to no more than ${MAX_WORKFLOW_INPUTS_BYTES} bytes`,
    );
  }
  return inputs;
}

function asRecord(
  value: unknown,
  path: string,
  issues: string[],
): RawRecord | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    issues.push(`${path} must be an object`);
    return undefined;
  }
  return value as RawRecord;
}

function asArray(
  value: unknown,
  path: string,
  issues: string[],
): unknown[] | undefined {
  if (!Array.isArray(value)) {
    issues.push(`${path} must be an array`);
    return undefined;
  }
  return value;
}

function requiredString(
  value: unknown,
  path: string,
  issues: string[],
): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0) {
    issues.push(`${path} must be a non-empty string`);
    return undefined;
  }
  return value;
}

function boundedRequiredString(
  value: unknown,
  path: string,
  maxBytes: number,
  issues: string[],
): string | undefined {
  const string = requiredString(value, path, issues);
  if (string !== undefined && byteLength(string) > maxBytes) {
    issues.push(`${path} must be no more than ${maxBytes} bytes`);
    return undefined;
  }
  return string;
}

function optionalString(
  value: unknown,
  path: string,
  issues: string[],
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return requiredString(value, path, issues);
}

function parseStringArray(
  value: unknown,
  path: string,
  issues: string[],
): string[] | undefined {
  const values = asArray(value, path, issues);
  if (values === undefined) {
    return undefined;
  }

  const strings: string[] = [];
  for (const [index, entry] of values.entries()) {
    const string = requiredString(entry, `${path}[${index}]`, issues);
    if (string !== undefined) {
      strings.push(string);
    }
  }
  return strings;
}

function enumValue<T extends string>(
  value: unknown,
  allowed: ReadonlySet<T>,
  path: string,
  issues: string[],
): T | undefined {
  if (typeof value !== "string" || !allowed.has(value as T)) {
    issues.push(`${path} must be one of: ${[...allowed].join(", ")}`);
    return undefined;
  }
  return value as T;
}

function optionalEnum<T extends string>(
  value: unknown,
  allowed: ReadonlySet<T>,
  path: string,
  issues: string[],
): T | undefined {
  if (value === undefined) {
    return undefined;
  }
  return enumValue(value, allowed, path, issues);
}

function positiveInteger(
  value: unknown,
  path: string,
  defaultValue: number,
  issues: string[],
): number | undefined {
  if (value === undefined) {
    return defaultValue;
  }
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < MIN_OUTCOME_BYTES ||
    value > MAX_OUTCOME_BYTES
  ) {
    issues.push(
      `${path} must be an integer from ${MIN_OUTCOME_BYTES} through ${MAX_OUTCOME_BYTES}`,
    );
    return undefined;
  }
  return value;
}

function optionalPositiveInteger(
  value: unknown,
  path: string,
  issues: string[],
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    issues.push(`${path} must be a positive safe integer`);
    return undefined;
  }
  return value;
}

function assertKnownKeys(
  record: RawRecord,
  allowed: readonly string[],
  path: string,
  issues: string[],
): void {
  const allowedKeys = new Set(allowed);
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) {
      issues.push(`${path}.${key} is not recognized`);
    }
  }
}

function assertUnique(
  values: readonly string[],
  noun: string,
  path: string,
  issues: string[],
): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) {
      issues.push(`${path} contains duplicate ${noun} '${value}'`);
    }
    seen.add(value);
  }
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
