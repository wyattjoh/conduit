import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SecretResolver } from "./types.ts";

const SECRET_REFERENCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Resolve named secrets from a systemd credential directory.
 *
 * The directory is expected to be supplied by systemd through
 * `CREDENTIALS_DIRECTORY`. Values are read only while an action is executing;
 * this class never stores, serializes, or logs the credential contents.
 */
export class FileSecretResolver implements SecretResolver {
  private readonly directory: string;

  /**
   * Create a resolver for one credential directory.
   *
   * @param directory Directory containing one file per configured secret name.
   * @throws RangeError when the directory is empty.
   */
  constructor(directory: string) {
    const normalized = directory.trim();
    if (normalized.length === 0) {
      throw new RangeError("credential directory must be a non-empty string");
    }
    this.directory = normalized;
  }

  /**
   * Read one named credential without allowing path traversal.
   *
   * @param secretRef Configured credential name.
   * @returns The trimmed credential contents.
   * @throws Error when the name is unsafe, unreadable, or empty.
   */
  async resolve(secretRef: string): Promise<string> {
    if (!SECRET_REFERENCE_PATTERN.test(secretRef)) {
      throw new Error("credential reference is not a safe file name");
    }

    let value: string;
    try {
      value = await readFile(join(this.directory, secretRef), "utf8");
    } catch {
      throw new Error("credential could not be read");
    }

    const normalized = value.trim();
    if (normalized.length === 0) {
      throw new Error("credential is empty");
    }
    return normalized;
  }
}

/**
 * Create a file-backed resolver from the environment used by systemd services.
 *
 * @param environment Environment values to inspect.
 * @returns A resolver when `CREDENTIALS_DIRECTORY` is set, otherwise undefined.
 */
export function secretResolverFromEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
): FileSecretResolver | undefined {
  const directory = environment.CREDENTIALS_DIRECTORY;
  return directory === undefined
    ? undefined
    : new FileSecretResolver(directory);
}
