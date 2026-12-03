// Соединения с Узлами: js-libp2p, транспорт webrtc-direct.
import { webRTCDirect } from '@libp2p/webrtc'
import { multiaddr } from '@multiformats/multiaddr'
import { createLibp2p } from 'libp2p'
import { Deframer, PROTOCOL, parseMessage } from './protocol.js'

const DIAL_MS = 15_000
// Входной Узел ищет Хосты в DHT до 20 с.
const REPLY_MS = 30_000

let node

export async function openStream (addr) {
  // Адреса в локальной сети разрешены: ссылку или адрес даёт сам пользователь.
  node ??= createLibp2p({
    transports: [webRTCDirect()],
    connectionGater: { denyDialMultiaddr: () => false },
    // Без пинга: каждый пинг — новый канал данных, а Узел закрывает соединение после 1024.
    connectionMonitor: { enabled: false }
  })
  return (await node).dialProtocol(multiaddr(addr), PROTOCOL, { signal: AbortSignal.timeout(DIAL_MS) })
}

// Разобранные сообщения Хоста до конца потока. Неизвестные пропускаются.
export async function * messages (stream) {
  const deframer = new Deframer()
  for await (const chunk of stream) {
    for (const body of deframer.push(chunk.subarray())) {
      const message = parseMessage(body)
      if (message) yield message
    }
  }
}

// Короткий поток: одно сообщение и один ответ.
export async function request (addr, message) {
  const stream = await openStream(addr)
  const timer = setTimeout(() => stream.abort(new Error('Узел не ответил вовремя')), REPLY_MS)
  try {
    stream.send(message)
    for await (const reply of messages(stream)) return reply
    throw new Error('Узел закрыл поток без ответа')
  } catch (e) {
    // Связь есть, ответа нет: другой адрес того же Узла не поможет.
    e.connected = true
    throw e
  } finally {
    clearTimeout(timer)
    stream.close().catch(() => {})
  }
}
