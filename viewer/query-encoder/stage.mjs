// Use the search server's atomic swap, symlink checks and optional digest manifest.
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
const [dir, ...options] = process.argv.slice(2);
if (!dir) throw new Error('Supply the wasm-bindgen web output directory, --check or --clean.');
const args = dir.startsWith('--')
  ? [dir]
  : [
      '--engine-entry',
      join(dir, 'vpack_enc.js'),
      '--asset',
      join(dir, 'vpack_enc_bg.wasm') + ':vpack_enc_bg.wasm',
    ];
let targetDir = import.meta.dirname;
for (let i = 0; i < options.length - 1; i++) {
  if (options[i] === '--dest' && options[i + 1]) targetDir = options[i + 1];
}
process.argv.splice(2, Infinity, '--dest', import.meta.dirname, ...args, ...options);
await import('../search-server/stage.mjs');
if (dir === '--clean') {
  rmSync(join(targetDir, '.assets'), { recursive: true, force: true });
} else if (!dir.startsWith('--')) {
  mkdirSync(join(targetDir, '.assets'), { recursive: true });
}
