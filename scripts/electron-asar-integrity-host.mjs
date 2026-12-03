#!/usr/bin/env node

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const [mode, sourceArg, targetArg, originalHashArg, patchedHashArg, ...options] = process.argv.slice(2);
const useBrand = options[0] === "--brand";
const webviewArgs = useBrand ? options.slice(1) : options;
const hasWebview = webviewArgs.length > 0;
if (!["--patch", "--verify"].includes(mode) || !sourceArg || !targetArg ||
    (hasWebview && (webviewArgs.length !== 3 || webviewArgs[0] !== "--webview-hashes"))) {
  console.error("Usage: node electron-asar-integrity-host.mjs <--patch|--verify> <source.exe> <target.exe> <original-hash> <patched-hash> [--brand] [--webview-hashes <original-hash> <patched-hash>]");
  process.exit(2);
}

const originalHash = normalizedHash(originalHashArg, "original hash");
const patchedHash = normalizedHash(patchedHashArg, "patched hash");
const sourcePath = resolve(sourceArg);
const targetPath = resolve(targetArg);
if (sourcePath.toLowerCase() === targetPath.toLowerCase()) {
  throw new Error("Source and isolated launcher paths must differ");
}
if (!existsSync(sourcePath) || !existsSync(targetPath)) {
  throw new Error("Source or isolated launcher executable is missing");
}

const source = readFileSync(sourcePath);
const target = readFileSync(targetPath);

let expected = Buffer.from(source);
const offset = applyHeaderHash(source, expected, originalHash, patchedHash, hasWebview);
const patched = offset >= 0;
let webview;
if (hasWebview) {
  const oldHash = normalizedHash(webviewArgs[1], "original webview hash");
  const newHash = normalizedHash(webviewArgs[2], "patched webview hash");
  if (oldHash === originalHash || newHash === patchedHash) {
    throw new Error("Split ASAR archives must have distinct header hashes");
  }
  const webviewOffset = applyHeaderHash(source, expected, oldHash, newHash, true);
  webview = { originalHash: oldHash, patchedHash: newHash, patched: webviewOffset >= 0 };
}

const legacyExpected = expected;
let branded = false;
if (useBrand || (mode === "--verify" && !target.equals(legacyExpected))) {
  expected = brandExecutable(legacyExpected, targetPath);
  branded = true;
}
if (mode === "--patch") {
  if (!target.equals(source) && !target.equals(legacyExpected) && !target.equals(expected)) {
    throw new Error("Isolated launcher differs from its source outside the ASAR header hash or approved identity resources");
  }
  if (!target.equals(expected)) replaceAtomically(targetPath, expected);
}

const verified = readFileSync(targetPath);
if (!verified.equals(expected)) {
  const message = "Isolated launcher differs outside the approved ASAR and identity patches";
  if (mode === "--verify") {
    console.log(JSON.stringify({ ok: false, mode: "verify", error: message }));
    process.exit(1);
  }
  throw new Error(message);
}

console.log(JSON.stringify({
  ok: true,
  mode: mode.slice(2),
  patched,
  branded,
  offset: patched ? offset : null,
  bytes: verified.length,
  originalHash,
  patchedHash,
  webview,
}));

function applyHeaderHash(source, expected, originalHash, patchedHash, required) {
  const originalOffsets = offsetsOf(source, Buffer.from(originalHash, "ascii"));
  const patchedBytes = Buffer.from(patchedHash, "ascii");
  const patchedOffsets = offsetsOf(source, patchedBytes);
  if (originalHash === patchedHash && (!required || originalOffsets.length === 1)) return -1;
  if (originalHash !== patchedHash && originalOffsets.length === 1 && patchedOffsets.length === 0) {
    patchedBytes.copy(expected, originalOffsets[0]);
    return originalOffsets[0];
  }
  if (!required && originalOffsets.length === 0 && patchedOffsets.length === 0) return -1;
  throw new Error("Embedded Electron ASAR header hash is missing or ambiguous");
}

function brandExecutable(bytes, target) {
  if (process.platform !== "win32") throw new Error("Executable identity patch requires Windows");
  const script = fileURLToPath(new URL("./patch-exe-identity.ps1", import.meta.url));
  const icon = join(dirname(target), "resources", "icon.ico");
  if (!existsSync(script) || !existsSync(icon)) throw new Error("Identity patcher or isolated icon is missing");
  const directory = mkdtempSync(join(tmpdir(), "anticodex-identity-"));
  try {
    const fixture = join(directory, "expected.exe");
    writeFileSync(fixture, bytes);
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script,
      "-ExePath", fixture, "-IconPath", icon], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
    if (result.status !== 0) throw new Error(`Executable identity patch failed: ${result.stderr || result.error?.message || result.stdout}`);
    return readFileSync(fixture);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function normalizedHash(value, label) {
  const hash = String(value ?? "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error(`${label} must be SHA-256`);
  return hash;
}

function offsetsOf(buffer, needle) {
  const offsets = [];
  for (let offset = 0; (offset = buffer.indexOf(needle, offset)) >= 0; offset += needle.length) {
    offsets.push(offset);
  }
  return offsets;
}

function replaceAtomically(target, bytes) {
  const temporary = `${target}.asar-integrity.${process.pid}.tmp`;
  const backup = `${target}.asar-integrity.${process.pid}.bak`;
  rmSync(temporary, { force: true });
  rmSync(backup, { force: true });
  writeFileSync(temporary, bytes);
  try {
    renameSync(target, backup);
    renameSync(temporary, target);
    rmSync(backup, { force: true });
  } catch (error) {
    if (!existsSync(target) && existsSync(backup)) renameSync(backup, target);
    throw error;
  } finally {
    rmSync(temporary, { force: true });
    if (existsSync(backup) && existsSync(target)) rmSync(backup, { force: true });
  }
}
