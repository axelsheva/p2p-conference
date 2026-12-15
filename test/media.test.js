// Декодер видео страницы: кадр VP8 чужого Спикера с негодным заголовком не доходит до VideoDecoder (p2p F-78).
import assert from 'node:assert/strict'
import { beforeEach, describe, test } from 'node:test'
import { RemoteSpeaker, startCamera, startMicrophone, vp8Fits } from '../src/media.js'

// Ключевой кадр: тег (бит 0 = 0), код 9d 01 2a, ширина и высота little-endian.
const key = (width, height, { code = [0x9d, 0x01, 0x2a], extra = 4 } = {}) =>
  Uint8Array.from([0x10, 0x02, 0x00, ...code, width & 255, width >> 8, height & 255, height >> 8, ...new Array(extra).fill(0)])
const delta = Uint8Array.from([0x11, 0x02, 0x00, 1, 2, 3, 4])

const decoded = []
const noop = () => {}
const element = () => ({ classList: { add: noop, remove: noop, toggle: noop, contains: () => false }, append: noop, prepend: noop, setAttribute: noop, querySelector: () => element() })

globalThis.document = { createElement: element }
globalThis.VideoDecoder = class { state = 'configured'; decodeQueueSize = 0; configure () {} decode (chunk) { decoded.push(chunk) } close () {} }
globalThis.EncodedVideoChunk = class { constructor (init) { Object.assign(this, init) } }

describe('кадр VP8 чужого Спикера', () => {
  let speaker
  const send = (isKey, data) => speaker.video({ key: isKey, screen: false, data })
  beforeEach(() => {
    decoded.length = 0
    speaker = new RemoteSpeaker(null, element(), 1, noop)
  })

  test('ключевой кадр 1280×720 доходит до decode, 16383×16383 нет', () => {
    send(true, key(1280, 720))
    assert.equal(decoded.length, 1)
    send(true, key(16383, 16383))
    assert.equal(decoded.length, 1)
  })

  test('4K доходит, больше 3840×2160 нет, сторона 0 нет', () => {
    assert.equal(vp8Fits(true, key(3840, 2160)), true)
    assert.equal(vp8Fits(true, key(2160, 3840)), true)
    assert.equal(vp8Fits(true, key(3841, 2160)), false)
    assert.equal(vp8Fits(true, key(0, 720)), false)
  })

  test('без стартового кода или короче 10 байтов кадр отбрасывается, ошибки нет', () => {
    send(true, key(1280, 720, { code: [0, 0, 0] }))
    send(true, key(1280, 720).subarray(0, 9))
    send(true, new Uint8Array())
    assert.equal(decoded.length, 0)
  })

  test('после негодного ключевого кадра дельта-кадры ждут годного ключевого', () => {
    send(true, key(1280, 720))
    send(true, key(16383, 16383))
    send(false, delta)
    assert.equal(decoded.length, 1)
    send(true, key(1280, 720))
    send(false, delta)
    assert.equal(decoded.length, 3)
  })

  test('ключевой кадр с флагом «дельта» тоже проверяется', () => {
    send(false, key(16383, 16383))
    assert.equal(decoded.length, 0)
  })
})

// Пока потоку нужен drain, звук не копится: иначе после долгого провала сети накопленное
// превышает запас Хоста, и он закрывает поток Спикера (p2p-g1k).
test('пока сеть не успевает, микрофон не отправляет звук, потом отправляет снова', async () => {
  let tap
  const device = { connect: noop, disconnect: noop }
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop: noop }] }) } } })
  globalThis.AudioEncoder = class {
    state = 'configured'
    constructor ({ output }) { this.output = output }
    configure () {}
    encode () { this.output({ byteLength: 1, copyTo: noop }) }
    close () {}
  }
  globalThis.AudioData = class { close () {} }
  globalThis.AudioWorkletNode = class { port = {}; connect () {}; disconnect () {}; constructor () { tap = this } }
  const context = { sampleRate: 48_000, audioWorklet: { addModule: async () => {} }, createMediaStreamSource: () => device }
  let busy = false
  let sent = 0
  const stop = await startMicrophone({ context, send: () => sent++, busy: () => busy, onError: assert.fail })
  const capture = () => tap.port.onmessage({ data: new Float32Array(960) })

  capture()
  assert.equal(sent, 1)
  busy = true
  capture()
  capture()
  assert.equal(sent, 1)
  busy = false
  capture()
  assert.equal(sent, 2)
  stop()
})

// В скрытой вкладке requestVideoFrameCallback не срабатывает, и Зритель не получал видео (p2p-eho).
test('в скрытой вкладке камера кодируется по таймеру, в видимой — только по кадрам видео', async () => {
  let timer, frame
  let encoded = 0
  let terminated = false
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop: noop }] }) } } })
  globalThis.Worker = class { constructor () { timer = this } postMessage () {} terminate () { terminated = true } }
  globalThis.VideoEncoder = class { state = 'configured'; encodeQueueSize = 0; configure () {} encode () { encoded++ } close () {} }
  globalThis.VideoFrame = class { close () {} }
  const preview = { videoWidth: 1280, videoHeight: 720, play: async () => {}, requestVideoFrameCallback: (f) => { frame = f } }
  const stop = await startCamera({ preview, send: noop, busy: () => false, quality: () => '720p', onError: assert.fail })

  assert.ok(timer, 'камера не завела таймер')
  document.hidden = true
  timer.onmessage({})
  assert.equal(encoded, 1)
  document.hidden = false
  timer.onmessage({})
  assert.equal(encoded, 1)
  frame()
  assert.equal(encoded, 2)
  stop()
  assert.ok(terminated, 'таймер не остановлен')
})

for (const failure of ['constructor', 'postMessage', 'error']) {
  test(`при отказе Worker.${failure} камера и кодер выключаются`, async () => {
    const stopped = []
    const track = { stop: () => stopped.push('track') }
    const getUserMedia = async () => ({ getTracks: () => [track] })
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia } } })
    globalThis.VideoEncoder = class { close () { stopped.push('encoder') } }
    const denied = new Error('таймер недоступен')
    let timer
    globalThis.Worker = class {
      constructor () {
        if (failure === 'constructor') throw denied
        timer = this
      }
      postMessage () { if (failure === 'postMessage') throw denied }
      terminate () { stopped.push('timer') }
    }
    const preview = { play: async () => {}, requestVideoFrameCallback: noop }
    if (failure === 'error') {
      const errors = []
      await startCamera({ preview, onError: (e) => errors.push(e) })
      timer.onerror()
      timer.onerror()
      assert.equal(errors.length, 1)
      assert.match(errors[0].message, /таймер/)
    } else {
      await assert.rejects(startCamera({ preview, onError: assert.fail }), (e) => e === denied)
    }
    assert.deepEqual(stopped, failure === 'constructor' ? ['track', 'encoder'] : ['timer', 'track', 'encoder'])
    assert.equal(preview.srcObject, null)
    assert.equal(preview.hidden, true)
  })
}
