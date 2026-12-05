// Имя и длинное сообщение чата (p2p F-84): текст участника остаётся текстом, но обманчивое имя
// не показывается, а длинное сообщение свёрнуто. DOM — минимальная имитация, браузера нет.
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'

class Node {
  constructor (tag) {
    this.tag = tag
    this.className = ''
    this.dataset = {}
    this.children = []
    this.attrs = {}
    this.hidden = false
    this.value = ''
    this._text = ''
  }

  set textContent (text) { this._text = text; this.children = [] }
  get textContent () { return this._text }
  set innerHTML (_) { throw new Error('innerHTML запрещён') }
  append (...nodes) { this.children.push(...nodes) }
  remove () { this.parent?.children.splice(this.parent.children.indexOf(this), 1) }
  setAttribute (key, value) { this.attrs[key] = value }
  get firstChild () { return this.children[0] }
  get lastChild () { return this.children.at(-1) }
}

const ids = new Map()
const fakeDocument = {
  getElementById: (id) => {
    if (!ids.has(id)) ids.set(id, new Node('#' + id))
    return ids.get(id)
  },
  createElement: (tag) => new Node(tag),
  createElementNS: (_, tag) => new Node(tag)
}
// Дочерний узел знает родителя, чтобы remove() работал.
const append = Node.prototype.append
Node.prototype.append = function (...nodes) { for (const n of nodes) n.parent = this; append.call(this, ...nodes) }

const { LINES_MAX, addMessage, shownName } = await import('../src/chat.js')

describe('имя участника', () => {
  test('имя из пробелов, нулевой ширины и управляющих символов — «Гость <номер>», обычное — как есть', () => {
    for (const blank of ['', '   ', '\u200B', ' \u200B\u200D\uFEFF ', '\u0007\u0000', '\t\n', '\u202E', '\u3164', '\u115F\u1160', '\u2800', '\u034F', '\uFE0F', undefined]) {
      assert.equal(shownName(blank, 7), 'Гость 7', JSON.stringify(blank))
    }
    for (const plain of ['Анна', 'a', 'Спикер', 'Анна\u200Bа', ' Анна ']) assert.equal(shownName(plain, 7), plain)
  })
})

describe('длинное сообщение чата', () => {
  beforeEach(() => { globalThis.document = fakeDocument; ids.clear() })
  afterEach(() => { delete globalThis.document })

  const show = (text) => {
    addMessage({ number: 3, speaker: false, name: 'Гость 3', text })
    const item = fakeDocument.getElementById('messages').lastChild
    return { item, body: item.children[1], more: item.children[2] }
  }

  test('больше строк, чем LINES_MAX, свёрнуто, «Показать всё» раскрывает', () => {
    const text = 'x\n'.repeat(1000)
    const { item, body, more } = show(text)
    assert.equal(body.textContent, text, 'текст целиком, только через textContent')
    assert.equal(body.className, 'text folded')
    assert.equal(more.textContent, 'Показать всё')
    more.onclick()
    assert.equal(body.className, 'text')
    assert.equal(item.children.includes(more), false, 'кнопка исчезает')
  })

  test('сообщение до LINES_MAX строк не свёрнуто и без кнопки', () => {
    const { item, body } = show(Array(LINES_MAX).fill('x').join('\n'))
    assert.equal(body.className, 'text')
    assert.equal(item.children.length, 2)
  })
})
