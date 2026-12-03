// GitHub Pages отдаёт app.js из репозитория, поэтому он должен совпадать со сборкой src/.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { buildFiles } from '../build.mjs'

test('app.js и THIRD-PARTY-NOTICES.txt совпадают со свежей сборкой (иначе: npm run build)', async () => {
  for (const [name, fresh] of Object.entries(await buildFiles())) {
    const committed = await readFile(new URL(`../${name}`, import.meta.url), 'utf8')
    assert.ok(committed === fresh, `${name} устарел`)
  }
})
