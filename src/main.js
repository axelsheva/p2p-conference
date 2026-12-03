// Страница «Конференция». Ключ спикера живёт только во фрагменте адреса и в памяти вкладки:
// origin *.github.io общий для всех Pages аккаунта, поэтому ни хранилищ, ни cookie.
// Всё чужое выводится через textContent.
import { messages, openStream, request } from './net.js'
import {
  KIND_VIDEO, UPLOAD_REFUSAL, createMessage, endMessage, endText, joinMessage, listMessage, makeLink,
  mediaMessage, parseHostAddr, parseLink, refusalText
} from './protocol.js'
import { RemoteSpeaker, startCamera, startMicrophone } from './media.js'

// Столько страница ждёт ответа на «войти».
const JOIN_MS = 15_000
// Участников в Конференции 6: больше плиток Хост прислать не может, чужой Хост — пробует.
const SPEAKERS_MAX = 6

const $ = (id) => document.getElementById(id)

function log (text, error = false) {
  const item = document.createElement('li')
  item.textContent = text
  if (error) item.className = 'error'
  $('log').append(item)
  while ($('log').children.length > 20) $('log').firstChild.remove()
}
const fail = (text) => log(text, true)
const reason = (e) => e?.message || e?.name || String(e)

async function entryNode () {
  const response = await fetch('config.json', { cache: 'no-cache' })
  if (!response.ok) throw new Error(`config.json: HTTP ${response.status}`)
  return parseHostAddr((await response.json()).entryNode)
}

// Адреса Хостов: вписанный вручную или список входного Узла.
async function findHosts (manual) {
  if (manual) {
    const host = parseHostAddr(manual)
    if (!host) throw new Error('неверный адрес Хоста: нужен /ip4/…/udp/…/webrtc-direct/certhash/…/p2p/…')
    return [{ addrs: [host.addr] }]
  }
  const entry = await entryNode()
  if (!entry) throw new Error('адрес входного Узла ещё не настроен: впишите адрес Хоста конференции')
  log('Спрашиваю входной Узел о Хостах конференции…')
  let reply
  try {
    reply = await request(entry.addr, listMessage())
  } catch (e) {
    throw new Error(`нет связи с входным Узлом (${reason(e)}): впишите адрес Хоста конференции`)
  }
  if (reply.type !== 'hosts' || !reply.hosts.length) throw new Error('входной Узел не знает ни одного Хоста конференции')
  return reply.hosts
}

async function create () {
  const hosts = await findHosts($('manual').value.trim())
  for (const host of hosts) {
    for (const addr of host.addrs) {
      log(`Соединяюсь с Хостом ${addr}`)
      let reply
      try {
        reply = await request(addr, createMessage())
      } catch (e) {
        fail(`Нет связи с Хостом: ${reason(e)}`)
        if (e.connected) break
        continue
      }
      if (reply.type === 'created') {
        location.hash = new URL(makeLink(location.href, addr, reply.id, reply.key)).hash
        return
      }
      fail(`Хост отказал: ${reply.type === 'refused' ? refusalText(reply.code) : 'неожиданный ответ'}`)
      // Другой адрес того же Хоста ответит так же.
      break
    }
  }
  throw new Error('ни один Хост не создал Конференцию')
}

