// Декодер видео страницы: кадр VP8 чужого Спикера с негодным заголовком не доходит до VideoDecoder (p2p F-78).
import assert from 'node:assert/strict'
import { beforeEach, describe, test } from 'node:test'
import { RemoteSpeaker, vp8Fits } from '../src/media.js'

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
