import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  YnabConfigError,
  YnabError,
  YnabValidationError,
} from "@ynab-toolkit/sdk";
import {
  compareVersions,
  isCompiledBinary,
  normalizeVersion,
  probeVersion,
  resolveAssetName,
  runUpgrade,
  type UpgradeDeps,
  type UpgradeOptions,
  type UpgradeRequestInit,
} from "../src/lib/upgrade.js";
import { CLI_VERSION } from "../src/version.js";
import pkg from "../package.json" with { type: "json" };

const NEW_BINARY = Buffer.from("new-binary-bytes");
const NEW_SHA = createHash("sha256").update(NEW_BINARY).digest("hex");
const MAIN = "/$bunfs/root/ynab";
const POSIX = process.platform !== "win32";
// Root ignores directory permissions, and Windows has no POSIX modes.
const PERMISSIONS_APPLY = POSIX && process.getuid?.() !== 0;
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

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ynab-upgrade-"));
  dirs.push(dir);
  return dir;
}

function setup(routes: Routes = {}, overrides: Partial<UpgradeDeps> = {}) {
  const dir = tempDir();
  const execPath = join(dir, "ynab");
  writeFileSync(execPath, "old-binary", { mode: 0o755 });
  const urls: string[] = [];
  const inits: UpgradeRequestInit[] = [];
  const deps: UpgradeDeps = {
    fetch: async (url, init) => {
      urls.push(url);
      inits.push(init);
      if (url.endsWith("/releases/latest")) return (routes.latest ?? (() => Response.json({ tag_name: "v0.3.0" })))();
      if (url.endsWith(".sha256")) return (routes.checksum ?? (() => new Response(`${NEW_SHA}  ynab-darwin-arm64\n`)))();
      return (routes.binary ?? (() => new Response(NEW_BINARY)))();
    },
    execPath,
    mainPath: MAIN,
    currentVersion: "0.2.0",
    platform: "darwin",
    arch: "arm64",
    // The fake bytes can't run. Report the version the last downloaded URL asked for.
    probeVersion: async () => /\/download\/v([^/]+)\//.exec(urls.at(-1) ?? "")?.[1] ?? "",
    rename,
    progress: () => {},
    ...overrides,
  };
  return { deps, dir, execPath, urls, inits };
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
    expect(isCompiledBinary("/home/u/.local/bin/ynab", "/$bunfs/root/ynab-linux-x64")).toBe(true);
    expect(isCompiledBinary("C:\\bin\\ynab.exe", "B:\\~BUN\\root\\ynab-windows-x64.exe")).toBe(true);
    expect(isCompiledBinary("C:\\bin\\ynab.exe", "B:/~BUN/root/ynab-windows-x64.exe")).toBe(true);
    // Bun itself, another compiled binary, and a Bun runtime that happens to be named ynab.
    expect(isCompiledBinary("/opt/homebrew/bin/bun", "/repo/packages/cli/src/bin.ts")).toBe(false);
    expect(isCompiledBinary("/usr/local/bin/other", "/$bunfs/root/other")).toBe(false);
    expect(isCompiledBinary("/home/u/bin/ynab", "/repo/packages/cli/src/bin.ts")).toBe(false);
    expect(isCompiledBinary("/home/u/bin/ynab", "")).toBe(false);
  });

  it("rejects version input that is not a release version", () => {
    expect(normalizeVersion("v1.2.3")).toBe("1.2.3");
    for (const bad of ["latest", "1.2", "../../evil/1.0.0", "1.2.3/../x", "1.2.3-rc.1", "1.2.3+build"]) {
      expect(() => normalizeVersion(bad)).toThrow(YnabValidationError);
    }
  });

});

