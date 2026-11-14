// Copies the contract (src/contract: every request, reply and public file, plus the shared lists and limits)
// into the frontend repo, so both sides validate against one definition.
//
//   npm run sync:contract                 → ../frontend/src/contract
//   npm run sync:contract -- <frontend>   → <frontend>/src/contract
//
// Only files this script wrote before (they start with the header below) are ever replaced or removed.
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'

const HEADER = '// Copied from the backend repo by `npm run sync:contract`. Edit it there, not here.'
const source = resolve('src/contract')
const frontend = resolve(process.argv[2] ?? '../frontend')
const target = join(frontend, 'src/contract')

if (!existsSync(join(frontend, 'package.json'))) throw new Error(`No frontend project at ${frontend}`)
if (!relative(resolve('.'), target).startsWith('..')) throw new Error('The target must be outside this repo')

await mkdir(target, { recursive: true })
const names = (await readdir(source)).filter((name) => name.endsWith('.ts'))
for (const name of names) {
  const destination = join(target, name)
  if (existsSync(destination) && !(await readFile(destination, 'utf8')).startsWith(HEADER)) {
    throw new Error(`${destination} exists and wasn't written by this script; not touching it`)
  }
  await writeFile(destination, `${HEADER}\n${await readFile(join(source, name), 'utf8')}`)
}
for (const name of await readdir(target)) {
  const file = join(target, name)
  if (!names.includes(name) && (await readFile(file, 'utf8')).startsWith(HEADER)) await rm(file)
}
console.log(`Copied ${names.length} contract files to ${target}`)
