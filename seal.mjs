// Seals or opens a file with a passphrase (scrypt + AES-256-GCM), with nothing but Node.
// The check runs in a public repository, so its log and its artifact are public too; the result
// (the report, the stills, the recordings, the run's own output) is sealed before it is uploaded.
//
//   node seal.mjs seal <in> <out>     passphrase in $SEAL_KEY
//   node seal.mjs open <in> <out>     passphrase in $SEAL_KEY, or --key-file <path>
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const [mode, input, output, ...rest] = process.argv.slice(2);
const keyFile = rest.includes("--key-file") ? rest[rest.indexOf("--key-file") + 1] : null;
const pass = (keyFile ? readFileSync(keyFile, "utf8") : process.env.SEAL_KEY || "").trim();
if (!["seal", "open"].includes(mode) || !input || !output || !pass) {
  console.error("usage: SEAL_KEY=... node seal.mjs seal|open <in> <out> [--key-file <path>]");
  process.exit(2);
}
const data = readFileSync(input);
if (mode === "seal") {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", scryptSync(pass, salt, 32), iv);
  const body = Buffer.concat([cipher.update(data), cipher.final()]);
  writeFileSync(output, Buffer.concat([salt, iv, cipher.getAuthTag(), body]));
} else {
  const salt = data.subarray(0, 16);
  const iv = data.subarray(16, 28);
  const tag = data.subarray(28, 44);
  const decipher = createDecipheriv("aes-256-gcm", scryptSync(pass, salt, 32), iv);
  decipher.setAuthTag(tag);
  writeFileSync(output, Buffer.concat([decipher.update(data.subarray(44)), decipher.final()]));
}
