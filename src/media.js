// WebCodecs: захват камеры, экрана и микрофона Спикера, декодирование и показ чужих кусков.
import { AUDIO_MAX, KIND_AUDIO, KIND_VIDEO, VIDEO_MAX } from './protocol.js'

// Хост даёт участнику видео только с ключевого кадра, поэтому он идёт раз в 2 с.
const KEY_FRAME_MS = 2000
// Статичный экран не даёт новых кадров, поэтому он берётся по таймеру.
const SCREEN_FRAME_MS = 100
const CAMERA_HIDDEN_FRAME_MS = 33
const AUDIO_BITRATE = 48_000
// Качество отправки Спикера: длинная и короткая стороны кадра и битрейт.
export const QUALITY = {
  '720p': { long: 1280, short: 720, bitrate: 2_500_000 },
  '360p': { long: 640, short: 360, bitrate: 600_000 }
}

// Предел ключевого кадра VP8 чужого Спикера по площади: декодер вкладки не должен выделять память
// под размер из чужого заголовка (кадр до 1 МиБ может заявить 16383×16383; F-78 в p2p docs/security.md).
const FRAME_AREA_MAX = 3840 * 2160

// Кадр годен, если это не ключевой кадр или его заголовок (RFC 6386, 9.1) целый и размер в пределе:
// тег 3 байта (бит 0 = 0 у ключевого), код 9d 01 2a, ширина и высота по 14 бит.
export function vp8Fits (key, data) {
  if (!key && (data[0] & 1)) return true
  if (data.length < 10 || data[3] !== 0x9d || data[4] !== 0x01 || data[5] !== 0x2a) return false
  const width = (data[6] | data[7] << 8) & 0x3fff
  const height = (data[8] | data[9] << 8) & 0x3fff
  return width > 0 && height > 0 && width * height <= FRAME_AREA_MAX
}

// Размер кадра для кодера: вписан в качество без увеличения, стороны чётные.
export function fit (width, height, { long, short }) {
  const scale = Math.min(1, long / Math.max(width, height), short / Math.min(width, height))
  const even = (v) => Math.max(2, Math.round(v * scale / 2) * 2)
  return { width: even(width), height: even(height) }
}

// send(kind, key, captureMs, bytes, screen); busy() — сеть не успевает, кадр и кусок звука пропускаются.
// quality() читается на каждом кадре: смена качества не перезапускает захват.
export const startCamera = async ({ deviceId, ...options }) => encodeVideo(await navigator.mediaDevices.getUserMedia({
  video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 }, ...(deviceId ? { deviceId: { exact: deviceId } } : {}) }
}), options)

// Вызывается из обработчика нажатия: браузер спрашивает экран только по жесту пользователя.
export const startScreen = async (options) =>
  encodeVideo(await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false }), { ...options, screen: true })

