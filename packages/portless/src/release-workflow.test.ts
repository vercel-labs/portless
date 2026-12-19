import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

const WORKFLOW_PATH = fileURLToPath(
  new URL("../../../.github/workflows/release.yml", import.meta.url)
);
const VERSION = "0.19.1";
const PUBLISHED_SHA = "3f2c1a4e5b6d7c8e9f0a1b2c3d4e5f60718293a4";
const BRANCH_TIP_SHA = "0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f708192";
const STALE_TAG_SHA = "9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b";
const MISSING_SHA = "5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e";

interface WorkflowStep {
  name?: string;
  run?: string;
}

function createReleaseScript(): string {
  const workflow = parseYaml(fs.readFileSync(WORKFLOW_PATH, "utf8")) as {
    jobs: Record<string, { steps: WorkflowStep[] }>;
  };
  const job = workflow.jobs["github-release"];
  expect(job).toBeDefined();
  const step = job.steps.find((candidate) => candidate.name === "Create GitHub Release");
  expect(step).toBeDefined();
  const script = step?.run ?? "";
  expect(script).toContain("gh release create");
  return script;
}

function scriptFor(publishResult: string): string {
  return createReleaseScript()
    .replaceAll("${{ needs.check-release.outputs.version }}", VERSION)
    .replaceAll("${{ needs.publish.result }}", publishResult);
}

const GH_STUB = [
  "#!/bin/sh",
  'if [ "$1" = "release" ] && [ "$2" = "view" ]; then',
  '  if [ -n "$STUB_RELEASE_EXISTS" ]; then',
  "    exit 0",
  "  fi",
  "  exit 1",
  "fi",
  'printf "%s\\n" "$@" > "$GH_ARGS"',
  "",
].join("\n");

const GIT_STUB = [
  "#!/bin/sh",
  'command="$1"',
  "shift",
  'case "$command" in',
  "  rev-parse)",
  '    ref=""',
  '    for argument in "$@"; do',
  '      case "$argument" in',
  "        --verify|--quiet) ;;",
  '        *) ref="$argument" ;;',
  "      esac",
  "    done",
  '    case "$ref" in',
  "      refs/tags/*)",
  '        [ -n "$STUB_TAG_SHA" ] || exit 1',
  '        printf "%s\\n" "$STUB_TAG_SHA"',
  "        ;;",
  "      *)",
  '        commit="${ref%^*}"',
  "        for known in $STUB_CHECKOUT_SHAS; do",
  '          if [ "$known" = "$commit" ]; then',
  '            printf "%s\\n" "$commit"',
  "            exit 0",
  "          fi",
  "        done",
  "        exit 1",
  "        ;;",
  "    esac",
  "    ;;",
  "  show)",
  '    case "$1" in',
  '      "$STUB_TARGET:CHANGELOG.md")',
  '        cat "$STUB_CHANGELOG"',
  "        ;;",
  "      *)",
  "        exit 1",
  "        ;;",
  "    esac",
  "    ;;",
  "  *)",
  "    exit 1",
  "    ;;",
  "esac",
  "",
].join("\n");

const NPM_STUB = [
  "#!/bin/sh",
  'printf "npm %s\\n" "$*" >> "$NPM_CALLS"',
  'if [ "$1" = "view" ] && [ -n "$STUB_NPM_GITHEAD" ]; then',
  '  printf "%s\\n" "$STUB_NPM_GITHEAD"',
  "  exit 0",
  "fi",
  "exit 1",
  "",
].join("\n");

interface ReleaseRun {
  status: number | null;
  stdout: string;
  stderr: string;
  ghArgs: string[];
  npmCalls: string;
  notes: string;
}

