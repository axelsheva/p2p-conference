// Чужой Узел для автотеста: webrtc-direct на js-libp2p. startFakeHost отвечает байтами, каких
// настоящий p2p-node не пришлёт (молчит, называет свои адреса, шлёт мусорные куски).
// startScriptedHost — имитация Хоста одной Конференции по p2p ADR 0005 («Конференция»,
// «Имена и чат»); с old: true — Хост до имён и чата.
import { webRTCDirect } from '@libp2p/webrtc'
import { createLibp2p } from 'libp2p'
import { CHAT_MAX, Deframer, NAME_MAX, PROTOCOL, RateLimit } from '../src/protocol.js'

export function frame (type, ...parts) {
  const body = Buffer.concat([Buffer.from([type]), ...parts.map((p) => Buffer.from(p))])
  const length = Buffer.alloc(4)
  length.writeUInt32BE(body.length)
  return new Uint8Array(Buffer.concat([length, body]))
}

const listening = []

// stop() только рвёт соединения: node.stop() освобождает UDP-слушатель node-datachannel, пока его
// поток ещё получает STUN от открытых вкладок, и на Linux процесс падает (SIGBUS). Сами Узлы
// останавливает stopFakeHosts после закрытия браузера.
async function listen (ip, handle) {
  const node = await createLibp2p({
    addresses: { listen: [`/ip4/${ip}/udp/0/webrtc-direct`] },
    transports: [webRTCDirect()],
    // Без пинга, как у страницы: на нагруженной машине пинг не укладывается в срок, и Узел
    // рвёт соединение посреди теста (p2p-vc6).
    connectionMonitor: { enabled: false }
  })
  await node.handle(PROTOCOL, handle)
  listening.push(node)
  const stop = () => Promise.all(node.getConnections().map((c) => c.close().catch((e) => c.abort(e))))
  return { addr: node.getMultiaddrs()[0].toString(), id: node.peerId.toString(), stop }
}

export const stopFakeHosts = () => Promise.all(listening.splice(0).map((node) => node.stop()))

// У закрывающегося потока status ещё 'open', а send уже бросает исключение.
function write (stream, bytes) {
  if (stream.writeStatus === 'writable') stream.send(bytes)
}

// onMessage(тип, send) вызывается на первое сообщение каждого потока.
export const startFakeHost = (ip, onMessage) => listen(ip, (stream) => {
  stream.addEventListener('message', (event) => {
    onMessage(event.data.subarray()[4], (bytes) => write(stream, bytes))
  }, { once: true })
})

export const CONFERENCE = '11'.repeat(16)
export const SPEAKER_KEY = '22'.repeat(16)
const u32 = (n) => {
  const out = Buffer.alloc(4)
  out.writeUInt32BE(n)
  return out
}

export async function startScriptedHost (ip, { old = false } = {}) {
  const participants = new Map()
  // Строгий UTF-8: нарушение закрывает поток участника.
  const utf8 = new TextDecoder('utf-8', { fatal: true })
  // Столько следующих сообщений чата Хост теряет, как сверх своего предела.
  const lose = { chat: 0 }
  // Всё, что прислали браузеры после «войти»: { number, type, body }.
  const received = []
  let last = 0

  const others = (me) => [...participants].filter(([number]) => number !== me).map(([, p]) => p)
  const toAll = (bytes) => participants.forEach((p) => p.send(bytes))
  const about = (number, p, name = p.name) => frame(8, u32(number), [p.speaker ? 1 : 0], Buffer.from(name))

  function join (me, p) {
    participants.set(me, p)
    p.send(frame(2, u32(me), [p.speaker ? 1 : 0]))
    if (old) return
    p.send(about(me, p))
    for (const [number, other] of participants) {
      if (number === me) continue
      p.send(about(number, other, other.hidden ? other.hiddenName : other.name))
      if (other.hidden) p.send(frame(10, u32(number)))
    }
    others(me).forEach((other) => other.send(about(me, p)))
  }

  // false — нарушение: Хост закрывает поток участника.
  function message (me, body) {
    const p = participants.get(me)
    received.push({ number: me, type: body[0], body: Buffer.from(body) })
    if (body[0] === 4) {
      if (!p.speaker || body.length < 11 || body[2] > 3) return false
      others(me).forEach((other) => other.send(frame(4, u32(me), body.subarray(1))))
      return true
    }
    if (old || !p.limit) return false
    const text = Buffer.from(body.subarray(1))
    if (body[0] === 6 && text.length <= NAME_MAX) {
      if (!p.limit.take()) return true
      p.name = utf8.decode(text)
      if (!p.hidden) toAll(about(me, p))
      return true
    }
    if (body[0] === 7 && text.length >= 1 && text.length <= CHAT_MAX) {
      utf8.decode(text)
      if (!p.limit.take()) return true
      if (lose.chat > 0) {
        lose.chat--
        return true
      }
      const bytes = frame(9, u32(me), [p.speaker ? 1 : 0], text)
      if (p.hidden) p.send(bytes)
      else toAll(bytes)
      return true
    }
    if (body[0] === 8 && p.speaker && body.length === 5) {
      if (!p.limit.take()) return true
      const number = Buffer.from(body).readUInt32BE(1)
      const target = participants.get(number)
      if (target && number !== me && !target.hidden) {
        target.hidden = true
        target.hiddenName = target.name
        toAll(frame(10, u32(number)))
      }
      return true
    }
    return false
  }

  const handle = async (stream) => {
    const deframer = new Deframer()
    let me
    const send = (bytes) => write(stream, bytes)
    const close = () => stream.close().catch(() => {})
    // Первое сообщение потока: false — поток закончен.
    const hello = (body) => {
      if (body[0] === 1) send(frame(1, Buffer.from(CONFERENCE, 'hex'), Buffer.from(SPEAKER_KEY, 'hex')))
      else if (body[0] === 5) send(frame(7, Buffer.from('[]')))
      else {
        const id = Buffer.from(body.subarray(1, 17)).toString('hex')
        const key = Buffer.from(body.subarray(17)).toString('hex')
        if (id !== CONFERENCE) send(frame(3, [1]))
        else if ((key || body[0] === 3) && key !== SPEAKER_KEY) send(frame(3, [2]))
        else if (body[0] === 3) {
          toAll(frame(6, [2]))
          send(frame(6, [2]))
          participants.forEach((p) => p.close())
        } else if (participants.size >= 6) send(frame(3, [3]))
        else {
          me = ++last
          join(me, { send, close, speaker: Boolean(key), name: '', hidden: false, limit: new RateLimit() })
          return true
        }
      }
      return false
    }
    try {
      reading: for await (const chunk of stream) {
        for (const body of deframer.push(chunk.subarray())) {
          if (!(me === undefined ? hello(body) : message(me, body))) break reading
        }
      }
    } catch {}
    if (participants.delete(me)) toAll(frame(5, u32(me)))
    await close()
  }

  const host = await listen(ip, (stream) => { handle(stream) })
  return {
    ...host,
    received,
    lose,
    broadcast: toAll,
    link: (base, speaker) => {
      const link = new URL(base)
      link.hash = new URLSearchParams({ ...(speaker ? { k: SPEAKER_KEY } : {}), h: host.addr, c: CONFERENCE }).toString()
      return link.href
    }
  }
}
