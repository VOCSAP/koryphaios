const { copyFileSync, mkdirSync } = require("node:fs");
const { execFileSync } = require("node:child_process");
const { join } = require("node:path").win32;

function planLauncherBuild(platform, desktopDir) {
  if (platform !== "win32") return null;
  const cwd = join(desktopDir, "tile-launcher");
  return {
    cwd,
    exe: join(cwd, "target", "release", "kory-tile-launcher.exe"),
    distDir: join(desktopDir, "tile-launcher-dist")
  };
}

function buildLauncher(plan, run = execFileSync, fs = { copyFileSync, mkdirSync }) {
  run("cargo", ["build", "--release", "--locked"], { cwd: plan.cwd, stdio: "inherit" });
  fs.mkdirSync(plan.distDir, { recursive: true });
  fs.copyFileSync(plan.exe, join(plan.distDir, "kory-tile-launcher.exe"));
}

if (require.main === module) {
  const plan = planLauncherBuild(process.platform, join(__dirname, ".."));
  if (plan) buildLauncher(plan);
}

module.exports = { buildLauncher, planLauncherBuild };
