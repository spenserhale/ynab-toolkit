import { buildCommand } from "@stricli/core";
import { YnabValidationError } from "@ynab-toolkit/sdk";
import { handleError } from "../handle-error.js";
import { defaultUpgradeDeps, runUpgrade } from "../lib/upgrade.js";
import { formatOutput, outputFlags, type OutputFlags } from "../output.js";

interface UpgradeFlags extends OutputFlags {
  readonly check: boolean;
  readonly force: boolean;
  readonly "dry-run": boolean;
  readonly version?: string;
}

export const upgradeCommand = buildCommand({
  docs: {
    brief: "Upgrade the standalone binary to the latest release",
    fullDescription:
      "Downloads the matching binary from GitHub Releases, verifies its SHA256, checks that it runs, and replaces the " +
      "running executable. Works only for the binary installed by scripts/install.sh; --check works anywhere.",
  },
  parameters: {
    flags: {
      check: { kind: "boolean", brief: "Report whether a newer version exists; install nothing", default: false },
      version: { kind: "parsed", parse: String, brief: "Install a specific release (e.g. 0.2.0)", optional: true },
      force: { kind: "boolean", brief: "Reinstall the same version, or allow a downgrade", default: false },
      "dry-run": { kind: "boolean", brief: "Show what would be downloaded and replaced", default: false },
      ...outputFlags,
    },
  },
  async func(this: void, flags: UpgradeFlags) {
    try {
      // formatOutput rejects --csv for a single object, which would be too late here. --json wins over --csv.
      if (flags.csv && !flags.json) {
        throw new YnabValidationError("--csv requires a list command; this command returns a single object", {
          hint: "Use --toon (default) or --json",
        });
      }
      const result = await runUpgrade(defaultUpgradeDeps(), {
        check: flags.check,
        force: flags.force,
        dryRun: flags["dry-run"],
        version: flags.version,
      });
      console.log(formatOutput(result, flags));
    } catch (err) {
      handleError(err);
    }
  },
});
