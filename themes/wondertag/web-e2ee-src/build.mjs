// Builds index.ts (+ everything it imports) into the main browser bundle,
// checked into ../javascript/. The site has no existing JS build pipeline,
// so this stays self-contained rather than introducing a repo-wide bundler.
//
// streamEntry.ts is built as a SECOND, separate bundle rather than being
// folded into index.ts — it pulls in livekit-client, which is large, and is
// only needed on the /stream page. container.phtml only adds its <script>
// tag when $wo['page'] == 'stream', so most page loads (welcome, profile,
// messages, channels...) never pay for it.
import * as esbuild from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const watch = process.argv.includes('--watch');

function bundleOptions(entryFile, outFile) {
  return {
    entryPoints: [path.join(__dirname, entryFile)],
    outfile: path.join(__dirname, '..', 'javascript', outFile),
    bundle: true,
    format: 'iife',
    target: 'es2022',
    sourcemap: true,
    minify: !watch,
    logLevel: 'info',
  };
}

const mainOptions = bundleOptions('index.ts', 'wondertag-e2ee.bundle.js');
const streamOptions = bundleOptions('streamEntry.ts', 'wondertag-stream.bundle.js');

if (watch) {
  const [mainCtx, streamCtx] = await Promise.all([
    esbuild.context(mainOptions),
    esbuild.context(streamOptions),
  ]);
  await Promise.all([mainCtx.watch(), streamCtx.watch()]);
  console.log('[wondertag-e2ee] watching for changes...');
} else {
  await esbuild.build(mainOptions);
  await esbuild.build(streamOptions);
}
