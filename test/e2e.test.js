// Автотест страницы: Google Chrome без окна с поддельными камерой и микрофоном против двух
// настоящих p2p-node (входной Узел и Хост конференции).
//   P2P_NODE=<путь к p2p-node> npm run test:e2e
// TEST_IP — адрес интерфейса для webrtc-direct (по умолчанию первый не loopback IPv4).
// Тесты идут по порядку: следующий пользуется Конференцией предыдущего.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { chromium } from 'playwright'
import { frame, startFakeHost } from './fake-host.js'

const root = join(import.meta.dirname, '..')
const binary = process.env.P2P_NODE
const ip = process.env.TEST_IP ??
  Object.values(networkInterfaces()).flat().find((a) => a.family === 'IPv4' && !a.internal)?.address ??
  '127.0.0.1'
const TYPES = { html: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json', txt: 'text/plain' }

const nodes = []
const requests = []
const pages = []
let temp, server, base, browser, entry, host, entryConfig, speaker, viewer, viewerLink, speakerLink

// Запускает p2p-node и ждёт адреса, которые он печатает.
async function startNode (name, extra) {
  const child = spawn(binary, ['run', '--dir', join(temp, name),
    '--listen', '/ip4/127.0.0.1/tcp/0', '--listen', `/ip4/${ip}/udp/0/webrtc-direct`, ...extra])
  nodes.push(child)
  let out = ''
  child.stdout.on('data', (d) => { out += d })
  child.stderr.on('data', (d) => { out += d })
  const found = () => ({
    tcp: out.match(/^listening (\/ip4\/127\.0\.0\.1\/tcp\/\S+)$/m)?.[1],
    web: out.match(/^listening (\S+\/webrtc-direct\/certhash\/\S+)$/m)?.[1]
  })
  for (let i = 0; i < 200; i++) {
    const { tcp, web } = found()
    if (tcp && web) return { tcp, web }
    if (child.exitCode !== null) break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`p2p-node ${name} не напечатал адреса:\n${out}`)
}

// Новый участник: свой профиль браузера, журнал нарушений CSP, запросов и ошибок.
async function open (url) {
  const context = await browser.newContext()
  await context.grantPermissions(['camera', 'microphone'], { origin: new URL(base).origin })
  const page = await context.newPage()
  const seen = { context, page, csp: [], urls: [], errors: [] }
  pages.push(seen)
  page.on('request', (r) => seen.urls.push(r.url()))
  page.on('websocket', (w) => seen.urls.push(w.url()))
  page.on('pageerror', (e) => seen.errors.push(e.message))
  page.on('dialog', (d) => d.accept())
  await page.exposeFunction('cspViolation', (text) => seen.csp.push(text))
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => window.cspViolation(`${e.violatedDirective} ${e.blockedURI}`))
    // Самый громкий отсчёт, который страница отдала на воспроизведение.
    window.playedPeak = 0
    // Каналы данных, открытые страницей: каждый поток libp2p — канал.
    window.channels = 0
    const createDataChannel = RTCPeerConnection.prototype.createDataChannel
    RTCPeerConnection.prototype.createDataChannel = function (...args) {
      window.channels++
      return createDataChannel.apply(this, args)
    }
    const start = AudioBufferSourceNode.prototype.start
    AudioBufferSourceNode.prototype.start = function (...args) {
      for (const v of this.buffer.getChannelData(0)) window.playedPeak = Math.max(window.playedPeak, Math.abs(v))
      return start.apply(this, args)
    }
  })
  await page.goto(url)
  return seen
}

const logHas = (page, text, timeout = 30_000) =>
  page.locator('#log li', { hasText: text }).first().waitFor({ timeout })

// Отпечаток картинки Спикера: null, пока она пуста.
const picture = (page, index = 0) => page.evaluate((i) => {
  const canvas = document.querySelectorAll('.speaker canvas')[i]
  if (!canvas) return null
  const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height)
  let sum = 0
  const colors = new Set()
  for (let at = 0; at < data.length; at += 4 * 97) {
    if (!data[at + 3]) continue
    sum = (sum * 31 + data[at] + data[at + 1] * 3 + data[at + 2] * 7) % 1_000_000_007
    colors.add(`${data[at]},${data[at + 1]},${data[at + 2]}`)
  }
  return colors.size > 1 ? { sum, width: canvas.width, height: canvas.height } : null
}, index)

