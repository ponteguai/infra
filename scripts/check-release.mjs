// Fails when package.json and the top CHANGELOG entry disagree, or the version isn't above the latest release tag.
import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

function compareSemver(a, b) {
  const [pa, pb] = [a, b].map((v) => SEMVER.exec(v).slice(1).map(Number));
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

const errors = [];
const pkgVersion = JSON.parse(readFileSync("package.json", "utf8")).version;
const changelogVersion = /^## \[(\d+\.\d+\.\d+)\]/m.exec(readFileSync("CHANGELOG.md", "utf8"))?.[1];

if (!SEMVER.test(pkgVersion)) errors.push(`package.json version "${pkgVersion}" isn't x.y.z.`);
if (!changelogVersion) errors.push("CHANGELOG.md has no `## [x.y.z]` entry.");
else if (changelogVersion !== pkgVersion) {
  errors.push(`package.json is ${pkgVersion} but the top CHANGELOG entry is ${changelogVersion}.`);
}

const latestTag = execSync('git tag --list "v*" --sort=-v:refname', { encoding: "utf8" })
  .split("\n")
  .map((tag) => tag.trim().replace(/^v/, ""))
  .find((version) => SEMVER.test(version));

if (latestTag && SEMVER.test(pkgVersion) && compareSemver(pkgVersion, latestTag) <= 0) {
  errors.push(`Version ${pkgVersion} must be higher than the latest release v${latestTag}.`);
}

if (errors.length > 0) {
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}
console.log(`Release OK: ${pkgVersion} (latest tag: ${latestTag ? `v${latestTag}` : "none"}).`);
