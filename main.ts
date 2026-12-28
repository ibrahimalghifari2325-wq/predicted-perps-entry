// Sandbox entrypoint for predicted-perps-week-01 (Node 22, stdlib only).
// Copies PREDICTED.json from the repository root to the output directory.
// The live bot (node/bot.mjs) runs on our own machine; the sandbox is offline.

import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoDir = process.env.MAKEFUN_BOT_DIR ?? dirname(fileURLToPath(import.meta.url));
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
try {
  copyFileSync(join(repoDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${repoDir}: ${(err as Error).message}`);
  process.exit(1);
}