async function encodeVideo (media, { preview, send, busy, quality, onError, screen = false }) {
  let stopped = false
  let lastKey = 0
  let size = ''
  let encoder, ticker
  const stop = () => {
    stopped = true
    ticker?.terminate()
    media.getTracks().forEach((t) => t.stop())
    if (encoder && encoder.state !== 'closed') encoder.close()
    // Опоздавшая попытка не гасит камеру, которая уже показана вместо неё.
    if (preview.srcObject === media) {
      preview.srcObject = null
      preview.hidden = true
    }
  }
  try {
    // Показ экрана кончают и кнопкой браузера: это не ошибка.
    media.getTracks()[0].onended = () => { stop(); onError(screen ? null : new Error('камера отключилась')) }
    encoder = new VideoEncoder({
      output: (chunk) => {
        if (chunk.byteLength > VIDEO_MAX) {
          lastKey = 0
          return
        }
        const data = new Uint8Array(chunk.byteLength)
        chunk.copyTo(data)
        send(KIND_VIDEO, chunk.type === 'key', chunk.timestamp / 1000, data, screen)
      },
      error: (e) => { stop(); onError(e) }
    })
    preview.srcObject = media
    preview.hidden = false
    await preview.play()
  } catch (e) {
    stop()
    throw e
  }

  const grab = () => {
    const { videoWidth, videoHeight } = preview
    if (!videoWidth) return
    const target = QUALITY[quality()]
    const { width, height } = fit(videoWidth, videoHeight, target)
    if (size !== `${width}x${height}`) {
      // Размер меняется при повороте телефона и смене качества. Кодер сам масштабирует кадр.
      size = `${width}x${height}`
      encoder.configure({ codec: 'vp8', width, height, bitrate: target.bitrate, framerate: 30, latencyMode: 'realtime' })
      lastKey = 0
    }
    if (encoder.encodeQueueSize > 2 || busy()) return
    const now = Date.now()
    const frame = new VideoFrame(preview, { timestamp: now * 1000 })
    const keyFrame = now - lastKey >= KEY_FRAME_MS
    if (keyFrame) lastKey = now
    encoder.encode(frame, { keyFrame })
    frame.close()
  }
  const tick = () => {
    if (stopped) return false
    try {
      grab()
    } catch (e) {
      stop()
      onError(e)
      return false
    }
    return true
  }
  const schedule = () => preview.requestVideoFrameCallback
    ? preview.requestVideoFrameCallback(() => tick() && schedule())
    : setTimeout(() => tick() && schedule(), 33)
  try {
    // В скрытой вкладке requestVideoFrameCallback замирает. Камера берёт кадры по таймеру, как экран.
    ticker = new Worker('tick.js')
    ticker.onmessage = () => { if (screen || document.hidden) tick() }
    ticker.onerror = () => {
      if (stopped) return
      stop()
      onError(new Error('не работает таймер видео'))
    }
    ticker.postMessage(screen ? SCREEN_FRAME_MS : CAMERA_HIDDEN_FRAME_MS)
    if (!screen) schedule()
    return stop
  } catch (e) {
    stop()
    throw e
  }
}

const worklets = new WeakMap()

export async function startMicrophone ({ context, deviceId, send, busy, onError }) {
  const media = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, ...(deviceId ? { deviceId: { exact: deviceId } } : {}) }
  })
  let encoder, source, tap
  const stop = () => {
    media.getTracks().forEach((t) => t.stop())
    if (tap) tap.port.onmessage = null
    source?.disconnect()
    tap?.disconnect()
    if (encoder && encoder.state !== 'closed') encoder.close()
  }
  try {
    media.getTracks()[0].onended = () => { stop(); onError(new Error('микрофон отключился')) }
    // Время захвата берётся из своей очереди: временная метка куска у кодера звука в Firefox
    // расходится с меткой входа (прототип p2p-u4s.1).
    const captured = []
    encoder = new AudioEncoder({
      output: (chunk) => {
        const at = captured.shift() ?? Date.now()
        if (chunk.byteLength > AUDIO_MAX) return
        const data = new Uint8Array(chunk.byteLength)
        chunk.copyTo(data)
        send(KIND_AUDIO, true, at, data)
      },
      error: (e) => { stop(); onError(e) }
    })
    encoder.configure({ codec: 'opus', sampleRate: context.sampleRate, numberOfChannels: 1, bitrate: AUDIO_BITRATE })
    if (!worklets.has(context)) worklets.set(context, context.audioWorklet.addModule('worklet.js'))
    await worklets.get(context)
    tap = new AudioWorkletNode(context, 'tap')
    tap.port.onmessage = ({ data }) => {
      if (encoder.state !== 'configured' || busy()) return
      const at = Date.now() - 20
      captured.push(at)
      const samples = new AudioData({
        format: 'f32-planar',
        sampleRate: context.sampleRate,
        numberOfChannels: 1,
        numberOfFrames: data.length,
        timestamp: at * 1000,
        data
      })
      encoder.encode(samples)
      samples.close()
    }
    source = context.createMediaStreamSource(media)
    source.connect(tap)
    // Узел без выхода к динамикам браузер может не считать; сам tap звука не отдаёт.
    tap.connect(context.destination)
  } catch (e) {
    stop()
    throw e
  }
  return stop
}

// Медиа чужого Спикера в его плитке: canvas и уровень звука.
export class RemoteSpeaker {
  #context
  #video
  #audio
  #needKey = true
  #playAt = 0
  #lastVideo = 0
  #chunks = 0
  #failed = false
  #onError
  #own = []