function room ({ host, id, key }) {
  $('room').hidden = false
  $('host').textContent = host
  $('join').textContent = key ? 'Войти Спикером' : 'Смотреть и слушать'
  if (key) {
    $('links').hidden = false
    $('viewer-link').value = makeLink(location.href, host, id)
    $('speaker-link').value = makeLink(location.href, host, id, key)
    // «Кончить» идёт отдельным потоком и работает, и когда все места в Конференции заняты.
    $('end').hidden = false
  }

  let context, stream, answer
  const speakers = new Map()

  const send = (kind, keyFrame, time, data) => {
    if (stream?.status !== 'open') return
    try {
      stream.send(mediaMessage(kind, keyFrame, time, data))
    } catch (e) {
      fail(`${kind === KIND_VIDEO ? 'Видео' : 'Звук'} не отправлено: ${reason(e)}`)
      stream.abort(e)
    }
  }

  // Кнопка включает и выключает устройство. start() возвращает функцию остановки.
  const toggle = (button, on, off, start) => {
    let stop, attempt = 0
    const set = (value) => {
      stop = value
      button.setAttribute('aria-pressed', String(Boolean(value)))
      button.textContent = value ? off : on
    }
    button.onclick = async () => {
      if (stop) {
        stop()
        set()
        return
      }
      button.disabled = true
      const mine = ++attempt
      try {
        const started = await start(() => set())
        // Пока браузер спрашивал разрешение, участник мог выйти.
        if (mine === attempt) set(started)
        else started()
      } catch (e) {
        if (mine === attempt) fail(`${on}: не получилось (${reason(e)})`)
      }
      if (mine === attempt) button.disabled = false
    }
    return () => {
      attempt++
      stop?.()
      set()
      button.disabled = false
    }
  }

  const stopCamera = toggle($('camera'), 'Включить камеру', 'Выключить камеру', (stopped) =>
    startCamera($('preview'), send, () => stream?.writableNeedsDrain, (e) => {
      stopped()
      fail(`Камера остановлена: ${reason(e)}`)
    }))
  const stopMicrophone = toggle($('microphone'), 'Включить микрофон', 'Выключить микрофон', (stopped) =>
    startMicrophone(context, send, (e) => {
      stopped()
      fail(`Микрофон остановлен: ${reason(e)}`)
    }))

  const speaker = (number) => {
    let one = speakers.get(number)
    if (!one && speakers.size < SPEAKERS_MAX) {
      one = new RemoteSpeaker(context, number, (e) => fail(`Не удалось декодировать Спикера ${number}: ${reason(e)}`))
      speakers.set(number, one)
      $('speakers').append(one.element)
    }
    return one
  }
  setInterval(() => speakers.forEach((s) => s.check()), 1000)

  const leave = () => {
    clearTimeout(answer)
    stopCamera()
    stopMicrophone()
    $('controls').hidden = true
    speakers.forEach((s) => s.close())
    speakers.clear()
    context?.close()
    context = stream = undefined
    $('join').hidden = false
    $('join').disabled = false
  }

  const participate = async () => {
    // AudioContext создаётся, пока действует жест пользователя: иначе браузер не даст звука.
    context = new AudioContext()
    await context.resume()
    log('Соединяюсь с Хостом конференции…')
    stream = await openStream(host)
    stream.send(joinMessage(id, key))
    const silent = stream
    answer = setTimeout(() => silent.abort(new Error('Хост не ответил')), JOIN_MS)
    let joined = false
    for await (const message of messages(stream)) {
      switch (message.type) {
        case 'joined':
          clearTimeout(answer)
          joined = true
          log(message.speaker ? 'Вы в Конференции: Спикер' : 'Вы в Конференции: Зритель конференции')
          $('join').hidden = true
          $('controls').hidden = !message.speaker
          break
        case 'refused':
          if (joined && message.code === UPLOAD_REFUSAL) {
            fail('Хост не принял ваше видео: предел отдачи Хоста. Звук работает.')
            break
          }
          fail(`Хост отказал: ${refusalText(message.code)}`)
          return
        case 'media': {
          const from = speaker(message.number)
          if (message.kind === KIND_VIDEO) from?.video(message)
          else from?.audio(message)
          break
        }
        case 'left':
          speakers.get(message.number)?.close()
          speakers.delete(message.number)
          break
        case 'ended':
          fail(`Конференция закончена: ${endText(message.code)}`)
          return
      }
    }
    fail('Соединение с Хостом закрыто')
  }

  $('join').onclick = async () => {
    $('join').disabled = true
    try {
      await participate()
    } catch (e) {
      fail(`Ошибка соединения с Хостом: ${reason(e)}`)
    }
    stream?.close().catch(() => {})
    leave()
  }

  $('end').onclick = async () => {
    if (!confirm('Закончить Конференцию для всех участников?')) return
    try {
      const reply = await request(host, endMessage(id, key))
      if (reply.type === 'refused') fail(`Хост отказал: ${refusalText(reply.code)}`)
      else if (reply.type === 'ended') log('Хост закончил Конференцию по вашей команде')
    } catch (e) {
      fail(`Не удалось закончить Конференцию: ${reason(e)}`)
    }
  }
}

function start () {
  window.addEventListener('hashchange', () => location.reload())
  window.addEventListener('unhandledrejection', (e) => fail(`Ошибка: ${reason(e.reason)}`))
  for (const button of document.querySelectorAll('[data-copy]')) {
    button.onclick = () => navigator.clipboard.writeText($(button.dataset.copy).value)
      .then(() => log('Ссылка скопирована'), () => fail('Не удалось скопировать: скопируйте ссылку вручную'))
  }

  const missing = ['RTCPeerConnection', 'VideoDecoder', 'AudioDecoder', 'AudioWorkletNode'].filter((n) => !(n in window))
  if (missing.length) {
    fail(`Этот браузер не поддерживается: нет ${missing.join(', ')}. Страница должна открываться по https.`)
    return
  }
  const link = parseLink(location.hash)
  if (link?.error) {
    fail(`Неверная ссылка: ${link.error}`)
  } else if (link) {
    room(link)
  } else {
    $('create').hidden = false
    $('create-button').onclick = async () => {
      $('create-button').disabled = true
      try {
        await create()
      } catch (e) {
        fail(`Конференция не создана: ${reason(e)}`)
        $('create-button').disabled = false
      }
    }
  }
}

start()
