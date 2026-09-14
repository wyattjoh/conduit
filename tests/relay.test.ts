import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
  ConduitApplication,
  ConfigValidationError,
  DurableMailbox,
  HttpRelayMailboxClient,
  InMemoryRelayStorage,
  RecordingActionExecutor,
  defaultRelayMailboxOptions,
  handleRelayRequest,
  type RelayMailboxBatch,
  type RelayMailboxClient,
  type RelayMailboxReadRequest,
  type RelayReceipt,
  type RelayReceiptDraft,
  type RelayTransport,
  type ConduitConfig,
  type GitHubPollRequest,
  parseConfig,
} from "../src/index.ts";

const temporaryDirectories: string[] = [];

function makeClock(start = "2026-09-13T12:00:00.000Z") {
  let current = new Date(start);
  return {
    now: () => new Date(current),
    advance(milliseconds: number): void {
      current = new Date(current.getTime() + milliseconds);
    },
  };
}

function makePushBody(
  repository = "example/devenv-agents",
  ref = "refs/heads/main",
  sha = "abc123",
): string {
  return JSON.stringify({
    ref,
    before: "000000",
    after: sha,
    repository: {
      full_name: repository,
      pushed_at: "2026-09-13T11:59:59Z",
    },
    head_commit: {
      id: sha,
      timestamp: "2026-09-13T12:00:00Z",
    },
    sensitive: "must-not-be-retained",
  });
}

function signatureFor(body: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

function webhookRequest(
  body: string,
  secret: string,
  deliveryId = "delivery-1",
  event = "push",
): Request {
  return new Request("https://relay.invalid/webhooks/github", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-delivery": deliveryId,
      "x-github-event": event,
      "x-hub-signature-256": signatureFor(body, secret),
    },
    body,
  });
}

function makeRelay(
  clock = makeClock(),
  overrides: Record<string, unknown> = {},
): DurableMailbox {
  return new DurableMailbox(new InMemoryRelayStorage(), {
    ...defaultRelayMailboxOptions(clock.now),
    ...overrides,
  });
}

function handlerOptions(
  mailbox: DurableMailbox,
  overrides: Record<string, unknown> = {},
) {
  return {
    mailbox,
    webhookSecret: "webhook-secret",
    mailboxToken: "mailbox-token",
    maxBodyBytes: 32_768,
    now: undefined,
    ...overrides,
  };
}

async function jsonResponse(
  response: Response,
): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

function makeDraft(
  deliveryId: string,
  sha: string,
  observedAt = "2026-09-13T12:00:00.000Z",
  repository = "example/devenv-agents",
  ref = "refs/heads/main",
): RelayReceiptDraft {
  return {
    provider: "github",
    deliveryId,
    eventType: "push",
    action: undefined,
    repository,
    ref,
    sha,
    observedAt,
    check: undefined,
  };
}

function makeRelayConfig(): ConduitConfig {
  return parseConfig({
    version: 1,
    secrets: [],
    sources: [
      {
        id: "github-upstream",
        provider: "github",
        repository: "example/devenv-agents",
        ref: "refs/heads/main",
        observationModes: ["poll", "webhook"],
      },
    ],
    routes: [],
    actions: [],
  });
}

function makeRelayActionConfig(): ConduitConfig {
  return parseConfig({
    version: 1,
    secrets: [],
    sources: [
      {
        id: "github-upstream",
        provider: "github",
        repository: "example/devenv-agents",
        ref: "refs/heads/main",
        observationModes: ["poll", "webhook"],
      },
    ],
    routes: [
      {
        id: "record-green",
        sourceId: "github-upstream",
        predicate: { state: "green" },
        actionIds: ["record-revision"],
      },
    ],
    actions: [
      {
        id: "record-revision",
        kind: "record",
        label: "recorded upstream revision",
      },
    ],
  });
}

function makeRelayBatch(
  receipts: readonly RelayReceipt[],
  cursor = "0",
  nextCursor = cursor,
): RelayMailboxBatch {
  return {
    cursor,
    nextCursor,
    hasMore: false,
    receipts,
  };
}

function makeClient(
  batch: RelayMailboxBatch,
  onAcknowledge: (cursor: string) => Promise<void> = async () => undefined,
): RelayMailboxClient {
  return {
    async readBatch(_request: RelayMailboxReadRequest) {
      return batch;
    },
    async acknowledge(request) {
      await onAcknowledge(request.cursor);
      return {
        acknowledgedThrough: request.cursor,
        advanced: true,
      };
    },
  };
}

async function makeTemporaryDatabase(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "conduit-relay-test-"));
  temporaryDirectories.push(directory);
  return join(directory, "conduit.sqlite");
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map(async (directory) => rm(directory, { recursive: true })),
  );
});

