import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { constants, copyFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const bin = join(import.meta.dirname, "..", "src", "bin.ts");
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ynab-cli-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// YNAB_KEYCHAIN=0 keeps every spawned CLI away from the real OS keychain.
function cleanEnv(cwd: string, extra: Record<string, string> = {}): Record<string, string> {
  return { PATH: process.env["PATH"] ?? "", HOME: cwd, YNAB_KEYCHAIN: "0", ...extra };
}

async function runCli(
  args: string[],
  cwd: string,
  stdinText?: string,
  extraEnv: Record<string, string> = {},
  runtime = "bun",
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn({
    cmd: [runtime, "run", bin, ...args],
    cwd,
    env: cleanEnv(cwd, extraEnv),
    stdin: stdinText === undefined ? "ignore" : new Blob([stdinText]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code: await proc.exited, stdout, stderr };
}

describe("ynab auth (e2e)", () => {
  it("refuses auth set without a terminal unless --stdin is passed", async () => {
    const result = await runCli(["auth", "set", "ynab"], tempDir());
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--stdin");
  });

  it("previews auth set --stdin --dry-run without writing or echoing the key", async () => {
    const result = await runCli(
      ["auth", "set", "ynab", "--stdin", "--dry-run", "--json"],
      tempDir(),
      "dry-run-secret\n",
    );
    expect(result.code).toBe(0);
    const payload = JSON.parse(result.stdout);
    expect(payload.dry_run).toBe(true);
    expect(payload.credentials[0].action).toBe("would_store");
    expect(result.stdout + result.stderr).not.toContain("dry-run-secret");
  });

  it("reports shadowed_by when env still overrides the stored key", async () => {
    const result = await runCli(
      ["auth", "set", "ynab", "--stdin", "--dry-run", "--json"],
      tempDir(),
      "x\n",
      { YNAB_API_KEY: "from-env" },
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).credentials[0].shadowed_by).toBe("env");
  });

  it("rejects empty --stdin input", async () => {
    const result = await runCli(["auth", "set", "ynab", "--stdin", "--dry-run"], tempDir(), "\n");
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("must not be empty");
  });

  it("requires --yes for auth delete", async () => {
    const result = await runCli(["auth", "delete", "ynab"], tempDir());
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--yes");
  });

  it("rejects an unknown resource for auth commands", async () => {
    const result = await runCli(["auth", "delete", "bank", "--yes"], tempDir());
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("Unknown resource");
  });

  it("rejects --key that the resource does not use", async () => {
    const result = await runCli(["auth", "set", "ynab", "--key", "YNAB_BUDGET_ID", "--stdin"], tempDir(), "x");
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("not a credential");
  });

  it("exits 3 with an auth set hint when no key is configured", async () => {
    const result = await runCli(["budgets", "list"], tempDir());
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("ynab auth set ynab");
  });

  it("config show reports sources and keychain status without values", async () => {
    const result = await runCli(["config", "show", "--json"], tempDir(), undefined, {
      YNAB_API_KEY: "visible-secret",
    });
    expect(result.code).toBe(0);
    const payload = JSON.parse(result.stdout);
    expect(payload.keychain.status).toBe("disabled");
    expect(payload.credentials.YNAB_API_KEY).toBe("set");
    expect(payload.credential_sources.YNAB_API_KEY).toBe("env");
    expect(result.stdout).not.toContain("visible-secret");
  });
});

describe("ynab upgrade (e2e)", () => {
  /**
   * upgrade replaces process.execPath, so a broken guard would overwrite the Bun that runs these
   * tests. Run it on a throwaway copy of Bun, with every request sent to a closed port.
   */
  let runtime = "";
  beforeAll(() => {
    // Not tempDir(): afterEach would delete it after the first test.
    runtime = join(mkdtempSync(join(tmpdir(), "ynab-bun-")), process.platform === "win32" ? "bun.exe" : "bun");
    copyFileSync(process.execPath, runtime, constants.COPYFILE_FICLONE);
  });
  afterAll(() => rmSync(dirname(runtime), { recursive: true, force: true }));

  function runUpgradeCli(args: string[]) {
    const closed = "http://127.0.0.1:9";
    return runCli(["upgrade", ...args], tempDir(), undefined, { HTTPS_PROXY: closed, https_proxy: closed }, runtime);
  }

  it("refuses to upgrade when running from source", async () => {
    const result = await runUpgradeCli(["--json"]);
    expect(result.code).toBe(3);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("standalone binary");
    expect(result.stderr).toContain("install.sh");
    // Proof that the copy, not the real Bun, was the candidate for replacement.
    expect(result.stderr).toContain(realpathSync(runtime));
  });

  it("rejects --csv before doing anything", async () => {
    const result = await runUpgradeCli(["--csv"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--csv requires a list command");
  });

  it("lets --json win over --csv", async () => {
    const result = await runUpgradeCli(["--json", "--csv"]);
    expect(result.code).toBe(3);
  });

  it("rejects --check with --version", async () => {
    const result = await runUpgradeCli(["--check", "--version", "9.9.9"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--check");
  });

  it("maps an unreachable GitHub to exit 1 with nothing on stdout", async () => {
    const result = await runUpgradeCli(["--check", "--json"]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
  });
});
