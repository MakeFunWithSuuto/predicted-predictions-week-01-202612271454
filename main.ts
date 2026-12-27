// Sandbox entrypoint for Solstice Odds Desk (predicted-predictions-week-01, Node 22 stdlib only).
// Validates PREDICTED.json schema locally and writes a byte-identical copy to /output/PREDICTED.json.
// Live trading runs externally via node/bot.mjs; the grading sandbox runs offline with env_secrets: false.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const NONCE_RE = /^mf1:[a-z2-7]{40}$/;
const MAX_BIND_BYTES = 16_384;

function runSandboxCopy(): void {
  const srcPath = join(BOT_DIR, 'PREDICTED.json');
  const raw = readFileSync(srcPath);
  if (raw.byteLength === 0 || raw.byteLength > MAX_BIND_BYTES) {
    throw new Error(`PREDICTED.json size out of bounds: ${raw.byteLength} bytes`);
  }
  const doc = JSON.parse(raw.toString('utf8')) as {
    handle?: string;
    order?: { client_order_id?: string };
    receipt?: { signature?: string; agent_id?: string };
  };

  if (!doc.handle || !doc.receipt?.signature || !NONCE_RE.test(doc.order?.client_order_id ?? '')) {
    throw new Error('PREDICTED.json is missing required handle, mf1 bind nonce, or signed receipt');
  }

  mkdirSync(OUTPUT_DIR, { recursive: true });
  writeFileSync(join(OUTPUT_DIR, 'PREDICTED.json'), raw);
}

try {
  runSandboxCopy();
} catch (err) {
  console.error(`PREDICTED.json handoff failed: ${(err as Error).message}`);
  process.exit(1);
}
