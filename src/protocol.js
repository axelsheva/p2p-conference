// Протокол Хоста конференции /p2p/app/conference/1.0 (p2p, ADR 0005, «Конференция») и ссылки
// страницы. Без DOM: этот файл проверяют тесты на Node.
// Сообщение: длина тела u32 big-endian и тело; первый байт тела — тип.
import { multiaddr } from '@multiformats/multiaddr'

export const PROTOCOL = '/p2p/app/conference/1.0'
// Пределы Хоста: кусок большего размера закрывает поток участника.
export const VIDEO_MAX = 1 << 20
export const AUDIO_MAX = 4096
// Самое большое сообщение Хоста: заголовок куска медиа и сам кусок.
export const FRAME_MAX = VIDEO_MAX + 64

export const KIND_VIDEO = 0
export const KIND_AUDIO = 1
// Пределы Хоста на тело: имя 0..64 байтов UTF-8, текст чата 1..1000.
export const NAME_MAX = 64
export const CHAT_MAX = 1000

const CREATE = 1
const JOIN = 2
const END = 3
const MEDIA = 4
const LIST = 5
const NAME = 6
const CHAT = 7
const HIDE = 8

const REFUSALS = {
  1: 'Конференция не найдена (она кончилась или ссылка неверна)',
  2: 'неверный ключ спикера',
  3: 'нет свободных мест: в Конференции уже 6 участников или с вашего адреса вошло слишком много Зрителей конференции',
  4: 'у Хоста уже наибольшее число Конференций',
  5: 'предел отдачи Хоста',
  6: 'слишком много новых Конференций с вашего адреса, подождите минуту',
  7: 'этот Узел не хостит Конференции'
}
export const UPLOAD_REFUSAL = 5
// Отказ 6 на входе — предел входов с группы IP, не предел новых Конференций.
const JOIN_REFUSALS = { 6: 'с вашего адреса слишком часто входят в Конференцию, повторите через несколько секунд' }
export const refusalText = (code, joining = false) =>
  (joining && JOIN_REFUSALS[code]) || REFUSALS[code] || `неизвестная причина ${code}`

const ENDS = {
  1: '10 минут не было ни одного Спикера',
  2: 'её закончил Спикер'
}
export const endText = (code) => ENDS[code] ?? `неизвестная причина ${code}`

