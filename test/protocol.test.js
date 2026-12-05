// Формат сообщений Хоста конференции (p2p, ADR 0005, «Конференция») и ссылки страницы.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, test } from 'node:test'
import {
  Deframer, FRAME_MAX, createMessage, endMessage, joinMessage, listMessage, makeLink, mediaMessage,
  parseHostAddr, parseHosts, parseLink, parseMessage,
  NAME_MAX, CHAT_MAX, RateLimit, chatMessage, hideMessage, nameMessage, refusalText
} from '../src/protocol.js'

const NODE = '12D3KooWPHQqjbg8F4Xf75kwZGRHNaojfR1KTTV5C1xYDnvUbdxk'
const OTHER = '12D3KooWDfW2ZzN23vJZTTgd3i2yWjnxf7XkYrTXo1WNQcdzYjid'
const CERT = 'uEiAHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBw'
const addr = (peer = NODE) => `/ip4/203.0.113.7/udp/4001/webrtc-direct/certhash/${CERT}/p2p/${peer}`
const ID = '000102030405060708090a0b0c0d0e0f'
const KEY = 'f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff'
const bytes = (hex) => Uint8Array.from(Buffer.from(hex.replaceAll(' ', ''), 'hex'))
const body = (hex) => parseMessage(bytes(hex))

describe('сообщения браузера', () => {
  test('создать, войти, кончить и список идут в формате ADR', () => {
    assert.deepEqual(createMessage(), bytes('00000001 01'))
    assert.deepEqual(listMessage(), bytes('00000001 05'))
    assert.deepEqual(joinMessage(ID), bytes(`00000011 02 ${ID}`))
    assert.deepEqual(joinMessage(ID, KEY), bytes(`00000021 02 ${ID} ${KEY}`))
    assert.deepEqual(endMessage(ID, KEY), bytes(`00000021 03 ${ID} ${KEY}`))
  })

  test('кусок медиа несёт вид, флаг ключевого кадра и время захвата big-endian', () => {
    const time = Buffer.alloc(8)
    time.writeDoubleBE(1_700_000_000_123)
    assert.deepEqual(
      mediaMessage(0, true, 1_700_000_000_123, bytes('aabb')),
      bytes(`0000000d 04 00 01 ${time.toString('hex')} aabb`))
  })

  test('экран — бит 0x02 флагов, ключевой кадр — бит 0x01', () => {
    const flags = (key, screen) => mediaMessage(0, key, 0, bytes('aa'), screen)[6]
    assert.deepEqual([flags(false, false), flags(true, false), flags(false, true), flags(true, true)], [0, 1, 2, 3])
  })

  test('имя, чат и скрыть идут типами 06, 07, 08', () => {
    assert.deepEqual(nameMessage('Ян'), bytes(`00000005 06 d0afd0bd`))
    assert.deepEqual(nameMessage(''), bytes('00000001 06'))
    assert.deepEqual(chatMessage('hi'), bytes('00000003 07 6869'))
    assert.deepEqual(hideMessage(258), bytes('00000005 08 00000102'))
  })

  test('имя обрезается до предела байтов по границе символа, чат сверх предела не строится', () => {
    // 40 букв по 2 байта = 80 байтов: помещаются 32.
    assert.equal(nameMessage('я'.repeat(40)).length, 4 + 1 + NAME_MAX)
    assert.equal(nameMessage('a' + 'я'.repeat(40)).length, 4 + 1 + NAME_MAX - 1)
    assert.equal(chatMessage('a'.repeat(CHAT_MAX)).length, 4 + 1 + CHAT_MAX)
    assert.equal(chatMessage('a'.repeat(CHAT_MAX + 1)), null)
    assert.equal(chatMessage('я'.repeat(CHAT_MAX / 2 + 1)), null)
    assert.equal(chatMessage(''), null)
  })
})

describe('тексты отказов Хоста', () => {
  test('отказ 6 на входе называет частые входы, при создании — новые Конференции', () => {
    assert.match(refusalText(6, true), /слишком часто входят.*через несколько секунд/)
    assert.doesNotMatch(refusalText(6, true), /минуту|новых Конференций/)
    assert.match(refusalText(6), /новых Конференций/)
    assert.equal(refusalText(3, true), refusalText(3))
  })
})