describe.if(POSIX)("probeVersion", () => {
  function script(body: string): string {
    const path = join(tempDir(), "ynab");
    writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return path;
  }

  it("returns what the binary prints for --version, run from its own folder without the keychain", async () => {
    const path = script('echo "$1 $YNAB_KEYCHAIN [$BUN_BE_BUN] $(pwd -P)"');
    const before = process.env["YNAB_KEYCHAIN"];
    process.env["BUN_BE_BUN"] = "1";
    process.env["YNAB_KEYCHAIN"] = "1";
    try {
      expect(await probeVersion(path)).toBe(`--version 0 [] ${realpathSync(dirname(path))}`);
    } finally {
      delete process.env["BUN_BE_BUN"];
      if (before === undefined) delete process.env["YNAB_KEYCHAIN"];
      else process.env["YNAB_KEYCHAIN"] = before;
    }
  });

  it("fails on a non-zero exit and on a file that can't run", async () => {
    await expect(probeVersion(script("exit 3"))).rejects.toThrow("code 3");
    const path = join(tempDir(), "ynab");
    writeFileSync(path, "not a binary", { mode: 0o644 });
    await expect(probeVersion(path)).rejects.toThrow();
  });

  it("gives up on a binary that hangs", async () => {
    await expect(probeVersion(script("exec sleep 30"), 200)).rejects.toThrow("did not finish");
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
    if (POSIX) expect(statSync(execPath).mode & 0o777).toBe(0o755);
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
    expect((await failure(runUpgrade(deps, options()))).code).toBe("BAD_DOWNLOAD");
    expect(readFileSync(execPath, "utf8")).toBe("old-binary");
    expect(readdirSync(dir)).toEqual(["ynab"]);
  });

  it("keeps the installed binary when the download is cut off", async () => {
    const cutOff = new ReadableStream({
      start(controller) {
        controller.enqueue(NEW_BINARY.subarray(0, 4));
        controller.error(new Error("connection reset"));
      },
    });
    const { deps, dir, execPath } = setup({ binary: () => new Response(cutOff) });
    const error = await failure(runUpgrade(deps, options()));
    expect(error.code).toBe("NETWORK_ERROR");
    expect(error.message).toContain("Could not read");
    expect(readFileSync(execPath, "utf8")).toBe("old-binary");
    expect(readdirSync(dir)).toEqual(["ynab"]);
  });

  it.each([
    ["does not run", async () => { throw new Error("it exited with SIGKILL"); }],
    ["reports another version", async () => "0.2.0"],
  ])("keeps the installed binary when the new one %s", async (message, probe) => {
    const { deps, dir, execPath } = setup({}, { probeVersion: probe });
    const error = await failure(runUpgrade(deps, options()));
    expect(error.code).toBe("BAD_DOWNLOAD");
    expect(error.message).toContain(message.replace("another version", 'version "0.2.0" instead of 0.3.0'));
    expect(readFileSync(execPath, "utf8")).toBe("old-binary");
    expect(readdirSync(dir)).toEqual(["ynab"]);
  });

  it("stages the new binary in a private folder next to the target", async () => {
    let staged = "";
    let bytes = "";
    let folderMode = 0;
    const { deps, dir } = setup({}, {
      probeVersion: async (path) => {
        staged = path;
        bytes = readFileSync(path, "utf8");
        folderMode = statSync(dirname(path)).mode & 0o777;
        return "0.3.0";
      },
    });
    await runUpgrade(deps, options());
    expect(basename(staged)).toBe("ynab");
    expect(dirname(dirname(staged))).toBe(dir);
    expect(bytes).toBe("new-binary-bytes");
    if (POSIX) expect(folderMode).toBe(0o700);
  });

  it.if(POSIX)("keeps the permissions of the installed binary", async () => {
    const { deps, execPath } = setup();
    chmodSync(execPath, 0o700);
    await runUpgrade(deps, options());
    expect(statSync(execPath).mode & 0o777).toBe(0o700);
  });

  it("lets two upgrades run at once", async () => {
    const { deps, dir, execPath } = setup();
    await Promise.all([runUpgrade(deps, options()), runUpgrade(deps, options())]);
    expect(readFileSync(execPath, "utf8")).toBe("new-binary-bytes");
    expect(readdirSync(dir)).toEqual(["ynab"]);
  });

  it("gives every request a deadline and keeps certificate checks on", async () => {
    const { deps, inits } = setup();
    await runUpgrade(deps, options());
    expect(inits).toHaveLength(3);
    for (const init of inits) {
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(init.tls).toEqual({ rejectUnauthorized: true });
    }
  });

  it("refuses to run from source, but still allows --check", async () => {
    // Stand-in runtime in the temp dir: a regression here must never reach a real one.
    const { deps: base, dir, urls } = setup();
    const runtime = join(dir, "bun");
    writeFileSync(runtime, "bun-runtime");
    const deps = { ...base, execPath: runtime, mainPath: "/repo/packages/cli/src/bin.ts" };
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
    expect(urls.every((url) => url.endsWith("/releases/latest") || url.endsWith(".sha256"))).toBe(true);
    expect(readFileSync(execPath, "utf8")).toBe("old-binary");
  });

  it("--dry-run fails for a release that does not exist", async () => {
    const { deps } = setup({ checksum: () => new Response("", { status: 404 }) });
    expect((await failure(runUpgrade(deps, options({ dryRun: true, version: "9.9.9" })))).code).toBe("NOT_FOUND");
  });

  it("--check rejects --version, which it could not verify", async () => {
    const { deps, urls } = setup();
    expect(await failure(runUpgrade(deps, options({ check: true, version: "9.9.9" })))).toBeInstanceOf(YnabValidationError);
    expect(urls).toEqual([]);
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

  it.each([
    ["HTML", () => new Response("<html>")],
    ["JSON null", () => new Response("null")],
    ["no tag", () => Response.json({})],
    ["a tag that is not a version", () => Response.json({ tag_name: "nightly" })],
  ])("reports %s from the release lookup as a network error", async (_name, latest) => {
    const { deps } = setup({ latest });
    const error = await failure(runUpgrade(deps, options()));
    expect(error.code).toBe("NETWORK_ERROR");
    expect(error.message).not.toContain("--version");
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

  it.if(PERMISSIONS_APPLY)("reports a directory it cannot write to and leaves the binary alone", async () => {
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
    writeFileSync(`${execPath}.old`, "left by an earlier upgrade");
    expect(await runUpgrade(deps, options())).toMatchObject({ asset: "ynab-windows-x64.exe" });
    expect(readFileSync(execPath, "utf8")).toBe("new-binary-bytes");
    expect(readFileSync(`${execPath}.old`, "utf8")).toBe("old-binary");
  });

  it("puts the parked .exe back when the swap fails on Windows", async () => {
    const { deps, dir, execPath } = setup({}, {
      platform: "win32",
      arch: "x64",
      rename: async (from, to) => {
        if (from.includes(".ynab-upgrade-")) throw new Error("EPERM");
        await rename(from, to);
      },
    });
    const error = (await failure(runUpgrade(deps, options()))) as YnabConfigError;
    expect(error).toBeInstanceOf(YnabConfigError);
    expect(error.got).toBe("EPERM");
    // install.sh does not support Windows.
    expect(error.hint).not.toContain("install.sh");
    expect(readFileSync(execPath, "utf8")).toBe("old-binary");
    expect(readdirSync(dir)).toEqual(["ynab"]);
  });

  it("says where the previous .exe is when it can't be put back on Windows", async () => {
    const { deps, dir } = setup({}, {
      platform: "win32",
      arch: "x64",
      rename: async (from, to) => {
        if (to.endsWith(".old")) return rename(from, to);
        throw new Error("EPERM");
      },
    });
    const error = (await failure(runUpgrade(deps, options()))) as YnabConfigError;
    expect(error).toBeInstanceOf(YnabConfigError);
    expect(readdirSync(dir)).toEqual(["ynab.old"]);
    expect(error.message).toContain("ynab.old");
    expect(error.hint).toContain("ynab.old");
    expect(readFileSync(join(dir, "ynab.old"), "utf8")).toBe("old-binary");
  });
});