function frame (type, ...parts) {
  const length = 1 + parts.reduce((n, p) => n + p.length, 0)
  const out = new Uint8Array(4 + length)
  new DataView(out.buffer).setUint32(0, length)
  out[4] = type
  let at = 5
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

export const createMessage = () => frame(CREATE)
export const listMessage = () => frame(LIST)
export const joinMessage = (id, key) => frame(JOIN, fromHex(id), key ? fromHex(key) : new Uint8Array())
export const endMessage = (id, key) => frame(END, fromHex(id), fromHex(key))

// Кусок медиа Спикера: вид, флаги (0x01 — ключевой кадр, 0x02 — экран), время захвата f64
// big-endian (мс), байты.
export function mediaMessage (kind, key, captureMs, data, screen = false) {
  const header = new Uint8Array(10)
  header[0] = kind
  header[1] = (key ? 1 : 0) | (screen ? 2 : 0)
  new DataView(header.buffer).setFloat64(2, captureMs)
  return frame(MEDIA, header, data)
}

const utf8 = new TextEncoder()
const text = (bytes) => new TextDecoder().decode(bytes)

// Имя длиннее предела обрезается по границе символа.
// Не encodeInto: в Node 26 он обрезает на символ раньше предела.
export function nameMessage (name) {
  let bytes = new Uint8Array()
  for (const char of name) {
    const next = utf8.encode(new TextDecoder().decode(bytes) + char)
    if (next.length > NAME_MAX) break
    bytes = next
  }
  return frame(NAME, bytes)
}

// null — пустой текст или длиннее предела: такое сообщение Хост считает нарушением.
export function chatMessage (message) {
  const bytes = utf8.encode(message)
  return bytes.length && bytes.length <= CHAT_MAX ? frame(CHAT, bytes) : null
}

export function hideMessage (number) {
  const bytes = new Uint8Array(4)
  new DataView(bytes.buffer).setUint32(0, number)
  return frame(HIDE, bytes)
}

// Предел страницы на «имя», «чат» и «скрыть» вместе, как у Хоста (ADR 0005): 1 в секунду, запас 5.
export class RateLimit {
  #tokens = 5
  #at

  take (now = performance.now()) {
    this.#tokens = Math.min(5, this.#tokens + (now - (this.#at ?? now)) / 1000)
    this.#at = now
    if (this.#tokens < 1) return false
    this.#tokens--
    return true
  }
}

// Тело сообщения Хоста → объект. Неизвестный тип или короткое тело — null: страница пропускает.
export function parseMessage (body) {
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength)
  const n = body.length
  switch (body[0]) {
    case 1: return n === 33 ? { type: 'created', id: toHex(body.subarray(1, 17)), key: toHex(body.subarray(17)) } : null
    case 2: return n === 6 ? { type: 'joined', number: view.getUint32(1), speaker: body[5] === 1 } : null
    case 3: return n === 2 ? { type: 'refused', code: body[1] } : null
    case 4: return n >= 15
      ? { type: 'media', number: view.getUint32(1), kind: body[5], key: (body[6] & 1) !== 0, screen: (body[6] & 2) !== 0, time: view.getFloat64(7), data: body.subarray(15) }
      : null
    case 5: return n === 5 ? { type: 'left', number: view.getUint32(1) } : null
    case 6: return n === 2 ? { type: 'ended', code: body[1] } : null
    case 7: return { type: 'hosts', hosts: parseHosts(text(body.subarray(1))) }
    case 8: return n >= 6 && n <= 6 + NAME_MAX
      ? { type: 'participant', number: view.getUint32(1), speaker: body[5] === 1, name: text(body.subarray(6)) }
      : null
    case 9: return n >= 7 && n <= 6 + CHAT_MAX
      ? { type: 'chat', number: view.getUint32(1), speaker: body[5] === 1, text: text(body.subarray(6)) }
      : null
    case 10: return n === 5 ? { type: 'hidden', number: view.getUint32(1) } : null
    default: return null
  }
}

// Собирает сообщения из кусков потока. Длина проверяется до выделения памяти.
export class Deframer {
  #buf = new Uint8Array(1 << 16)
  #have = 0

  push (chunk) {
    if (this.#have + chunk.length > this.#buf.length) {
      const next = new Uint8Array(2 * (this.#have + chunk.length))
      next.set(this.#buf.subarray(0, this.#have))
      this.#buf = next
    }
    this.#buf.set(chunk, this.#have)
    this.#have += chunk.length
    const bodies = []
    let at = 0
    while (this.#have - at >= 4) {
      const length = new DataView(this.#buf.buffer, at).getUint32(0)
      if (length === 0 || length > FRAME_MAX) throw new Error(`неверная длина сообщения Хоста: ${length}`)
      if (this.#have - at < 4 + length) break
      bodies.push(this.#buf.slice(at + 4, at + 4 + length))
      at += 4 + length
    }
    this.#buf.copyWithin(0, at, this.#have)
    this.#have -= at
    return bodies
  }
}

export const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
export const fromHex = (hex) => Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16))

// Адрес webrtc-direct Узла: /ip4|ip6/…/udp/…/webrtc-direct/certhash/…/p2p/<NodeId>.
// Возвращает { addr, id } или null.
export function parseHostAddr (text) {
  if (typeof text !== 'string' || text.length > 256) return null
  let parts
  try {
    parts = multiaddr(text.trim()).getComponents()
  } catch {
    return null
  }
  const names = parts.map((p) => p.name).join('/')
  if (!/^ip[46]\/udp\/webrtc-direct(\/certhash)+\/p2p$/.test(names)) return null
  return { addr: text.trim(), id: parts.at(-1).value }
}

// Ответ HOSTS — данные чужих Узлов: берутся только верные адреса самого названного Узла.
export function parseHosts (json) {
  let list
  try {
    list = JSON.parse(json)
  } catch {
    return []
  }
  if (!Array.isArray(list)) return []
  return list.slice(0, 16).filter((host) => typeof host?.id === 'string' && host.id).map((host) => ({
    id: host.id,
    addrs: (Array.isArray(host.addrs) ? host.addrs : []).slice(0, 4)
      .filter((a) => parseHostAddr(a)?.id === host.id)
  })).filter((host) => host.addrs.length > 0)
}

// Всё в ссылке — во фрагменте: браузер не отправляет его серверу страницы.
// Ключ первым: иначе ссылка зрителя — начало ссылки спикера, и Safari на iPhone дополняет её из истории до ссылки спикера.
export function makeLink (base, host, id, key) {
  const params = new URLSearchParams(key ? { k: key } : {})
  params.set('h', host)
  params.set('c', id)
  return `${base.split('#')[0]}#${params}`
}

// Фрагмент → null (нет ссылки), { error } или { host, id, key? }.
export function parseLink (hash) {
  const params = new URLSearchParams(hash.replace(/^#/, ''))
  if (![...params.keys()].length) return null
  const host = parseHostAddr(params.get('h'))
  const id = params.get('c')
  const key = params.get('k') ?? undefined
  const secret = /^[0-9a-f]{32}$/
  if (!host) return { error: 'в ссылке нет верного адреса Хоста конференции' }
  if (!secret.test(id ?? '')) return { error: 'в ссылке нет верного ID Конференции' }
  if (key !== undefined && !secret.test(key)) return { error: 'в ссылке неверный ключ спикера' }
  return { host: host.addr, id, key }
}
