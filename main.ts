import { copyFileSync, mkdirSync } from 'node:fs';
const botDir = process.env.MAKEFUN_BOT_DIR || '/bot';
const outDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
try {
  mkdirSync(outDir, { recursive: true });
  copyFileSync(`${botDir}/PREDICTED.json`, `${outDir}/PREDICTED.json`);
} catch (err) {
  console.error(`copy PREDICTED.json failed: ${err.message}`);
  process.exit(1);
}
