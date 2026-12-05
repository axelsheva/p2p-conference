// Панель чата: сообщения участников, скрытие и счётчик новых.
import { $, badge, element, icon } from './ui.js'

// Чужой Хост может слать чат без конца.
const MESSAGES_MAX = 200

// Больше строк в сообщении — оно свёрнуто, пока читатель не нажмёт «Показать всё» (F-84).
export const LINES_MAX = 8

// Имя из пробелов, управляющих символов, символов нулевой ширины, невидимых заполнителей (Hangul
// filler, U+2800) ничего не показывает:
// вместо него «Гость <номер>», как для пустого имени (F-84).
export const shownName = (name, number) => /^[\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}⠀]*$/u.test(name ?? '') ? `Гость ${number}` : name

let unread = 0

export function showChat (open) {
  $('chat').hidden = !open
  $('chat-toggle').setAttribute('aria-pressed', String(open))
  if (open) count(0)
}

function count (n) {
  unread = n
  $('unread').textContent = n ? String(n) : ''
  $('unread').hidden = !n
  $('chat-toggle').setAttribute('aria-label', n ? `Чат, новых сообщений: ${n}` : 'Чат')
}

function append (item) {
  const list = $('messages')
  list.append(item)
  while (list.children.length > MESSAGES_MAX) list.firstChild.remove()
  list.scrollTop = list.scrollHeight
}

// onHide задан только у Спикера и только для чужих сообщений.
export function addMessage ({ number, speaker, name, text, mine, onHide }) {
  const item = element('li', mine ? 'msg mine' : 'msg')
  item.dataset.number = number
  const meta = element('div', 'meta')
  meta.append(element('span', 'who', mine ? `${name} (вы)` : name), badge(speaker), element('span', 'num', `#${number}`))
  if (onHide) {
    const menu = element('details', 'menu')
    const summary = element('summary')
    summary.setAttribute('aria-label', `Действия с участником #${number}`)
    summary.append(icon('more'))
    const hide = element('button', 'btn', `Скрыть сообщения участника #${number}`)
    hide.type = 'button'
    hide.onclick = () => {
      menu.open = false
      onHide(number)
    }
    menu.append(summary, hide, element('p', 'hint', 'Хост перестанет пересылать его сообщения всем, пока он в Конференции.'))
    meta.append(menu)
  }
  const body = element('div', 'text', text)
  item.append(meta, body)
  if (text.split('\n').length > LINES_MAX) {
    body.className = 'text folded'
    const more = element('button', 'btn more', 'Показать всё')
    more.type = 'button'
    more.onclick = () => {
      body.className = 'text'
      more.remove()
    }
    item.append(more)
  }
  append(item)
  if (!mine && $('chat').hidden) count(unread + 1)
}

// Прежние сообщения скрытого участника заменяет одна строка.
export function removeMessages (number) {
  for (const item of [...$('messages').children]) {
    if (item.dataset.number === String(number)) item.remove()
  }
  const item = element('li', 'msg removed', `Сообщения участника #${number} скрыты Спикером`)
  item.dataset.number = number
  append(item)
}

export function clearChat () {
  $('messages').textContent = ''
  $('chat-text').value = ''
  $('chat-hidden').hidden = true
  $('chat-hint').textContent = ''
  showChat(false)
  count(0)
}