  constructor (context, tile, number, onError) {
    this.#context = context
    // Об ошибке декодера сообщается один раз: чужие куски не должны забить журнал.
    this.#onError = (e) => {
      if (!this.#failed) onError(e)
      this.#failed = true
    }
    this.element = tile
    this.canvas = document.createElement('canvas')
    this.canvas.width = 640
    this.canvas.height = 360
    const off = document.createElement('span')
    off.className = 'off'
    off.textContent = 'камера выключена'
    this.meter = document.createElement('meter')
    this.meter.max = 1
    this.meter.value = 0
    this.meter.setAttribute('aria-label', `уровень звука Спикера ${number}`)
    this.#own = [this.canvas, off, this.meter]
    tile.classList.add('speaker', 'no-video')
    tile.prepend(this.canvas)
    tile.querySelector('.nameplate').append(off, this.meter)
  }

  video ({ key, screen, data }) {
    // Негодный ключевой кадр выбрасывается вместе с дельта-кадрами до следующего годного.
    if (!vp8Fits(key, data)) { this.#needKey = true; return }
    this.element.classList.toggle('screen', screen)
    if (!this.#video || this.#video.state === 'closed') {
      this.#video = new VideoDecoder({
        output: (frame) => {
          if (this.canvas.width !== frame.displayWidth || this.canvas.height !== frame.displayHeight) {
            this.canvas.width = frame.displayWidth
            this.canvas.height = frame.displayHeight
          }
          this.canvas.getContext('2d').drawImage(frame, 0, 0)
          frame.close()
          this.#lastVideo = Date.now()
          this.element.classList.remove('no-video')
        },
        error: (e) => { this.#needKey = true; this.#onError(e) }
      })
      this.#video.configure({ codec: 'vp8', optimizeForLatency: true })
      this.#needKey = true
    }
    // Отставший декодер пропускает кадры до следующего ключевого.
    if (this.#video.decodeQueueSize > 30) this.#needKey = true
    if (this.#needKey && !key) return
    this.#needKey = false
    // Время захвата чужое (NaN бросает исключение), а странице нужен только порядок.
    try {
      this.#video.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: ++this.#chunks, data }))
    } catch (e) {
      // Кусок с ложным флагом ключевого кадра бросает исключение сразу, мимо error декодера.
      this.#needKey = true
      this.#onError(e)
    }
  }

  audio ({ data }) {
    if (!this.#audio || this.#audio.state === 'closed') {
      this.#audio = new AudioDecoder({
        output: (samples) => this.#play(samples),
        error: (e) => this.#onError(e)
      })
      this.#audio.configure({ codec: 'opus', sampleRate: 48_000, numberOfChannels: 1 })
    }
    try {
      this.#audio.decode(new EncodedAudioChunk({ type: 'key', timestamp: ++this.#chunks, data }))
    } catch (e) {
      this.#onError(e)
    }
  }

  #play (samples) {
    const buffer = this.#context.createBuffer(1, samples.numberOfFrames, samples.sampleRate)
    const pcm = buffer.getChannelData(0)
    samples.copyTo(pcm, { planeIndex: 0, format: 'f32-planar' })
    samples.close()
    let peak = 0
    for (const v of pcm) peak = Math.max(peak, Math.abs(v))
    this.meter.value = Math.max(Math.min(peak, 1), this.meter.value * 0.8)
    const now = this.#context.currentTime
    // Запас против неровной сети; при отставании больше 0,5 с кусок пропускается.
    if (this.#playAt < now) this.#playAt = now + 0.06
    if (this.#playAt > now + 0.5) return
    const source = this.#context.createBufferSource()
    source.buffer = buffer
    source.connect(this.#context.destination)
    source.start(this.#playAt)
    this.#playAt += buffer.duration
  }

  // Хост не сообщает о выключенной камере: плитка гаснет, когда кадров нет 3 с.
  check () {
    if (Date.now() - this.#lastVideo > 3000 && !this.element.classList.contains('no-video')) {
      this.element.classList.add('no-video')
      this.element.classList.remove('screen')
      this.canvas.getContext('2d').clearRect(0, 0, this.canvas.width, this.canvas.height)
    }
    this.element.classList.toggle('talk', this.meter.value > 0.05)
    this.meter.value = this.meter.value < 0.01 ? 0 : this.meter.value * 0.5
  }

  close () {
    for (const decoder of [this.#video, this.#audio]) {
      if (decoder && decoder.state !== 'closed') decoder.close()
    }
    this.#own.forEach((e) => e.remove())
    this.element.classList.remove('speaker', 'no-video', 'screen', 'talk')
  }
}
