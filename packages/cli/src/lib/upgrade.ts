import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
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
const PROBE_TIMEOUT_MS = 30_000;

/** Bun also accepts `tls` here; see request(). */
export type UpgradeRequestInit = RequestInit & { tls?: { rejectUnauthorized: boolean } };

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
  readonly fetch: (url: string, init: UpgradeRequestInit) => Promise<Response>;
  readonly execPath: string;
  /** The entry script. In a compiled binary it lives in Bun's virtual filesystem. */
  readonly mainPath: string;
  readonly currentVersion: string;
  readonly platform: string;
  readonly arch: string;
  /** Runs a downloaded binary and resolves to the version it reports. */
  readonly probeVersion: (path: string) => Promise<string>;
  readonly rename: (from: string, to: string) => Promise<void>;
  /** Progress messages. Kept off stdout so structured output stays parseable. */
  readonly progress: (message: string) => void;
}

export function defaultUpgradeDeps(): UpgradeDeps {
  return {
    fetch: (url, init) => fetch(url, init),
    execPath: process.execPath,
    mainPath: (globalThis as { Bun?: { main?: string } }).Bun?.main ?? "",
    currentVersion: CLI_VERSION,
    platform: process.platform,
    arch: process.arch,
    probeVersion: (path) => probeVersion(path),
    rename,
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

/**
 * A compiled binary runs as itself and loads its entry script from /$bunfs/
 * (B:\~BUN\ on Windows). From source, execPath is the Bun runtime, which must
 * never be replaced, so both the name and the entry script have to match.
 */
export function isCompiledBinary(execPath: string, mainPath: string): boolean {
  const name = execPath.split(/[\\/]/).pop() ?? "";
  if (name.replace(/\.exe$/i, "") !== CLI_NAME) return false;
  return /^(?:\/\$bunfs\/|[A-Za-z]:[\\/]~BUN[\\/])/.test(mainPath);
}

/** Compares release versions. Releases are plain x.y.z; normalizeVersion rejects anything else. */
export function compareVersions(a: string, b: string): number {
  const parse = (version: string) => version.replace(/^v/, "").split(".").map((part) => Number(part) || 0);
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

/**
 * Accepts 1.2.3 or v1.2.3. Anything else would end up in a download URL. There are no
 * prereleases, so compareVersions doesn't need to order them.
 */
function parseVersion(input: string): string | null {
  return /^v?(\d+\.\d+\.\d+)$/.exec(input.trim())?.[1] ?? null;
}

export function normalizeVersion(input: string): string {
  const version = parseVersion(input);
  if (version === null) {
    throw new YnabValidationError(`--version must be a release version (got "${input}")`, {
      hint: "Use a form like 0.2.0 or v0.2.0",
    });
  }
  return version;
}

function networkError(message: string, cause?: unknown): YnabError {
  const detail = cause instanceof Error ? `${message}: ${cause.message}` : message;
  return new YnabError(detail, "NETWORK_ERROR");
}

/** The download is unusable, and nothing was installed. */
function downloadError(message: string): YnabError {
  return new YnabError(`${message}; the installed binary was not changed`, "BAD_DOWNLOAD");
}

async function request(deps: UpgradeDeps, url: string, timeoutMs: number, headers?: Record<string, string>): Promise<Response> {
  let response: Response;
  try {
    response = await deps.fetch(url, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
      // The checksum comes from the same place as the binary, so TLS is what proves who sent
      // them. Keep it on even when NODE_TLS_REJECT_UNAUTHORIZED=0.
      tls: { rejectUnauthorized: true },
    });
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
  const url = `https://api.github.com/repos/${REPO}/releases/latest`;
  const response = await request(deps, url, API_TIMEOUT_MS, { Accept: "application/vnd.github+json" });
  const body = await readBody(url, () => response.json() as Promise<{ tag_name?: unknown } | null>);
  const tag = body?.tag_name;
  if (typeof tag !== "string") {
    throw networkError("GitHub's latest release response has no tag_name");
  }
  const version = parseVersion(tag);
  if (version === null) {
    throw networkError(`GitHub's latest release tag is not a version (got "${tag}")`);
  }
  return version;
}

async function readBody<T>(url: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (cause) {
    throw networkError(`Could not read ${url}`, cause);
  }
}

/** The published SHA-256. Fetching it also proves the release has this asset. */
async function fetchChecksum(deps: UpgradeDeps, url: string): Promise<string> {
  const checksumUrl = `${url}.sha256`;
  const response = await request(deps, checksumUrl, API_TIMEOUT_MS);
  const text = await readBody(checksumUrl, () => response.text());
  const expected = text.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  if (!/^[0-9a-f]{64}$/.test(expected)) {
    throw downloadError(`${checksumUrl} does not contain a SHA-256 digest`);
  }
  return expected;
}

async function downloadVerified(deps: UpgradeDeps, url: string): Promise<Uint8Array> {
  const expected = await fetchChecksum(deps, url);
  const response = await request(deps, url, DOWNLOAD_TIMEOUT_MS);
  const bytes = new Uint8Array(await readBody(url, () => response.arrayBuffer()));
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expected) {
    throw downloadError(`Checksum verification failed (expected ${expected}, got ${actual})`);
  }
  return bytes;
}

/** Runs `<path> --version` with a deadline, since a bad binary can hang instead of failing. */
export function probeVersion(path: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, YNAB_KEYCHAIN: "0" };
  // These would make a compiled binary act as plain Bun.
  delete env["BUN_BE_BUN"];
  delete env["BUN_OPTIONS"];
  return new Promise((resolve, reject) => {
    // Releases up to 0.2.0 load bunfig.toml from their working directory, so use the private staging one.
    const options = { cwd: dirname(path), env, timeout: timeoutMs, killSignal: "SIGKILL" as const };
    execFile(path, ["--version"], options, (error, stdout) => {
      if (error?.killed) reject(new Error(`it did not finish within ${timeoutMs} ms`));
      else if (typeof error?.code === "number") reject(new Error(`it exited with code ${error.code}`));
      else if (error) reject(error);
      else resolve(String(stdout).trim());
    });
  });
}

async function assertRuns(deps: UpgradeDeps, path: string, version: string): Promise<void> {
  let reported: string;
  try {
    reported = await deps.probeVersion(path);
  } catch (cause) {
    throw downloadError(`The downloaded binary does not run: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  if (reported !== version) {
    throw downloadError(`The downloaded binary reports version "${reported}" instead of ${version}`);
  }
}

function replaceError(deps: UpgradeDeps, message: string, hint: string, cause: unknown): YnabConfigError {
  const reinstall =
    deps.platform === "win32" ? `download it from https://github.com/${REPO}/releases` : `reinstall: ${INSTALL_COMMAND}`;
  return new YnabConfigError(message, {
    got: cause instanceof Error ? cause.message : String(cause),
    hint: `${hint}, or ${reinstall}`,
    cause,
  });
}

async function replaceBinary(deps: UpgradeDeps, bytes: Uint8Array, version: string): Promise<void> {
  const target = deps.execPath;
  const folder = dirname(target);
  let staging: string | undefined;
  try {
    const { mode } = await stat(target);
    // A fresh private folder next to the target: same filesystem, so the rename is atomic, and
    // nobody else can plant a file or link at the path being written.
    staging = await mkdtemp(join(folder, `.${CLI_NAME}-upgrade-`));
    const staged = join(staging, basename(target));
    await writeFile(staged, bytes, { flag: "wx" });
    await chmod(staged, (mode & 0o777) | 0o100);
    await assertRuns(deps, staged, version);
    if (deps.platform === "win32") await swapRunningExe(deps, staged);
    else await deps.rename(staged, target);
  } catch (cause) {
    if (cause instanceof YnabError) throw cause;
    throw replaceError(deps, `Could not replace ${target}`, `Check write permission on ${folder}`, cause);
  } finally {
    if (staging !== undefined) await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

/** Windows can't overwrite a running .exe, so park it and put it back on failure. */
async function swapRunningExe(deps: UpgradeDeps, staged: string): Promise<void> {
  const target = deps.execPath;
  const parked = `${target}.old`;
  await rm(parked, { force: true }).catch(() => {});
  await deps.rename(target, parked);
  try {
    await deps.rename(staged, target);
  } catch (error) {
    try {
      await deps.rename(parked, target);
    } catch (rollbackError) {
      const reason = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
      throw replaceError(
        deps,
        `Could not replace ${target} or put it back (${reason}). The previous binary is now ${parked}`,
        `Rename ${parked} to ${target}`,
        error,
      );
    }
    throw error;
  }
}

export async function runUpgrade(deps: UpgradeDeps, options: UpgradeOptions): Promise<UpgradeResult> {
  const current = deps.currentVersion;
  const requested = options.version === undefined ? undefined : normalizeVersion(options.version);

  if (options.check) {
    if (requested !== undefined) {
      throw new YnabValidationError("--check compares against the latest release and can't be combined with --version", {
        hint: `Preview that release with --dry-run --version ${requested}`,
      });
    }
    const latest = await fetchLatestVersion(deps);
    return { status: "checked", current, latest, update_available: compareVersions(current, latest) < 0 };
  }

  if (!isCompiledBinary(deps.execPath, deps.mainPath)) {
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
    await fetchChecksum(deps, url);
    return { status: "dry_run", current, target, would_download: url, would_replace: deps.execPath };
  }

  deps.progress(`Downloading ${asset} ${target}...`);
  const bytes = await downloadVerified(deps, url);
  await replaceBinary(deps, bytes, target);
  return { status: "upgraded", from: current, to: target, asset, path: deps.execPath };
}
