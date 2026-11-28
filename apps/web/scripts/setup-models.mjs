#!/usr/bin/env node
// Places MediaPipe Model_Assets under apps/web/public/models/ so the app can
// load them from same-origin /models/ at runtime (Requirement 4.1).
//
// - WASM: copied from the installed @mediapipe/tasks-vision package, so it
//   always matches the JS bundle version. Re-run after upgrading the package.
// - .task models: downloaded once from Google's official model storage at a
//   pinned version and verified by SHA-256. Skipped if already present and
//   valid. Nothing here runs at app runtime.
//
// Usage: pnpm setup:models          (from the repository root)
//        pnpm setup:models --check  (verify only, no copy or download)

import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const modelsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "models");
const checkOnly = process.argv.includes("--check");

const WASM_FILES = ["vision_wasm_internal.js", "vision_wasm_internal.wasm"];

// Version "1" of each float16 model; SHA-256 recorded from the official files.
const MODELS = [
  {
    file: "hand_landmarker.task",
    url: "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task",
    sha256: "fbc2a30080c3c557093b5ddfc334698132eb341044ccee322ccf8bcf3607cde1",
  },
  {
    file: "face_landmarker.task",
    url: "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task",
    sha256: "64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff",
  },
];

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

async function readOrNull(path) {
  try {
    return await readFile(path);
  } catch {
    return null;
  }
}

async function setupWasm() {
  const target = join(modelsDir, "wasm");
  let ok = true;
  for (const file of WASM_FILES) {
    const source = require.resolve(`@mediapipe/tasks-vision/${file}`);
    const dest = join(target, file);
    const [expected, actual] = await Promise.all([readFile(source), readOrNull(dest)]);
    if (actual && sha256(actual) === sha256(expected)) {
      console.log(`ok       wasm/${file}`);
      continue;
    }
    if (checkOnly) {
      console.error(`${actual ? "outdated" : "missing "} wasm/${file}`);
      ok = false;
      continue;
    }
    await mkdir(target, { recursive: true });
    await copyFile(source, dest);
    console.log(`copied   wasm/${file}`);
  }
  return ok;
}

async function setupModel({ file, url, sha256: expected }) {
  const dest = join(modelsDir, file);
  const existing = await readOrNull(dest);
  if (existing && sha256(existing) === expected) {
    console.log(`ok       ${file}`);
    return true;
  }
  if (checkOnly) {
    console.error(`${existing ? "invalid " : "missing "} ${file}`);
    return false;
  }
  console.log(`download ${file} from ${url}`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${file}: HTTP ${response.status}`);
  const body = Buffer.from(await response.arrayBuffer());
  const actual = sha256(body);
  if (actual !== expected) throw new Error(`${file}: SHA-256 mismatch (got ${actual}, expected ${expected})`);
  await mkdir(modelsDir, { recursive: true });
  const temp = `${dest}.part`;
  await writeFile(temp, body);
  await rename(temp, dest).catch(async (error) => {
    await rm(temp, { force: true });
    throw error;
  });
  console.log(`saved    ${file}`);
  return true;
}

try {
  const results = [await setupWasm()];
  for (const model of MODELS) results.push(await setupModel(model));
  if (results.includes(false)) {
    console.error("Model assets are missing or outdated. Run: pnpm setup:models");
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
