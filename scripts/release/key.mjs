// Makes the key that signs updates. Run it once, yourself:
//   npm run release:key
// The public half goes into the repository and into every installer. Whoever has the private half can send programs to
// everybody who has InfaixCode, so it stays out of the repository, and this never prints it.
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT } from "./version.mjs";

const file = path.resolve(process.argv[2] ?? path.join(os.homedir(), "InfaixCode-release", "update-key.pem"));
const shared = path.join(ROOT, "apps/updater/update-key.pub");
try {
  const way = path.relative(ROOT, file);
  if (!way.startsWith("..") && !path.isAbsolute(way)) throw new Error("The private key must not be inside the repository.");
  if (fs.existsSync(file) || fs.existsSync(shared)) throw new Error(`There is a key already (${fs.existsSync(file) ? file : shared}). A new one would stop updates for everybody who has InfaixCode installed.`);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, privateKey.export({ type: "pkcs8", format: "pem" }), { flag: "wx", mode: 0o600 });
  fs.writeFileSync(shared, publicKey.export({ type: "spki", format: "pem" }), { flag: "wx" });
  console.log(`Private key: ${file}
  Keep a copy somewhere safe, such as a password manager. Without it you can never update installed copies again.
  For releases made by GitHub, put its whole text in the secret INFAIX_UPDATE_KEY of the "release" environment.
Public key:  apps/updater/update-key.pub
  Commit this one.`);
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