describe('сообщения Хоста', () => {
  test('каждый тип разбирается в свои поля', () => {
    assert.deepEqual(body(`01 ${ID} ${KEY}`), { type: 'created', id: ID, key: KEY })
    assert.deepEqual(body('02 00000102 01'), { type: 'joined', number: 258, speaker: true })
    assert.deepEqual(body('02 00000001 00'), { type: 'joined', number: 1, speaker: false })
    assert.deepEqual(body('03 05'), { type: 'refused', code: 5 })
    assert.deepEqual(body('05 00000003'), { type: 'left', number: 3 })
    assert.deepEqual(body('06 02'), { type: 'ended', code: 2 })
    const time = Buffer.alloc(8)
    time.writeDoubleBE(42)
    const media = body(`04 00000007 01 00 ${time.toString('hex')} cafe`)
    assert.deepEqual({ ...media, data: [...media.data] },
      { type: 'media', number: 7, kind: 1, key: false, screen: false, time: 42, data: [0xca, 0xfe] })
  })

  test('ключевой кадр читается как flags & 1, экран как flags & 2', () => {
    const time = '0000000000000000'
    for (const [flags, key, screen] of [['00', false, false], ['01', true, false], ['02', false, true], ['03', true, true]]) {
      const media = body(`04 00000007 00 ${flags} ${time} ca`)
      assert.deepEqual([media.key, media.screen], [key, screen], flags)
    }
  })

  test('участник, чат и скрыт разбираются в свои поля', () => {
    assert.deepEqual(body('08 00000003 01 d0afd0bd'), { type: 'participant', number: 3, speaker: true, name: 'Ян' })
    assert.deepEqual(body('08 00000004 00'), { type: 'participant', number: 4, speaker: false, name: '' })
    assert.deepEqual(body('09 00000004 00 6869'), { type: 'chat', number: 4, speaker: false, text: 'hi' })
    assert.deepEqual(body('0a 00000004'), { type: 'hidden', number: 4 })
    for (const hex of ['08 0000', `08 00000001 00 ${'61'.repeat(NAME_MAX + 1)}`, '09 00000001 00',
      `09 00000001 00 ${'61'.repeat(CHAT_MAX + 1)}`, '0a 0001']) {
      assert.equal(body(hex), null, hex)
    }
  })

  test('неизвестный тип и обрезанное тело пропускаются', () => {
    for (const hex of ['63 01', `01 ${ID}`, '02 0000', '04 00000001 00 01', '05 00']) {
      assert.equal(body(hex), null, hex)
    }
  })
})

describe('сборка сообщений из потока', () => {
  const wire = Uint8Array.from([...bytes('00000002 0301'), ...bytes('00000005 05 00000009')])

  test('любая нарезка потока даёт те же сообщения', () => {
    for (let step = 1; step <= wire.length; step++) {
      const deframer = new Deframer()
      const got = []
      for (let at = 0; at < wire.length; at += step) got.push(...deframer.push(wire.subarray(at, at + step)))
      assert.deepEqual(got, [bytes('0301'), bytes('05 00000009')], `шаг ${step}`)
    }
  })

  test('сообщение больше начального буфера собирается целиком', () => {
    const big = new Uint8Array(4 + 300_000).fill(9)
    new DataView(big.buffer).setUint32(0, 300_000)
    const deframer = new Deframer()
    assert.deepEqual(deframer.push(big.subarray(0, 100)), [])
    const [got] = deframer.push(big.subarray(100))
    assert.deepEqual(got, big.slice(4))
  })

  test('длина сверх предела и нулевая длина — ошибка до приёма тела', () => {
    const length = (n) => {
      const head = new Uint8Array(4)
      new DataView(head.buffer).setUint32(0, n)
      return head
    }
    assert.deepEqual(new Deframer().push(length(FRAME_MAX)), [])
    assert.throws(() => new Deframer().push(length(FRAME_MAX + 1)), /длина/)
    assert.throws(() => new Deframer().push(length(0)), /длина/)
  })
})

describe('предел частоты имени, чата и скрытия', () => {
  test('пачка 5, затем одно сообщение в секунду', () => {
    const limit = new RateLimit()
    for (let i = 0; i < 5; i++) assert.equal(limit.take(1000), true, `сообщение ${i + 1}`)
    assert.equal(limit.take(1000), false)
    assert.equal(limit.take(1999), false)
    assert.equal(limit.take(2000), true)
    assert.equal(limit.take(2001), false)
    for (let i = 0; i < 5; i++) assert.equal(limit.take(100_000), true, 'запас не больше 5')
    assert.equal(limit.take(100_000), false)
  })
})

