// Н2: формат истории v2 — один файл на диалог + индекс, инкрементальная запись.
//
// На боевом сторе 27,6 МБ каждое сообщение стоило полной сериализации,
// шифрования и перезаписи всего набора (в логе профиля «written ms 167–228» на
// каждое сообщение; замер стенда 2026-11-01: ~310 мс занятого главного потока
// при 27 МБ без DPAPI, шифрование 27 МБ — ещё ~170 мс). v2: каждый диалог
// лежит своим файлом в каталоге <ключ>/, порядок и контрольные суммы — в
// index.json. Окно присылает вместе с историей digest'ы диалогов
// (cyrb53 от JSON-строки), поэтому на запись попадают только изменённые куски,
// и время записи перестаёт зависеть от размера стора.
//
// Проверяются и новая инкрементальность, и старая семантика: ack только после
// диска, склейка, dirty/pending, flushSync при выходе, защита от опоздавшей
// асинхронной записи, карантин испорченного, архив key-lost и перенос v1 без
// потери байт.
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const bulkStore = require('../src/main/bulk-store.js')

const encode = json => ({ enc: 'plain', data: Buffer.from(json, 'utf8').toString('base64') })
const decode = envelope => JSON.parse(Buffer.from(envelope.data, 'base64').toString('utf8'))
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'onlyone-shards-'))
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const clone = value => JSON.parse(JSON.stringify(value))

// Как окно (preload): digest каждого диалога — cyrb53 от его JSON-строки.
const digestsOf = list => list.map(bulkStore.digestOf)

function mkChats (count, kb) {
  const filler = 'текст сообщения '.repeat(Math.max(1, Math.round(kb * 1024 / 16)))
  const chats = []
  for (let i = 0; i < count; i++) {
    chats.push({ id: 'chat-' + i, title: 'Диалог ' + i, updatedAt: 1000 + i,
      messages: [{ role: 'user', content: filler + i, timestamp: 1000 + i }] })
  }
  return chats
}

const sharded = (dir, extra = {}) => bulkStore.create({ dir, encode, decode, shardKeys: ['conversations'], ...extra })
const shardFiles = dir => fs.readdirSync(path.join(dir, 'conversations'))
  .filter(name => name.endsWith('.json') && name !== 'index.json')

let checks = 0
const failures = []
async function check (name, fn) {
  try { await fn(); checks++; console.log('ok', name) } catch (error) {
    failures.push(name)
    console.error('ПРОВАЛ', name, '—', error.message)
  }
}

