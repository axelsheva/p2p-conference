// Страница «Конференция». Ключ спикера и имя участника живут только в памяти вкладки (ключ ещё
// во фрагменте адреса): origin *.github.io общий для всех Pages аккаунта, поэтому ни хранилищ,
// ни cookie. Всё чужое выводится через textContent.
import { messages, openStream, request } from './net.js'
import {
  KIND_VIDEO, UPLOAD_REFUSAL, RateLimit, chatMessage, createMessage, endMessage, endText, hideMessage,
  joinMessage, listMessage, makeLink, mediaMessage, nameMessage, parseHostAddr, parseLink, refusalText
} from './protocol.js'
import { RemoteSpeaker, startCamera, startMicrophone, startScreen } from './media.js'
import { addMessage, clearChat, removeMessages, shownName, showChat } from './chat.js'
import { $, badge, dismiss, element, icon, log, notice } from './ui.js'

// Столько страница ждёт ответа на «войти».
const JOIN_MS = 15_000
// Новый Хост шлёт «участник» о новичке сразу после JOINED: если его нет, Хост старый.
const SIGNAL_MS = 3000
// Участников в Конференции 6: больше плиток Хост прислать не может, чужой Хост — пробует.
const PARTICIPANTS_MAX = 6
const SLOW = 'Не чаще 1 сообщения в секунду: подождите.'
// Эхо чата — единственный знак, что Хост не потерял сообщение (ADR 0005).
const ECHO_MS = 5000
const UNSUPPORTED = 'Хост не поддерживает чат и экран'
// Адрес из своей сети: Chrome спрашивает разрешение на доступ к ней.
const LOCAL = /^\/ip4\/(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)|^\/ip6\/(::1\/|f[cd]|fe80)/i
const LAN = 'Chrome просит доступ к локальной сети'

const fail = (text, title = 'Не получилось') => notice('error', title, text)
const reason = (e) => e?.message || e?.name || String(e)
const goHome = () => location.assign(location.pathname)
const wide = () => matchMedia('(min-width: 900px)').matches

async function warnLocalNetwork (addr) {
  if (!LOCAL.test(addr)) return
  try {
    const status = await navigator.permissions.query({ name: 'local-network-access' })
    if (status.state !== 'prompt') return
  } catch {
    return
  }
  notice('warn', LAN, 'Хост в вашей сети. Нажмите «Разрешить» в окне браузера, иначе соединения не будет.')
}

async function entryNode () {
  const response = await fetch('config.json', { cache: 'no-cache' })
  if (!response.ok) throw new Error(`config.json: HTTP ${response.status}`)
  return parseHostAddr((await response.json()).entryNode)
}

// Ошибка с заголовком своей плашки.
const stateError = (state, text) => Object.assign(new Error(text), { state })

// Адреса Хостов: вписанный вручную или список входного Узла.
async function findHosts (manual) {
  if (manual) {
    const host = parseHostAddr(manual)
    if (!host) throw stateError('Неверный адрес Хоста', 'неверный адрес Хоста: нужен /ip4/…/udp/…/webrtc-direct/certhash/…/p2p/…')
    return [{ addrs: [host.addr] }]
  }
  const entry = await entryNode()
  if (!entry) throw stateError('Хостов не найдено', 'адрес входного Узла ещё не настроен: впишите адрес Хоста конференции')
  log('Спрашиваю входной Узел о Хостах конференции…')
  let reply
  try {
    await warnLocalNetwork(entry.addr)
    reply = await request(entry.addr, listMessage())
    dismiss(LAN)
  } catch (e) {
    throw stateError('Хостов не найдено', `нет связи с входным Узлом (${reason(e)}): впишите адрес Хоста конференции`)
  }
  if (reply.type !== 'hosts' || !reply.hosts.length) throw stateError('Хостов не найдено', 'входной Узел не знает ни одного Хоста конференции')
  return reply.hosts
}

async function create () {
  const hosts = await findHosts($('manual').value.trim())
  for (const host of hosts) {
    for (const addr of host.addrs) {
      log(`Соединяюсь с Хостом ${addr}`)
      let reply
      try {
        await warnLocalNetwork(addr)
        reply = await request(addr, createMessage())
        dismiss(LAN)
      } catch (e) {
        fail(`Нет связи с Хостом: ${reason(e)}`, 'Нет связи с Хостом')
        if (e.connected) break
        continue
      }
      if (reply.type === 'created') {
        location.hash = new URL(makeLink(location.href, addr, reply.id, reply.key)).hash
        return
      }
      fail(`Хост отказал: ${reply.type === 'refused' ? refusalText(reply.code) : 'неожиданный ответ'}`, 'Хост отказал')
      // Другой адрес того же Хоста ответит так же.
      break
    }
  }
  throw new Error('ни один Хост не создал Конференцию')
}

