/*
  Builds the 360 viewer into `public/photo-sphere-viewer/`: Photo Sphere Viewer
  and the parts of three.js that it uses, as one minified ES module, plus its
  stylesheet and the two licences. Part of `npm run build`.

  The client has no bundler. This is the one exception, because Photo Sphere
  Viewer imports three.js by its package name, which a browser cannot resolve.
  The output isn't committed, so it always matches package-lock.json.
*/

import { build, version as esbuildVersion } from 'esbuild'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const appDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = join(appDir, 'public', 'photo-sphere-viewer')
const require = createRequire(join(appDir, 'package.json'))
mkdirSync(outDir, { recursive: true })

/**
 * The folder and the manifest of an installed package. Neither package
 * exports its `package.json`, so this walks up from the main entry.
 */
function installed (name) {
  let dir = dirname(require.resolve(name))
  while (!existsSync(join(dir, 'package.json')) || readManifest(dir).name !== name) dir = dirname(dir)
  return { dir, version: readManifest(dir).version }
}

function readManifest (dir) {
  return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
}

const PSV = '@photo-sphere-viewer/core'
const psv = installed(PSV)
const three = installed('three')
const header = `/* Photo Sphere Viewer ${psv.version} with three.js ${three.version}, ` +
  `bundled by esbuild ${esbuildVersion}. Built by app/scripts/build-panorama.mjs, do not edit. */`

const shared = {
  bundle: true,
  minify: true,
  target: 'es2022',
  legalComments: 'none', // The licences are in the LICENSE file beside the bundle
  logLevel: 'info'
}

await build({
  ...shared,
  // The client uses only the viewer class; esbuild drops the rest of both packages where it can
  stdin: { contents: `export { Viewer } from '${PSV}'`, resolveDir: appDir },
  format: 'esm',
  outfile: join(outDir, 'photo-sphere-viewer.esm.js'),
  banner: { js: header }
})

await build({
  ...shared,
  entryPoints: [join(psv.dir, 'index.css')],
  outfile: join(outDir, 'photo-sphere-viewer.css'),
  banner: { css: header }
})

writeFileSync(join(outDir, 'LICENSE'), [[PSV, psv], ['three', three]].map(([name, { dir, version }]) =>
  `${name} ${version}\n\n${readFileSync(join(dir, 'LICENSE'), 'utf8').trim()}\n`
).join('\n' + '-'.repeat(72) + '\n\n'))
