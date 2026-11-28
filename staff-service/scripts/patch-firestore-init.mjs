// The RPC already propagates a failed stub initialization to its caller. Replace
// only the generated client's detached rethrow, leaving Node's fatal policy intact.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const requireHere = createRequire(path.resolve('package.json'));
const api = createRequire(requireHere.resolve('@google-cloud/firestore')).resolve('@google-cloud/firestore-api');
const file = path.join(path.dirname(api), 'v1', 'firestore_client.js');
const source = readFileSync(file, 'utf8');
const originalHashes = new Set([
  'a65374bd1f5702bfaf75a49796c79ec391371c6808bd52e6dbdc57a259509fe9', // website, 0.2.0
  '5749145d974eeae3066344e22b198e6178ea08e8bf52ff8ee734043e008e6d17', // staff service, 0.7.1
]);
const original = /this\.initialize\(\)\.catch\((\(err\)|err) => \{\n            throw err;\n        \}\);/g;
const diagnostic = "console.error('FIRESTORE_CLIENT_INIT_FAILED');";
const restored = source.replaceAll(diagnostic, 'throw err;');
if (!originalHashes.has(createHash('sha256').update(restored).digest('hex'))) {
  throw new Error('Unreviewed Firestore v1 client. Recheck the detached initialization observer before building.');
}
const patched = restored.replace(original, "this.initialize().catch($1 => {\n            " + diagnostic + "\n        });");
if (source !== patched) writeFileSync(file, patched);
