// Downloads the YOLOX person-detection models (Megvii, Apache-2.0) into public/models.
// Usage: node scripts/download-models.mjs [yolox_m] [yolox_x] ...   (default: yolox_m yolox_x)
import { createWriteStream, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const URL_BASE = 'https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/';
const SIZES = { yolox_s: 36, yolox_m: 101, yolox_l: 217, yolox_x: 396 }; // MB
const models = process.argv.slice(2).length ? process.argv.slice(2) : ['yolox_m', 'yolox_x'];
const dir = resolve(import.meta.dirname, '..', 'public', 'models');
mkdirSync(dir, { recursive: true });

for (const m of models) {
  if (!(m in SIZES)) {
    console.error(`Unknown model ${m}. Choose from: ${Object.keys(SIZES).join(', ')}`);
    process.exit(1);
  }
  const dst = resolve(dir, `${m}.onnx`);
  if (existsSync(dst) && statSync(dst).size > SIZES[m] * 0.9e6) {
    console.log(`${m}.onnx already present`);
    continue;
  }
  console.log(`Downloading ${m}.onnx (~${SIZES[m]} MB) ...`);
  const res = await fetch(URL_BASE + `${m}.onnx`);
  if (!res.ok || !res.body) {
    console.error(`Download failed: HTTP ${res.status}`);
    process.exit(1);
  }
  const total = Number(res.headers.get('content-length')) || SIZES[m] * 1e6;
  let got = 0;
  let last = 0;
  const body = Readable.fromWeb(res.body);
  body.on('data', (c) => {
    got += c.length;
    const pct = Math.floor((got / total) * 100);
    if (pct !== last) {
      last = pct;
      process.stdout.write(`\r  ${pct}%`);
    }
  });
  await pipeline(body, createWriteStream(dst + '.part'));
  renameSync(dst + '.part', dst);
  console.log(`\r  done: public/models/${m}.onnx`);
}
console.log('Models ready. Reload the editor page.');
