// Чужой Узел для автотеста: webrtc-direct на js-libp2p, который отвечает байтами, каких
// настоящий p2p-node не пришлёт (молчит, называет свои адреса, шлёт мусорные куски).
import { webRTCDirect } from '@libp2p/webrtc'
import { createLibp2p } from 'libp2p'
import { PROTOCOL } from '../src/protocol.js'

export function frame (type, ...parts) {
  const body = Buffer.concat([Buffer.from([type]), ...parts.map((p) => Buffer.from(p))])
  const length = Buffer.alloc(4)
  length.writeUInt32BE(body.length)
  return new Uint8Array(Buffer.concat([length, body]))
}

// onMessage(тип, send) вызывается на первое сообщение каждого потока.
export async function startFakeHost (ip, onMessage) {
  const node = await createLibp2p({
    addresses: { listen: [`/ip4/${ip}/udp/0/webrtc-direct`] },
    transports: [webRTCDirect()]
  })
  await node.handle(PROTOCOL, (stream) => {
    stream.addEventListener('message', (event) => {
      onMessage(event.data.subarray()[4], (bytes) => stream.send(bytes))
    }, { once: true })
  })
  return { addr: node.getMultiaddrs()[0].toString(), id: node.peerId.toString(), stop: () => node.stop() }
}
