import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  YnabConfigError,
  YnabError,
  YnabNotFoundError,
  YnabRateLimitError,
  YnabValidationError,
} from "@ynab-toolkit/sdk";
import { CLI_VERSION } from "../version.js";

const CLI_NAME = "ynab";
const REPO = "spenserhale/ynab-toolkit";
const INSTALL_COMMAND = `curl -fsSL https://raw.githubusercontent.com/${REPO}/main/scripts/install.sh | sh`;

const API_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

export interface UpgradeOptions {
  readonly check: boolean;
  readonly force: boolean;
  readonly dryRun: boolean;
  readonly version?: string;
}

export type UpgradeResult =
  | { status: "checked"; current: string; latest: string; update_available: boolean }
  | { status: "up_to_date"; current: string; latest: string }
  | { status: "dry_run"; current: string; target: string; would_download: string; would_replace: string }
  | { status: "upgraded"; from: string; to: string; asset: string; path: string };

/** Everything the upgrade touches outside the process, so tests can replace it. */
export interface UpgradeDeps {
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly execPath: string;
  readonly currentVersion: string;
  readonly platform: string;
  readonly arch: string;
  /** Progress messages. Kept off stdout so structured output stays parseable. */
  readonly progress: (message: string) => void;
}

export function defaultUpgradeDeps(): UpgradeDeps {
  return {
    fetch: (url, init) => fetch(url, init),
    execPath: process.execPath,
    currentVersion: CLI_VERSION,
    platform: process.platform,
    arch: process.arch,
    progress: (message) => void process.stderr.write(`${message}\n`),
  };
}

export function resolveAssetName(platform: string, arch: string): string | null {
  if (platform === "linux" && arch === "x64") return `${CLI_NAME}-linux-x64`;
  if (platform === "linux" && arch === "arm64") return `${CLI_NAME}-linux-arm64`;
  if (platform === "darwin" && arch === "x64") return `${CLI_NAME}-darwin-x64`;
  if (platform === "darwin" && arch === "arm64") return `${CLI_NAME}-darwin-arm64`;
  if (platform === "win32" && arch === "x64") return `${CLI_NAME}-windows-x64.exe`;
  return null;
}

/** A compiled binary runs as itself; from source, execPath is the Bun runtime. */
export function isCompiledBinary(execPath: string): boolean {
  const name = execPath.split(/[\\/]/).pop() ?? "";
  return name.replace(/\.exe$/i, "") === CLI_NAME;
}

