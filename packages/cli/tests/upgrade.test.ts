import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  YnabConfigError,
  YnabError,
  YnabValidationError,
} from "@ynab-toolkit/sdk";
import {
  compareVersions,
  isCompiledBinary,
  normalizeVersion,
  resolveAssetName,
  runUpgrade,
  type UpgradeDeps,
  type UpgradeOptions,
} from "../src/lib/upgrade.js";
import { CLI_VERSION } from "../src/version.js";
import pkg from "../package.json" with { type: "json" };

const NEW_BINARY = Buffer.from("new-binary-bytes");
const NEW_SHA = createHash("sha256").update(NEW_BINARY).digest("hex");
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  }
});

interface Routes {
  latest?: () => Response;
  binary?: () => Response;
  checksum?: () => Response;
}

function setup(routes: Routes = {}, overrides: Partial<UpgradeDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ynab-upgrade-"));
  dirs.push(dir);
  const execPath = join(dir, "ynab");
  writeFileSync(execPath, "old-binary", { mode: 0o755 });
  const urls: string[] = [];
  const deps: UpgradeDeps = {
    fetch: async (url) => {
      urls.push(url);
      if (url.endsWith("/releases/latest")) return (routes.latest ?? (() => Response.json({ tag_name: "v0.3.0" })))();
      if (url.endsWith(".sha256")) return (routes.checksum ?? (() => new Response(`${NEW_SHA}  ynab-darwin-arm64\n`)))();
      return (routes.binary ?? (() => new Response(NEW_BINARY)))();
    },
    execPath,
    currentVersion: "0.2.0",
    platform: "darwin",
    arch: "arm64",
    progress: () => {},
    ...overrides,
  };
  return { deps, dir, execPath, urls };
}

function options(overrides: Partial<UpgradeOptions> = {}): UpgradeOptions {
  return { check: false, force: false, dryRun: false, ...overrides };
}

async function failure(promise: Promise<unknown>): Promise<YnabError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof YnabError) return error;
    throw error;
  }
  throw new Error("expected a YnabError");
}

describe("upgrade helpers", () => {
  it("keeps CLI_VERSION in step with package.json, which upgrade compares against releases", () => {
    expect(CLI_VERSION).toBe(pkg.version);
  });

  it("compares versions numerically", () => {
    expect(compareVersions("0.2.0", "v0.2.0")).toBe(0);
    expect(compareVersions("0.2.0", "0.10.0")).toBe(-1);
    expect(compareVersions("1.0.0", "0.9.9")).toBe(1);
  });

  it("maps platforms to release asset names", () => {
    expect(resolveAssetName("darwin", "arm64")).toBe("ynab-darwin-arm64");
    expect(resolveAssetName("linux", "x64")).toBe("ynab-linux-x64");
    expect(resolveAssetName("win32", "x64")).toBe("ynab-windows-x64.exe");
    expect(resolveAssetName("freebsd", "x64")).toBeNull();
  });

  it("recognizes only the compiled binary", () => {
    expect(isCompiledBinary("/home/u/.local/bin/ynab")).toBe(true);
    expect(isCompiledBinary("C:\\bin\\ynab.exe")).toBe(true);
    expect(isCompiledBinary("/opt/homebrew/bin/bun")).toBe(false);
  });

  it("rejects version input that is not a release version", () => {
    expect(normalizeVersion("v1.2.3")).toBe("1.2.3");
    for (const bad of ["latest", "1.2", "../../evil/1.0.0", "1.2.3/../x"]) {
      expect(() => normalizeVersion(bad)).toThrow(YnabValidationError);
    }
  });
});

