// WebCodecs: захват камеры и микрофона Спикера, декодирование и показ чужих кусков.
import { AUDIO_MAX, KIND_AUDIO, KIND_VIDEO, VIDEO_MAX } from './protocol.js'

// Хост даёт участнику видео только с ключевого кадра, поэтому он идёт раз в 2 с.
const KEY_FRAME_MS = 2000
const VIDEO_BITRATE = 2_500_000
const AUDIO_BITRATE = 48_000

// send(kind, key, captureMs, bytes); busy() — сеть не успевает, кадр пропускается.
export async function startCamera (preview, send, busy, onError) {
  const media = await navigator.mediaDevices.getUserMedia({
    video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } }
  })
  let stopped = false
  let lastKey = 0
  let size = ''
  let encoder
  const stop = () => {
    stopped = true
    media.getTracks().forEach((t) => t.stop())
    if (encoder && encoder.state !== 'closed') encoder.close()
    // Опоздавшая попытка не гасит камеру, которая уже показана вместо неё.
    if (preview.srcObject === media) {
      preview.srcObject = null
      preview.hidden = true
    }
  }
  try {
    media.getTracks()[0].onended = () => { stop(); onError(new Error('камера отключилась')) }
    encoder = new VideoEncoder({
      output: (chunk) => {
        if (chunk.byteLength > VIDEO_MAX) {
          lastKey = 0
          return
        }
        const data = new Uint8Array(chunk.byteLength)
        chunk.copyTo(data)
        send(KIND_VIDEO, chunk.type === 'key', chunk.timestamp / 1000, data)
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
    const { videoWidth: width, videoHeight: height } = preview
    if (!width) return
    if (size !== `${width}x${height}`) {
      // Размер меняется при повороте телефона.
      size = `${width}x${height}`
      encoder.configure({ codec: 'vp8', width, height, bitrate: VIDEO_BITRATE, framerate: 30, latencyMode: 'realtime' })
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
    if (stopped) return
    try {
      grab()
    } catch (e) {
      stop()
      onError(e)
      return
    }
    schedule()
  }
  // shortcut: requestVideoFrameCallback стоит в скрытой вкладке, видео Спикера тогда замирает;
  // MediaStreamTrackProcessor есть только в Chrome.
  const schedule = () => preview.requestVideoFrameCallback
    ? preview.requestVideoFrameCallback(tick)
    : setTimeout(tick, 33)
  schedule()
  return stop
}

const worklets = new WeakMap()

export async function startMicrophone (context, send, onError) {
  const media = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } })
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
      if (encoder.state !== 'configured') return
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

// Один чужой Спикер: плитка с canvas и уровнем звука.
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

  constructor (context, number, onError) {
    this.#context = context
    // Об ошибке декодера сообщается один раз: чужие куски не должны забить журнал.
    this.#onError = (e) => {
      if (!this.#failed) onError(e)
      this.#failed = true
    }
    this.element = document.createElement('figure')
    this.element.className = 'speaker no-video'
    this.element.dataset.speaker = number
    this.canvas = document.createElement('canvas')
    this.canvas.width = 640
    this.canvas.height = 360
    const caption = document.createElement('figcaption')
    caption.textContent = `Спикер ${number}`
    const off = document.createElement('span')
    off.className = 'off'
    off.textContent = 'камера выключена'
    this.meter = document.createElement('meter')
    this.meter.max = 1
    this.meter.value = 0
    this.meter.setAttribute('aria-label', `уровень звука Спикера ${number}`)
    caption.append(' ', off, ' ', this.meter)
    this.element.append(this.canvas, caption)
  }

  video ({ key, data }) {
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
      this.canvas.getContext('2d').clearRect(0, 0, this.canvas.width, this.canvas.height)
    }
    this.meter.value = this.meter.value < 0.01 ? 0 : this.meter.value * 0.5
  }

  close () {
    for (const decoder of [this.#video, this.#audio]) {
      if (decoder && decoder.state !== 'closed') decoder.close()
    }
    this.element.remove()
  }
}