describe("Cloudflare relay request boundary", () => {
  test("accepts a signed push and stores only normalized bounded receipt data", async () => {
    const mailbox = makeRelay();
    const body = makePushBody();
    const response = await handleRelayRequest(
      webhookRequest(body, "webhook-secret"),
      handlerOptions(mailbox),
    );

    expect(response.status).toBe(202);
    const responseBody = await jsonResponse(response);
    expect(responseBody.accepted).toBe(true);
    expect(responseBody.receiptId).toBe("github-webhook:delivery-1");
    expect(JSON.stringify(responseBody)).not.toContain("webhook-secret");

    const batch = await mailbox.readBatch({
      partition: undefined,
      cursor: undefined,
      limit: undefined,
      replay: false,
    });
    expect(batch.receipts).toHaveLength(1);
    expect(batch.receipts[0]).toMatchObject({
      provider: "github",
      deliveryId: "delivery-1",
      eventType: "push",
      repository: "example/devenv-agents",
      ref: "refs/heads/main",
      sha: "abc123",
      state: "not-green",
      observedAt: "2026-09-13T12:00:00Z",
    });
    expect(JSON.stringify(batch)).not.toContain("must-not-be-retained");
    expect(JSON.stringify(batch)).not.toContain("x-hub-signature-256");
    expect(JSON.stringify(batch)).not.toContain("webhook-secret");
  });

  test("uses Web APIs when the Node Buffer global is unavailable", async () => {
    const mailbox = makeRelay();
    const body = makePushBody();
    const runtime = globalThis as Omit<typeof globalThis, "Buffer"> & {
      Buffer?: unknown;
    };
    const previousBuffer = runtime.Buffer;
    try {
      runtime.Buffer = undefined;
      const response = await handleRelayRequest(
        webhookRequest(body, "webhook-secret", "delivery-without-buffer"),
        handlerOptions(mailbox),
      );
      expect(response.status).toBe(202);
    } finally {
      if (previousBuffer === undefined) {
        delete runtime.Buffer;
      } else {
        runtime.Buffer = previousBuffer;
      }
    }
  });

  test("rejects invalid signatures without parsing or storing work", async () => {
    const mailbox = makeRelay();
    const body = makePushBody();
    const request = new Request("https://relay.invalid/webhooks/github", {
      method: "POST",
      headers: {
        "x-github-delivery": "delivery-invalid-signature",
        "x-github-event": "push",
        "x-hub-signature-256": signatureFor(body, "another-secret"),
      },
      body,
    });

    const response = await handleRelayRequest(request, handlerOptions(mailbox));

    expect(response.status).toBe(401);
    expect(await jsonResponse(response)).toEqual({ error: "unauthorized" });
    expect(
      (
        await mailbox.readBatch({
          partition: undefined,
          cursor: undefined,
          limit: undefined,
          replay: false,
        })
      ).receipts,
    ).toEqual([]);
  });

  test("rejects unsupported event types and oversized bodies before storage", async () => {
    const mailbox = makeRelay();
    const unsupportedBody = JSON.stringify({ sensitive: "not-retained" });
    const unsupported = await handleRelayRequest(
      webhookRequest(
        unsupportedBody,
        "webhook-secret",
        "delivery-ping",
        "ping",
      ),
      handlerOptions(mailbox),
    );
    expect(unsupported.status).toBe(400);
    expect(await jsonResponse(unsupported)).toEqual({
      error: "unsupported-event",
    });

    const oversizedBody = makePushBody() + "x".repeat(1_000);
    const oversized = await handleRelayRequest(
      new Request("https://relay.invalid/webhooks/github", {
        method: "POST",
        headers: {
          "content-length": String(
            new TextEncoder().encode(oversizedBody).byteLength,
          ),
          "x-github-delivery": "delivery-oversized",
          "x-github-event": "push",
          "x-hub-signature-256": signatureFor(oversizedBody, "webhook-secret"),
        },
        body: oversizedBody,
      }),
      handlerOptions(mailbox, { maxBodyBytes: 128 }),
    );
    expect(oversized.status).toBe(413);
    expect(await jsonResponse(oversized)).toEqual({ error: "body-too-large" });

    const chunkedBody = makePushBody() + "y".repeat(1_000);
    const chunkedOversized = await handleRelayRequest(
      new Request("https://relay.invalid/webhooks/github", {
        method: "POST",
        headers: {
          "x-github-delivery": "delivery-chunked-oversized",
          "x-github-event": "push",
          "x-hub-signature-256": signatureFor(chunkedBody, "webhook-secret"),
        },
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(chunkedBody));
            controller.close();
          },
        }),
      }),
      handlerOptions(mailbox, { maxBodyBytes: 128 }),
    );
    expect(chunkedOversized.status).toBe(413);
    expect(await jsonResponse(chunkedOversized)).toEqual({
      error: "body-too-large",
    });

    expect(
      (
        await mailbox.readBatch({
          partition: undefined,
          cursor: undefined,
          limit: undefined,
          replay: false,
        })
      ).receipts,
    ).toEqual([]);
  });

  test("supports check-run normalization without retaining the webhook body", async () => {
    const mailbox = makeRelay();
    const body = JSON.stringify({
      action: "completed",
      repository: { full_name: "example/devenv-agents" },
      check_run: {
        name: "build",
        head_sha: "def456",
        status: "completed",
        conclusion: "success",
        completed_at: "2026-09-13T12:05:00Z",
        check_suite: { head_branch: "main" },
      },
      token: "not-retained",
    });
    const response = await handleRelayRequest(
      webhookRequest(body, "webhook-secret", "delivery-check", "check_run"),
      handlerOptions(mailbox),
    );

    expect(response.status).toBe(202);
    const receipt = (
      await mailbox.readBatch({
        partition: undefined,
        cursor: undefined,
        limit: undefined,
        replay: false,
      })
    ).receipts[0];
    expect(receipt).toMatchObject({
      eventType: "check_run",
      action: "completed",
      repository: "example/devenv-agents",
      ref: "refs/heads/main",
      sha: "def456",
      observedAt: "2026-09-13T12:05:00Z",
      check: {
        name: "build",
        status: "completed",
        conclusion: "success",
      },
    });
    expect(JSON.stringify(receipt)).not.toContain("not-retained");
  });

  test("requires the mailbox token for reads and acknowledgments", async () => {
    const mailbox = makeRelay();
    await mailbox.accept(makeDraft("delivery-1", "abc123"));

    const unauthorizedRead = await handleRelayRequest(
      new Request("https://relay.invalid/mailbox"),
      handlerOptions(mailbox),
    );
    expect(unauthorizedRead.status).toBe(401);

    const authorizedRead = await handleRelayRequest(
      new Request("https://relay.invalid/mailbox?limit=1", {
        headers: { authorization: "Bearer mailbox-token" },
      }),
      handlerOptions(mailbox),
    );
    expect(authorizedRead.status).toBe(200);
    expect((await jsonResponse(authorizedRead)).receipts).toHaveLength(1);

    const unauthorizedAck = await handleRelayRequest(
      new Request("https://relay.invalid/mailbox/ack", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cursor: "1" }),
      }),
      handlerOptions(mailbox),
    );
    expect(unauthorizedAck.status).toBe(401);

    const authorizedAck = await handleRelayRequest(
      new Request("https://relay.invalid/mailbox/ack", {
        method: "POST",
        headers: {
          authorization: "Bearer mailbox-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ cursor: "1" }),
      }),
      handlerOptions(mailbox),
    );
    expect(authorizedAck.status).toBe(200);
    expect(await jsonResponse(authorizedAck)).toMatchObject({
      acknowledgedThrough: "1",
      advanced: true,
    });
  });
  test("preserves ordered mailbox semantics through signed and authenticated HTTP", async () => {
    const clock = makeClock();
    const mailbox = makeRelay(clock, { retentionMs: 1_000 });
    const options = handlerOptions(mailbox, { now: clock.now });
    const firstBody = makePushBody(
      "example/devenv-agents",
      "refs/heads/main",
      "abc123",
    );
    const secondBody = makePushBody(
      "example/devenv-agents",
      "refs/heads/main",
      "def456",
    );

    const first = await handleRelayRequest(
      webhookRequest(firstBody, "webhook-secret", "delivery-1"),
      options,
    );
    const duplicate = await handleRelayRequest(
      webhookRequest(firstBody, "webhook-secret", "delivery-1"),
      options,
    );
    const second = await handleRelayRequest(
      webhookRequest(secondBody, "webhook-secret", "delivery-2"),
      options,
    );
    expect(first.status).toBe(202);
    expect((await jsonResponse(duplicate)).duplicate).toBe(true);
    expect(second.status).toBe(202);

    const read = (query = "") =>
      handleRelayRequest(
        new Request(`https://relay.invalid/mailbox${query}`, {
          headers: { authorization: "Bearer mailbox-token" },
        }),
        options,
      );
    const acknowledge = (cursor: string) =>
      handleRelayRequest(
        new Request("https://relay.invalid/mailbox/ack", {
          method: "POST",
          headers: {
            authorization: "Bearer mailbox-token",
            "content-type": "application/json",
          },
          body: JSON.stringify({ cursor }),
        }),
        options,
      );

    const firstPageResponse = await read("?limit=1");
    const firstPage = await jsonResponse(firstPageResponse);
    expect(firstPageResponse.status).toBe(200);
    expect(firstPage).toMatchObject({
      cursor: "0",
      nextCursor: "1",
      hasMore: true,
    });
    expect(firstPage.receipts).toHaveLength(1);
    expect(JSON.stringify(firstPage)).not.toContain("must-not-be-retained");
    expect(firstPageResponse.headers.get("x-hub-signature-256")).toBeNull();

    const firstAcknowledgment = await acknowledge("1");
    expect(firstAcknowledgment.status).toBe(200);
    expect(await jsonResponse(firstAcknowledgment)).toMatchObject({
      acknowledgedThrough: "1",
      advanced: true,
    });

    const secondPageResponse = await read("?cursor=1");
    const secondPage = await jsonResponse(secondPageResponse);
    expect(secondPage).toMatchObject({
      cursor: "1",
      nextCursor: "2",
      hasMore: false,
    });
    expect(secondPage.receipts).toHaveLength(1);

    const cumulativeAcknowledgment = await acknowledge("2");
    expect(cumulativeAcknowledgment.status).toBe(200);
    expect(await jsonResponse(cumulativeAcknowledgment)).toMatchObject({
      acknowledgedThrough: "2",
      advanced: true,
    });

    const normalAfterAcknowledgment = await read("?cursor=0");
    expect(await jsonResponse(normalAfterAcknowledgment)).toMatchObject({
      cursor: "0",
      nextCursor: "0",
      hasMore: false,
      receipts: [],
    });
    const replay = await read("?cursor=0&replay=true");
    const replayBody = await jsonResponse(replay);
    expect(
      (replayBody.receipts as Array<Record<string, unknown>>).map(
        (receipt) => receipt.deliveryId,
      ),
    ).toEqual(["delivery-1", "delivery-2"]);

    const futureRead = await read("?cursor=3");
    expect(futureRead.status).toBe(400);
    expect(await jsonResponse(futureRead)).toEqual({ error: "invalid-cursor" });
    const futureAcknowledgment = await acknowledge("3");
    expect(futureAcknowledgment.status).toBe(400);
    expect(await jsonResponse(futureAcknowledgment)).toEqual({
      error: "invalid-cursor",
    });
    const replayAfterRejectedRequests = await read("?cursor=0&replay=true");
    expect(
      (await jsonResponse(replayAfterRejectedRequests)).receipts,
    ).toHaveLength(2);

    clock.advance(1_001);
    const expired = await read("?cursor=0&replay=true");
    expect(await jsonResponse(expired)).toMatchObject({
      cursor: "0",
      nextCursor: "0",
      hasMore: false,
      receipts: [],
    });
  });
});

