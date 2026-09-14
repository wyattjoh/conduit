import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
  FileSecretResolver,
  secretResolverFromEnvironment,
} from "../src/index.ts";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map(async (directory) => rm(directory, { recursive: true })),
  );
});

describe("systemd credential secret resolver", () => {
  test("reads a named credential and removes a file-ending newline", async () => {
    const directory = await mkdtemp(join(tmpdir(), "conduit-credentials-"));
    temporaryDirectories.push(directory);
    await writeFile(join(directory, "github-token"), "token-value\n");

    const resolver = new FileSecretResolver(directory);

    await expect(resolver.resolve("github-token")).resolves.toBe("token-value");
  });

  test("fails closed for unsafe, missing, and empty credential names", async () => {
    const directory = await mkdtemp(join(tmpdir(), "conduit-credentials-"));
    temporaryDirectories.push(directory);
    const resolver = new FileSecretResolver(directory);

    await expect(resolver.resolve("../outside")).rejects.toThrow(
      "safe file name",
    );
    await expect(resolver.resolve("missing-token")).rejects.toThrow(
      "could not be read",
    );
    await writeFile(join(directory, "empty-token"), "\n");
    await expect(resolver.resolve("empty-token")).rejects.toThrow("empty");
  });

  test("constructs the resolver from the systemd environment", async () => {
    const directory = await mkdtemp(join(tmpdir(), "conduit-credentials-"));
    temporaryDirectories.push(directory);
    await writeFile(join(directory, "forgejo-token"), "forgejo-value");

    const resolver = secretResolverFromEnvironment({
      CREDENTIALS_DIRECTORY: directory,
    });

    expect(resolver).toBeDefined();
    await expect(resolver?.resolve("forgejo-token")).resolves.toBe(
      "forgejo-value",
    );
    expect(secretResolverFromEnvironment({})).toBeUndefined();
  });
});
