// Общие куски DOM страницы. Всё чужое выводится только через textContent, CSP запрещает
// встроенные стили и скрипты.
export const $ = (id) => document.getElementById(id)

export function element (tag, className, text) {
  const out = document.createElement(tag)
  if (className) out.className = className
  if (text !== undefined) out.textContent = text
  return out
}

// Значок из <symbol id="i-…"> в index.html.
export function icon (name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('class', 'icon')
  svg.setAttribute('aria-hidden', 'true')
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use')
  use.setAttribute('href', `#i-${name}`)
  svg.append(use)
  return svg
}

export const roleName = (speaker) => speaker ? 'Спикер' : 'Зритель конференции'

// Метка роли: полный термин. На узкой плитке CSS показывает значок вместо слов, а имя
// доступности остаётся полным термином.
export function badge (speaker) {
  const out = element('span', `badge ${speaker ? 'b-speaker' : 'b-viewer'}`)
  out.setAttribute('role', 'img')
  out.setAttribute('aria-label', roleName(speaker))
  const word = element('span', 'word', roleName(speaker))
  word.setAttribute('aria-hidden', 'true')
  out.append(icon(speaker ? 'mic' : 'eye'), word)
  return out
}

// Строк и плашек в списке не больше этого: чужой Хост не забьёт страницу.
const NOTICES_MAX = 20

function add (item) {
  $('log').append(item)
  while ($('log').children.length > NOTICES_MAX) $('log').firstChild.remove()
  // Новая плашка не должна остаться ниже видимой части списка.
  item.scrollIntoView({ block: 'nearest' })
}

export const log = (text) => add(element('li', 'line', text))

const TAGS = { error: 'Ошибка', warn: 'Внимание', info: 'Сведения' }

// Плашка состояния: метка (цвет и слово), заголовок, текст и действие. Плашка с тем же
// заголовком и текстом заменяет прежнюю.
export function notice (kind, title, text, action, onAction) {
  for (const item of [...$('log').children]) {
    if (item.dataset.title === title && item.dataset.text === text) item.remove()
  }
  const item = element('li', `card ${kind}`)
  item.dataset.title = title
  item.dataset.text = text
  item.append(element('span', 'tag', TAGS[kind]), element('h2', '', title), element('p', '', text))
  const close = element('button', 'close')
  close.type = 'button'
  close.setAttribute('aria-label', `Скрыть: ${title}`)
  close.append(icon('close'))
  close.onclick = () => item.remove()
  item.append(close)
  if (action) {
    const button = element('button', 'btn', action)
    button.type = 'button'
    button.onclick = () => {
      item.remove()
      onAction()
    }
    item.append(button)
  }
  add(item)
}

export function dismiss (title) {
  for (const item of [...$('log').children]) {
    if (item.dataset.title === title) item.remove()
  }
}
