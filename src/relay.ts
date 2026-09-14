/**
 * Stable public relay facade.
 *
 * Domain/storage, webhook/request, client/transport, and shared validation policies live in
 * cohesive modules behind these compatibility exports.
 */
export {
  DEFAULT_RELAY_BODY_MAX_BYTES,
  DEFAULT_RELAY_MAX_BATCH_SIZE,
  DEFAULT_RELAY_MAX_RECEIPTS,
  DEFAULT_RELAY_RETENTION_MS,
  GITHUB_WEBHOOK_PATH,
  RELAY_ACKNOWLEDGE_PATH,
  RELAY_MAILBOX_NAME,
  RELAY_MAILBOX_PATH,
  defaultRelayMailboxOptions,
} from "./relay-contract.ts";
export type {
  GitHubWebhookEventType,
  RelayCheckObservation,
  RelayMailboxAcceptResult,
  RelayMailboxAcknowledgeRequest,
  RelayMailboxAcknowledgeResult,
  RelayMailboxBatch,
  RelayMailboxOptions,
  RelayMailboxPartition,
  RelayMailboxReadRequest,
  RelayMailboxStorage,
  RelayReceipt,
  RelayReceiptDraft,
} from "./relay-contract.ts";

export {
  DurableMailbox,
  InMemoryRelayStorage,
  RelayMailboxError,
} from "./relay-mailbox.ts";
export type { RelayMailboxErrorKind } from "./relay-mailbox.ts";

export {
  defaultRelayHandlerOptions,
  handleCloudflareRelayRequest,
  handleRelayRequest,
  normalizeGitHubWebhook,
  relayReceiptToSourceReceipt,
  verifyGitHubWebhookSignature,
} from "./relay-webhook.ts";
export type {
  RelayHandlerOptions,
  RelayHeaders,
} from "./relay-webhook.ts";

export {
  CloudflareRelayMailboxClient,
  HttpRelayMailboxClient,
  parseRelayMailboxAcknowledgeResult,
  parseRelayMailboxBatch,
  parseRelayReceipt,
  RelayClientError,
} from "./relay-client.ts";
export type {
  HttpRelayMailboxClientOptions,
  RelayMailboxClient,
  RelayTransport,
} from "./relay-client.ts";