describe('адрес Хоста', () => {
  test('адрес webrtc-direct с certhash и NodeId принимается', () => {
    assert.deepEqual(parseHostAddr(`  ${addr()}\n`), { addr: addr(), id: NODE })
    assert.ok(parseHostAddr(`/ip6/2001:db8::1/udp/4001/webrtc-direct/certhash/${CERT}/p2p/${NODE}`))
  })

  test('другой транспорт, без certhash, без NodeId, с именем вместо IP и мусор отклоняются', () => {
    for (const text of [
      `/ip4/203.0.113.7/tcp/4001/p2p/${NODE}`,
      `/ip4/203.0.113.7/udp/4001/webrtc-direct/p2p/${NODE}`,
      `/ip4/203.0.113.7/udp/4001/webrtc-direct/certhash/${CERT}`,
      `/dns4/example.org/udp/4001/webrtc-direct/certhash/${CERT}/p2p/${NODE}`,
      `${addr()}/p2p-circuit`,
      '<img src=x onerror=alert(1)>', '', null, 7
    ]) assert.equal(parseHostAddr(text), null, String(text))
  })

  test('из ответа входного Узла берутся только верные адреса самого названного Узла', () => {
    const json = JSON.stringify([
      { id: NODE, addrs: [addr(), addr(OTHER), `/ip4/1.2.3.4/tcp/1/p2p/${NODE}`] },
      { id: OTHER, addrs: [addr()] },
      { id: OTHER }, null
    ])
    assert.deepEqual(parseHosts(json), [{ id: NODE, addrs: [addr()] }])
    assert.deepEqual(parseHosts('{"id":1}'), [])
    assert.deepEqual(parseHosts('не JSON'), [])
  })

  test('запись без id, с неверным id или с адресом чужого Узла отбрасывается, верная и с адресом LAN остаются (F-77)', () => {
    const lan = `/ip4/192.168.1.5/udp/4001/webrtc-direct/certhash/${CERT}/p2p/${NODE}`
    const json = JSON.stringify([
      { addrs: ['мусор'] }, { addrs: [addr()] }, { id: null, addrs: [5] }, { id: '', addrs: [addr()] },
      { id: 'не-NodeId', addrs: [addr(), addr(OTHER)] },
      { id: NODE, addrs: [addr(OTHER)] },
      { id: OTHER, addrs: [addr(OTHER)] },
      { id: NODE, addrs: [lan] }
    ])
    assert.deepEqual(parseHosts(json), [{ id: OTHER, addrs: [addr(OTHER)] }, { id: NODE, addrs: [lan] }])
  })

  test('config.json страницы читается: адрес верный или это заметная заглушка', async () => {
    const { entryNode } = JSON.parse(await readFile(new URL('../config.json', import.meta.url), 'utf8'))
    assert.ok(parseHostAddr(entryNode) || entryNode.includes('<'), entryNode)
  })
})

describe('ссылки', () => {
  const base = 'https://example.github.io/p2p-conference/#старое'

  test('ссылка зрителя называет Хоста и Конференцию и не содержит ключа', () => {
    const link = makeLink(base, addr(), ID)
    assert.ok(!link.includes(KEY))
    assert.deepEqual(parseLink(new URL(link).hash), { host: addr(), id: ID, key: undefined })
  })

  test('в ссылке спикера всё, и ключ тоже, стоит только во фрагменте', () => {
    const url = new URL(makeLink(base, addr(), ID, KEY))
    assert.equal(url.search, '')
    assert.equal(url.pathname, '/p2p-conference/')
    assert.ok(url.hash.includes(KEY))
    assert.deepEqual(parseLink(url.hash), { host: addr(), id: ID, key: KEY })
  })

  test('ни одна ссылка не начинается с другой: Safari не дополнит ссылку зрителя до ссылки спикера', () => {
    const viewer = makeLink(base, addr(), ID)
    const speaker = makeLink(base, addr(), ID, KEY)
    assert.ok(!speaker.startsWith(viewer))
    assert.ok(!viewer.startsWith(speaker))
  })

  test('ссылка спикера в старом порядке h, c, k остаётся ссылкой спикера', () => {
    const old = '#' + new URLSearchParams({ h: addr(), c: ID, k: KEY })
    assert.deepEqual(parseLink(old), { host: addr(), id: ID, key: KEY })
  })

  test('адрес без фрагмента — не ссылка, а неверные части ссылки названы', () => {
    assert.equal(parseLink(''), null)
    assert.equal(parseLink('#'), null)
    const hash = (h, c, k) => '#' + new URLSearchParams({ h, c, ...(k === undefined ? {} : { k }) })
    assert.match(parseLink(hash('мусор', ID)).error, /адрес/)
    assert.match(parseLink(hash(addr(), ID.slice(2))).error, /ID/)
    assert.match(parseLink(hash(addr(), ID, KEY + 'aa')).error, /ключ/)
    assert.match(parseLink(hash(addr(), ID, '')).error, /ключ/)
  })
})