async function waitMovingPicture (page) {
  await page.waitForSelector('.speaker:not(.no-video)', { timeout: 30_000 })
  const first = await picture(page)
  assert.ok(first, 'на canvas зрителя нет картинки')
  for (let i = 0; i < 50; i++) {
    await page.waitForTimeout(200)
    const next = await picture(page)
    if (next && next.sum !== first.sum) return next
  }
  assert.fail('картинка Спикера не меняется')
}

const loudest = (page) => page.evaluate(() => Math.max(0, ...[...document.querySelectorAll('.speaker meter')].map((m) => m.value)))

before(async () => {
  assert.ok(binary, 'задайте P2P_NODE=<путь к p2p-node, собранному из p2p>')
  temp = await mkdtemp(join(tmpdir(), 'conference-e2e-'))
  entry = await startNode('entry', [])
  host = await startNode('host', ['--bootstrap', entry.tcp, '--conference', '--udp-open'])
  entryConfig = entry.web

  server = createServer(async (req, res) => {
    requests.push(`${req.url} ${req.headers.referer ?? ''}`)
    const name = new URL(req.url, 'http://x').pathname.slice(1) || 'index.html'
    const type = TYPES[name.split('.').pop()]
    if (!type || name.includes('/')) return res.writeHead(404).end()
    try {
      const content = name === 'config.json'
        ? JSON.stringify({ entryNode: entryConfig })
        : await readFile(join(root, name))
      res.writeHead(200, { 'content-type': `${type}; charset=utf-8` }).end(content)
    } catch {
      res.writeHead(404).end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  base = `http://localhost:${server.address().port}/`
  browser = await chromium.launch({
    channel: 'chrome',
    args: [
      '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
      // Без этого getUserMedia({audio}) в headless Chrome на macOS не отвечает.
      '--disable-features=AudioServiceOutOfProcess'
    ]
  })
}, { timeout: 90_000 })

after(async () => {
  await browser?.close()
  server?.close()
  for (const child of nodes) child.kill()
  if (temp) await rm(temp, { recursive: true, force: true })
})

describe('страница «Конференция» против p2p-node', { timeout: 300_000 }, () => {
  test('создаёт Конференцию на Хосте, который назвал входной Узел, и даёт обе ссылки', { timeout: 120_000 }, async () => {
    speaker = await open(base)
    const { page } = speaker
    // Хост публикует Запись не сразу, а входной Узел хранит пустой список 30 с.
    await page.waitForTimeout(5000)
    for (let attempt = 1; ; attempt++) {
      await page.click('#create-button')
      const done = await Promise.race([
        page.waitForSelector('#speaker-link', { state: 'visible', timeout: 60_000 }).then(() => true),
        logHas(page, 'Конференция не создана', 60_000).then(() => false)
      ])
      if (done) break
      assert.ok(attempt < 3, await page.locator('#log').innerText())
      await page.waitForTimeout(31_000)
    }

    viewerLink = await page.inputValue('#viewer-link')
    speakerLink = await page.inputValue('#speaker-link')
    const params = (link) => new URLSearchParams(new URL(link).hash.slice(1))
    assert.equal(params(viewerLink).get('h'), host.web, 'адрес Хоста из списка входного Узла')
    assert.equal(params(viewerLink).get('h'), params(speakerLink).get('h'))
    assert.match(params(viewerLink).get('c'), /^[0-9a-f]{32}$/)
    assert.equal(params(viewerLink).get('k'), null)
    assert.match(params(speakerLink).get('k'), /^[0-9a-f]{32}$/)
    assert.equal(new URL(speakerLink).search, '')
    assert.equal(page.url(), speakerLink)
  })

  test('Зритель конференции видит и слышит Спикера, который включил камеру и микрофон', { timeout: 90_000 }, async () => {
    viewer = await open(viewerLink)
    await viewer.page.click('#join')
    await logHas(viewer.page, 'Вы в Конференции: Зритель конференции')
    assert.equal(await viewer.page.locator('#controls').isVisible(), false, 'у зрителя нет кнопок камеры')
    assert.equal(await viewer.page.locator('#links').isVisible(), false)

    await speaker.page.click('#join')
    await logHas(speaker.page, 'Вы в Конференции: Спикер')
    await speaker.page.click('#camera')
    await speaker.page.click('#microphone')

    const seen = await waitMovingPicture(viewer.page)
    assert.ok(seen.width >= 640, `ширина видео ${seen.width}`)
    // Поддельный микрофон Chrome даёт короткие сигналы примерно раз в секунду.
    await viewer.page.waitForFunction(() => document.querySelector('.speaker meter')?.value > 0.05, null, { timeout: 20_000 })
    await viewer.page.waitForFunction(() => window.playedPeak > 0.05, null, { timeout: 20_000 })
    assert.equal(await speaker.page.locator('.speaker').count(), 0, 'Спикер не получает своё медиа')
  })

  // Узел закрывает соединение после 1024 каналов данных за его жизнь (p2p docs/security.md, F-70):
  // периодические потоки, например пинг libp2p раз в 10 с, обрывали бы долгую Конференцию.
  test('идущее участие не открывает новых каналов данных само по себе', { timeout: 60_000 }, async () => {
    const before = await viewer.page.evaluate(() => window.channels)
    assert.ok(before > 0, 'счётчик каналов не работает')
    await viewer.page.waitForTimeout(25_000)
    assert.equal(await viewer.page.evaluate(() => window.channels), before)
  })

  test('выключенные камера и микрофон перестают доходить, включённые доходят снова', { timeout: 90_000 }, async () => {
    await speaker.page.click('#camera')
    await speaker.page.click('#microphone')
    await viewer.page.waitForSelector('.speaker.no-video', { timeout: 15_000 })
    assert.equal(await picture(viewer.page), null, 'старый кадр не остаётся на экране')
    await viewer.page.waitForTimeout(8000)
    assert.ok(await loudest(viewer.page) < 0.01, 'звук после выключения микрофона')

    await speaker.page.click('#camera')
    await speaker.page.click('#microphone')
    await waitMovingPicture(viewer.page)
    await viewer.page.waitForFunction(() => document.querySelector('.speaker meter')?.value > 0.05, null, { timeout: 20_000 })
  })

  test('второй Спикер появляется у всех и исчезает, когда уходит', { timeout: 90_000 }, async () => {
    const second = await open(speakerLink)
    await second.page.click('#join')
    await logHas(second.page, 'Вы в Конференции: Спикер')
    await second.page.click('#camera')

    await viewer.page.waitForFunction(() => document.querySelectorAll('.speaker:not(.no-video)').length === 2, null, { timeout: 30_000 })
    await second.page.waitForSelector('.speaker:not(.no-video)', { timeout: 30_000 })

    await second.page.close()
    await viewer.page.waitForFunction(() => document.querySelectorAll('.speaker').length === 1, null, { timeout: 60_000 })
  })

  test('отказы Хоста и неверная ссылка показаны текстом', { timeout: 90_000 }, async () => {
    const withParam = (name, value) => {
      const url = new URL(speakerLink)
      const params = new URLSearchParams(url.hash.slice(1))
      params.set(name, value)
      url.hash = params.toString()
      return url.href
    }
    for (const [url, text] of [
      [withParam('k', '0'.repeat(32)), 'Хост отказал: неверный ключ спикера'],
      [withParam('c', '0'.repeat(32)), 'Хост отказал: Конференция не найдена']
    ]) {
      const { page } = await open(url)
      await page.click('#join')
      await logHas(page, text)
      assert.ok(await page.locator('#join').isEnabled(), 'можно попробовать снова')
    }
    const { page } = await open(withParam('h', '<img src=x onerror=alert(1)>'))
    await logHas(page, 'Неверная ссылка')
    assert.equal(await page.locator('img').count(), 0)
  })

  test('нет связи с Хостом — страница говорит об этом текстом', { timeout: 90_000 }, async () => {
    const url = new URL(viewerLink)
    const params = new URLSearchParams(url.hash.slice(1))
    // Тот же NodeId и certhash, но порт, на котором никто не слушает.
    params.set('h', params.get('h').replace(/\/udp\/\d+\//, '/udp/9/'))
    url.hash = params.toString()
    const { page } = await open(url.href)
    await page.click('#join')
    await logHas(page, 'Ошибка соединения с Хостом', 40_000)
    assert.ok(await page.locator('#join').isEnabled())
  })

  test('Спикер заканчивает Конференцию, и все это видят', { timeout: 60_000 }, async () => {
    await speaker.page.click('#end')
    await logHas(viewer.page, 'Конференция закончена: её закончил Спикер')
    await logHas(speaker.page, 'Конференция закончена: её закончил Спикер')
    await viewer.page.waitForSelector('#join', { state: 'visible' })
    assert.equal(await viewer.page.locator('.speaker').count(), 0)
    assert.equal(await speaker.page.locator('#camera').isVisible(), false)
    assert.equal(await speaker.page.locator('#preview').isVisible(), false)
  })

  test('без адреса входного Узла Конференцию создаёт вписанный вручную адрес Хоста', { timeout: 90_000 }, async () => {
    entryConfig = '/ip4/<IP входного Узла>/udp/4001/webrtc-direct'
    try {
      const { page } = await open(base)
      await page.click('#create-button')
      await logHas(page, 'адрес входного Узла ещё не настроен')
      await page.fill('#manual', 'не адрес')
      await page.click('#create-button')
      await logHas(page, 'неверный адрес Хоста')
      await page.fill('#manual', host.web)
      await page.click('#create-button')
      await page.waitForSelector('#speaker-link', { state: 'visible', timeout: 30_000 })
    } finally {
      entryConfig = entry.web
    }
  })

  test('Узел без приложения «Конференция» отказывает, и это видно', { timeout: 60_000 }, async () => {
    const { page } = await open(base)
    await page.fill('#manual', entry.web)
    await page.click('#create-button')
    await logHas(page, 'Хост отказал: этот Узел не хостит Конференции')
    await logHas(page, 'Конференция не создана')
  })

  test('молчащий Хост: вход кончается текстом, а создание переходит к следующему Хосту', { timeout: 150_000 }, async () => {
    let creates = 0
    const silent = await startFakeHost(ip, (type) => { if (type === 1) creates++ })
    // Чужой входной Узел называет молчащий Хост (два адреса) и затем настоящий.
    const hostId = host.web.split('/p2p/')[1]
    const list = await startFakeHost(ip, (type, send) => send(frame(7, Buffer.from(JSON.stringify([
      { id: silent.id, addrs: [silent.addr, silent.addr] },
      { id: hostId, addrs: [host.web] }
    ])))))
    try {
      const link = new URL(base)
      link.hash = new URLSearchParams({ h: silent.addr, c: '0'.repeat(32) }).toString()
      const { page } = await open(link.href)
      await page.click('#join')
      await logHas(page, 'Ошибка соединения с Хостом: Хост не ответил', 25_000)
      assert.ok(await page.locator('#join').isEnabled())

      entryConfig = list.addr
      const creator = await open(base)
      await creator.page.click('#create-button')
      await creator.page.waitForSelector('#speaker-link', { state: 'visible', timeout: 60_000 })
      assert.equal(creates, 1, 'второй адрес молчащего Хоста не пробуется')
      assert.equal(new URLSearchParams(new URL(creator.page.url()).hash.slice(1)).get('h'), host.web)
    } finally {
      entryConfig = entry.web
      await silent.stop()
      await list.stop()
    }
  })

  test('мусор от чужого Хоста не рвёт участие: плиток не больше шести, ошибка декодера названа один раз', { timeout: 60_000 }, async () => {
    const number = (n) => Buffer.from([0, 0, 0, n])
    const garbage = (n, kind) => {
      // Вид, флаг ключевого кадра, время захвата NaN и случайные байты вместо кадра.
      const time = Buffer.alloc(8)
      time.writeDoubleBE(NaN)
      return frame(4, number(n), [kind, 1], time, Buffer.alloc(200, 0x5a))
    }
    const hostile = await startFakeHost(ip, (type, send) => {
      send(frame(2, number(100), [0]))
      for (let n = 1; n <= 10; n++) {
        send(garbage(n, 0))
        send(garbage(n, 1))
      }
      send(frame(99, [1]))
      for (let i = 0; i < 20; i++) setTimeout(() => send(garbage(1, 0)), 100 * i)
      setTimeout(() => send(frame(3, [1])), 3000)
    })
    try {
      const link = new URL(base)
      link.hash = new URLSearchParams({ h: hostile.addr, c: '0'.repeat(32) }).toString()
      const { page } = await open(link.href)
      await page.click('#join')
      await logHas(page, 'Вы в Конференции')
      await page.waitForFunction(() => document.querySelectorAll('.speaker').length === 6, null, { timeout: 10_000 })
        .catch(async () => assert.fail(`плиток ${await page.locator('.speaker').count()}; журнал: ${await page.locator('#log').innerText()}`))
      await logHas(page, 'Не удалось декодировать Спикера 1')
      await page.waitForTimeout(2500)
      assert.equal(await page.locator('#log li', { hasText: 'декодировать Спикера 1:' }).count(), 1)
      assert.equal(await page.locator('.speaker').count(), 6)
      await logHas(page, 'Хост отказал: Конференция не найдена')
    } finally {
      await hostile.stop()
    }
  })

  // Без пинга libp2p обрыв замечает ICE браузера.
  test('Хост пропал во время участия — страница говорит об этом текстом', { timeout: 120_000 }, async () => {
    const gone = await startNode('gone', ['--conference', '--udp-open'])
    entryConfig = '/ip4/<IP входного Узла>/udp/4001/webrtc-direct'
    try {
      const { page } = await open(base)
      await page.fill('#manual', gone.web)
      await page.click('#create-button')
      await page.waitForSelector('#speaker-link', { state: 'visible', timeout: 30_000 })
      await page.click('#join')
      await logHas(page, 'Вы в Конференции: Спикер')
      nodes.at(-1).kill('SIGKILL')
      await logHas(page, /Соединение с Хостом закрыто|Ошибка соединения с Хостом/, 60_000)
      await page.waitForSelector('#join', { state: 'visible' })
      assert.ok(await page.locator('#join').isEnabled())
    } finally {
      entryConfig = entry.web
    }
  })

  test('ключ спикера не лежит в хранилищах и cookie и не уходит на сервер страницы', async () => {
    const key = new URLSearchParams(new URL(speakerLink).hash.slice(1)).get('k')
    for (const { context, page } of pages.filter((p) => !p.page.isClosed())) {
      const stored = await page.evaluate(async () => ({
        local: JSON.stringify(localStorage),
        session: JSON.stringify(sessionStorage),
        cookie: document.cookie,
        databases: (await indexedDB.databases()).length,
        caches: (await caches.keys()).length
      }))
      assert.deepEqual(stored, { local: '{}', session: '{}', cookie: '', databases: 0, caches: 0 })
      assert.deepEqual(await context.cookies(), [])
    }
    assert.ok(requests.length > 0)
    for (const request of [...requests, ...pages.flatMap((p) => p.urls.map((u) => u.split('#')[0]))]) {
      assert.ok(!request.includes(key), request)
    }
  })

  test('все запросы идут на origin страницы, CSP не нарушена и запрещает чужой и встроенный скрипт', async () => {
    for (const { urls, csp, errors } of pages) {
      for (const url of urls) assert.ok(url.startsWith(base), url)
      assert.deepEqual(csp, [])
      assert.deepEqual(errors, [])
    }
    // Проверка, что политика действует, а не только объявлена.
    const probe = await open(base)
    await probe.page.evaluate(() => {
      const inline = document.createElement('script')
      inline.textContent = 'window.injected = true'
      const external = document.createElement('script')
      external.src = 'https://example.com/x.js'
      document.body.append(inline, external)
    })
    for (let i = 0; i < 50 && probe.csp.length < 2; i++) await probe.page.waitForTimeout(100)
    assert.equal(await probe.page.evaluate(() => window.injected), undefined)
    assert.equal(probe.csp.filter((v) => v.startsWith('script-src')).length, 2, probe.csp.join('; '))
    assert.ok(probe.csp.some((v) => v.includes('https://example.com/')), probe.csp.join('; '))
  })
})