describe("durable mailbox contract", () => {
  test("deduplicates delivery IDs while preserving ordered receipts", async () => {
    const mailbox = makeRelay();
    const first = await mailbox.accept(makeDraft("delivery-1", "abc123"));
    const duplicate = await mailbox.accept(makeDraft("delivery-1", "abc123"));
    const second = await mailbox.accept(makeDraft("delivery-2", "def456"));

    expect(first.status).toBe("accepted");
    expect(duplicate.status).toBe("duplicate");
    expect(duplicate.receipt?.sequence).toBe(1);
    expect(second.status).toBe("accepted");

    const page = await mailbox.readBatch({
      partition: undefined,
      cursor: undefined,
      limit: 1,
      replay: false,
    });
    expect(page.receipts.map((receipt) => receipt.deliveryId)).toEqual([
      "delivery-1",
    ]);
    expect(page.nextCursor).toBe("1");
    expect(page.hasMore).toBe(true);

    await mailbox.acknowledge({
      partition: undefined,
      cursor: page.nextCursor,
    });
    const secondPage = await mailbox.readBatch({
      partition: undefined,
      cursor: page.nextCursor,
      limit: undefined,
      replay: false,
    });
    expect(secondPage.receipts.map((receipt) => receipt.deliveryId)).toEqual([
      "delivery-2",
    ]);
  });

  test("partitions sequences and acknowledgments by repository and ref", async () => {
    const mailbox = makeRelay();
    await mailbox.accept(makeDraft("delivery-a", "abc123"));
    await mailbox.accept(
      makeDraft(
        "delivery-b",
        "def456",
        "2026-09-13T12:00:00.000Z",
        "example/other-repository",
      ),
    );

    const firstPartition = {
      repository: "example/devenv-agents",
      ref: "refs/heads/main",
    };
    const secondPartition = {
      repository: "example/other-repository",
      ref: "refs/heads/main",
    };
    const firstPage = await mailbox.readBatch({
      partition: firstPartition,
      cursor: undefined,
      limit: undefined,
      replay: false,
    });
    const secondPage = await mailbox.readBatch({
      partition: secondPartition,
      cursor: undefined,
      limit: undefined,
      replay: false,
    });
    expect(firstPage.receipts.map((receipt) => receipt.deliveryId)).toEqual([
      "delivery-a",
    ]);
    expect(secondPage.receipts.map((receipt) => receipt.deliveryId)).toEqual([
      "delivery-b",
    ]);
    expect(firstPage.receipts[0]?.sequence).toBe(1);
    expect(secondPage.receipts[0]?.sequence).toBe(1);

    await mailbox.acknowledge({
      partition: firstPartition,
      cursor: firstPage.nextCursor,
    });
    expect(
      (
        await mailbox.readBatch({
          partition: firstPartition,
          cursor: "0",
          limit: undefined,
          replay: false,
        })
      ).receipts,
    ).toEqual([]);
    expect(
      (
        await mailbox.readBatch({
          partition: secondPartition,
          cursor: "0",
          limit: undefined,
          replay: false,
        })
      ).receipts,
    ).toHaveLength(1);
    await expect(
      mailbox.readBatch({
        partition: undefined,
        cursor: "0",
        limit: undefined,
        replay: false,
      }),
    ).rejects.toMatchObject({ kind: "invalid-partition" });
  });

  test("supports replay of acknowledged receipts until retention removes them", async () => {
    const clock = makeClock();
    const mailbox = makeRelay(clock, { retentionMs: 1_000 });
    await mailbox.accept(makeDraft("delivery-1", "abc123"));
    await mailbox.acknowledge({ partition: undefined, cursor: "1" });

    const normal = await mailbox.readBatch({
      partition: undefined,
      cursor: "0",
      limit: undefined,
      replay: false,
    });
    expect(normal.receipts).toEqual([]);

    const replay = await mailbox.readBatch({
      partition: undefined,
      cursor: "0",
      limit: undefined,
      replay: true,
    });
    expect(replay.receipts.map((receipt) => receipt.deliveryId)).toEqual([
      "delivery-1",
    ]);

    clock.advance(1_001);
    const expired = await mailbox.readBatch({
      partition: undefined,
      cursor: "0",
      limit: undefined,
      replay: true,
    });
    expect(expired.receipts).toEqual([]);
    const next = await mailbox.accept(makeDraft("delivery-2", "def456"));
    expect(next.receipt?.sequence).toBe(2);
  });

  test("rejects a conflicting second payload for an existing delivery ID", async () => {
    const mailbox = makeRelay();
    await mailbox.accept(makeDraft("delivery-1", "abc123"));

    const conflict = await mailbox.accept(makeDraft("delivery-1", "different"));

    expect(conflict.status).toBe("conflict");
    expect(conflict.receipt).toBeUndefined();
    expect(
      (
        await mailbox.readBatch({
          partition: undefined,
          cursor: undefined,
          limit: undefined,
          replay: true,
        })
      ).receipts,
    ).toHaveLength(1);
  });

  test("rejects invalid and future cursors without exposing storage details", async () => {
    const mailbox = makeRelay();
    await mailbox.accept(makeDraft("delivery-1", "abc123"));

    await expect(
      mailbox.readBatch({
        partition: undefined,
        cursor: "not-a-cursor",
        limit: undefined,
        replay: false,
      }),
    ).rejects.toMatchObject({ kind: "invalid-cursor" });
    await expect(
      mailbox.acknowledge({ partition: undefined, cursor: "2" }),
    ).rejects.toMatchObject({
      kind: "invalid-cursor",
    });
    await expect(
      mailbox.readBatch({
        partition: undefined,
        cursor: "0",
        limit: 0,
        replay: false,
      }),
    ).rejects.toMatchObject({ kind: "invalid-limit" });
    await expect(
      mailbox.readBatch({
        partition: undefined,
        cursor: "0",
        limit: 101,
        replay: false,
      }),
    ).rejects.toMatchObject({ kind: "invalid-limit" });
  });
});

