import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const helperPath = resolve(dirname(fileURLToPath(import.meta.url)), "release-helpers.mjs");

function parseArguments(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key.startsWith("--") || !value) {
      throw new Error(`Invalid argument: ${key}`);
    }
    options[key.slice(2)] = value;
    index += 1;
  }
  return options;
}

function requireOption(options, name) {
  const value = options[name];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Missing required option --${name}`);
  }
  return value;
}

const options = parseArguments(process.argv.slice(2));
const target = requireOption(options, "target");
const artifactPath = resolve(requireOption(options, "artifact"));
const signaturePath = resolve(requireOption(options, "signature"));
const publicKeyPath = resolve(requireOption(options, "pubkey"));
const outputPath = resolve(requireOption(options, "out"));
const version = requireOption(options, "version");
const notesPath = resolve(requireOption(options, "notes-file"));
const pubDate = requireOption(options, "pub-date");

if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
  throw new Error(`Invalid version: ${version}`);
}
if (!/^(?:darwin|windows)-(?:aarch64|x86_64)(?:-(?:msi|nsis))?$/.test(target)) {
  throw new Error(`Invalid updater target: ${target}`);
}
for (const path of [artifactPath, signaturePath, publicKeyPath, notesPath]) {
  if (!existsSync(path)) {
    throw new Error(`Missing file: ${path}`);
  }
}

const normalizedPubDate = new Date(pubDate);
if (Number.isNaN(normalizedPubDate.getTime())) {
  throw new Error(`Invalid publication date: ${pubDate}`);
}

const notes = readFileSync(notesPath, "utf8").trim();
if (!notes) {
  throw new Error("Release notes cannot be empty");
}

const workDirectory = mkdtempSync(`${tmpdir()}/openresearch-manifest-`);
const generatedManifestPath = `${workDirectory}/manifest.json`;
const generatedNotesPath = `${workDirectory}/release-notes.txt`;
writeFileSync(generatedNotesPath, `${notes}\n`);

try {
  const result = spawnSync(
    process.execPath,
    [
      helperPath,
      "manifest",
      version,
      target,
      artifactPath,
      signaturePath,
      publicKeyPath,
      generatedManifestPath,
      generatedNotesPath,
    ],
    { stdio: "inherit" },
  );
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`release-helpers.mjs exited with status ${result.status}`);
  }

  const manifest = JSON.parse(readFileSync(generatedManifestPath, "utf8"));
  const platform = manifest.platforms?.[target];
  if (!platform?.signature || !platform?.url) {
    throw new Error(`Generated manifest is missing platform ${target}`);
  }
  if (platform.signature !== readFileSync(signaturePath, "utf8").trim()) {
    throw new Error(`Generated signature does not match ${signaturePath}`);
  }
  manifest.pub_date = normalizedPubDate.toISOString().replace(/\.\d{3}Z$/, "Z");
  manifest.notes = notes;

  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`Generated ${outputPath} for ${target}`);
} finally {
  rmSync(workDirectory, { recursive: true, force: true });
}
