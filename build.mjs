// Собирает app.js и THIRD-PARTY-NOTICES.txt из src/ и node_modules/. Оба файла лежат в
// репозитории: GitHub Pages отдаёт их как есть, и страница не грузит скрипты с чужих доменов.
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from 'esbuild'

// Пакеты js-libp2p и соседних авторов с лицензией «Apache-2.0 OR MIT» не кладут файлов лицензии
// в npm: берётся MIT, текст — LICENSE-MIT репозитория libp2p/js-libp2p.
const MIT = `The MIT License (MIT)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.`

export async function buildFiles () {
  const result = await build({
    absWorkingDir: import.meta.dirname,
    entryPoints: ['src/main.js'],
    bundle: true,
    format: 'esm',
    target: 'es2022',
    charset: 'utf8',
    banner: { js: '// Собрано build.mjs. Лицензии сторонних библиотек: THIRD-PARTY-NOTICES.txt' },
    outfile: 'app.js',
    write: false,
    metafile: true,
    logLevel: 'warning'
  })

  const packages = new Set()
  for (const input of Object.keys(result.metafile.inputs)) {
    const found = input.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//)
    if (found) packages.add(found[1])
  }
  const lines = []
  const texts = new Map()
  for (const dir of [...packages].sort()) {
    const root = join(import.meta.dirname, dir)
    const { name, version, license, repository } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
    lines.push(`${name} ${version}: ${license}, ${repository?.url ?? repository ?? 'репозиторий не назван'}`)
    const files = (await readdir(root)).sort().filter((f) => /^(licen[sc]e|notice|copying)/i.test(f))
    if (!files.length && !/\bMIT\b/.test(license)) throw new Error(`${name}: нет текста лицензии ${license}`)
    const found = files.length
      ? await Promise.all(files.map(async (f) => (await readFile(join(root, f), 'utf8')).replaceAll('\r\n', '\n').trim()))
      : [MIT]
    for (const text of found) {
      if (!texts.has(text)) texts.set(text, new Set())
      texts.get(text).add(name)
    }
  }
  const notices = [
    'Страница собрана с этими библиотеками (имя, версия, лицензия, репозиторий с авторами):',
    '',
    ...new Set(lines),
    ...[...texts].flatMap(([text, names]) => ['', '='.repeat(72), `Текст из пакетов: ${[...names].join(', ')}`, '', text])
  ].join('\n') + '\n'

  return { 'app.js': result.outputFiles[0].text, 'THIRD-PARTY-NOTICES.txt': notices }
}

if (process.argv[1] === import.meta.filename) {
  for (const [name, text] of Object.entries(await buildFiles())) {
    await writeFile(join(import.meta.dirname, name), text)
    console.log(`${name}: ${Buffer.byteLength(text)} bytes`)
  }
}
