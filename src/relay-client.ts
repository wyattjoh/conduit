import {
  RELAY_ACKNOWLEDGE_PATH,
  RELAY_MAILBOX_PATH,
  type RelayMailboxAcknowledgeRequest,
  type RelayMailboxAcknowledgeResult,
  type RelayMailboxBatch,
  type RelayMailboxReadRequest,
  type RelayReceipt,
} from "./relay-contract.ts";
import {
  asRecord,
  decodeRelayMailboxBatch,
  decodeRelayReceipt,
  parseCursorValue,
} from "./relay-validation.ts";

/**
 * Transport seam used by the HTTP mailbox client and local request fakes.
 */
export interface RelayTransport {
  /** Send one HTTP request to the relay. */
  fetch(url: string, init: RequestInit): Promise<Response>;
}

/**
 * Client seam used by Conduit to read and acknowledge relay mailbox pages.
 */
export interface RelayMailboxClient {
  /** Read one ordered page from the requested repository/ref partition. */
  readBatch(request: RelayMailboxReadRequest): Promise<RelayMailboxBatch>;
  /** Acknowledge one partition page after local durable persistence. */
  acknowledge(
    request: RelayMailboxAcknowledgeRequest,
  ): Promise<RelayMailboxAcknowledgeResult>;
}

/**
 * Runtime dependencies used by the authenticated HTTP mailbox client.
 */
export interface HttpRelayMailboxClientOptions {
  /** Relay Worker origin; mailbox paths are appended by the client. */
  readonly baseUrl: string;
  /** Bearer token sent only in outbound mailbox requests. */
  readonly token: string;
  /** Injected transport, or undefined to use the process fetch implementation. */
  readonly transport: RelayTransport | undefined;
}

/**
 * Error raised by the HTTP mailbox client without retaining response bodies.
 */
export class RelayClientError extends Error {
  /** Stable client failure category. */
  readonly kind: "request-failed" | "invalid-response";
  /** HTTP status when a response was received. */
  readonly statusCode: number | undefined;

  /** Create a bounded client error without copying an untrusted response body. */
  constructor(
    kind: "request-failed" | "invalid-response",
    statusCode: number | undefined = undefined,
  ) {
    super(`Relay mailbox ${kind.replaceAll("-", " ")}`);
    this.name = "RelayClientError";
    this.kind = kind;
    this.statusCode = statusCode;
  }
}

/**
 * Authenticated Conduit-side client for ordered relay reads and acknowledgments.
 *
 * The client sends the bearer token in an Authorization header only; it never places the token in
 * a URL, request body, error, or parsed mailbox result.
 */
export class HttpRelayMailboxClient {
  private readonly baseUrl: URL;
  private readonly token: string;
  private readonly transport: RelayTransport;

  /** Create an authenticated mailbox client over an injected or global fetch transport. */
  constructor(options: HttpRelayMailboxClientOptions) {
    let baseUrl: URL;
    try {
      baseUrl = new URL(options.baseUrl);
    } catch {
      throw new RangeError("baseUrl must be a valid relay URL");
    }
    if (baseUrl.protocol !== "https:") {
      throw new RangeError("baseUrl must use HTTPS");
    }
    if (options.token.trim().length === 0) {
      throw new RangeError("token must be a non-empty string");
    }
    this.baseUrl = baseUrl;
    this.token = options.token;
    this.transport = options.transport ?? {
      fetch: (url, init) => globalThis.fetch(url, init),
    };
  }

  /** Read one authenticated mailbox page. */
  async readBatch(
    request: RelayMailboxReadRequest,
  ): Promise<RelayMailboxBatch> {
    const url = new URL(RELAY_MAILBOX_PATH, this.baseUrl);
    if (request.partition !== undefined) {
      url.searchParams.set("repository", request.partition.repository);
      url.searchParams.set("ref", request.partition.ref);
    }
    if (request.cursor !== undefined) {
      url.searchParams.set("cursor", request.cursor);
    }
    if (request.limit !== undefined) {
      url.searchParams.set("limit", String(request.limit));
    }
    if (request.replay) {
      url.searchParams.set("replay", "true");
    }
    const response = await this.send(url.toString(), {
      method: "GET",
      headers: this.headers(),
    });
    return parseRelayMailboxBatch(await responseJson(response));
  }