describe("Conduit relay ingestion", () => {
  test("promotes a new webhook through the shared poll and action path", async () => {
    const databasePath = await makeTemporaryDatabase();
    const clock = makeClock();
    const pollRequests: GitHubPollRequest[] = [];
    const application = new ConduitApplication(makeRelayActionConfig(), {
      databasePath,
      executor: new RecordingActionExecutor(),
      githubProvider: {
        async poll(request) {
          pollRequests.push(request);
          return {
            status: "changed",
            sha: "abc123",
            requiredChecks: ["build"],
            checkRuns: [
              {
                name: "build",
                sha: "abc123",
                status: "completed",
                conclusion: "success",
              },
            ],
            etag: '"abc123"',
            lastModified: "2026-09-13T12:00:00.000Z",
            providerCursor: "abc123",
            observedAt: "2026-09-13T12:00:00.000Z",
            deliveryId: "delivery-poll",
          };
        },
      },
      githubWorkflowProvider: undefined,
      forgejoWorkflowProvider: undefined,
      secretResolver: undefined,
      forgejoSecretResolver: undefined,
      hostReconciliation: undefined,
      now: clock.now,
      leaseTimer: undefined,
      leaseDurationMs: 1_000,
      maxAttempts: 3,
      retryBaseDelayMs: 10,
      maxOutcomeBytes: 4_096,
      acquireProcessLease: true,
    });
    const mailbox = makeRelay(clock);
    const accepted = await mailbox.accept(
      makeDraft("delivery-webhook", "abc123"),
    );
    const relayReceipt = accepted.receipt;
    if (relayReceipt === undefined) {
      throw new Error("test mailbox did not accept the receipt");
    }

    const result = await application.ingestRelayBatch(
      "github-upstream",
      makeClient(makeRelayBatch([relayReceipt], "0", "1")),
    );
    const runs = await application.runPendingActions();
    const snapshot = application.inspect();

    expect(result.poll?.status).toBe("green");
    expect(pollRequests).toHaveLength(1);
    expect(pollRequests[0]?.cursor).toBeUndefined();
    expect(snapshot.receipts).toHaveLength(2);
    expect(
      snapshot.receipts.map((receipt) => receipt.observationMode).sort(),
    ).toEqual(["poll", "webhook"]);
    expect(
      snapshot.receipts.map((receipt) => receipt.deliveryId).sort(),
    ).toEqual(["delivery-poll", "delivery-webhook"]);
    expect(snapshot.events).toHaveLength(1);
    expect(snapshot.events[0]?.receiptCount).toBe(2);
    expect(snapshot.actions).toHaveLength(1);
    expect(snapshot.actions[0]?.routeIds).toEqual(["record-green"]);
    expect(snapshot.actions[0]?.attemptHistory).toHaveLength(1);
    expect(
      snapshot.actions[0]?.attemptHistory[0]?.outcome?.correlation,
    ).toEqual(
      expect.objectContaining({
        eventKey: snapshot.events[0]?.eventKey,
        actionId: "record-revision",
        planId: snapshot.actions[0]?.planId,
        attemptId: snapshot.actions[0]?.attemptHistory[0]?.attemptId,
        routeIds: ["record-green"],
      }),
    );
    expect(runs).toHaveLength(1);

    application.close();
  });

  test("replays a webhook after restart without creating another canonical action", async () => {
    const databasePath = await makeTemporaryDatabase();
    const clock = makeClock();
    const mailbox = makeRelay(clock);
    const accepted = await mailbox.accept(
      makeDraft("delivery-webhook", "abc123"),
    );
    const relayReceipt = accepted.receipt;
    if (relayReceipt === undefined) {
      throw new Error("test mailbox did not accept the receipt");
    }
    let pollCount = 0;
    const provider = {
      async poll(_request: GitHubPollRequest) {
        pollCount += 1;
        return {
          status: "changed" as const,
          sha: "abc123",
          requiredChecks: ["build"],
          checkRuns: [
            {
              name: "build",
              sha: "abc123",
              status: "completed" as const,
              conclusion: "success" as const,
            },
          ],
          etag: '"abc123"',
          lastModified: "2026-09-13T12:00:00.000Z",
          providerCursor: "abc123",
          observedAt: "2026-09-13T12:00:00.000Z",
          deliveryId: "delivery-poll",
        };
      },
    };
    const makeApplication = () =>
      new ConduitApplication(makeRelayActionConfig(), {
        databasePath,
        executor: new RecordingActionExecutor(),
        githubProvider: provider,
        githubWorkflowProvider: undefined,
        forgejoWorkflowProvider: undefined,
        secretResolver: undefined,
        forgejoSecretResolver: undefined,
        hostReconciliation: undefined,
        now: clock.now,
        leaseTimer: undefined,
        leaseDurationMs: 1_000,
        maxAttempts: 3,
        retryBaseDelayMs: 10,
        maxOutcomeBytes: 4_096,
        acquireProcessLease: true,
      });

    const firstApplication = makeApplication();
    await firstApplication.ingestRelayBatch(
      "github-upstream",
      makeClient(makeRelayBatch([relayReceipt], "0", "1")),
    );
    firstApplication.close();

    const secondApplication = makeApplication();
    const replay = await secondApplication.ingestRelayBatch(
      "github-upstream",
      makeClient(makeRelayBatch([relayReceipt], "0", "1")),
    );
    const runs = await secondApplication.runPendingActions();
    const snapshot = secondApplication.inspect();

    expect(replay.receipts[0]?.ingestion.receiptAccepted).toBe(false);
    expect(snapshot.receipts).toHaveLength(2);
    expect(snapshot.events).toHaveLength(1);
    expect(snapshot.actions).toHaveLength(1);
    expect(runs).toHaveLength(1);
    expect(pollCount).toBe(1);

    secondApplication.close();
  });

  test("replay ingestion preserves the real mailbox cursor until normal consumption", async () => {
    const databasePath = await makeTemporaryDatabase();
    const clock = makeClock();
    const application = new ConduitApplication(makeRelayConfig(), {
      databasePath,
      executor: undefined,
      githubProvider: undefined,
      githubWorkflowProvider: undefined,
      forgejoWorkflowProvider: undefined,
      secretResolver: undefined,
      forgejoSecretResolver: undefined,
      hostReconciliation: undefined,
      now: clock.now,
      leaseTimer: undefined,
      leaseDurationMs: 1_000,
      maxAttempts: 3,
      retryBaseDelayMs: 10,
      maxOutcomeBytes: 4_096,
      acquireProcessLease: true,
    });
    const mailbox = makeRelay(clock);
    const relayClient = new HttpRelayMailboxClient({
      baseUrl: "https://relay.invalid/",
      token: "mailbox-token",
      transport: {
        fetch: async (url, init) =>
          handleRelayRequest(new Request(url, init), handlerOptions(mailbox)),
      },
    });
    const accepted = await mailbox.accept(
      makeDraft("delivery-replay", "abc123"),
    );
    if (accepted.receipt === undefined) {
      throw new Error("test mailbox did not accept the receipt");
    }
    const partition = {
      repository: "example/devenv-agents",
      ref: "refs/heads/main",
    };

    const replay = await application.ingestRelayBatch(
      "github-upstream",
      relayClient,
      {
        partition: undefined,
        cursor: undefined,
        limit: undefined,
        replay: true,
      },
    );
    const stillPending = await relayClient.readBatch({
      partition,
      cursor: undefined,
      limit: undefined,
      replay: false,
    });

    const normal = await application.ingestRelayBatch(
      "github-upstream",
      relayClient,
      {
        partition: undefined,
        cursor: undefined,
        limit: undefined,
        replay: false,
      },
    );
    const afterAcknowledgment = await relayClient.readBatch({
      partition,
      cursor: undefined,
      limit: undefined,
      replay: false,
    });

    expect(replay.acknowledged).toBe(false);
    expect(replay.receipts[0]?.ingestion.receiptAccepted).toBe(true);
    expect(stillPending.receipts).toHaveLength(1);
    expect(stillPending.receipts[0]?.deliveryId).toBe("delivery-replay");
    expect(normal.acknowledged).toBe(true);
    expect(normal.receipts[0]?.ingestion.receiptAccepted).toBe(false);
    expect(afterAcknowledgment.receipts).toEqual([]);
    expect(application.inspect().receipts).toHaveLength(1);

    application.close();
  });

  test("persists every relay receipt before acknowledging its ordered batch", async () => {
    const databasePath = await makeTemporaryDatabase();
    const application = new ConduitApplication(makeRelayConfig(), {
      databasePath,
      executor: undefined,
      githubProvider: undefined,
      githubWorkflowProvider: undefined,
      forgejoWorkflowProvider: undefined,
      secretResolver: undefined,
      forgejoSecretResolver: undefined,
      hostReconciliation: undefined,
      now: () => new Date("2026-09-13T12:10:00.000Z"),
      leaseTimer: undefined,
      leaseDurationMs: 1_000,
      maxAttempts: 3,
      retryBaseDelayMs: 10,
      maxOutcomeBytes: 4_096,
      acquireProcessLease: true,
    });
    const mailbox = makeRelay();
    const accepted = await mailbox.accept(makeDraft("delivery-1", "abc123"));
    const receipt = accepted.receipt;
    if (receipt === undefined) {
      throw new Error("test mailbox did not accept the receipt");
    }

    let persistedBeforeAcknowledgment = false;
    let acknowledgedCursor: string | undefined;
    const client = makeClient(
      makeRelayBatch([receipt], "0", "1"),
      async (cursor) => {
        acknowledgedCursor = cursor;
        persistedBeforeAcknowledgment =
          application.inspect().receipts.length === 1;
      },
    );

    const result = await application.ingestRelayBatch(
      "github-upstream",
      client,
      {
        partition: undefined,
        cursor: undefined,
        limit: undefined,
        replay: false,
      },
    );

    expect(result.acknowledged).toBe(true);
    expect(acknowledgedCursor).toBe("1");
    expect(persistedBeforeAcknowledgment).toBe(true);
    expect(result.receipts[0]?.ingestion.receiptAccepted).toBe(true);
    expect(application.inspect().receipts).toHaveLength(1);
    application.close();
  });

  test("does not acknowledge when local source validation rejects the relay receipt", async () => {
    const databasePath = await makeTemporaryDatabase();
    const application = new ConduitApplication(makeRelayConfig(), {
      databasePath,
      executor: undefined,
      githubProvider: undefined,
      githubWorkflowProvider: undefined,
      forgejoWorkflowProvider: undefined,
      secretResolver: undefined,
      forgejoSecretResolver: undefined,
      hostReconciliation: undefined,
      now: () => new Date("2026-09-13T12:10:00.000Z"),
      leaseTimer: undefined,
      leaseDurationMs: 1_000,
      maxAttempts: 3,
      retryBaseDelayMs: 10,
      maxOutcomeBytes: 4_096,
      acquireProcessLease: true,
    });
    const mailbox = makeRelay();
    const accepted = await mailbox.accept(
      makeDraft(
        "delivery-1",
        "abc123",
        "2026-09-13T12:00:00.000Z",
        "example/unconfigured-repository",
      ),
    );
    const receipt = accepted.receipt;
    if (receipt === undefined) {
      throw new Error("test mailbox did not accept the receipt");
    }
    let acknowledgeCount = 0;
    const client = makeClient(makeRelayBatch([receipt], "0", "1"), async () => {
      acknowledgeCount += 1;
    });

    await expect(
      application.ingestRelayBatch("github-upstream", client, {
        partition: undefined,
        cursor: undefined,
        limit: undefined,
        replay: false,
      }),
    ).rejects.toThrow("repository must match");
    expect(acknowledgeCount).toBe(0);
    expect(application.inspect().receipts).toEqual([]);
    application.close();
  });

  test("rejects malformed mailbox cursors before acknowledging any receipt", async () => {
    const databasePath = await makeTemporaryDatabase();
    const application = new ConduitApplication(makeRelayConfig(), {
      databasePath,
      executor: undefined,
      githubProvider: undefined,
      githubWorkflowProvider: undefined,
      forgejoWorkflowProvider: undefined,
      secretResolver: undefined,
      forgejoSecretResolver: undefined,
      hostReconciliation: undefined,
      now: () => new Date("2026-09-13T12:10:00.000Z"),
      leaseTimer: undefined,
      leaseDurationMs: 1_000,
      maxAttempts: 3,
      retryBaseDelayMs: 10,
      maxOutcomeBytes: 4_096,
      acquireProcessLease: true,
    });
    const mailbox = makeRelay();
    const first = await mailbox.accept(makeDraft("delivery-1", "abc123"));
    const second = await mailbox.accept(makeDraft("delivery-2", "def456"));
    if (first.receipt === undefined || second.receipt === undefined) {
      throw new Error("test mailbox did not accept the receipts");
    }

    const malformedBatches: RelayMailboxBatch[] = [
      {
        cursor: "0",
        nextCursor: "2",
        hasMore: false,
        receipts: [first.receipt],
      },
      {
        cursor: "0",
        nextCursor: "1",
        hasMore: false,
        receipts: [second.receipt, first.receipt],
      },
      {
        cursor: "5",
        nextCursor: "6",
        hasMore: false,
        receipts: [{ ...first.receipt, sequence: 6 }],
      },
      {
        cursor: "2",
        nextCursor: "1",
        hasMore: false,
        receipts: [],
      },
      {
        cursor: "0",
        nextCursor: "0",
        hasMore: true,
        receipts: [],
      },
    ];
    let acknowledgeCount = 0;
    for (const batch of malformedBatches) {
      await expect(
        application.ingestRelayBatch(
          "github-upstream",
          makeClient(batch, async () => {
            acknowledgeCount += 1;
          }),
          {
            partition: undefined,
            cursor: undefined,
            limit: undefined,
            replay: false,
          },
        ),
      ).rejects.toMatchObject({ kind: "invalid-response" });
    }
    expect(acknowledgeCount).toBe(0);
    expect(application.inspect().receipts).toEqual([]);
    application.close();
  });

  test("allows webhook mode only for GitHub sources", () => {
    expect(() =>
      parseConfig({
        version: 1,
        secrets: [],
        sources: [
          {
            id: "synthetic",
            provider: "synthetic",
            repository: "example/repository",
            ref: "refs/heads/main",
            observationModes: ["synthetic", "webhook"],
          },
        ],
        routes: [],
        actions: [],
      }),
    ).toThrow(ConfigValidationError);
  });

  test("rejects duplicate GitHub source partition identities", () => {
    expect(() =>
      parseConfig({
        version: 1,
        secrets: [],
        sources: [
          {
            id: "github-one",
            provider: "github",
            repository: "example/repository",
            ref: "refs/heads/main",
            observationModes: ["poll", "webhook"],
          },
          {
            id: "github-two",
            provider: "github",
            repository: "example/repository",
            ref: "refs/heads/main",
            observationModes: ["poll"],
          },
        ],
        routes: [],
        actions: [],
      }),
    ).toThrow(ConfigValidationError);
  });
});

