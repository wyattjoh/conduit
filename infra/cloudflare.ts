import alchemy from "alchemy";
import { DurableObjectNamespace, Worker } from "alchemy/cloudflare";
import type { Worker as WorkerResource } from "alchemy/cloudflare";

/**
 * Typed, secret-name-only deployment settings for the Cloudflare relay.
 */
export interface CloudflareRelayDeploymentOptions {
  /** Alchemy resource identifier for the Worker. */
  readonly workerId: string;
  /** Cloudflare Worker script name. */
  readonly workerName: string;
  /** Worker entrypoint bundled by Alchemy. */
  readonly entrypoint: string;
  /** Stable Alchemy identifier for the Durable Object namespace. */
  readonly mailboxId: string;
  /** Exported Durable Object class name in the Worker bundle. */
  readonly mailboxClassName: string;
  /** Environment variable name resolved into the webhook secret binding. */
  readonly webhookSecretEnv: string;
  /** Environment variable name resolved into the Conduit mailbox token binding. */
  readonly mailboxTokenEnv: string;
  /** Whether Alchemy should create a reachable workers.dev URL for the relay. */
  readonly workersDevUrl: boolean;
}

/**
 * Reproducible default deployment shape for the Conduit GitHub relay.
 */
export const DEFAULT_CLOUDFLARE_RELAY_DEPLOYMENT = {
  workerId: "relay",
  workerName: "conduit-relay",
  entrypoint: "./src/cloudflare-worker.ts",
  mailboxId: "github-mailbox",
  mailboxClassName: "CloudflareRelayMailbox",
  webhookSecretEnv: "CONDUIT_GITHUB_WEBHOOK_SECRET",
  mailboxTokenEnv: "CONDUIT_MAILBOX_TOKEN",
  workersDevUrl: true,
} as const satisfies CloudflareRelayDeploymentOptions;

/**
 * Resources created by the typed relay deployment helper.
 */
export interface CloudflareRelayResources {
  /** Durable Object namespace that owns ordered mailbox state. */
  readonly mailbox: DurableObjectNamespace;
  /** Worker that exposes the signed webhook and authenticated mailbox routes. */
  readonly worker: WorkerResource;
}

/**
 * Define the Cloudflare relay Worker and SQLite-backed Durable Object through Alchemy.
 *
 * Secret values are resolved only by Alchemy's deployment-time secret helper. They are not part of
 * the typed deployment options, source configuration, or the Worker response contract.
 *
 * @param options Secret-name-only and resource settings for the relay.
 * @returns Alchemy resources for the relay Worker and mailbox namespace.
 */
export async function defineCloudflareRelay(
  options: CloudflareRelayDeploymentOptions = DEFAULT_CLOUDFLARE_RELAY_DEPLOYMENT,
): Promise<CloudflareRelayResources> {
  const mailbox = new DurableObjectNamespace(options.mailboxId, {
    className: options.mailboxClassName,
    sqlite: true,
  });
  const webhookSecret = await alchemy.secret.env(options.webhookSecretEnv);
  const mailboxToken = await alchemy.secret.env(options.mailboxTokenEnv);
  const worker = await Worker(options.workerId, {
    name: options.workerName,
    entrypoint: options.entrypoint,
    format: "esm",
    url: options.workersDevUrl,
    observability: { enabled: true },
    bindings: {
      MAILBOX: mailbox,
      GITHUB_WEBHOOK_SECRET: webhookSecret,
      CONDUIT_MAILBOX_TOKEN: mailboxToken,
    },
  });
  return { mailbox, worker };
}
