import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";

const require = createRequire(import.meta.url);
const SCRIPT_PATH = join(import.meta.dir, "..", "desktop", "scripts", "build-tile-launcher.cjs");
const { buildLauncher, planLauncherBuild } = require("../desktop/scripts/build-tile-launcher.cjs") as {
  planLauncherBuild(platform: string, desktopDir: string): { cwd: string; exe: string; distDir: string } | null;
  buildLauncher(
    plan: { cwd: string; exe: string; distDir: string },
    run: (file: string, args: string[], options: { cwd: string; stdio: string }) => void,
    fs: { copyFileSync(source: string, destination: string): void; mkdirSync(dir: string, options: { recursive: boolean }): void }
  ): void;
};

test("the Windows launcher plan runs cargo from its crate and stages only the release executable", () => {
  const plan = planLauncherBuild("win32", "C:\\Kory\\desktop");
  expect(plan).toEqual({
    cwd: "C:\\Kory\\desktop\\tile-launcher",
    exe: "C:\\Kory\\desktop\\tile-launcher\\target\\release\\kory-tile-launcher.exe",
    distDir: "C:\\Kory\\desktop\\tile-launcher-dist"
  });
  const calls: string[] = [];
  buildLauncher(
    plan!,
    (file, args, options) => calls.push(`${file} ${args.join(" ")} ${options.cwd}`),
    {
      mkdirSync: (dir) => calls.push(`mkdir ${dir}`),
      copyFileSync: (source, destination) => calls.push(`copy ${source} ${destination}`)
    }
  );
  expect(calls).toEqual([
    "cargo build --release --locked C:\\Kory\\desktop\\tile-launcher",
    "mkdir C:\\Kory\\desktop\\tile-launcher-dist",
    "copy C:\\Kory\\desktop\\tile-launcher\\target\\release\\kory-tile-launcher.exe C:\\Kory\\desktop\\tile-launcher-dist\\kory-tile-launcher.exe"
  ]);
});

test("the launcher build is a no-op outside Windows", () => {
  expect(planLauncherBuild("linux", join("/repo", "desktop"))).toBeNull();
});

test("a failed cargo build propagates and stages nothing", () => {
  const calls: string[] = [];
  expect(() =>
    buildLauncher(
      planLauncherBuild("win32", "C:\\Kory\\desktop")!,
      () => {
        throw new Error("cargo exited with status 101");
      },
      {
        mkdirSync: (dir) => calls.push(`mkdir ${dir}`),
        copyFileSync: (source, destination) => calls.push(`copy ${source} ${destination}`)
      }
    )
  ).toThrow("cargo exited with status 101");
  expect(calls).toEqual([]);
});

test("staging copies only the launcher executable and deletes nothing", () => {
  const root = mkdtempSync(join(tmpdir(), "kory-tile-launcher-dist-"));
  try {
    const plan = {
      cwd: join(root, "crate"),
      exe: join(root, "crate", "target", "release", "kory-tile-launcher.exe"),
      distDir: join(root, "dist")
    };
    mkdirSync(plan.distDir);
    writeFileSync(join(plan.distDir, "fake-child.exe"), "residue");
    const calls: string[] = [];
    const fs = {
      mkdirSync: (dir: string) => calls.push(`mkdir ${dir}`),
      copyFileSync: (source: string, destination: string) => calls.push(`copy ${source} ${destination}`),
      rmSync: (dir: string) => calls.push(`rm ${dir}`)
    };

    buildLauncher(plan, () => {}, fs);

    expect(calls).toEqual([`mkdir ${plan.distDir}`, `copy ${plan.exe} ${win32.join(plan.distDir, "kory-tile-launcher.exe")}`]);
    expect(readdirSync(plan.distDir)).toEqual(["fake-child.exe"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "win32")(
  "the launcher build script exits non-zero with the cargo error on stderr when cargo is missing (needs Windows)",
  () => {
    const result = Bun.spawnSync([process.execPath, SCRIPT_PATH], {
      env: { SystemRoot: process.env.SystemRoot, PATH: join(import.meta.dir, "no-such-path-entry") },
      stdout: "pipe",
      stderr: "pipe"
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("cargo");
  }
);