function runReleaseStep(options: {
  publishResult: string;
  sha: string;
  marker: string;
  npmGitHead?: string;
  tagSha?: string;
  checkoutShas?: string[];
}): ReleaseRun {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-release-workflow-"));
  try {
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    const changelog = path.join(dir, "CHANGELOG.md");
    fs.writeFileSync(
      changelog,
      [
        "<!-- release:start -->",
        "### Bug Fixes",
        `- ${options.marker}`,
        "<!-- release:end -->",
        "",
      ].join("\n")
    );
    const write = (name: string, body: string) =>
      fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 });
    write("gh", GH_STUB);
    write("git", GIT_STUB);
    write("npm", NPM_STUB);

    const ghArgsPath = path.join(dir, "gh-args.txt");
    const npmCallsPath = path.join(dir, "npm-calls.txt");
    const notesPath = path.join(dir, "release-notes.md");
    const checkoutShas = options.checkoutShas ?? [options.sha, options.npmGitHead ?? ""];
    const target = options.publishResult === "success" ? options.sha : (options.npmGitHead ?? "");
    const result = spawnSync("bash", ["-e", "-c", scriptFor(options.publishResult)], {
      env: {
        ...process.env,
        GITHUB_SHA: options.sha,
        GITHUB_TOKEN: "test",
        GH_ARGS: ghArgsPath,
        NPM_CALLS: npmCallsPath,
        STUB_CHANGELOG: changelog,
        STUB_CHECKOUT_SHAS: checkoutShas.filter(Boolean).join(" "),
        STUB_NPM_GITHEAD: options.npmGitHead ?? "",
        STUB_TAG_SHA: options.tagSha ?? "",
        STUB_TARGET: target,
        RUNNER_TEMP: dir,
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      },
      encoding: "utf8",
    });

    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      ghArgs: fs.existsSync(ghArgsPath)
        ? fs.readFileSync(ghArgsPath, "utf8").trim().split("\n")
        : [],
      npmCalls: fs.existsSync(npmCallsPath) ? fs.readFileSync(npmCallsPath, "utf8").trim() : "",
      notes: fs.existsSync(notesPath) ? fs.readFileSync(notesPath, "utf8") : "",
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("release workflow", () => {
  it("pins the release tag to a resolved commit", () => {
    const script = createReleaseScript();
    expect(script).toContain('--target "$TARGET_SHA"');
  });

  // The step is a bash script, so it can only run where bash exists.
  it.skipIf(process.platform === "win32")(
    "tags the workflow commit after this run published it",
    () => {
      const run = runReleaseStep({
        publishResult: "success",
        sha: PUBLISHED_SHA,
        marker: "published release",
      });

      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
      expect(run.ghArgs.slice(0, 3)).toEqual(["release", "create", `v${VERSION}`]);
      expect(run.ghArgs.slice(-2)).toEqual(["--target", PUBLISHED_SHA]);
      expect(run.notes).toContain("published release");
      expect(run.npmCalls).toBe("");
    }
  );

  it.skipIf(process.platform === "win32")(
    "recovers at the commit npm recorded when publishing was skipped",
    () => {
      const run = runReleaseStep({
        publishResult: "skipped",
        sha: BRANCH_TIP_SHA,
        marker: "recovered release",
        npmGitHead: PUBLISHED_SHA,
      });

      expect(run.status).toBe(0);
      expect(run.npmCalls).toContain(`view portless@${VERSION} gitHead`);
      expect(run.ghArgs.slice(-2)).toEqual(["--target", PUBLISHED_SHA]);
      expect(run.ghArgs).not.toContain(BRANCH_TIP_SHA);
      expect(run.notes).toContain("recovered release");
    }
  );

  it.skipIf(process.platform === "win32")(
    "fails when a skipped publish has no commit to tag",
    () => {
      const run = runReleaseStep({
        publishResult: "skipped",
        sha: BRANCH_TIP_SHA,
        marker: "missing gitHead",
      });

      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("no gitHead");
      expect(run.ghArgs).toEqual([]);
    }
  );

  it.skipIf(process.platform === "win32")(
    "fails when the released commit is not in the checkout",
    () => {
      const run = runReleaseStep({
        publishResult: "skipped",
        sha: BRANCH_TIP_SHA,
        marker: "unknown commit",
        npmGitHead: MISSING_SHA,
        checkoutShas: [BRANCH_TIP_SHA],
      });

      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain(
        `released commit ${MISSING_SHA} for v${VERSION} is not in this checkout`
      );
      expect(run.ghArgs).toEqual([]);
    }
  );

  it.skipIf(process.platform === "win32")(
    "fails when the existing tag names another commit",
    () => {
      const run = runReleaseStep({
        publishResult: "skipped",
        sha: BRANCH_TIP_SHA,
        marker: "disagreeing tag",
        npmGitHead: PUBLISHED_SHA,
        tagSha: STALE_TAG_SHA,
      });

      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain(`tag v${VERSION} points at ${STALE_TAG_SHA}`);
      expect(run.stderr).toContain(PUBLISHED_SHA);
      expect(run.ghArgs).toEqual([]);
    }
  );
});
