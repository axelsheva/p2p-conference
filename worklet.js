// Отдаёт PCM первого канала микрофона порциями по 20 мс.
registerProcessor('tap', class extends AudioWorkletProcessor {
  buffer = new Float32Array(Math.round(sampleRate / 50))
  have = 0

  process (inputs) {
    for (const v of inputs[0][0] ?? []) {
      this.buffer[this.have++] = v
      if (this.have === this.buffer.length) {
        this.port.postMessage(this.buffer.slice())
        this.have = 0
      }
    }
    return true
  }
})