describe("runUpgrade", () => {
  it("replaces the binary after verifying the checksum", async () => {
    const { deps, dir, execPath, urls } = setup();
    expect(await runUpgrade(deps, options())).toEqual({
      status: "upgraded",
      from: "0.2.0",
      to: "0.3.0",
      asset: "ynab-darwin-arm64",
      path: execPath,
    });
    expect(readFileSync(execPath, "utf8")).toBe("new-binary-bytes");
    expect(statSync(execPath).mode & 0o777).toBe(0o755);
    expect(readdirSync(dir)).toEqual(["ynab"]);
    expect(urls).toContain(
      "https://github.com/spenserhale/ynab-toolkit/releases/download/v0.3.0/ynab-darwin-arm64",
    );
  });

  it.each([
    ["a wrong checksum", "0".repeat(64)],
    ["an empty checksum", ""],
    ["a checksum file that is not a digest", "<html>"],
  ])("keeps the installed binary on %s", async (_name, body) => {
    const { deps, dir, execPath } = setup({ checksum: () => new Response(body) });
    expect(await failure(runUpgrade(deps, options()))).toBeInstanceOf(YnabValidationError);
    expect(readFileSync(execPath, "utf8")).toBe("old-binary");
    expect(readdirSync(dir)).toEqual(["ynab"]);
  });

  it("refuses to run from source, but still allows --check", async () => {
    // Stand-in runtime in the temp dir: a regression here must never reach a real one.
    const { deps: base, dir, urls } = setup();
    const runtime = join(dir, "bun");
    writeFileSync(runtime, "bun-runtime");
    const deps = { ...base, execPath: runtime };
    expect(await failure(runUpgrade(deps, options()))).toBeInstanceOf(YnabConfigError);
    expect(urls).toEqual([]);
    expect(readFileSync(runtime, "utf8")).toBe("bun-runtime");
    expect(await runUpgrade(deps, options({ check: true }))).toEqual({
      status: "checked",
      current: "0.2.0",
      latest: "0.3.0",
      update_available: true,
    });
  });

  it("--check and --dry-run never download or write", async () => {
    const { deps, execPath, urls } = setup();
    await runUpgrade(deps, options({ check: true }));
    const preview = await runUpgrade(deps, options({ dryRun: true }));
    expect(preview).toMatchObject({ status: "dry_run", target: "0.3.0", would_replace: execPath });
    expect(urls.every((url) => url.endsWith("/releases/latest"))).toBe(true);
    expect(readFileSync(execPath, "utf8")).toBe("old-binary");
  });

  it("does nothing when already current, and reinstalls with --force", async () => {
    const { deps, execPath } = setup({ latest: () => Response.json({ tag_name: "v0.2.0" }) });
    expect(await runUpgrade(deps, options())).toEqual({ status: "up_to_date", current: "0.2.0", latest: "0.2.0" });
    expect(readFileSync(execPath, "utf8")).toBe("old-binary");
    expect(await runUpgrade(deps, options({ force: true }))).toMatchObject({ status: "upgraded", to: "0.2.0" });
    expect(readFileSync(execPath, "utf8")).toBe("new-binary-bytes");
  });

  it("installs a requested version without the lookup, and needs --force to downgrade", async () => {
    const { deps, urls } = setup();
    expect(await failure(runUpgrade(deps, options({ version: "0.1.1" })))).toBeInstanceOf(YnabValidationError);
    expect(urls).toEqual([]);
    expect(await runUpgrade(deps, options({ version: "v0.1.1", force: true }))).toMatchObject({ to: "0.1.1" });
    expect(urls.some((url) => url.endsWith("/releases/latest"))).toBe(false);
  });

  it.each([
    [404, "NOT_FOUND"],
    [403, "RATE_LIMIT_EXCEEDED"],
    [429, "RATE_LIMIT_EXCEEDED"],
    [500, "NETWORK_ERROR"],
  ])("maps HTTP %i to %s", async (status, code) => {
    const { deps } = setup({ latest: () => new Response("", { status }) });
    expect((await failure(runUpgrade(deps, options()))).code).toBe(code);
  });

  it("maps connection failures and timeouts", async () => {
    const offline = setup({}, { fetch: async () => { throw new TypeError("fetch failed"); } });
    expect((await failure(runUpgrade(offline.deps, options()))).code).toBe("NETWORK_ERROR");
    const slow = setup({}, { fetch: async () => { throw new DOMException("timed out", "TimeoutError"); } });
    expect((await failure(runUpgrade(slow.deps, options()))).code).toBe("NETWORK_ERROR");
  });

  it("rejects an unsupported platform before any request", async () => {
    const { deps, urls } = setup({}, { platform: "freebsd" });
    expect(await failure(runUpgrade(deps, options()))).toBeInstanceOf(YnabConfigError);
    expect(urls).toEqual([]);
  });

  it("reports a directory it cannot write to and leaves the binary alone", async () => {
    const { deps, dir, execPath } = setup();
    chmodSync(dir, 0o555);
    const error = await failure(runUpgrade(deps, options()));
    expect(error).toBeInstanceOf(YnabConfigError);
    expect((error as YnabConfigError).hint).toContain("install.sh");
    chmodSync(dir, 0o755);
    expect(readFileSync(execPath, "utf8")).toBe("old-binary");
    expect(readdirSync(dir)).toEqual(["ynab"]);
  });

  it("parks the running .exe on Windows", async () => {
    const { deps, execPath } = setup({}, { platform: "win32", arch: "x64" });
    writeFileSync(`${execPath}.old`, "older-binary");
    expect(await runUpgrade(deps, options())).toMatchObject({ asset: "ynab-windows-x64.exe" });
    expect(readFileSync(execPath, "utf8")).toBe("new-binary-bytes");
    expect(readFileSync(`${execPath}.old`, "utf8")).toBe("old-binary");
    expect(existsSync(execPath)).toBe(true);
  });
});