describe("HTTP relay mailbox client", () => {
  test("rejects insecure origins before accepting a bearer token", () => {
    expect(
      () =>
        new HttpRelayMailboxClient({
          baseUrl: "http://relay.invalid/",
          token: "mailbox-token",
          transport: {
            fetch: async () =>
              Response.json({
                cursor: "0",
                nextCursor: "0",
                hasMore: false,
                receipts: [],
              }),
          },
        }),
    ).toThrow("baseUrl must use HTTPS");
  });

  test("authenticates read and acknowledgment requests without putting credentials in URLs", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const transport: RelayTransport = {
      async fetch(url, init) {
        requests.push({ url, init });
        if (url.endsWith("/mailbox/ack")) {
          return Response.json({ acknowledgedThrough: "1", advanced: true });
        }
        return Response.json({
          cursor: "0",
          nextCursor: "0",
          hasMore: false,
          receipts: [],
        });
      },
    };
    const { HttpRelayMailboxClient } = await import("../src/index.ts");
    const client = new HttpRelayMailboxClient({
      baseUrl: "https://relay.invalid/",
      token: "mailbox-token",
      transport,
    });

    const partition = {
      repository: "example/devenv-agents",
      ref: "refs/heads/main",
    };
    await client.readBatch({
      partition,
      cursor: undefined,
      limit: 10,
      replay: false,
    });
    await client.acknowledge({ partition, cursor: "1" });

    expect(requests).toHaveLength(2);
    expect(requests[0]?.url).toBe(
      "https://relay.invalid/mailbox?repository=example%2Fdevenv-agents&ref=refs%2Fheads%2Fmain&limit=10",
    );
    expect(requests[1]?.url).toBe("https://relay.invalid/mailbox/ack");
    expect(requests[0]?.url).not.toContain("mailbox-token");
    expect(requests[0]?.init.headers).toMatchObject({
      authorization: "Bearer mailbox-token",
    });
    expect(requests[1]?.init.headers).toMatchObject({
      authorization: "Bearer mailbox-token",
    });
    expect(String(requests[1]?.init.body)).toBe(
      JSON.stringify({
        cursor: "1",
        repository: "example/devenv-agents",
        ref: "refs/heads/main",
      }),
    );
  });
});
