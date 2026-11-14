// Bundles each Lambda into dist/lambda/<name>/index.mjs (one file, ESM). The CDK stack deploys these folders.
import { cp, mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { build } from 'esbuild'

const FUNCTIONS = ['engage', 'api', 'publisher', 'migrate', 'ops']
const OUT = 'dist/lambda'

await rm(OUT, { recursive: true, force: true })
const sizes = {}
for (const name of FUNCTIONS) {
  const outfile = `${OUT}/${name}/index.mjs`
  const result = await build({
    entryPoints: [`src/lambda/${name}.ts`],
    outfile,
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    minify: true,
    sourcemap: true,
    legalComments: 'none',
    metafile: true,
    // CommonJS dependencies (pg) call require(); give the ESM bundle one.
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
    // Local-only code paths: PGlite (dev database) and pg's optional native driver.
    external: ['@electric-sql/pglite', '@electric-sql/pglite/*', 'pg-native'],
    logLevel: 'warning',
  })
  await writeFile(`${OUT}/${name}/meta.json`, JSON.stringify(result.metafile))
  sizes[name] = `${Math.round((await stat(outfile)).size / 1024)} KB`
}
await mkdir(`${OUT}/migrate/migrations`, { recursive: true })
await cp('migrations', `${OUT}/migrate/migrations`, { recursive: true })
console.log('Built', sizes)
