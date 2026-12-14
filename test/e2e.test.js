// Автотест страницы: Google Chrome без окна с поддельными камерой и микрофоном против двух
// настоящих p2p-node (входной Узел и Хост конференции), а имя, чат, настройки и экран — против
// имитации Хоста из fake-host.js.
//   P2P_NODE=<путь к p2p-node> npm run test:e2e
// TEST_IP — адрес интерфейса для webrtc-direct (по умолчанию первый не loopback IPv4).
// Тесты идут по порядку: следующий пользуется Конференцией предыдущего.
// --test-force-exit в npm run test:e2e: потоки node-datachannel имитации Хоста иногда держат процесс
// после всех тестов (main в kevent, активны только stdio), и прогон не кончается.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { chromium } from 'playwright'
import { frame, startFakeHost, startScriptedHost, stopFakeHosts } from './fake-host.js'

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
async function open (url, { init, ...options } = {}) {
  const context = await browser.newContext(options)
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
  if (init) await page.addInitScript(init)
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
  await stopFakeHosts()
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
    await speaker.page.click('#confirm-end-yes')
    await logHas(viewer.page, 'Конференция закончена: её закончил Спикер')
    await logHas(speaker.page, 'Конференция закончена: её закончил Спикер')
    await viewer.page.getByRole('button', { name: 'Создать новую' }).waitFor()
    assert.equal(await viewer.page.locator('#join').isVisible(), false)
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
      // Вид, флаг ключевого кадра, время захвата NaN и случайные байты вместо кадра. Стартовый код и размер 1280×720
      // годны (p2p-67w.2): кадр без него страница отбрасывает до декодера, а здесь нужна ошибка декодера.
      const time = Buffer.alloc(8)
      time.writeDoubleBE(NaN)
      return frame(4, number(n), [kind, 1], time, Buffer.from([0x5a, 0x5a, 0x5a, 0x9d, 0x01, 0x2a, 0x00, 0x05, 0xd0, 0x02, ...Buffer.alloc(200, 0x5a)]))
    }
    const hostile = await startFakeHost(ip, (type, send) => {
      send(frame(2, number(100), [0]))
      for (let n = 1; n <= 10; n++) {
        send(garbage(n, 0))
        send(garbage(n, 1))
      }
      send(frame(99, [1]))
      for (let i = 0; i < 20; i++) setTimeout(() => send(garbage(1, 0)), 100 * i)
      setTimeout(() => send(frame(3, [1])), 8000)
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

// Имена, чат, экран, настройки и состояния — против имитации Хоста (ADR 0005): настоящий
// p2p-node с ними проверяет p2p-4mc.4. FRAMES=<папка> сохраняет кадры обоих видов.
const DESKTOP = { viewport: { width: 1280, height: 800 } }
const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true }
const frames = process.env.FRAMES
const shot = async (page, name) => {
  if (frames) await page.screenshot({ path: join(frames, `${name}.png`) })
}
const card = (page, title, timeout = 20_000) =>
  page.locator('#log .card', { has: page.getByRole('heading', { name: title }) }).first().waitFor({ timeout })
const tile = (page, name) => page.locator('#speakers .tile', { hasText: name })
const messageList = (page) => page.locator('#messages li')
const canvasWidth = (page, width) => page.waitForFunction(
  (w) => document.querySelector('#speakers .speaker:not(.no-video) canvas')?.width === w, width, { timeout: 30_000 })

async function enter (url, name = '', options = DESKTOP) {
  const seen = await open(url, options)
  if (name) await seen.page.fill('#name', name)
  await seen.page.click('#join')
  // Под нагрузкой первый набор свежей имитации Хоста изредка не укладывается в 15 с страницы
  // (p2p-vc6): тогда тест один раз повторяет вход.
  const late = seen.page.locator('#log .card', { hasText: 'signal timed out' })
  await seen.page.locator('#log li', { hasText: 'Вы в Конференции' }).or(late).first().waitFor({ timeout: 30_000 })
  if (await late.isVisible()) {
    console.log('повтор входа после signal timed out')
    await seen.page.click('#join')
  }
  await logHas(seen.page, 'Вы в Конференции')
  return seen
}

// Запоминает все дорожки захвата: после ухода и конца ни одна не должна остаться живой.
const watchTracks = () => {
  window.tracks = []
  for (const name of ['getUserMedia', 'getDisplayMedia']) {
    const original = navigator.mediaDevices[name].bind(navigator.mediaDevices)
    navigator.mediaDevices[name] = async (...args) => {
      const media = await original(...args)
      window.tracks.push(...media.getTracks())
      return media
    }
  }
}
const liveTracks = (page) => page.evaluate(() => window.tracks.filter((t) => t.readyState === 'live').length)
async function turnOnDevices (page) {
  await page.click('#camera')
  await page.click('#microphone')
  await page.waitForFunction(() => window.tracks.length >= 2 &&
    document.querySelector('#camera[aria-pressed="true"]') && document.querySelector('#microphone[aria-pressed="true"]'))
}

async function say (page, text) {
  if (await page.locator('#chat').isHidden()) await page.click('#chat-toggle')
  await page.fill('#chat-text', text)
  await page.press('#chat-text', 'Enter')
}

// Экран без настоящего захвата: поток с canvas 1920×1080.
const fakeScreen = () => {
  navigator.mediaDevices.getDisplayMedia = async () => {
    const canvas = document.createElement('canvas')
    canvas.width = 1920
    canvas.height = 1080
    const draw = canvas.getContext('2d')
    let n = 0
    setInterval(() => {
      draw.fillStyle = '#f3f5f8'
      draw.fillRect(0, 0, 1920, 1080)
      draw.fillStyle = '#1c2330'
      draw.font = '96px sans-serif'
      draw.fillText('Квартальный план', 160, 200)
      draw.fillRect(160 + (n++ % 100) * 10, 600, 300, 120)
    }, 100)
    return canvas.captureStream(10)
  }
}

// Без нагрузки группа идёт около 100 с, под нагрузкой в разы дольше; предел группы отменяет все тесты после него.
describe('имя, чат, настройки и экран против имитации Хоста', { timeout: 900_000 }, () => {
  // Каждый тест начинает с пустой Конференции: закрытую вкладку Хост замечает не сразу.
  let fake, first
  before(() => { first = pages.length })
  beforeEach(async () => { fake = await startScriptedHost(ip) })
  afterEach(async () => {
    await fake.stop()
  })
  const closeAll = async (...seen) => {
    for (const one of seen) await one.context.close()
  }

  test('имя спрашивается до входа и меняется в настройках, пустое — «Гость <номер>», в хранилища не пишется', { timeout: 90_000 }, async () => {
    const anna = await enter(fake.link(base, true), 'Анна')
    const guest = await enter(fake.link(base, false))
    const number = await guest.page.locator('#speakers .tile.me').getAttribute('data-number')
    await tile(guest.page, 'Анна').first().waitFor()
    await tile(anna.page, `Гость ${number}`).waitFor()
    assert.equal(await tile(guest.page, `Гость ${number} (вы)`).count(), 1)

    await guest.page.click('#settings-open')
    await guest.page.locator('#settings[open]').waitFor()
    await guest.page.fill('#settings-name', 'Мария')
    await guest.page.click('#settings-done')
    await tile(anna.page, 'Мария').waitFor()

    for (const { context, page } of [anna, guest]) {
      const stored = await page.evaluate(async () => ({
        local: JSON.stringify(localStorage),
        session: JSON.stringify(sessionStorage),
        cookie: document.cookie,
        databases: (await indexedDB.databases()).length
      }))
      assert.deepEqual(stored, { local: '{}', session: '{}', cookie: '', databases: 0 })
      assert.deepEqual(await context.cookies(), [])
      assert.ok(!page.url().includes(encodeURIComponent('Мария')))
    }
    await closeAll(anna, guest)
  })

  test('обманчивое имя — «Гость <номер>», сообщение в тысячу байтов переводов строк свёрнуто до «Показать всё» (F-84)', { timeout: 90_000 }, async () => {
    const speakerPage = await enter(fake.link(base, true), 'Анна')
    const viewerPage = await enter(fake.link(base, false), '\u200B')
    const number = await viewerPage.page.locator('#speakers .tile.me').getAttribute('data-number')
    await tile(speakerPage.page, `Гость ${number}`).waitFor()
    // Обычный клиент шлёт переводы строк, поле ввода страницы их не даёт: сообщение шлёт имитация Хоста.
    const text = `начало${'\n'.repeat(970)}конец`
    fake.broadcast(frame(9, Buffer.from([0, 0, 0, Number(number)]), [0], Buffer.from(text)))
    const message = messageList(speakerPage.page).filter({ hasText: 'начало' })
    await message.waitFor()
    assert.equal(await message.locator('.who').innerText(), `Гость ${number}`)
    const body = message.locator('.text')
    assert.ok((await body.boundingBox()).height < 300, 'сообщение свёрнуто')
    assert.equal(await body.textContent(), text)
    await message.getByRole('button', { name: 'Показать всё' }).click()
    assert.ok((await body.boundingBox()).height > 2500, 'сообщение раскрыто')
    assert.equal(await message.getByRole('button', { name: 'Показать всё' }).count(), 0)
    await closeAll(speakerPage, viewerPage)
  })

  test('чат: все видят сообщение с ролью и номером; имя и текст с HTML остаются текстом', { timeout: 90_000 }, async () => {
    const html = '<img src=x onerror=alert(1)>'
    const speakerPage = await enter(fake.link(base, true), 'Анна')
    const viewerPage = await enter(fake.link(base, false), html)
    const number = await viewerPage.page.locator('#speakers .tile.me').getAttribute('data-number')
    await tile(speakerPage.page, html).waitFor()
    assert.ok(await speakerPage.page.getByText('Ранние сообщения не показываются').isVisible())
    await say(viewerPage.page, '<b>жирный</b>')
    for (const { page } of [speakerPage, viewerPage]) {
      const message = messageList(page).filter({ hasText: '<b>жирный</b>' })
      await message.waitFor()
      assert.equal(await message.locator('.num').innerText(), `#${number}`)
      assert.equal(await message.getByRole('img', { name: 'Зритель конференции' }).innerText(), 'Зритель конференции')
      assert.equal(await message.locator('.who').innerText(), page === viewerPage.page ? `${html} (вы)` : html)
      assert.equal(await page.locator('#messages b, #messages img, #speakers img').count(), 0)
    }
    await say(speakerPage.page, 'Начинаем')
    const answer = messageList(viewerPage.page).filter({ hasText: 'Начинаем' })
    await answer.getByRole('img', { name: 'Спикер' }).waitFor()
    // Меню скрытия есть только у Спикера и только у чужих сообщений.
    assert.equal(await viewerPage.page.locator('#messages summary').count(), 0)
    assert.equal(await speakerPage.page.locator('#messages summary').count(), 1)
    await closeAll(speakerPage, viewerPage)
  })

  test('чат закрыт — счётчик новых сообщений; телефон: значок роли с полным термином и нижний лист', { timeout: 90_000 }, async () => {
    const speakerPage = await enter(fake.link(base, true), 'Анна', PHONE)
    const viewerPage = await enter(fake.link(base, false), 'Мария', PHONE)
    const { page } = speakerPage
    const nameplate = tile(page, 'Мария').locator('.nameplate')
    const role = nameplate.getByRole('img', { name: 'Зритель конференции' })
    await role.waitFor()
    assert.equal(await role.locator('.word').isVisible(), false, 'на узкой плитке слов нет')
    assert.ok(await role.locator('.icon').isVisible())

    await say(viewerPage.page, 'Слайды будут доступны после?')
    await messageList(viewerPage.page).filter({ hasText: 'Слайды' }).waitFor()
    await page.getByRole('button', { name: 'Чат, новых сообщений: 1' }).waitFor()
    await page.click('#chat-toggle')
    await messageList(page).filter({ hasText: 'Слайды' }).waitFor()
    await page.click('#chat-close')
    await page.click('#invite')
    assert.ok(await page.locator('#speaker-link').isVisible())
    await page.click('#links-close')
    await page.click('#settings-open')
    await page.locator('#settings[open]').waitFor()
    await closeAll(speakerPage, viewerPage)
  })

  test('страница шлёт имя, чат и скрытие не чаще 1 в секунду с запасом 5 и говорит об этом', { timeout: 60_000 }, async () => {
    const one = await enter(fake.link(base, false))
    const { page } = one
    await page.locator('#chat').waitFor()
    const number = Number(await page.locator('#speakers .tile.me').getAttribute('data-number'))
    const sent = () => fake.received.filter((m) => m.number === number && m.type === 7).length
    await page.evaluate(() => {
      for (let i = 1; i <= 8; i++) {
        document.getElementById('chat-text').value = `сообщение ${i}`
        document.getElementById('chat-form').requestSubmit()
      }
    })
    await page.getByText('Не чаще 1 сообщения в секунду').waitFor()
    await messageList(page).nth(4).waitFor()
    assert.equal(sent(), 5)
    assert.equal(await page.inputValue('#chat-text'), 'сообщение 8', 'неотправленный текст не пропадает')
    await page.waitForTimeout(1100)
    await page.press('#chat-text', 'Enter')
    await messageList(page).filter({ hasText: 'сообщение 8' }).waitFor()
    assert.equal(sent(), 6)

    // Хост теряет сообщение без ответа: без эха текст возвращается в поле.
    await page.waitForTimeout(1100)
    fake.lose.chat = 1
    await say(page, 'потерянное')
    await page.getByText('Хост не подтвердил сообщение').waitFor({ timeout: 10_000 })
    assert.equal(await page.inputValue('#chat-text'), 'потерянное')
    await page.waitForTimeout(1100)
    await page.press('#chat-text', 'Enter')
    await messageList(page).filter({ hasText: 'потерянное' }).waitFor()
    assert.equal(await page.inputValue('#chat-text'), '')

    await page.fill('#chat-text', 'я'.repeat(501))
    await page.press('#chat-text', 'Enter')
    await page.getByText('длиннее 1000 байтов').waitFor()
    assert.equal(sent(), 8)
    await closeAll(one)
  })

  test('Спикер скрывает участника: сообщения пропадают у всех, а он видит свои и пометку', { timeout: 90_000 }, async () => {
    const speakerPage = await enter(fake.link(base, true), 'Анна')
    const spam = await enter(fake.link(base, false), 'Спамер')
    const third = await enter(fake.link(base, false), 'Мария')
    const number = await spam.page.locator('#speakers .tile.me').getAttribute('data-number')
    await say(spam.page, 'купите слона')
    await say(third.page, 'привет')
    await messageList(speakerPage.page).filter({ hasText: 'купите слона' }).waitFor()
    await speakerPage.page.getByLabel(`Действия с участником #${number}`).click()
    await speakerPage.page.getByRole('button', { name: `Скрыть сообщения участника #${number}` }).click()

    await spam.page.getByText('Ваши сообщения скрыты Спикером').waitFor()
    assert.equal(await messageList(spam.page).filter({ hasText: 'купите слона' }).count(), 1)
    for (const { page } of [speakerPage, third]) {
      await messageList(page).filter({ hasText: `Сообщения участника #${number} скрыты Спикером` }).waitFor()
      assert.equal(await messageList(page).filter({ hasText: 'купите слона' }).count(), 0)
      await tile(page, 'Спамер').getByRole('img', { name: 'Сообщения скрыты Спикером' }).waitFor()
    }
    await card(speakerPage.page, 'Сообщения участника скрыты')
    await say(spam.page, 'ещё слон')
    await messageList(spam.page).filter({ hasText: 'ещё слон' }).waitFor()
    await third.page.waitForTimeout(500)
    assert.equal(await messageList(third.page).filter({ hasText: 'ещё слон' }).count(), 0)
    // Чужой Хост, который всё же переслал скрытого, не показывается.
    fake.broadcast(frame(9, Buffer.from([0, 0, 0, Number(number)]), [0], Buffer.from('слон от Хоста')))
    fake.broadcast(frame(9, Buffer.from([0, 0, 0, 99]), [0], Buffer.from('после слона')))
    await messageList(third.page).filter({ hasText: 'после слона' }).waitFor()
    assert.equal(await messageList(third.page).filter({ hasText: 'слон от Хоста' }).count(), 0)

    // Ушедший Зритель конференции пропадает из списка.
    await third.page.click('#leave')
    await logHas(third.page, 'Вы вышли из Конференции')
    await tile(speakerPage.page, 'Мария').waitFor({ state: 'detached' })
    assert.equal(await speakerPage.page.locator('#count').innerText(), '2 из 6')
    assert.equal(await third.page.locator('#log .card.error').count(), 0)
    assert.ok(await third.page.locator('#join').isVisible())
    await closeAll(speakerPage, spam, third)
  })

  test('Спикер показывает экран вместо камеры: флаг 0x02, ключевой кадр flags & 1, 720p и 360p', { timeout: 120_000 }, async () => {
    const speakerPage = await enter(fake.link(base, true), 'Олег', { ...DESKTOP, init: fakeScreen })
    const viewerPage = await enter(fake.link(base, false), 'Мария')
    const phoneViewer = await enter(fake.link(base, false), 'Дмитрий', PHONE)
    const number = Number(await speakerPage.page.locator('#speakers .tile.me').getAttribute('data-number'))
    const flagsFrom = (start) => new Set(fake.received.slice(start).filter((m) => m.number === number && m.type === 4 && m.body[1] === 0).map((m) => m.body[2]))

    await speakerPage.page.click('#camera')
    await viewerPage.page.waitForSelector('.speaker:not(.no-video)', { timeout: 30_000 })
    await canvasWidth(viewerPage.page, 1280)
    assert.ok([...flagsFrom(0)].every((f) => f < 2), 'камера идёт без бита экрана')

    let mark = fake.received.length
    await speakerPage.page.click('#source-screen')
    await viewerPage.page.waitForSelector('.speaker.screen', { timeout: 30_000 })
    await canvasWidth(viewerPage.page, 1280)
    assert.equal(await viewerPage.page.evaluate(() => document.querySelector('.speaker canvas').height), 720)
    await phoneViewer.page.waitForSelector('.speaker.screen', { timeout: 30_000 })
    assert.ok(await speakerPage.page.locator('#screen-banner').isVisible())
    // Среди первых 5 сообщений есть первый ключевой кадр экрана, следующий идёт через 2 с, под нагрузкой позже.
    const both = (flags) => flags.has(3) && flags.has(2)
    for (let i = 0; i < 150 && !both(flagsFrom(mark + 5)); i++) await speakerPage.page.waitForTimeout(200)
    const screenFlags = flagsFrom(mark + 5)
    assert.ok(both(screenFlags), `флаги экрана ${[...screenFlags]}`)

    await speakerPage.page.click('#settings-open')
    await speakerPage.page.locator('#settings[open]').waitFor()
    await speakerPage.page.check('input[value="360p"]')
    await speakerPage.page.click('#settings-done')
    await canvasWidth(viewerPage.page, 640)

    mark = fake.received.length
    await speakerPage.page.click('#stop-screen')
    await speakerPage.page.waitForSelector('#screen-banner', { state: 'hidden' })
    await viewerPage.page.waitForSelector('.speaker:not(.screen):not(.no-video)', { timeout: 30_000 })
    await speakerPage.page.waitForTimeout(1000)
    assert.ok([...flagsFrom(mark + 5)].every((f) => f < 2), 'после показа вернулась камера')
    await closeAll(speakerPage, viewerPage, phoneViewer)
  })

  test('браузер без getDisplayMedia не показывает кнопку «Экран»', { timeout: 60_000 }, async () => {
    const one = await enter(fake.link(base, true), 'Анна', { ...PHONE, init: () => { delete MediaDevices.prototype.getDisplayMedia } })
    await one.page.getByText('Этот браузер не умеет показывать экран').waitFor()
    assert.equal(await one.page.locator('#source-screen').isVisible(), false)
    await closeAll(one)
  })

  test('настройки: устройства, качество 720p/360p, динамик только при setSinkId', { timeout: 90_000 }, async () => {
    const speakerPage = await enter(fake.link(base, true), 'Анна')
    const viewerPage = await enter(fake.link(base, false))
    const { page } = speakerPage
    await page.click('#camera')
    await page.click('#microphone')
    await canvasWidth(viewerPage.page, 1280)
    await page.click('#settings-open')
    await page.locator('#settings[open]').waitFor()
    assert.ok(await page.locator('#settings-camera option').count() >= 2, 'камеры перечислены')
    assert.ok(await page.locator('#settings-microphone option').count() >= 2, 'микрофоны перечислены')
    assert.ok(await page.locator('#settings-sink').isVisible())
    const microphone = await page.locator('#settings-microphone option').nth(1).getAttribute('value')
    const camera = await page.locator('#settings-camera option').nth(1).getAttribute('value')
    await page.selectOption('#settings-microphone', microphone)
    await page.selectOption('#settings-camera', camera)
    await page.check('input[value="360p"]')
    await page.click('#settings-done')
    await page.waitForFunction(() => document.querySelector('#preview').srcObject?.getVideoTracks()[0].getSettings().deviceId)
    assert.equal(await page.evaluate(() => document.querySelector('#preview').srcObject.getVideoTracks()[0].getSettings().deviceId), camera)
    await canvasWidth(viewerPage.page, 640)
    await page.click('#settings-open')
    await page.locator('#settings[open]').waitFor()
    assert.equal(await page.inputValue('#settings-microphone'), microphone)
    await page.check('input[value="720p"]')
    await page.click('#settings-done')
    await canvasWidth(viewerPage.page, 1280)
    assert.equal(await page.locator('#log .card.error').count(), 0)

    await viewerPage.page.click('#settings-open')
    await viewerPage.page.locator('#settings[open]').waitFor()
    assert.equal(await viewerPage.page.locator('#settings-camera').isVisible(), false, 'у зрителя нет камеры')
    const noSink = await enter(fake.link(base, false), '', { ...DESKTOP, init: () => { delete AudioContext.prototype.setSinkId } })
    await noSink.page.click('#settings-open')
    await noSink.page.locator('#settings[open]').waitFor()
    assert.equal(await noSink.page.locator('#settings-sink').isVisible(), false)
    await closeAll(speakerPage, viewerPage, noSink)
  })

  test('выход, пока Хост медлит с ответом, не даёт плашек «не отправлено»', { timeout: 60_000 }, async () => {
    const one = await enter(fake.link(base, true), 'Анна', { ...DESKTOP, init: watchTracks })
    await turnOnDevices(one.page)
    const clicked = one.page.evaluate(() => document.getElementById('leave').click())
    // Имитация Хоста живёт в этом процессе: пока он занят, она не подтверждает закрытие потока,
    // и поток страницы остаётся закрывающимся, а камера и микрофон ещё кодируют.
    await new Promise(setImmediate)
    for (const until = Date.now() + 1000; Date.now() < until;);
    await clicked
    await logHas(one.page, 'Вы вышли из Конференции')
    assert.deepEqual(await one.page.locator('#log .card.error').allInnerTexts(), [])
    await closeAll(one)
  })

  test('после выхода, конца и LEFT о себе камера, микрофон и экран выключены', { timeout: 90_000 }, async () => {
    const init = `(${fakeScreen})(); (${watchTracks})()`
    const options = { ...DESKTOP, init }

    // «Выйти», в том числе после LEFT с собственным номером от чужого Хоста.
    const one = await enter(fake.link(base, true), 'Анна', options)
    await turnOnDevices(one.page)
    const number = Number(await one.page.locator('#speakers .tile.me').getAttribute('data-number'))
    fake.broadcast(frame(5, Buffer.from([0, 0, 0, number])))
    await one.page.waitForTimeout(300)
    assert.equal(await one.page.locator('#speakers .tile.me #preview').count(), 1)
    await one.page.click('#leave')
    await logHas(one.page, 'Вы вышли из Конференции')
    assert.equal(await liveTracks(one.page), 0, 'после выхода')

    // Экран вместо камеры и «Выйти».
    await one.page.click('#join')
    await one.page.locator('#source-screen').waitFor()
    await one.page.click('#source-screen')
    await one.page.waitForSelector('#screen-banner', { state: 'visible' })
    assert.equal(await liveTracks(one.page), 1)
    await one.page.click('#leave')
    await one.page.waitForSelector('#join', { state: 'visible' })
    assert.equal(await liveTracks(one.page), 0, 'после выхода с экраном')

    // «Кончить» из экрана входа при включённых устройствах.
    await turnOnDevices(one.page)
    await one.page.click('#end')
    await one.page.click('#confirm-end-yes')
    await card(one.page, 'Конференция закончилась')
    assert.equal(await liveTracks(one.page), 0, 'после конца из экрана входа')
    assert.deepEqual([one.errors, await one.page.locator('#log .card.error').count()], [[], 0])
    await closeAll(one)
  })

  test('старый Хост: ни имени, ни чата, ни скрытия, ни флага экрана, а звонок идёт', { timeout: 90_000 }, async () => {
    const old = await startScriptedHost(ip, { old: true })
    try {
      const speakerPage = await enter(old.link(base, true), 'Анна', { ...DESKTOP, init: fakeScreen })
      const viewerPage = await enter(old.link(base, false), 'Мария')
      await speakerPage.page.click('#camera')
      await waitMovingPicture(viewerPage.page)
      for (const { page } of [speakerPage, viewerPage]) {
        await card(page, 'Хост не поддерживает чат и экран')
        assert.equal(await page.locator('#chat-toggle').isVisible(), false)
        assert.equal(await page.locator('#chat').isVisible(), false)
        assert.equal(await page.locator('#source').isVisible(), false)
      }
      // Без списка участников своя плитка не называет роль, которой нет.
      assert.equal(await viewerPage.page.locator('#speakers .tile.me .who').innerText(), 'Вы')
      await speakerPage.page.click('#settings-open')
      await speakerPage.page.locator('#settings[open]').waitFor()
      await speakerPage.page.fill('#settings-name', 'Анна Петрова')
      await speakerPage.page.click('#settings-done')
      await speakerPage.page.waitForTimeout(2000)
      assert.deepEqual([...new Set(old.received.map((m) => m.type))], [4])
      assert.ok(old.received.every((m) => m.body[2] < 2))
      await waitMovingPicture(viewerPage.page)
      await closeAll(speakerPage, viewerPage)
    } finally {
      await old.stop()
    }
  })

  for (const [view, options] of [['desktop', DESKTOP], ['phone', PHONE]]) {
    test(`комната, чат, настройки и экран: кадры ${view}`, { timeout: 120_000 }, async () => {
      const snap = (page, name) => shot(page, `${view}-${name}`)
      const speakerPage = await enter(fake.link(base, true), 'Анна', { ...options, init: fakeScreen })
      const { page } = speakerPage
      await page.click('#camera')
      const oleg = await enter(fake.link(base, true), 'Олег', options)
      await oleg.page.click('#camera')
      const viewers = []
      for (const name of ['Мария', 'Дмитрий', '', 'Спамер']) viewers.push(await enter(fake.link(base, false), name, options))
      const [maria, , , spam] = viewers
      await page.waitForFunction(() => document.querySelectorAll('#speakers .tile').length === 6)
      await page.waitForSelector('.speaker:not(.no-video)', { timeout: 30_000 })
      if (view === 'desktop') await page.click('#chat-close')
      await snap(page, 'room-speaker-6')

      await say(maria.page, 'Слайды будут доступны после?')
      await say(spam.page, 'Перейдите по ссылке')
      await say(page, 'Да, пришлю ссылку в конце.')
      await messageList(page).filter({ hasText: 'Перейдите' }).waitFor()
      await messageList(maria.page).filter({ hasText: 'пришлю' }).waitFor()
      await snap(page, 'chat-speaker')
      await snap(maria.page, 'chat-viewer')
      await maria.page.click('#chat-close')
      await snap(maria.page, 'room-viewer')

      const number = await spam.page.locator('#speakers .tile.me').getAttribute('data-number')
      await page.getByLabel(`Действия с участником #${number}`).click()
      await snap(page, 'chat-hide-menu')
      await page.getByRole('button', { name: `Скрыть сообщения участника #${number}` }).click()
      await card(page, 'Сообщения участника скрыты')
      await snap(page, 'state-hidden-speaker')
      await spam.page.getByText('Ваши сообщения скрыты Спикером').waitFor()
      await snap(spam.page, 'chat-own-hidden')

      await page.getByRole('button', { name: 'Скрыть: Сообщения участника скрыты' }).click()
      await page.click('#chat-close')
      await page.click('#invite')
      await snap(page, 'links')
      await page.click('#links-close')
      await page.click('#settings-open')
      await page.locator('#settings[open]').waitFor()
      await snap(page, 'settings-speaker')
      await page.click('#settings-cancel')
      await maria.page.click('#settings-open')
      await maria.page.locator('#settings[open]').waitFor()
      await snap(maria.page, 'settings-viewer')

      await page.click('#source-screen')
      await page.waitForSelector('#screen-banner', { state: 'visible' })
      await maria.page.click('#settings-cancel')
      await maria.page.waitForSelector('.speaker.screen', { timeout: 30_000 })
      await page.waitForTimeout(500)
      await snap(page, 'share-speaker')
      await snap(maria.page, 'share-viewer')
      for (const one of [speakerPage, oleg, ...viewers]) {
        assert.deepEqual(one.errors, [])
        await one.context.close()
      }

      // Шесть мест ещё заняты, пока Хост не заметил закрытые вкладки: нужен свежий.
      await fake.stop()
      fake = await startScriptedHost(ip)
      const noScreen = await enter(fake.link(base, true), 'Анна', { ...options, init: () => { delete MediaDevices.prototype.getDisplayMedia } })
      await noScreen.page.getByText('Этот браузер не умеет показывать экран').waitFor()
      await snap(noScreen.page, 'state-no-screen')
      const old = await startScriptedHost(ip, { old: true })
      try {
        const oldViewer = await enter(old.link(base, false), '', options)
        await card(oldViewer.page, 'Хост не поддерживает чат и экран')
        await snap(oldViewer.page, 'state-old-host')
        await closeAll(noScreen, oldViewer)
      } finally {
        await old.stop()
      }
    })
  }

  for (const [view, options] of [['desktop', DESKTOP], ['phone', PHONE]]) {
    test(`экраны входа и состояния: ${view}`, { timeout: 180_000 }, async () => {
      const seen = []
      const show = async (url, extra = {}) => {
        const one = await open(url, { ...options, ...extra })
        seen.push(one)
        return one.page
      }
      const state = async (page, title, name) => {
        await card(page, title)
        await shot(page, `${view}-state-${name}`)
      }
      const link = fake.link(base, false)
      const withHost = (host, url = link) => {
        const out = new URL(url)
        const params = new URLSearchParams(out.hash.slice(1))
        params.set('h', host)
        out.hash = params.toString()
        return out.href
      }

      await shot(await show(base), `${view}-start`)
      const speakerPage = await show(fake.link(base, true))
      await speakerPage.click('#camera')
      await speakerPage.locator('#preview').waitFor()
      await shot(speakerPage, `${view}-join-speaker`)
      await shot(await show(link), `${view}-join-viewer`)

      const noJs = await show(base, { javaScriptEnabled: false })
      await noJs.getByRole('heading', { name: 'Нужен JavaScript' }).waitFor({ timeout: 5000 })
      await shot(noJs, `${view}-state-no-js`)

      await state(await show(base, { init: () => { delete window.VideoDecoder } }), 'Браузер не поддерживается', 'unsupported')
      await state(await show(`${base}#h=x&c=1`), 'Неверная ссылка', 'bad-link')

      let page = await show(base)
      if (view === 'phone') await page.click('#own-host summary')
      await page.fill('#manual', 'не адрес')
      await page.click('#create-button')
      await state(page, 'Неверный адрес Хоста', 'bad-address')
      await page.getByRole('button', { name: 'Исправить' }).click()
      assert.equal(await page.evaluate(() => document.activeElement.id), 'manual')

      const saved = entryConfig
      entryConfig = '/ip4/<IP входного Узла>/udp/4001/webrtc-direct'
      try {
        page = await show(base)
        await page.click('#create-button')
        await state(page, 'Хостов не найдено', 'no-hosts')
      } finally {
        entryConfig = saved
      }

      page = await show(withHost(fake.addr.replace(/\/udp\/\d+\//, '/udp/9/')))
      await page.click('#join')
      await card(page, 'Нет связи с Хостом', 40_000)
      await shot(page, `${view}-state-no-connection`)

      const silent = await startFakeHost(ip, () => {})
      const full = await startFakeHost(ip, (type, send) => send(frame(3, [3])))
      const limit = await startFakeHost(ip, (type, send) => send(frame(3, [4])))
      try {
        page = await show(withHost(silent.addr))
        await page.click('#join')
        await state(page, 'Хост не ответил за 15 с', 'no-answer')
        page = await show(withHost(full.addr))
        await page.click('#join')
        await state(page, 'Нет свободных мест', 'full')
        page = await show(withHost(limit.addr))
        await page.click('#join')
        await state(page, 'Хост отказал', 'refused')
      } finally {
        for (const host of [silent, full, limit]) await host.stop()
      }

      // Разрешение на локальную сеть спрашивает только настоящий Chrome в окне: здесь оно подменено.
      page = await show(withHost('/ip4/127.0.0.1/udp/9/webrtc-direct/certhash/' + fake.addr.split('/certhash/')[1]), {
        init: () => {
          navigator.permissions.query = async () => ({ state: 'prompt' })
        }
      })
      await page.click('#join')
      await state(page, 'Chrome просит доступ к локальной сети', 'local-network')

      page = await show(fake.link(base, true), {
        init: () => {
          navigator.clipboard.writeText = async () => { throw new Error('denied') }
        }
      })
      await page.locator('[data-copy="viewer-link"]').click()
      await state(page, 'Скопировать не удалось', 'copy-failed')
      assert.ok(await page.evaluate(() => document.getElementById('viewer-link').selectionEnd > 0))

      await page.click('#join')
      await logHas(page, 'Вы в Конференции')
      fake.broadcast(frame(3, [5]))
      await state(page, 'Видео идёт с перебоями. Звук работает', 'upload-limit')
      // На телефоне «Закончить» лежит в листе приглашения.
      if (view === 'phone') {
        assert.equal(await page.locator('#end').isVisible(), false)
        await page.click('#invite')
        await page.click('#end-links')
      } else {
        await page.click('#end')
      }
      await shot(page, `${view}-confirm-end`)
      await page.click('#confirm-end-yes')
      await state(page, 'Конференция закончилась', 'ended')
      // Новая плашка видна, даже когда прежние заняли весь список.
      assert.ok(await page.evaluate(() => {
        const card = [...document.querySelectorAll('#log .card')].at(-1).getBoundingClientRect()
        const log = document.getElementById('log').getBoundingClientRect()
        return card.top >= log.top - 1 && card.bottom <= log.bottom + 1
      }), 'последняя плашка прокручена в видимую часть')

      for (const one of seen) assert.deepEqual([one.csp, one.errors], [[], []], one.page.url())
      await closeAll(...seen)
    })
  }

  test('CSP не нарушена и запросы идут только на origin страницы', () => {
    for (const { urls, csp, errors } of pages.slice(first)) {
      for (const url of urls) assert.ok(url.startsWith(base), url)
      assert.deepEqual([csp, errors], [[], []])
    }
  })
})

// Настоящий p2p-node с чатом и экраном (p2p ADR 0005, «Имена и чат»), p2p-4mc.4: то же, что
// выше против имитации Хоста, и вставка текста. С OLD_HOST=1 P2P_NODE собран до p2p-4mc.2:
// чата и экрана нет, звонок идёт. Свой Хост: пределы на IP первых тестов его не касаются.
const OLD_HOST = process.env.OLD_HOST === '1'

describe(OLD_HOST ? 'старый p2p-node: нет чата и экрана, звонок идёт' : 'имя, чат, скрытие и экран против настоящего p2p-node', { timeout: 300_000 }, () => {
  let real, links
  const nasty = '<img src=x onerror=alert(1)>‮тест​'
  const closeAll = async (...seen) => {
    for (const one of seen) await one.context.close()
  }

  before(async () => {
    real = await startNode('real', ['--bootstrap', entry.tcp, '--conference', '--udp-open'])
    entryConfig = '/ip4/<IP входного Узла>/udp/4001/webrtc-direct'
    try {
      const { page, context } = await open(base)
      await page.fill('#manual', real.web)
      await page.click('#create-button')
      await page.waitForSelector('#speaker-link', { state: 'visible', timeout: 60_000 })
      links = { speaker: await page.inputValue('#speaker-link'), viewer: await page.inputValue('#viewer-link') }
      await context.close()
    } finally {
      entryConfig = entry.web
    }
  })

  if (OLD_HOST) {
    test('страница говорит «Хост не поддерживает чат и экран», а видео и звук идут', { timeout: 120_000 }, async () => {
      const speakerPage = await enter(links.speaker, 'Анна', { ...DESKTOP, init: fakeScreen })
      const viewerPage = await enter(links.viewer, 'Мария')
      await speakerPage.page.click('#camera')
      await speakerPage.page.click('#microphone')
      await waitMovingPicture(viewerPage.page)
      await viewerPage.page.waitForFunction(() => document.querySelector('.speaker meter')?.value > 0.05, null, { timeout: 20_000 })
      for (const { page } of [speakerPage, viewerPage]) {
        await card(page, 'Хост не поддерживает чат и экран', 30_000)
        for (const hidden of ['#chat-toggle', '#chat', '#source']) assert.equal(await page.locator(hidden).isVisible(), false, hidden)
        assert.equal(await page.locator('#log .card.error').count(), 0)
      }
      // Имя в настройках старый Хост закрыл бы потоком: страница его не шлёт.
      await speakerPage.page.click('#settings-open')
      await speakerPage.page.locator('#settings[open]').waitFor()
      await speakerPage.page.fill('#settings-name', 'Анна Петрова')
      await speakerPage.page.click('#settings-done')
      await speakerPage.page.waitForTimeout(2000)
      await waitMovingPicture(viewerPage.page)
      assert.equal(await speakerPage.page.locator('#log .card.error').count(), 0)
      await closeAll(speakerPage, viewerPage)
    })
    return
  }

  test('имя, чат и скрытие: роль и номер ставит Хост, чужой текст остаётся текстом', { timeout: 120_000 }, async () => {
    const speakerPage = await enter(links.speaker, 'Анна')
    const viewerPage = await enter(links.viewer, nasty)
    const guest = await enter(links.viewer)
    const number = await viewerPage.page.locator('#speakers .tile.me').getAttribute('data-number')
    const guestNumber = await guest.page.locator('#speakers .tile.me').getAttribute('data-number')
    await tile(speakerPage.page, nasty).waitFor()
    await tile(speakerPage.page, `Гость ${guestNumber}`).waitFor()
    assert.equal(await speakerPage.page.locator('#count').innerText(), '3 из 6')

    await say(viewerPage.page, nasty)
    for (const { page } of [speakerPage, viewerPage, guest]) {
      const message = messageList(page).filter({ hasText: 'тест' })
      await message.waitFor()
      assert.equal(await message.locator('.num').innerText(), `#${number}`)
      assert.equal(await message.getByRole('img', { name: 'Зритель конференции' }).count(), 1)
      assert.equal(await message.locator('.text').textContent(), nasty)
      assert.equal(await page.locator('#messages img, #speakers img').count(), 0)
      // RLO в имени не переставляет метку роли и номер: у каждого свой блок. Строка переносится,
      // поэтому «дальше» — правее в той же строке или ниже.
      const [who, badge, num] = await Promise.all(['.who', '.badge', '.num'].map((selector) => message.locator(selector).boundingBox()))
      for (const [a, b] of [[who, badge], [badge, num]]) {
        assert.ok(a.x + a.width <= b.x + 1 || a.y + a.height <= b.y + 1, JSON.stringify([who, badge, num]))
      }
    }

    // Зритель конференции не выдаёт себя за Спикера ни именем, ни текстом.
    await guest.page.click('#settings-open')
    await guest.page.locator('#settings[open]').waitFor()
    await guest.page.fill('#settings-name', 'Спикер Анна')
    await guest.page.click('#settings-done')
    await tile(speakerPage.page, 'Спикер Анна').getByRole('img', { name: 'Зритель конференции' }).waitFor()

    await speakerPage.page.getByLabel(`Действия с участником #${number}`).click()
    await speakerPage.page.getByRole('button', { name: `Скрыть сообщения участника #${number}` }).click()
    await viewerPage.page.getByText('Ваши сообщения скрыты Спикером').waitFor()
    await messageList(guest.page).filter({ hasText: `Сообщения участника #${number} скрыты Спикером` }).waitFor()
    await say(viewerPage.page, 'ещё один')
    await messageList(viewerPage.page).filter({ hasText: 'ещё один' }).waitFor()
    await say(guest.page, 'привет')
    await messageList(speakerPage.page).filter({ hasText: 'привет' }).waitFor()
    assert.equal(await messageList(speakerPage.page).filter({ hasText: 'ещё один' }).count(), 0)
    assert.equal(await messageList(guest.page).filter({ hasText: 'ещё один' }).count(), 0)

    // Имя и текст не попали в хранилища и в адрес.
    for (const { context, page } of [speakerPage, viewerPage, guest]) {
      const stored = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, document.cookie]))
      assert.equal(stored, '[{},{},""]')
      assert.deepEqual(await context.cookies(), [])
      assert.ok(!decodeURIComponent(page.url()).includes('тест'))
    }
    await closeAll(speakerPage, viewerPage, guest)
  })

  test('имя из невидимых символов у настоящего Хоста — «Гость <номер>» (F-84)', { timeout: 90_000 }, async () => {
    // Своя Конференция: у Хоста запас входов в одну Конференцию с одного адреса, и тест экрана ниже
    // иначе получает отказ на вход.
    const { page, context } = await open(base)
    await page.fill('#manual', real.web)
    await page.click('#create-button')
    await page.waitForSelector('#speaker-link', { state: 'visible', timeout: 60_000 })
    const own = { speaker: await page.inputValue('#speaker-link'), viewer: await page.inputValue('#viewer-link') }
    await context.close()
    const speakerPage = await enter(own.speaker, 'Анна')
    const viewerPage = await enter(own.viewer, '\u200B\u202E\u200B')
    const number = await viewerPage.page.locator('#speakers .tile.me').getAttribute('data-number')
    await tile(speakerPage.page, `Гость ${number}`).waitFor()
    await say(viewerPage.page, 'привет')
    const message = messageList(speakerPage.page).filter({ hasText: 'привет' })
    await message.waitFor()
    assert.equal(await message.locator('.who').innerText(), `Гость ${number}`)
    await closeAll(speakerPage, viewerPage)
  })

  test('Спикер показывает экран: Зритель конференции видит его, камера возвращается', { timeout: 120_000 }, async () => {
    const speakerPage = await enter(links.speaker, 'Олег', { ...DESKTOP, init: fakeScreen })
    const viewerPage = await enter(links.viewer, 'Мария')
    // То, чего OLD_HOST не видит, у настоящего Хоста видно.
    for (const shown of ['#chat-toggle', '#chat', '#source']) await speakerPage.page.locator(shown).waitFor()
    await speakerPage.page.click('#camera')
    await viewerPage.page.waitForSelector('.speaker:not(.no-video)', { timeout: 30_000 })
    await speakerPage.page.click('#source-screen')
    await viewerPage.page.waitForSelector('.speaker.screen', { timeout: 30_000 })
    await canvasWidth(viewerPage.page, 1280)
    assert.equal(await viewerPage.page.evaluate(() => document.querySelector('.speaker canvas').height), 720)
    await speakerPage.page.click('#stop-screen')
    await viewerPage.page.waitForSelector('.speaker:not(.screen):not(.no-video)', { timeout: 30_000 })
    for (const one of [speakerPage, viewerPage]) assert.equal(await one.page.locator('#log .card.error').count(), 0)
    await closeAll(speakerPage, viewerPage)
  })
})