// Кнопка включает и выключает устройство. start() возвращает функцию остановки.
function toggle (button, on, off, start) {
  let stop, attempt = 0
  const set = (value) => {
    stop = value
    button.setAttribute('aria-pressed', String(Boolean(value)))
    button.setAttribute('aria-label', value ? off : on)
    button.title = value ? off : on
  }
  const turnOn = async () => {
    if (stop) return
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
  const turnOff = () => {
    attempt++
    stop?.()
    set()
    button.disabled = false
  }
  button.onclick = () => stop ? turnOff() : turnOn()
  set()
  return { turnOn, turnOff, on: () => Boolean(stop) }
}

function room ({ host, id, key }) {
  const speaker = Boolean(key)
  let context, stream, answer, probe, me, nameTimer, limit
  let joined = false
  // Хост прислал «участник» о нас: он знает имена, чат и экран.
  let signal = false
  let ended = false
  let leaving = false
  let linksOpen = false
  let name = ''
  let quality = '720p'
  const devices = { camera: '', microphone: '', sink: '' }
  const participants = new Map()
  const tiles = new Map()
  // Отправленные сообщения чата без эха: { text, timer }.
  const unconfirmed = []

  const audio = () => {
    context ??= new AudioContext()
    if (devices.sink) context.setSinkId(devices.sink).catch((e) => fail(`Динамик не выбран: ${reason(e)}`))
    return context
  }

  const display = (number) => participants.has(number)
    ? shownName(participants.get(number).name, number)
    : `Спикер ${number}`

  const render = () => {
    const room = $('room')
    room.classList.toggle('joined', joined)
    $('lobby').hidden = joined || ended
    $('stage').hidden = !joined
    $('bar').hidden = ended
    $('preview-box').hidden = !speaker
    $('controls').hidden = !speaker
    $('source').hidden = !(joined && speaker && signal && navigator.mediaDevices?.getDisplayMedia)
    $('no-screen').hidden = !(joined && speaker && signal && !navigator.mediaDevices?.getDisplayMedia)
    $('chat-toggle').hidden = !(joined && signal)
    $('leave').hidden = !joined
    $('invite').hidden = !(joined && speaker)
    $('links').hidden = !speaker || ended || (joined && !linksOpen)
    $('end').hidden = !speaker
    $('end-links').hidden = !(speaker && joined)
    $('viewer-note').hidden = !(joined && !speaker)
    $('page-note').textContent = speaker
      ? 'Публичная · Хост видит видео, звук и чат'
      : joined ? 'Вы — Зритель конференции' : 'Публичная · без сквозного шифрования'
    $('count').hidden = !(joined && signal)
    $('count').textContent = `${participants.size} из ${PARTICIPANTS_MAX}`
  }

  const send = (kind, keyFrame, time, data, screen) => {
    // После «Выйти» поток закрывается, но status ещё 'open', а запись в него бросает исключение.
    if (!joined || stream?.writeStatus !== 'writable') return
    try {
      stream.send(mediaMessage(kind, keyFrame, time, data, screen))
    } catch (e) {
      fail(`${kind === KIND_VIDEO ? 'Видео' : 'Звук'} не отправлено: ${reason(e)}`)
      stream.abort(e)
    }
  }

  // «Имя», «чат» и «скрыть»: только Хосту, который их знает, и не чаще его предела.
  const control = (bytes) => {
    if (!signal || stream?.writeStatus !== 'writable') return false
    if (!limit.take()) {
      $('chat-hint').textContent = SLOW
      return false
    }
    stream.send(bytes)
    $('chat-hint').textContent = ''
    return true
  }
  const sendName = () => {
    clearTimeout(nameTimer)
    if (!control(nameMessage(name)) && signal) nameTimer = setTimeout(sendName, 1000)
  }

  const capture = {
    preview: $('preview'),
    send,
    busy: () => stream?.writableNeedsDrain,
    quality: () => quality
  }
  const camera = toggle($('camera'), 'Включить камеру', 'Выключить камеру', (stopped) => {
    endScreen(false)
    return startCamera({
      ...capture,
      deviceId: devices.camera,
      onError: (e) => {
        stopped()
        fail(`Камера остановлена: ${reason(e)}`)
      }
    })
  })
  const microphone = toggle($('microphone'), 'Включить микрофон', 'Выключить микрофон', (stopped) =>
    startMicrophone({
      context: audio(),
      deviceId: devices.microphone,
      send,
      busy: capture.busy,
      onError: (e) => {
        stopped()
        fail(`Микрофон остановлен: ${reason(e)}`)
      }
    }))

  // Экран идёт вместо камеры. cameraBefore — вернуть камеру, когда показ кончится.
  let screen, cameraBefore = false, screenAttempt = 0
  const showSource = () => {
    $('source-screen').setAttribute('aria-pressed', String(Boolean(screen)))
    $('source-camera').setAttribute('aria-pressed', String(!screen))
    $('screen-banner').hidden = !screen
    $('preview').closest('.tile')?.classList.toggle('screen', Boolean(screen))
  }
  function endScreen (resume = true) {
    screenAttempt++
    const was = cameraBefore
    cameraBefore = false
    screen?.()
    screen = undefined
    showSource()
    if (resume && was) camera.turnOn()
  }
  $('source-camera').onclick = () => endScreen()
  $('stop-screen').onclick = () => endScreen()
  $('source-screen').onclick = async () => {
    if (screen) return
    // Пока открыто окно выбора, второе нажатие забыло бы про камеру.
    $('source-screen').disabled = true
    const before = camera.on()
    camera.turnOff()
    cameraBefore = before
    const mine = ++screenAttempt
    try {
      const stop = await startScreen({
        ...capture,
        onError: (e) => {
          endScreen()
          if (e) fail(`Показ экрана остановлен: ${reason(e)}`)
        }
      })
      if (mine !== screenAttempt) return stop()
      screen = stop
      showSource()
    } catch (e) {
      if (mine !== screenAttempt) return
      // NotAllowedError — участник сам закрыл окно выбора.
      if (e.name !== 'NotAllowedError') fail(`Не удалось показать экран: ${reason(e)}`)
      endScreen()
    } finally {
      $('source-screen').disabled = false
    }
  }

  const stopDevices = () => {
    camera.turnOff()
    microphone.turnOff()
    endScreen(false)
  }

  const tile = (number) => {
    let one = tiles.get(number)
    if (one) return one
    const figure = element('figure', number === me ? 'tile me' : 'tile')
    figure.dataset.number = number
    const caption = element('figcaption', 'nameplate')
    caption.append(element('span', 'label'))
    figure.append(element('div', 'avatar'), caption)
    one = { element: figure, media: null }
    tiles.set(number, one)
    $('speakers').append(figure)
    return one
  }
  const label = (number) => {
    const one = tiles.get(number)
    if (!one) return
    const info = participants.get(number)
    // Старый Хост не называет участников: о себе известно только «вы».
    const who = number === me && !info ? 'Вы' : display(number)
    one.element.querySelector('.avatar').textContent = who.slice(0, 1).toUpperCase()
    const parts = [element('span', 'who', number === me && info ? `${who} (вы)` : who)]
    if (info) parts.push(badge(info.speaker), element('span', 'num', `#${number}`))
    if (info?.hidden) {
      const mark = icon('hidden')
      mark.setAttribute('role', 'img')
      mark.setAttribute('aria-label', 'Сообщения скрыты Спикером')
      mark.removeAttribute('aria-hidden')
      parts.push(mark)
    }
    one.element.querySelector('.label').replaceChildren(...parts)
  }

  const media = (number) => {
    const known = tiles.get(number)
    if (known?.media) return known.media
    if ([...tiles.values()].filter((t) => t.media).length >= PARTICIPANTS_MAX) return
    const one = tile(number)
    one.media = new RemoteSpeaker(audio(), one.element, number, (e) => fail(`Не удалось декодировать Спикера ${number}: ${reason(e)}`))
    label(number)
    return one.media
  }
  setInterval(() => tiles.forEach((t) => t.media?.check()), 1000)

  const unsupported = () => {
    clearTimeout(probe)
    probe = undefined
    notice('warn', UNSUPPORTED, 'Звонок работает как раньше: видео и звук. Имён, чата и показа экрана у этого Хоста нет.')
  }

  const participant = (message) => {
    const { number } = message
    if (!participants.has(number) && participants.size >= PARTICIPANTS_MAX) return
    const first = !signal && number === me
    if (first) {
      signal = true
      clearTimeout(probe)
      dismiss(UNSUPPORTED)
      showChat(wide())
    }
    participants.set(number, { ...participants.get(number), speaker: message.speaker, name: message.name })
    tile(number)
    label(number)
    render()
    if (first && name) sendName()
  }

  const hide = (number) => control(hideMessage(number))

  const chat = (message) => {
    const { number } = message
    if (number === me) {
      const at = unconfirmed.findIndex((sent) => sent.text === message.text)
      if (at >= 0) clearTimeout(unconfirmed.splice(at, 1)[0].timer)
    }
    // Хост не пересылает скрытого, но чужой Хост может.
    if (participants.get(number)?.hidden) return
    addMessage({
      number,
      speaker: message.speaker,
      name: shownName(participants.get(number)?.name, number),
      text: message.text,
      mine: number === me,
      onHide: speaker && number !== me ? hide : undefined
    })
  }

  const hidden = (number) => {
    // Свои сообщения скрытый участник видит дальше (ADR 0005, «Скрыть»).
    if (number === me) {
      $('chat-hidden').hidden = false
      return
    }
    const info = participants.get(number)
    if (info) info.hidden = true
    label(number)
    if ([...$('messages').children].some((m) => m.dataset.number === String(number))) removeMessages(number)
    if (speaker) {
      notice('info', 'Сообщения участника скрыты', `Хост больше не пересылает сообщения участника #${number}. Если он войдёт снова, это новый участник.`)
    }
  }

  const left = (number) => {
    // В своей плитке лежит своё видео: LEFT о себе чужой Хост шлёт зря.
    if (number === me) return
    const one = tiles.get(number)
    one?.media?.close()
    one?.element.remove()
    tiles.delete(number)
    participants.delete(number)
    render()
  }

  const leave = () => {
    clearTimeout(answer)
    clearTimeout(probe)
    clearTimeout(nameTimer)
    unconfirmed.splice(0).forEach((sent) => clearTimeout(sent.timer))
    stopDevices()
    // Плитка со своим видео уходит: video возвращается на экран входа.
    $('preview-box').prepend($('preview'))
    tiles.forEach((t) => t.media?.close())
    tiles.clear()
    participants.clear()
    $('speakers').textContent = ''
    context?.close()
    context = stream = me = probe = undefined
    joined = signal = leaving = linksOpen = false
    clearChat()
    dismiss(UNSUPPORTED)
    $('join').disabled = false
    render()
  }

  const finish = (text) => {
    ended = true
    // Из экрана входа сюда приходят с включёнными устройствами, а кнопки уходят.
    stopDevices()
    notice('info', 'Конференция закончилась', text, 'Создать новую', goHome)
    render()
  }

  const participate = async () => {
    // AudioContext создаётся, пока действует жест пользователя: иначе браузер не даст звука.
    await audio().resume()
    log('Соединяюсь с Хостом конференции…')
    await warnLocalNetwork(host)
    stream = await openStream(host)
    dismiss(LAN)
    limit = new RateLimit()
    stream.send(joinMessage(id, key))
    const silent = stream
    answer = setTimeout(() => silent.abort(new Error('Хост не ответил')), JOIN_MS)
    for await (const message of messages(stream)) {
      switch (message.type) {
        case 'joined':
          if (joined) break
          clearTimeout(answer)
          joined = true
          me = message.number
          log(message.speaker ? 'Вы в Конференции: Спикер' : 'Вы в Конференции: Зритель конференции')
          tile(me).element.prepend($('preview'))
          label(me)
          probe = setTimeout(unsupported, SIGNAL_MS)
          render()
          break
        case 'refused':
          if (joined && message.code === UPLOAD_REFUSAL) {
            notice('warn', 'Видео идёт с перебоями. Звук работает', 'Хост не принял ваше видео: предел отдачи Хоста. Звук работает.')
            break
          }
          fail(`Хост отказал: ${refusalText(message.code, true)}`, message.code === 3 ? 'Нет свободных мест' : 'Хост отказал')
          return
        case 'media': {
          if (message.number === me) break
          if (!signal && probe !== undefined) unsupported()
          const from = media(message.number)
          if (message.kind === KIND_VIDEO) from?.video(message)
          else from?.audio(message)
          break
        }
        case 'participant':
          if (joined) participant(message)
          break
        case 'chat':
          if (signal) chat(message)
          break
        case 'hidden':
          if (signal) hidden(message.number)
          break
        case 'left':
          left(message.number)
          break
        case 'ended':
          finish(`Конференция закончена: ${endText(message.code)}`)
          return
      }
    }
    if (!leaving) notice('error', 'Нет связи с Хостом', 'Соединение с Хостом закрыто', 'Повторить', () => $('join').click())
  }

  $('join').onclick = async () => {
    $('join').disabled = true
    name = $('name').value.trim()
    try {
      await participate()
    } catch (e) {
      if (!leaving) {
        const title = reason(e) === 'Хост не ответил' ? 'Хост не ответил за 15 с' : 'Нет связи с Хостом'
        notice('error', title, `Ошибка соединения с Хостом: ${reason(e)}`, 'Повторить', () => $('join').click())
      }
    }
    if (leaving) log('Вы вышли из Конференции')
    dismiss(LAN)
    stream?.close().catch(() => {})
    leave()
  }

  // Конец своей записи значит уход (ADR 0005): Хост закрывает поток в ответ.
  $('leave').onclick = () => {
    const current = stream
    leaving = true
    current?.close().catch(() => {})
    setTimeout(() => current?.status === 'open' && current.abort(new Error('выход')), 2000)
  }

  $('end').onclick = $('end-links').onclick = () => $('confirm-end').showModal()
  $('confirm-end-no').onclick = () => $('confirm-end').close()
  $('confirm-end-yes').onclick = async () => {
    $('confirm-end').close()
    try {
      const reply = await request(host, endMessage(id, key))
      if (reply.type === 'refused') fail(`Хост отказал: ${refusalText(reply.code)}`, 'Хост отказал')
      else if (reply.type === 'ended') {
        log('Хост закончил Конференцию по вашей команде')
        // Участника об этом известит его поток.
        if (!joined) finish(`Конференция закончена: ${endText(reply.code)}`)
      }
    } catch (e) {
      fail(`Не удалось закончить Конференцию: ${reason(e)}`, 'Нет связи с Хостом')
    }
  }

  $('chat-toggle').onclick = () => {
    linksOpen = false
    showChat($('chat').hidden)
    render()
  }
  $('chat-close').onclick = () => showChat(false)
  $('invite').onclick = () => {
    linksOpen = !linksOpen
    if (linksOpen) showChat(false)
    render()
  }
  $('links-close').onclick = () => {
    linksOpen = false
    render()
  }
  $('chat-form').onsubmit = (event) => {
    event.preventDefault()
    const text = $('chat-text').value.trim()
    if (!text) return
    const bytes = chatMessage(text)
    if (!bytes) {
      $('chat-hint').textContent = 'Сообщение длиннее 1000 байтов (около 500 русских букв): сократите.'
    } else if (control(bytes)) {
      $('chat-text').value = ''
      const sent = { text }
      sent.timer = setTimeout(() => {
        unconfirmed.splice(unconfirmed.indexOf(sent), 1)
        $('chat-hint').textContent = 'Хост не подтвердил сообщение: отправьте ещё раз.'
        if (!$('chat-text').value) $('chat-text').value = text
      }, ECHO_MS)
      unconfirmed.push(sent)
    }
  }

  settings({
    speaker,
    devices,
    current: () => ({ name: joined ? name : $('name').value.trim(), quality }),
    apply: async (next) => {
      quality = next.quality
      if (next.name !== (joined ? name : $('name').value.trim())) {
        name = next.name
        $('name').value = name
        if (joined && signal) sendName()
      }
      for (const [kind, device] of [['camera', camera], ['microphone', microphone]]) {
        if (next[kind] !== undefined && next[kind] !== devices[kind]) {
          devices[kind] = next[kind]
          if (device.on()) {
            device.turnOff()
            await device.turnOn()
          }
        }
      }
      if (next.sink !== undefined && next.sink !== devices.sink) {
        devices.sink = next.sink
        await context?.setSinkId(next.sink).catch((e) => fail(`Динамик не выбран: ${reason(e)}`))
      }
    }
  })

  $('room').hidden = false
  $('host').textContent = host
  $('room-id').hidden = false
  $('room-id').textContent = `${id.slice(0, 4)}…${id.slice(-4)}`
  $('role-badge').textContent = speaker ? 'Ссылка спикера' : 'Ссылка зрителя'
  $('lobby-title').textContent = speaker ? 'Готовы войти?' : 'Вход в Конференцию'
  $('lobby-text').textContent = speaker
    ? 'Камера и микрофон при входе выключены, пока вы их не включите.'
    : 'Вы сможете смотреть, слушать и писать в чат.'
  $('join').textContent = speaker ? 'Войти Спикером' : 'Смотреть и слушать'
  if (speaker) {
    $('viewer-link').value = makeLink(location.href, host, id)
    $('speaker-link').value = makeLink(location.href, host, id, key)
  }
  showSource()
  render()
}

// Окно настроек: изменения действуют по «Готово».
function settings ({ speaker, devices, current, apply }) {
  const sinks = 'setSinkId' in AudioContext.prototype
  const fill = (select, list, kind, word, chosen) => {
    const options = [new Option('По умолчанию', '')]
    list.filter((d) => d.kind === kind && d.deviceId && d.deviceId !== 'default')
      .forEach((d, i) => options.push(new Option(d.label || `${word} ${i + 1}`, d.deviceId)))
    select.replaceChildren(...options)
    select.value = chosen
  }
  $('settings-open').onclick = async () => {
    const { name, quality } = current()
    $('settings-name').value = name
    for (const radio of document.querySelectorAll('input[name=quality]')) radio.checked = radio.value === quality
    for (const row of document.querySelectorAll('[data-speaker]')) row.hidden = !speaker
    $('sink-row').hidden = !sinks
    const list = await navigator.mediaDevices?.enumerateDevices() ?? []
    fill($('settings-camera'), list, 'videoinput', 'Камера', devices.camera)
    fill($('settings-microphone'), list, 'audioinput', 'Микрофон', devices.microphone)
    fill($('settings-sink'), list, 'audiooutput', 'Динамик', devices.sink)
    $('settings').showModal()
  }
  $('settings-cancel').onclick = () => $('settings').close()
  $('settings-done').onclick = async () => {
    $('settings').close()
    await apply({
      name: $('settings-name').value.trim(),
      quality: document.querySelector('input[name=quality]:checked').value,
      camera: speaker ? $('settings-camera').value : undefined,
      microphone: speaker ? $('settings-microphone').value : undefined,
      sink: sinks ? $('settings-sink').value : undefined
    })
  }
}

async function copy (button) {
  const field = $(button.dataset.copy)
  try {
    await navigator.clipboard.writeText(field.value)
    log('Ссылка скопирована')
    button.textContent = 'Скопировано'
    setTimeout(() => { button.textContent = 'Копировать' }, 2000)
  } catch {
    field.select()
    notice('info', 'Скопировать не удалось', 'Не удалось скопировать: выделите ссылку и скопируйте вручную. Поле выделилось само.')
  }
}

function start () {
  window.addEventListener('hashchange', () => location.reload())
  window.addEventListener('unhandledrejection', (e) => fail(`Ошибка: ${reason(e.reason)}`))
  for (const button of document.querySelectorAll('[data-copy]')) button.onclick = () => copy(button)
  if (navigator.share) {
    $('share-viewer').hidden = false
    $('share-viewer').onclick = () => navigator.share({ url: $('viewer-link').value }).catch(() => {})
  }

  const missing = ['RTCPeerConnection', 'VideoDecoder', 'AudioDecoder', 'AudioWorkletNode'].filter((n) => !(n in window))
  if (missing.length) {
    fail(`Этот браузер не поддерживается: нет ${missing.join(', ')}. Страница должна открываться по https.`, 'Браузер не поддерживается')
    return
  }
  const link = parseLink(location.hash)
  if (link?.error) {
    notice('error', 'Неверная ссылка', `Неверная ссылка: ${link.error}. Попросите ссылку снова.`, 'На главную', goHome)
  } else if (link) {
    room(link)
  } else {
    $('create').hidden = false
    $('own-host').open = wide()
    const submit = async () => {
      $('create-button').disabled = true
      try {
        await create()
      } catch (e) {
        const toAddress = () => {
          $('own-host').open = true
          $('manual').focus()
        }
        const action = { 'Хостов не найдено': 'Ввести адрес Хоста', 'Неверный адрес Хоста': 'Исправить' }[e.state]
        notice('error', e.state ?? 'Конференция не создана', `Конференция не создана: ${reason(e)}`, action, toAddress)
        $('create-button').disabled = false
      }
    }
    $('create-button').onclick = submit
  }
}

start()
