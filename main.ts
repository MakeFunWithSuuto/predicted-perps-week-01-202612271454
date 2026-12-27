// Sandbox entrypoint for predicted-perps-week-01 (program/v1, Node 22, stdlib only).
// Runs offline with env_secrets: false; validates PREDICTED.json at the repository root
// and writes a byte-identical copy to /output/PREDICTED.json.

import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const NONCE_RE = /^mf1:[a-z2-7]{40}$/;

const srcPath = join(BOT_DIR, 'PREDICTED.json');
const dstPath = join(OUTPUT_DIR, 'PREDICTED.json');

let raw: string;
try {
  raw = readFileSync(srcPath, 'utf8');
} catch (err) {
  console.error(`PREDICTED.json could not be read from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}

let parsed: {
  handle?: string;
  order?: { client_order_id?: string; symbol?: string; asset_class?: string };
  receipt?: { signature?: string; agent_id?: string; order_id?: string };
};
try {
  parsed = JSON.parse(raw);
} catch (err) {
  console.error(`PREDICTED.json is not valid JSON: ${(err as Error).message}`);
  process.exit(1);
}

const nonce = parsed?.order?.client_order_id ?? '';
const signature = parsed?.receipt?.signature ?? '';
if (!parsed?.handle || !NONCE_RE.test(nonce) || !signature || signature.includes('PLACEHOLDER')) {
  console.error('PREDICTED.json is missing a valid handle, mf1 bind nonce, or signed receipt');
  process.exit(1);
}

mkdirSync(OUTPUT_DIR, { recursive: true });
copyFileSync(srcPath, dstPath);