/** Compares release versions. Prerelease and build suffixes are ignored. */
export function compareVersions(a: string, b: string): number {
  const parse = (version: string) =>
    version.replace(/^v/, "").split(/[-+]/)[0]!.split(".").map((part) => Number(part) || 0);
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

/** Accepts 1.2.3 or v1.2.3. Anything else would end up in a download URL. */
export function normalizeVersion(input: string): string {
  const match = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(input.trim());
  if (!match) {
    throw new YnabValidationError(`--version must be a release version (got "${input}")`, {
      hint: "Use a form like 0.2.0 or v0.2.0",
    });
  }
  return match[1]!;
}

function networkError(message: string, cause?: unknown): YnabError {
  const detail = cause instanceof Error ? `${message}: ${cause.message}` : message;
  return new YnabError(detail, "NETWORK_ERROR");
}

async function request(deps: UpgradeDeps, url: string, timeoutMs: number, headers?: Record<string, string>): Promise<Response> {
  let response: Response;
  try {
    response = await deps.fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  } catch (cause) {
    const timedOut = cause instanceof Error && cause.name === "TimeoutError";
    throw networkError(timedOut ? `Timed out requesting ${url}` : `Could not reach ${url}`, cause);
  }
  if (response.ok) return response;
  if (response.status === 404) {
    throw new YnabNotFoundError("Release file", url);
  }
  if (response.status === 403 || response.status === 429) {
    throw new YnabRateLimitError(
      `GitHub refused the request (HTTP ${response.status}). It limits anonymous requests; ` +
        "wait and retry, or pass --version to skip the lookup.",
    );
  }
  throw networkError(`GitHub returned HTTP ${response.status} for ${url}`);
}

async function fetchLatestVersion(deps: UpgradeDeps): Promise<string> {
  const response = await request(deps, `https://api.github.com/repos/${REPO}/releases/latest`, API_TIMEOUT_MS, {
    Accept: "application/vnd.github+json",
  });
  const body = (await response.json()) as { tag_name?: unknown };
  if (typeof body.tag_name !== "string") {
    throw networkError("GitHub's latest release response has no tag_name");
  }
  return normalizeVersion(body.tag_name);
}

async function readBody<T>(url: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (cause) {
    throw networkError(`Download interrupted: ${url}`, cause);
  }
}

async function downloadVerified(deps: UpgradeDeps, url: string): Promise<Uint8Array> {
  const [binary, checksum] = await Promise.all([
    request(deps, url, DOWNLOAD_TIMEOUT_MS),
    request(deps, `${url}.sha256`, API_TIMEOUT_MS),
  ]);
  const [buffer, checksumText] = await Promise.all([
    readBody(url, () => binary.arrayBuffer()),
    readBody(`${url}.sha256`, () => checksum.text()),
  ]);
  const bytes = new Uint8Array(buffer);
  const expected = checksumText.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (!/^[0-9a-f]{64}$/.test(expected) || actual !== expected) {
    throw new YnabValidationError(
      `Checksum verification failed; the installed binary was not changed ` +
        `(expected ${expected || "a SHA-256 digest"}, got ${actual})`,
    );
  }
  return bytes;
}

async function replaceBinary(deps: UpgradeDeps, bytes: Uint8Array): Promise<void> {
  const target = deps.execPath;
  const temp = join(dirname(target), `.${CLI_NAME}-upgrade-${process.pid}.tmp`);
  try {
    await writeFile(temp, bytes);
    await chmod(temp, 0o755);
    if (deps.platform !== "win32") {
      await rename(temp, target);
      return;
    }
    // Windows can't overwrite a running .exe, so park it and put it back on failure.
    const parked = `${target}.old`;
    if (existsSync(parked)) await rm(parked, { force: true }).catch(() => {});
    await rename(target, parked);
    try {
      await rename(temp, target);
    } catch (error) {
      await rename(parked, target);
      throw error;
    }
  } catch (cause) {
    await rm(temp, { force: true }).catch(() => {});
    throw new YnabConfigError(`Could not replace ${target}`, {
      got: cause instanceof Error ? cause.message : String(cause),
      hint: `Check write permission on ${dirname(target)}, or reinstall: ${INSTALL_COMMAND}`,
      cause,
    });
  }
}

export async function runUpgrade(deps: UpgradeDeps, options: UpgradeOptions): Promise<UpgradeResult> {
  const current = deps.currentVersion;
  const requested = options.version === undefined ? undefined : normalizeVersion(options.version);

  if (options.check) {
    const latest = requested ?? (await fetchLatestVersion(deps));
    return { status: "checked", current, latest, update_available: compareVersions(current, latest) < 0 };
  }

  if (!isCompiledBinary(deps.execPath)) {
    throw new YnabConfigError(`\`${CLI_NAME} upgrade\` only works on the standalone binary named "${CLI_NAME}"`, {
      got: deps.execPath,
      hint: `Running from source? Use git pull. Otherwise install the binary: ${INSTALL_COMMAND}`,
    });
  }

  const asset = resolveAssetName(deps.platform, deps.arch);
  if (!asset) {
    throw new YnabConfigError("No prebuilt binary for this platform", {
      got: `${deps.platform}-${deps.arch}`,
      hint: "Supported: linux-x64, linux-arm64, darwin-x64, darwin-arm64, win32-x64",
    });
  }

  const target = requested ?? (await fetchLatestVersion(deps));
  const comparison = compareVersions(current, target);
  if (!options.force && comparison > 0 && requested !== undefined) {
    throw new YnabValidationError(`${target} is older than the installed ${current}`, {
      hint: "Pass --force to downgrade",
    });
  }
  if (!options.force && comparison >= 0) return { status: "up_to_date", current, latest: target };

  const url = `https://github.com/${REPO}/releases/download/v${target}/${asset}`;
  if (options.dryRun) {
    return { status: "dry_run", current, target, would_download: url, would_replace: deps.execPath };
  }

  deps.progress(`Downloading ${asset} ${target}...`);
  const bytes = await downloadVerified(deps, url);
  await replaceBinary(deps, bytes);
  return { status: "upgraded", from: current, to: target, asset, path: deps.execPath };
}