  /** A short alias for callers that name the operation `read`. */
  read(request: RelayMailboxReadRequest): Promise<RelayMailboxBatch> {
    return this.readBatch(request);
  }

  /** Acknowledge one authenticated, durably processed mailbox cursor. */
  async acknowledge(
    request: RelayMailboxAcknowledgeRequest | string,
  ): Promise<RelayMailboxAcknowledgeResult> {
    const normalizedRequest: RelayMailboxAcknowledgeRequest =
      typeof request === "string"
        ? { partition: undefined, cursor: request }
        : request;
    const url = new URL(RELAY_ACKNOWLEDGE_PATH, this.baseUrl);
    const partition = normalizedRequest.partition;
    const response = await this.send(url.toString(), {
      method: "POST",
      headers: { ...this.headers(), "content-type": "application/json" },
      body: JSON.stringify({
        cursor: normalizedRequest.cursor,
        ...(partition === undefined
          ? {}
          : { repository: partition.repository, ref: partition.ref }),
      }),
    });
    return parseRelayMailboxAcknowledgeResult(await responseJson(response));
  }

  /** Acknowledge using the object-shaped mailbox request for direct callers. */
  acknowledgeRequest(
    request: RelayMailboxAcknowledgeRequest,
  ): Promise<RelayMailboxAcknowledgeResult> {
    return this.acknowledge(request);
  }

  private headers(): HeadersInit {
    return {
      accept: "application/json",
      authorization: `Bearer ${this.token}`,
    };
  }

  private async send(url: string, init: RequestInit): Promise<Response> {
    let response: Response;
    try {
      response = await this.transport.fetch(url, init);
    } catch {
      throw new RelayClientError("request-failed");
    }
    if (!response.ok) {
      throw new RelayClientError("request-failed", response.status);
    }
    return response;
  }
}

/**
 * Compatibility name for the Conduit-side Cloudflare mailbox client.
 */
export const CloudflareRelayMailboxClient = HttpRelayMailboxClient;

/**
 * Validate a decoded mailbox batch returned by the relay.
 */
export function parseRelayMailboxBatch(
  value: unknown,
  expectedCursor: string | undefined = undefined,
): RelayMailboxBatch {
  try {
    return decodeRelayMailboxBatch(value, expectedCursor);
  } catch {
    throw new RelayClientError("invalid-response");
  }
}

/**
 * Validate a decoded mailbox acknowledgment returned by the relay.
 */
export function parseRelayMailboxAcknowledgeResult(
  value: unknown,
): RelayMailboxAcknowledgeResult {
  const record = asRecord(value);
  if (
    record === undefined ||
    typeof record.acknowledgedThrough !== "string" ||
    typeof record.advanced !== "boolean"
  ) {
    throw new RelayClientError("invalid-response");
  }
  let acknowledgedThrough: string;
  try {
    acknowledgedThrough = parseResponseCursor(record.acknowledgedThrough);
  } catch {
    throw new RelayClientError("invalid-response");
  }
  return {
    acknowledgedThrough,
    advanced: record.advanced,
  };
}

/**
 * Validate one relay receipt received from a mailbox transport.
 */
export function parseRelayReceipt(value: unknown): RelayReceipt {
  try {
    return parseRelayReceiptUnsafe(value);
  } catch (error) {
    if (error instanceof RelayClientError) {
      throw error;
    }
    throw new RelayClientError("invalid-response");
  }
}

function parseRelayReceiptUnsafe(value: unknown): RelayReceipt {
  try {
    return decodeRelayReceipt(value);
  } catch {
    throw new RelayClientError("invalid-response");
  }
}

function parseResponseCursor(value: unknown): string {
  if (typeof value !== "string") {
    throw new RelayClientError("invalid-response");
  }
  try {
    return String(parseCursorValue(value));
  } catch {
    throw new RelayClientError("invalid-response");
  }
}

async function responseJson(response: Response): Promise<unknown> {
  try {
    return (await response.json()) as unknown;
  } catch {
    throw new RelayClientError("invalid-response", response.status);
  }
}