async function main () {
  await check('пропуск в массиве digest не теряет новый диалог после повторного открытия', () => {
    const dir = tmp()
    try {
      const chats = mkChats(2, 1)
      const store = sharded(dir)
      const partial = new Array(chats.length)
      partial[0] = bulkStore.digestOf(chats[0])
      store.set('conversations', chats, partial)
      store.flushSync()
      assert.deepEqual(shardedFresh(dir).get('conversations', []).map(c => c.id), chats.map(c => c.id))
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })

  await check('без digest изменённый диалог сериализуется один раз для индекса и записи', async () => {
    const dir = tmp()
    try {
      const store = sharded(dir)
      const chat = { id: 'a', messages: [] }
      let calls = 0
      const tracked = { id: chat.id, toJSON () { calls++; return chat } }
      const list = [tracked]
      for (const mode of ['async', 'sync', 'bad-length', 'no-op', 'known']) {
        if (mode !== 'no-op' && mode !== 'known') chat.messages.push({ role: 'user', content: mode })
        const digests = mode === 'known' ? [bulkStore.digestOf(chat)] : mode === 'bad-length' ? [] : undefined
        calls = 0
        store.set('conversations', list, digests)
        if (mode === 'sync') store.flushSync()
        else await store.flush()
        assert.equal(calls, mode === 'known' ? 0 : 1, mode + ': число сериализаций диалога')
        assert.deepEqual(shardedFresh(dir).get('conversations', []), [chat])
        const index = decode(JSON.parse(fs.readFileSync(path.join(dir, 'conversations', 'index.json'), 'utf8')))
        assert.equal(index.entries[0].d, bulkStore.digestOf(chat))
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })

  await check('первое чтение переносит v1 в shards, старый файл остаётся архивом', async () => {
    const dir = tmp()
    const base = bulkStore.create({ dir, encode, decode })
    const chats = mkChats(4, 2)
    base.set('conversations', chats)
    base.flushSync()
    const v1Bytes = fs.readFileSync(path.join(dir, 'conversations.json'), 'utf8')
    const events = []
    const store = sharded(dir, { onEvent: (kind) => events.push(kind) })
    assert.deepEqual(store.get('conversations', []), chats, 'история не перенеслась в shards')
    await store.flush()
    assert.ok(fs.existsSync(path.join(dir, 'conversations', 'index.json')), 'индекса нет')
    assert.equal(shardFiles(dir).length, 4, 'диалогов в shards не по числу')
    assert(events.includes('migrated-v2'), 'события о переносе нет')
    const aside = fs.readdirSync(dir).find(name => name.startsWith('conversations.json.migrated-'))
    assert.ok(aside, 'старый файл не отложен архивом')
    assert.equal(fs.readFileSync(path.join(dir, aside), 'utf8'), v1Bytes, 'архив отличается от прежних байтов')
    assert.equal(fs.existsSync(path.join(dir, 'conversations.json')), false, 'старый файл остался на месте')
    assert.deepEqual(shardedFresh(dir).get('conversations', []), chats, 'новым процессом shards не читается')
    fs.rmSync(dir, { recursive: true, force: true })
  })

  await check('перенос не сверился — v1 цел, работа продолжается по-старому', async () => {
    const dir = tmp()
    const base = bulkStore.create({ dir, encode, decode })
    const chats = mkChats(3, 1)
    base.set('conversations', chats)
    base.flushSync()
    const v1Bytes = fs.readFileSync(path.join(dir, 'conversations.json'), 'utf8')
    // Второй декод — сверка прочитанного обратно при переносе — врёт: перенос обязан откатиться.
    let reads = 0
    const store = bulkStore.create({ dir, shardKeys: ['conversations'], decode: envelope => {
      reads++
      const value = decode(envelope)
      return reads === 2 ? value.concat({ id: 'лишний' }) : value
    }, encode })
    assert.ok(store.get('conversations', []).length >= 3, 'само чтение потеряло диалоги')
    assert.equal(fs.existsSync(path.join(dir, 'conversations')), false, 'недоделанный shards остался')
    assert.equal(fs.readFileSync(path.join(dir, 'conversations.json'), 'utf8'), v1Bytes, 'v1 тронут')
    store.set('conversations', [{ id: 'после-отказа' }])
    await store.flush()
    assert.ok(fs.existsSync(path.join(dir, 'conversations.json')), 'после отказа переноса v1-запись не идёт')
    assert.deepEqual(bulkStore.create({ dir, encode, decode }).get('conversations', []), [{ id: 'после-отказа' }])
    fs.rmSync(dir, { recursive: true, force: true })
  })

  await check('сообщение: только изменённый диалог шифруется, запись быстрая', async () => {
    const dir = tmp()
    const chats = mkChats(48, 128)
    const storeBytes = JSON.stringify(chats).length
    const encoded = []
    const timedWrites = []
    const timed = bulkStore.create({ dir, shardKeys: ['conversations'],
      encode: json => { encoded.push(json.length); return encode(json) },
      decode, onEvent: (kind, info) => kind === 'written' && timedWrites.push(info) })
    timed.set('conversations', chats, digestsOf(chats))
    await timed.flush()
    assert.deepEqual(shardedFresh(dir).get('conversations', []), chats, 'первичная запись не легла')
    const perSave = []
    for (let i = 0; i < 6; i++) {
      const target = chats[(i * 7) % chats.length]
      target.messages = target.messages.concat({ role: 'user', content: 'ответ ' + i + ' ' + 'x'.repeat(4096), timestamp: 5000 + i })
      encoded.length = 0
      timedWrites.length = 0
      timed.set('conversations', chats, digestsOf(chats))
      await timed.flush()
      perSave.push({ bytes: encoded.reduce((a, b) => a + b, 0), files: encoded.length, ms: timedWrites[0]?.ms ?? -1 })
    }
    fs.rmSync(dir, { recursive: true, force: true })
    const worstBytes = Math.max(...perSave.map(item => item.bytes))
    const worstFiles = Math.max(...perSave.map(item => item.files))
    const medianMs = perSave.map(item => item.ms).sort((a, b) => a - b)[3]
    assert.ok(worstBytes < storeBytes * 0.3, 'на сообщение зашифровано ' + worstBytes + ' из ' + storeBytes + ' знаков')
    assert.ok(worstFiles <= 3, 'кодирований на сообщение: ' + worstFiles + ' (ожидались изменённый диалог и индекс)')
    assert.ok(medianMs >= 0 && medianMs <= 40, 'медиана записи ' + medianMs + ' мс при сторе ~6 МБ')
  })

  await check('на сторе ~17 МБ сообщение пишется втрое быстрее полной записи', async () => {
    const dir = tmp()
    const chats = mkChats(110, 160)
    const writes = []
    const timed = bulkStore.create({ dir, shardKeys: ['conversations'], encode, decode,
      onEvent: (kind, info) => kind === 'written' && writes.push(info) })
    const startedFirst = Date.now()
    timed.set('conversations', chats, digestsOf(chats))
    await timed.flush()
    const firstMs = Date.now() - startedFirst
    const perMessage = []
    for (let i = 0; i < 5; i++) {
      chats[i].messages = chats[i].messages.concat({ role: 'user', content: 'm' + i, timestamp: 9000 + i })
      writes.length = 0
      const started = Date.now()
      timed.set('conversations', chats, digestsOf(chats))
      await timed.flush()
      assert.equal(writes.length, 1, 'событие written должно быть одно на прогон')
      perMessage.push(Date.now() - started)
    }
    assert.deepEqual(shardedFresh(dir).get('conversations', []), chats)
    fs.rmSync(dir, { recursive: true, force: true })
    assert.ok(Math.max(...perMessage) < firstMs / 3,
      'сообщение ' + Math.max(...perMessage) + ' мс против полной записи ' + firstMs + ' мс — зависимость от размера осталась')
  })

  await check('без digest\'ов и с digest\'ами неверной длины история сохраняется полностью', async () => {
    const dir = tmp()
    const store = sharded(dir)
    const chats = mkChats(6, 8)
    store.set('conversations', chats)
    await store.flush()
    chats[2].messages = chats[2].messages.concat({ role: 'user', content: 'без digest', timestamp: 1 })
    store.set('conversations', chats)
    await store.flush()
    chats[3].messages = chats[3].messages.concat({ role: 'user', content: 'битый массив', timestamp: 2 })
    store.set('conversations', chats, [1, 2, 3])
    await store.flush()
    assert.deepEqual(shardedFresh(dir).get('conversations', []), chats,
      'самолечение без корректных digest\'ов не работает')
    fs.rmSync(dir, { recursive: true, force: true })
  })

  await check('несколько set подряд — один прогон flush, на диске последнее значение', async () => {
    const dir = tmp()
    const writes = []
    const store = sharded(dir, { onEvent: (kind, info) => kind === 'written' && writes.push(info) })
    const chats = mkChats(3, 4)
    store.set('conversations', chats, digestsOf(chats))
    await wait(bulkStore.WRITE_DELAY_MS + 150)
    await store.flush()
    writes.length = 0
    for (let i = 0; i < 5; i++) {
      chats[0].messages = chats[0].messages.concat({ role: 'user', content: 'n' + i, timestamp: i })
      store.set('conversations', chats, digestsOf(chats))
    }
    assert.equal(store.pending(), 1, 'несохранённый набор не помечен dirty')
    await store.flush()
    assert.equal(store.pending(), 0)
    assert.equal(writes.length, 1, 'прогонов записи: ' + writes.length + ' вместо одного')
    assert.deepEqual(shardedFresh(dir).get('conversations', []), chats)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  await check('flushSync при выходе дописывает изменённые диалоги', async () => {
    const dir = tmp()
    const store = sharded(dir)
    const chats = mkChats(4, 4)
    store.set('conversations', chats, digestsOf(chats))
    store.flushSync()
    chats[1].messages = chats[1].messages.concat({ role: 'user', content: 'на выходе', timestamp: 7 })
    store.set('conversations', chats, digestsOf(chats))
    assert.equal(store.pending(), 1)
    store.flushSync()
    assert.equal(store.pending(), 0)
    assert.deepEqual(shardedFresh(dir).get('conversations', []), chats)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  await check('опоздавшая асинхронная запись не перетирает снимок при выходе', async () => {
    const dir = tmp()
    const store = sharded(dir)
    const chats = mkChats(3, 1)
    store.set('conversations', chats, digestsOf(chats))
    await store.flush()
    const older = clone(chats)
    older[0].messages.push({ role: 'user', content: 'старый снимок', timestamp: 1 })
    store.set('conversations', older, digestsOf(older))
    const real = fs.promises.writeFile
    let gate = true
    let resume = () => {}
    fs.promises.writeFile = async (...args) => {
      await real(...args)
      if (gate) { gate = false; await new Promise(resolve => { resume = resolve }) }
    }
    try {
      const pending = store.flush()
      await wait(40)
      const newer = clone(chats)
      newer[1].messages.push({ role: 'user', content: 'новый снимок', timestamp: 2 })
      store.set('conversations', newer, digestsOf(newer))
      store.flushSync()
      resume()
      await pending
    } finally { fs.promises.writeFile = real; resume() }
    const back = shardedFresh(dir).get('conversations', [])
    const dumped = JSON.stringify(back)
    assert.ok(dumped.includes('новый снимок'), 'снимок при выходе затёрт')
    assert.ok(!dumped.includes('старый снимок'), 'опоздавшая запись перетёрла выходной снимок')
    fs.rmSync(dir, { recursive: true, force: true })
  })

  await check('ключ потерян: байты shards целы до первой записи, потом уходят в архив', async () => {
    const dir = tmp()
    const cipher = key => ({
      encode: json => ({ enc: 'safeStorage', data: Buffer.from(json + '|' + key.value, 'utf8').toString('base64') }),
      decode: envelope => {
        const text = Buffer.from(envelope.data, 'base64').toString('utf8')
        const at = text.lastIndexOf('|')
        if (text.slice(at + 1) !== key.value) throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.')
        return JSON.parse(text.slice(0, at))
      },
      isEnvelope: envelope => Boolean(envelope && typeof envelope === 'object'
        && envelope.enc === 'safeStorage' && typeof envelope.data === 'string')
    })
    const key1 = { value: 'k1' }
    const store = bulkStore.create({ dir, ...cipher(key1), shardKeys: ['conversations'] })
    const chats = mkChats(4, 2)
    store.set('conversations', chats, digestsOf(chats))
    store.flushSync()
    const readDir = () => fs.readdirSync(path.join(dir, 'conversations')).sort()
      .map(name => name + ':' + fs.readFileSync(path.join(dir, 'conversations', name), 'utf8'))
    const before = readDir()
    const broken = bulkStore.create({ dir, ...cipher({ value: 'k2' }), shardKeys: ['conversations'] })
    assert.deepEqual(broken.get('conversations', []), [], 'при потерянном ключе должен быть пустой список')
    assert.deepEqual(broken.integrity().keyLost, ['conversations'], 'потеря ключа не названа')
    assert.deepEqual(readDir(), before, 'чтение тронуло байты shards')
    const fresh = [{ id: 'заново', messages: [] }]
    broken.set('conversations', fresh, digestsOf(fresh))
    broken.flushSync()
    const aside = fs.readdirSync(dir).filter(name => name.startsWith('conversations.key-lost-'))
    assert.equal(aside.length, 1, 'каталог не убран в архив: ' + fs.readdirSync(dir).join(', '))
    assert.deepEqual(fs.readdirSync(path.join(dir, aside[0])).sort(), before.map(name => name.split(':')[0]).sort())
    assert.deepEqual(bulkStore.create({ dir, ...cipher({ value: 'k2' }), shardKeys: ['conversations'] })
      .get('conversations', []), fresh, 'история после аварии не сохраняется')
    assert.deepEqual(broken.integrity().keyLost, [], 'заархивированный набор чисится нечитаемым сейчас')
    assert.deepEqual(broken.integrity().unreadable, ['conversations'], 'сессия забыла, что не открылась')
    fs.rmSync(dir, { recursive: true, force: true })
  })

  await check('битый диалог уходит в карантин один, остальные читаются', async () => {
    const dir = tmp()
    const store = sharded(dir)
    const chats = mkChats(5, 2)
    store.set('conversations', chats, digestsOf(chats))
    await store.flush()
    const events = []
    const victim = shardFiles(dir)[2]
    fs.writeFileSync(path.join(dir, 'conversations', victim), '{не json')
    const reopened = sharded(dir, { onEvent: (kind) => events.push(kind) })
    const back = reopened.get('conversations', [])
    assert.equal(back.length, 4, 'целых диалогов: ' + back.length + ' вместо четырёх')
    assert.ok(events.includes('corrupt'), 'события о порче нет')
    assert.ok(fs.readdirSync(path.join(dir, 'conversations')).some(name => name.includes('.corrupt-')),
      'испорченный файл не убран в сторону')
    fs.rmSync(dir, { recursive: true, force: true })
  })

  await check('битый индекс карантинится, набор собирается из файлов диалогов', async () => {
    const dir = tmp()
    const store = sharded(dir)
    const chats = mkChats(5, 2)
    store.set('conversations', chats, digestsOf(chats))
    await store.flush()
    fs.writeFileSync(path.join(dir, 'conversations', 'index.json'), '{сломано')
    const back = sharded(dir).get('conversations', [])
    assert.deepEqual(back.map(chat => chat.id).sort(), chats.map(chat => chat.id).sort(),
      'после сбоя индекса диалоги не восстановлены')
    assert.ok(fs.readdirSync(path.join(dir, 'conversations')).some(name => name.startsWith('index.json.corrupt-')),
      'индекс не убран в сторону')
    fs.rmSync(dir, { recursive: true, force: true })
  })

  await check('диалоги без id и с повторным id не теряются', async () => {
    const dir = tmp()
    const store = sharded(dir)
    const odd = [{ title: 'без id', messages: [] }, { id: 'a', messages: [] }, { id: 'a', messages: [] }]
    store.set('conversations', odd, digestsOf(odd))
    await store.flush()
    assert.deepEqual(shardedFresh(dir).get('conversations', []), odd,
      'неудобная история пропала или исказилась')
    // Удобная история должна вернуться в инкрементальный режим, а не остаться inline.
    const chats = mkChats(3, 1)
    store.set('conversations', chats, digestsOf(chats))
    await store.flush()
    assert.deepEqual(shardedFresh(dir).get('conversations', []), chats, 'inline→shards не переиндексировался')
    assert.equal(fs.existsSync(path.join(dir, 'conversations', '_inline.json')), false, 'осколок inline не убран')
    assert.equal(shardFiles(dir).length, 3, 'диалогов после возврата не по числу')
    fs.rmSync(dir, { recursive: true, force: true })
  })

  await check('несохраняемые в shards ключи (designs) живут одним файлом', async () => {
    const dir = tmp()
    const store = sharded(dir)
    store.set('designs', [{ id: 'd1' }])
    await store.flush()
    assert.ok(fs.existsSync(path.join(dir, 'designs.json')), 'designs выпал из однофайлового режима')
    assert.equal(fs.existsSync(path.join(dir, 'designs')), false, 'у designs не должно быть каталога')
    fs.rmSync(dir, { recursive: true, force: true })
  })

  await check('проводка: окно шлёт digest\'ы, главный процесс их принимает и ждёт диск', () => {
    const root = path.join(__dirname, '..')
    const preload = fs.readFileSync(path.join(root, 'src', 'preload', 'preload.js'), 'utf8')
    assert.match(preload, /invoke\('set-conversations', conversations, \w+\(conversations\)\)/,
      'preload не передаёт digest\'ы диалогов')
    assert.match(preload, /hist-v2-digest:start[\s\S]*hist-v2-digest:end/,
      'в preload нет помеченной функции digest — проверка паритета не работает')
    const main = fs.readFileSync(path.join(root, 'src', 'main', 'main.js'), 'utf8')
    const start = main.indexOf("ipcMain.handle('set-conversations'")
    const end = main.indexOf('// One-time hand-off', start)
    const handler = main.slice(start, end)
    assert.match(handler, /async \(event, conversations, digests\) =>/, 'обработчик не принимает digest\'ы')
    assert.match(handler, /writeSecure\('conversations', [^;]*digests/, 'digest\'ы не доходят до записи')
    assert.match(handler, /await bulk\(\)\.flush\(\)/, 'обработчик перестал ждать записи на диск')
    assert.match(main, /shardKeys: \['conversations'\]/, 'история не объявлена в shardKeys')
    // Паритет: функция между маркерами в preload и digestOf bulk-store совпадают.
    const windowDigest = extractPreloadDigest(preload)
    const samples = [[{ id: 'a', messages: [{ content: 'привет 🌍' }] }], ['строка'], [null], [{ 'ключ': 1e21, t: true }]]
    for (const list of samples) {
      assert.deepEqual(list.map(item => windowDigest(JSON.stringify(item))), digestsOf(list),
        'digest\'ы окна и хранилища разошлись')
    }
  })

  console.log(failures.length ? `ПРОВАЛ: ${failures.join(' | ')}` : `проверок: ${checks}, провалов 0`)
  process.exit(failures.length ? 1 : 0)
}

// Новый «процесс» с теми же настройками: чтение истории целиком из shards.
function shardedFresh (dir) {
  return bulkStore.create({ dir, encode, decode, shardKeys: ['conversations'] })
}

function extractPreloadDigest (preloadSource) {
  const mark = preloadSource.indexOf('hist-v2-digest:start')
  const end = preloadSource.indexOf('hist-v2-digest:end')
  assert.ok(mark >= 0 && end > mark, 'метки onecodeHistoryDigest не найдены')
  // Срез — от начала строки с меткой, чтобы «//» остался комментарием.
  const start = preloadSource.lastIndexOf('\n', mark) + 1
  return new Function(preloadSource.slice(start, end) + '\nreturn onecodeHistoryDigest')()
}

main().catch(error => { console.error('харнесс упал: ' + error.stack); process.exit(2) })
