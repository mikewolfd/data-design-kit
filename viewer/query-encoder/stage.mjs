// Use the search server's atomic swap, symlink checks and optional digest manifest.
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
process.argv.splice(2, Infinity, '--dest', import.meta.dirname, ...args, ...options);
await import('../search-server/stage.mjs');
