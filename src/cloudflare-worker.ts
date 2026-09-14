import { DurableObject } from "cloudflare:workers";
import {
  DEFAULT_RELAY_BODY_MAX_BYTES,
  DurableMailbox,
  RELAY_MAILBOX_NAME,
  defaultRelayMailboxOptions,
  handleRelayRequest,
  type RelayMailboxStorage,
} from "./relay.ts";

/**
 * Opaque identifier accepted by a Cloudflare Durable Object namespace.
 */
export interface CloudflareRelayObjectId {
  /** Marker method implemented by the Workers runtime object. */
  toString(): string;
}

/**
 * Request stub for one Cloudflare Durable Object instance.
 */
export interface CloudflareRelayObjectStub {
  /** Forward one request to the addressed Durable Object. */
  fetch(request: Request): Promise<Response>;
}

/**
 * Runtime namespace binding used by the relay Worker.
 */
export interface CloudflareRelayObjectNamespace {
  /** Derive the stable mailbox object ID from a name. */
  idFromName(name: string): CloudflareRelayObjectId;
  /** Return a request stub for one object ID. */
  get(id: CloudflareRelayObjectId): CloudflareRelayObjectStub;
}

/**
 * Environment bindings required by the deployed relay Worker and Durable Object.
 */
export interface CloudflareRelayWorkerEnv {
  /** Durable Object namespace containing the ordered mailbox. */
  readonly MAILBOX: CloudflareRelayObjectNamespace;
  /** GitHub webhook HMAC secret, injected as a secret binding. */
  readonly GITHUB_WEBHOOK_SECRET: string;
  /** Conduit mailbox bearer token, injected as a secret binding. */
  readonly CONDUIT_MAILBOX_TOKEN: string;
}

/** Adapter from Cloudflare Durable Object storage to the portable mailbox seam. */
class CloudflareRelayStorage implements RelayMailboxStorage {
  private readonly storage: DurableObjectStorage;

  constructor(storage: DurableObjectStorage) {
    this.storage = storage;
  }

  get(key: string): Promise<unknown> {
    return this.storage.get<unknown>(key);
  }

  put(key: string, value: unknown): Promise<void> {
    return this.storage.put(key, value);
  }
}

/**
 * Alchemy-bound Durable Object that stores the signed GitHub relay mailbox.
 *
 * The object owns no forge credentials and persists only normalized receipt state through the
 * portable `DurableMailbox` implementation.
 */
export class CloudflareRelayMailbox extends DurableObject<CloudflareRelayWorkerEnv> {
  private readonly mailbox: DurableMailbox;

  /** Create a mailbox object over one Cloudflare Durable Object storage instance. */
  constructor(ctx: DurableObjectState, env: CloudflareRelayWorkerEnv) {
    super(ctx, env);
    this.mailbox = new DurableMailbox(
      new CloudflareRelayStorage(ctx.storage),
      defaultRelayMailboxOptions(),
    );
  }

  /** Handle webhook, mailbox read, and mailbox acknowledgment requests. */
  override fetch(request: Request): Promise<Response> {
    return handleRelayRequest(request, {
      mailbox: this.mailbox,
      webhookSecret: this.env.GITHUB_WEBHOOK_SECRET,
      mailboxToken: this.env.CONDUIT_MAILBOX_TOKEN,
      maxBodyBytes: DEFAULT_RELAY_BODY_MAX_BYTES,
      now: undefined,
    });
  }
}

/**
 * Public Worker entrypoint that routes all relay requests to the single named mailbox object.
 *
 * The Alchemy deployment exposes only the relay Worker at its workers.dev URL; mailbox reads and
 * acknowledgments remain bearer-authenticated, and no dashboard or host-control endpoint is bound.
 */
export default {
  fetch(request: Request, env: CloudflareRelayWorkerEnv): Promise<Response> {
    const id = env.MAILBOX.idFromName(RELAY_MAILBOX_NAME);
    return env.MAILBOX.get(id).fetch(request);
  },
};
