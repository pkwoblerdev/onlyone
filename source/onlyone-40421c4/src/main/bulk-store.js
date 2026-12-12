'use strict'

// Большие наборы данных — история переписки и дизайны — в своих файлах.
//
// Раньше они лежали внутри файла настроек, и файл дорос до 18 МБ. Хранилище
// настроек на каждом обращении синхронно читает и разбирает файл целиком
// (70–85 мс в главном процессе), а каждое сохранение чата заново собирало и
// писало все 18 МБ. Теперь у каждого набора свой файл, чтение — из памяти,
// запись — в фоне и атомарно: сначала временный файл, потом переименование,
// так что оборванная запись не оставит полфайла.
//
// Шифрование не меняется: вызывающий передаёт encode/decode — тот же конверт
// safeStorage, что и раньше, только в своём файле.

const fs = require('fs')
const path = require('path')
const { randomUUID, createHash } = require('crypto')
const preUpdateBackup = require('./pre-update-backup.cjs')

const WRITE_DELAY_MS = 120

// Н2, формат v2: digest диалога — cyrb53 от его JSON-строки. Ровно эта же
// функция продублирована в preload.js (песочница не даёт preloadRequire локальных
// модулей — проверено прогоном Electron 44), а тест
// tests/test-bulk-store-shards.cjs сверяет обе копии. Расхождение безопасно:
// digest'ы разойдутся — набор перепишётся целиком, как до v2.
function histDigest (str) {
  let h1 = 0xdeadbeef, h2 = 0x41c0beef
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    h1 = Math.imul(h1 ^ code, 2654435761)
    h2 = Math.imul(h2 ^ code, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return 4503599627370495 * (2097151 & h2) + (h1 >>> 0)
}

function digestOf (value) {
  return histDigest(JSON.stringify(value) ?? '')
}

function create({ dir, encode, decode, legacy = null, onEvent = () => {}, isEnvelope = null, shardKeys = [], preBackup = null }) {
  if (typeof encode !== 'function' || typeof decode !== 'function') throw new Error('bulk-store: нужны encode и decode')
  const cache = new Map()
  const dirty = new Set()
  const revisions = new Map()
  // Ключи, данные которых мы не смогли прочитать и не смогли убрать в сторону.
  // Писать в такой файл — значит стёреть то, что не удалось спасти: пусть лучше
  // сохранение вернёт ошибку, и человек увидит её, чем потеряет молча.
  const blocked = new Map()
  // Ключи с целым, но нечитаемым конвертом: это не испорченные данные, а потерянный
  // или чужой ключ шифрования. Отдельный признак нужен затем, чтобы главный процесс
  // мог объяснить причину человеку и не стирать память о прерванных ходах.
  const keyLost = new Set()
  // То же, но за всю сессию: как только нечитаемое уезжает в архив и на его место
  // ложится новое, `keyLost` пустеет, а сказать человеку «в этом запуске часть
  // данных не открылась» нужно и позже.
  const lostThisSession = new Set()
  // То же, что `lostThisSession`, но с причиной «файл не разобрался» (карантин),
  // а не «ключ не подошёл»: окну нужно назвать беду правильно, а не врать
  // человеку про потерянный ключ поверх битого JSON (общий аудит 01.11, Н1).
  const corruptThisSession = new Set()
  // A partial view is not a new generation. Keep the durable index intact
  // until the missing body is restored or the conflict explicitly resolved.
  const recovery = new Map()
  function requireRecovery(key, code) {
    if (!blocked.has(key)) blocked.set(key, 'не удалось подтвердить целостность набора')
    lostThisSession.add(key)
    if (!recovery.has(key)) {
      recovery.set(key, code)
      onEvent('recovery-required', { key, code })
    }
  }

  // Как выглядит запись, которую сделал этот модуль. Различить «файл обрезан» и
  // «файл цел, но расшифровать нечем» по одной только ошибке нельзя, и решение
  // принимает вызывающий: он знает свой конверт.
  const envelopeShape = typeof isEnvelope === 'function'
    ? isEnvelope
    : value => Boolean(value && typeof value === 'object' && typeof value.data === 'string')
  // ─── формат v2 (Н2): крупные наборы из shardKeys хранятся по диалогам ───
  // <dir>/<ключ>/index.json — порядок id и digest'ы, <dir>/<ключ>/<sha256(id)>.json —
  // сами диалоги. Сохранение сообщения стоит сериализации и шифрования одного
  // диалога и индекса, а не всего набора. Пока окно присылает свои digest'ы,
  // главному процессу не нужно перечитывать стор: сравнение — по числам из
  // индекса. Без digest'ов считаем их сами — точнее прежнего, но с обходом.
  const shardKeysSet = new Set(shardKeys)
  // Что лежит на диске: { entries: [{id, name, d}], inlineDigest, indexDirty }.
  const shardState = new Map()
  // Digest'ы последнего set (или null — считать самим).
  const valueDigests = new Map()
  // Ключи, у которых перенос v1→v2 не прошёл: до конца сессии живут одним файлом.
  const stayV1 = new Set()
  let syncEpoch = 0
  let timer = null
  let writing = null
  // Кто ждёт склеенной записи. Обработчик отдаёт окну ответ только после того,
  // как последний set лёг на диск, — но ждёт общую запись, а не пишет весь
  // набор на каждое сообщение (Н21).
  let idleWaiters = []
  let idlePromise = null

  // Срез сообщения не годится: JSON.parse цитирует начало данных, а fs — путь.
  // В открытый журнал попадают только тип ошибки и имя файла внутри набора.
  const reason = error => {
    if (error instanceof SyntaxError) return 'invalid-json'
    return ['EACCES', 'EBUSY', 'EDQUOT', 'EIO', 'ENOENT', 'ENOSPC', 'EPERM', 'EROFS'].includes(error?.code)
      ? error.code : 'storage-failed'
  }

  const fileOf = key => path.join(dir, `${key}.json`)
  const dirOf = key => path.join(dir, key)
  const indexFileOf = key => path.join(dirOf(key), 'index.json')
  const inlineFileOf = key => path.join(dirOf(key), '_inline.json')
  const shardFileOf = (key, name) => path.join(dirOf(key), `${name}.json`)
  const nameCache = new Map()
  const nameOf = id => {
    const key = String(id)
    let hashed = nameCache.get(key)
    if (!hashed) {
      hashed = createHash('sha256').update(key).digest('hex')
      if (nameCache.size > 4096) nameCache.clear()
      nameCache.set(key, hashed)
    }
    return hashed
  }
  const shardedActive = key => shardKeysSet.has(key) && !stayV1.has(key)

  // Целый конверт, который нечем расшифровать: ключ этого профиля потерян (или
  // файл пришёл с другой учётной записи Windows). На чтении байт не трогаем:
  // причина запоминается и называется вызывающему, а молча переименовать файл —
  // значит через секунду позволить записать поверх пустой список.
  function loseKey(key, file) {
    keyLost.add(key)
    lostThisSession.add(key)
    // Без текста ошибки: в него Node вставляет начало разобранных байт.
    onEvent('key-mismatch', { key, file: path.basename(file) })
    return { found: false, keyLost: true }
  }

  function renameWithRetrySync(src, dst, maxAttempts = 6) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        fs.renameSync(src, dst)
        return
      } catch (error) {
        const code = error && error.code
        const isLocked = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
        if (!isLocked || attempt === maxAttempts) throw error
        const delayMs = attempt * 15
        const start = Date.now()
        while (Date.now() - start < delayMs) { /* sync wait on lock */ }
      }
    }
  }

  // Перед первой записью поверх нечитаемого набора уносим прежние байты под именем,
  // которое объясняет, что случилось. Молча перезаписать — значит оставить человека
  // думать, что он сам стёр переписку; запретить запись навсегда — значит превратить
  // аварию в кирпич, потому что ключ к этим байтам уже не вернётся.
  function archiveKeyLost(key) {
    if (!keyLost.has(key)) return
    keyLost.delete(key)
    // У v2-набора нечитаемые байты — весь каталог (индекс и осколки диалогов
    // шифрованы одним ключом): он уносится в архив целиком, атомарно.
    const target = shardedActive(key) && fs.existsSync(dirOf(key)) ? dirOf(key)
      : fs.existsSync(fileOf(key)) ? fileOf(key) : null
    if (!target) return
    const aside = `${target}.key-lost-${Date.now()}-${randomUUID().slice(0, 8)}`
    try {
      renameWithRetrySync(target, aside)
      onEvent('key-lost-archived', { key, aside: path.basename(aside) })
      if (target === dirOf(key)) shardState.delete(key)
      valueDigests.delete(key)
    } catch (error) {
      keyLost.add(key)
      blocked.set(key, `нечитаемые данные в ${path.basename(target)} не удалось убрать в сторону: ${reason(error)}`)
      onEvent('key-lost-archive-failed', { key, error: reason(error) })
      throw new Error(`Не удалось сохранить ${key}: ${blocked.get(key)}; запись заблокирована, чтобы сохранить исходные данные.`)
    }
  }

  // Файл на диске есть, а разобрать его не удалось. Уносим в сторонку, чтобы
  // разобрать руками, и продолжаем с тем, что уцелело. Если унести не удалось
  // — файл всё ещё на месте, и этот ключ блокируется на запись.
  function quarantine(key, file, error) {
    // Тот же учёт, что у потерянного ключа: для окна и статуса хранилища набор
    // не прочитался в этом запуске, и человек обязан услышать об этом, а не
    // пустой список (общий аудит 01.11, Н1). Причина — отдельная, `corrupt`.
    lostThisSession.add(key)
    corruptThisSession.add(key)
    const aside = `${file}.corrupt-${Date.now()}-${randomUUID().slice(0, 8)}`
    try {
      renameWithRetrySync(file, aside)
      onEvent('corrupt', { key, aside: path.basename(aside), error: reason(error) })
    } catch (renameError) {
      blocked.set(key, `испорченный файл ${path.basename(file)} не удалось убрать в сторону: ${reason(renameError)}`)
      onEvent('corrupt-rename-failed', { key, aside: path.basename(aside), error: reason(renameError) })
    }
    return { found: false, corrupt: true }
  }

  // Чтение одного файла набора с прежними двумя бедами: обрезанный — в карантин,
  // целый конверт, который нечем открыть, — в key-lost. v1-файл и каждый файл v2
  // (индекс, диалог, inline) проходят через него одинаково.
  function readEnvelope(file, key) {
    if (!fs.existsSync(file)) return { found: false }
    let envelope
    try {
      let raw
      try { raw = fs.readFileSync(file, 'utf8') } catch {
        // A transient sharing/IO error is not proof of corrupt JSON.
        requireRecovery(key, 'read-failed')
        return { found: false }
      }
      if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1)
      envelope = JSON.parse(raw)
    } catch (error) {
      return quarantine(key, file, error)
    }
    try {
      return { found: true, value: decode(envelope) }
    } catch (error) {
      // Раздели две разные беды. Наш конверт, который не разобрался, — это потерянный
      // ключ: байты остаются на месте до первой записи (см. archiveKeyLost), а
      // причина называется сразу. Непонятная запись — прежняя ветка: унести в
      // сторонку и начать с чистого.
      if (envelopeShape(envelope)) return loseKey(key, file)
      return quarantine(key, file, error)
    }
  }

  function readFile(key) {
    return readEnvelope(fileOf(key), key)
  }

  function writeFileSync(key, value) {
    fs.mkdirSync(dir, { recursive: true })
    const file = fileOf(key)
    const tmp = `${file}.${randomUUID()}.tmp`
    try {
      fs.writeFileSync(tmp, JSON.stringify(encode(JSON.stringify(value))))
      renameWithRetrySync(tmp, file)
    } finally {
      try { fs.unlinkSync(tmp) } catch (error) { if (error.code !== 'ENOENT') onEvent('tmp-cleanup-failed', { key }) }
    }
  }

  async function writeFileAsync(key, value, epoch) {
    const json = JSON.stringify(value)
    await fs.promises.mkdir(dir, { recursive: true })
    const file = fileOf(key)
    const tmp = `${file}.${randomUUID()}.tmp`
    try {
      await fs.promises.writeFile(tmp, JSON.stringify(encode(json)))
      // No await between the epoch check and commit: flushSync cannot interleave
      // and an old asynchronous snapshot cannot replace the exit snapshot.
      if (epoch !== syncEpoch) return
      renameWithRetrySync(tmp, file)
    } finally {
      try { await fs.promises.unlink(tmp) } catch (error) { if (error.code !== 'ENOENT') onEvent('tmp-cleanup-failed', { key }) }
    }
  }

  const envelopeBytes = value => JSON.stringify(encode(JSON.stringify(value)))

  // Успешный rename уже убрал временное имя. Убираем его только при сбое записи или публикации журнала.
  function writeEnvelopeFileSync(file, value) {
    const tmp = `${file}.${randomUUID()}.tmp`
    try {
      fs.writeFileSync(tmp, envelopeBytes(value))
      renameWithRetrySync(tmp, file)
    } catch (writeError) {
      try { fs.unlinkSync(tmp) } catch (error) { if (error.code !== 'ENOENT') onEvent('tmp-cleanup-failed', { file: path.basename(file) }) }
      throw writeError
    }
  }

  // Состояние диска v2-набора: какие диалоги (name) с какими digest'ами (d) лежат
  // записанными и в каком порядке. Заполняется при чтении из индекса — даром, без
  // обхода содержимого.
  function diskOf(key) {
    let state = shardState.get(key)
    if (!state) { state = { entries: [], inlineDigest: null, indexDirty: true }; shardState.set(key, state) }
    if (!state.byName) state.byName = new Map(state.entries.map(entry => [entry.name, entry.d]))
    return state
  }

  const indexBody = state => state.inlineDigest !== null
    ? { v: 2, commit: 1, inline: true }
    : { v: 2, commit: 1, entries: state.entries.map(entry => ({ id: entry.id, d: entry.d })) }

  const sameIds = (a, b) => a.length === b.length && a.every((entry, i) => entry.id === b[i].id)

  // План записи: список диалогов, пригодных к shards (объекты с неповторяющимся
  // id), либо inline — целиком одним файлом. Неудобная история не теряется и не
  // переусложняется: просто перестаёт быть инкрементальной.
  function shardPlan(value) {
    if (!Array.isArray(value)) return { inline: true }
    const seen = new Set()
    const entries = []
    for (let i = 0; i < value.length; i++) {
      const el = value[i]
      const hasId = el && typeof el === 'object'
        && (typeof el.id === 'string' || typeof el.id === 'number') && String(el.id) !== ''
      if (!hasId) return { inline: true }
      const id = String(el.id)
      if (seen.has(id)) return { inline: true }
      seen.add(id)
      entries.push({ id, name: nameOf(id) })
    }
    return { entries }
  }

  // A generation consists of immutable encrypted stages and a small encrypted
  // redo record. V2 filenames and index format stay unchanged. Publication and
  // installation below are synchronous with respect to the event loop: a quit
  // flush can't run between the epoch check and the last index rename.
  const journalOf = key => path.join(dirOf(key), '_commit.v2')
  const stageOf = (key, name, tx) => shardFileOf(key, name) + '.' + tx + '.stage'
  const hashBytes = bytes => createHash('sha256').update(bytes).digest('hex')
  const bodyName = name => typeof name === 'string' && /^(?:[0-9a-f]{64}|_inline)$/.test(name)
  const isHash = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s)
  const oldStage = /^(?:[0-9a-f]{64}|_inline|index)\.json\.[0-9a-f-]{36}\.stage$/
  const orphanScanDone = new Set()

  function cleanAbandonedStages(key) {
    // A crash before publishing a journal can leave encrypted scratch files.
    // Wait a day so an independent reader cannot erase an active save.
    if (orphanScanDone.has(key)) return
    orphanScanDone.add(key)
    try {
      for (const name of fs.readdirSync(dirOf(key))) {
        if (!oldStage.test(name)) continue
        const file = path.join(dirOf(key), name)
        if (Date.now() - fs.statSync(file).mtimeMs > 24 * 60 * 60 * 1000) fs.unlinkSync(file)
      }
    } catch (error) {
      if (error.code !== 'ENOENT') onEvent('tmp-cleanup-failed', { key })
    }
  }

  function validateJournal(journal) {
    const { tx, writes, retire } = journal || {}
    if (journal?.v !== 1 || typeof tx !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(tx)
      || !Array.isArray(writes) || !writes.length || !Array.isArray(retire)) throw new Error('bulk-store: invalid pending transaction')
    const names = new Set()
    for (let i = 0; i < writes.length; i++) {
      const row = writes[i]
      if (!row || !(i === writes.length - 1 ? row.name === 'index' : bodyName(row.name))
        || !isHash(row.hash) || names.has(row.name)) throw new Error('bulk-store: invalid transaction entry')
      names.add(row.name)
    }
    for (const name of retire) {
      if (!bodyName(name) || names.has(name)) throw new Error('bulk-store: invalid retired entry')
      names.add(name)
    }
  }

  function installJournal(key, journal, replay) {
    validateJournal(journal)
    if (replay) {
      // Check the entire redo set before installing any further files.
      for (const row of journal.writes) {
        const stage = stageOf(key, row.name, journal.tx)
        const candidate = fs.existsSync(stage) ? stage : shardFileOf(key, row.name)
        if (!fs.existsSync(candidate) || hashBytes(fs.readFileSync(candidate)) !== row.hash) {
          throw new Error('bulk-store: damaged transaction stage')
        }
      }
    }
    for (const row of journal.writes) {
      const file = shardFileOf(key, row.name)
      const stage = stageOf(key, row.name, journal.tx)
      try {
        renameWithRetrySync(stage, file)
      } catch (error) {
        // A missing stage on replay means the previous process may already
        // have installed it. Never just assume an older destination is valid.
        if (!replay || error.code !== 'ENOENT' || hashBytes(fs.readFileSync(file)) !== row.hash) throw error
      }
    }
    // The index was the last installed file. Only now can any old body go.
    for (const name of journal.retire) {
      try { fs.unlinkSync(shardFileOf(key, name)) } catch (error) {
        if (error.code !== 'ENOENT') { onEvent('prune-failed', { key, error: reason(error) }); throw error }
      }
    }
    fs.unlinkSync(journalOf(key))
  }

  function recoverJournal(key) {
    const file = journalOf(key)
    if (!fs.existsSync(file)) return true
    // Do not quarantine a torn marker and carry on with a mixed generation.
    // Leave its encrypted bytes and stages intact until recovery succeeds.
    const envelope = JSON.parse(fs.readFileSync(file, 'utf8'))
    let journal
    try { journal = decode(envelope) } catch (error) {
      if (!envelopeShape(envelope)) throw error
      loseKey(key, file)
      return false
    }
    installJournal(key, journal, true)
    shardState.delete(key)
    onEvent('recovered-transaction', { key })
    return true
  }

  // Capture the reference, renderer-supplied digests and serialized *changed*
  // bodies in one uninterrupted tick. No 27 MB clone for a one-chat update.
  function snapshot(key, value, given) {
    if (fs.existsSync(journalOf(key))) {
      const back = readSharded(key)
      if (!back.found || blocked.has(key)) throw new Error('bulk-store: pending transaction could not be recovered')
    }
    const before = diskOf(key)
    const plan = shardPlan(value)
    const writes = []
    let next
    if (plan.inline) {
      const json = JSON.stringify(value)
      const d = histDigest(json ?? '')
      if (before.inlineDigest === d && !before.indexDirty) return null
      writes.push({ name: '_inline', json })
      next = { entries: [], byName: new Map(), inlineDigest: d, indexDirty: false }
    } else {
      const entries = plan.entries
      // every в set пропускает дыры разреженного массива. Без digest у нового
      // чата undefined совпадал с отсутствующим ключом byName и тело терялось.
      const supplied = Array.isArray(given) && given.length === entries.length && !given.includes(undefined)
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]
        // Если считаем digest сами, на запись идут те же байты. Не держим
        // строки неизменённых диалогов и не собираем изменённые второй раз.
        const json = supplied ? undefined : JSON.stringify(value[i])
        entry.d = supplied ? given[i] : histDigest(json ?? '')
        if (before.byName.get(entry.name) !== entry.d) {
          writes.push({ name: entry.name, json: supplied ? JSON.stringify(value[i]) : json })
        }
      }
      if (!writes.length && before.inlineDigest === null && !before.indexDirty && sameIds(before.entries, entries)) return null
      next = { entries, byName: new Map(entries.map(e => [e.name, e.d])), inlineDigest: null, indexDirty: false }
    }
    const retire = before.entries.filter(e => !next.byName.has(e.name)).map(e => e.name)
    if (before.inlineDigest !== null && next.inlineDigest === null) retire.push('_inline')
    writes.push({ name: 'index', json: JSON.stringify(indexBody(next)) })
    return { tx: randomUUID(), writes, retire, next, published: false }
  }

  function stageBytes(row) {
    const bytes = JSON.stringify(encode(row.json))
    row.hash = hashBytes(bytes)
    return bytes
  }

  function publish(key, batch) {
    const journal = { v: 1, tx: batch.tx, writes: batch.writes.map(({ name, hash }) => ({ name, hash })), retire: batch.retire }
    writeEnvelopeFileSync(journalOf(key), journal)
    batch.published = true
    installJournal(key, journal, false)
    shardState.set(key, batch.next)
  }

  function abandon(key, batch) {
    if (batch.published) return // recovery owns all staged files now
    for (const row of batch.writes) {
      try { fs.unlinkSync(stageOf(key, row.name, batch.tx)) } catch (error) {
        if (error.code !== 'ENOENT') onEvent('tmp-cleanup-failed', { key })
      }
    }
  }

  function writeValueSync(key, value, given) {
    if (!shardedActive(key)) return writeFileSync(key, value)
    const batch = snapshot(key, value, given)
    if (!batch) return
    try {
      fs.mkdirSync(dirOf(key), { recursive: true })
      for (const row of batch.writes) fs.writeFileSync(stageOf(key, row.name, batch.tx), stageBytes(row))
      publish(key, batch)
    } finally { abandon(key, batch) }
  }

  async function writeValueAsync(key, value, epoch, given) {
    if (!shardedActive(key)) return writeFileAsync(key, value, epoch)
    const batch = snapshot(key, value, given)
    if (!batch) return
    try {
      await fs.promises.mkdir(dirOf(key), { recursive: true })
      for (const row of batch.writes) {
        if (epoch !== syncEpoch) return
        await fs.promises.writeFile(stageOf(key, row.name, batch.tx), stageBytes(row))
      }
      if (epoch === syncEpoch) publish(key, batch)
    } finally { abandon(key, batch) }
  }

  // ─── v2: чтение ──────────────────────────────────────────────────────────

  function readSharded(key) {
    // A published redo record is stronger evidence than any old settings or
    // v1 file, even if the writer never got as far as installing index.json.
    try {
      if (!recoverJournal(key)) {
        requireRecovery(key, 'journal-unreadable')
        return { found: false, keyLost: true }
      }
    } catch (error) {
      requireRecovery(key, 'journal-incomplete')
      throw error
    }
    cleanAbandonedStages(key)
    const head = readEnvelope(indexFileOf(key), key)
    if (head.keyLost) return head
    if (!head.found) return rebuildFromShards(key)
    const index = head.value
    if (index && index.v === 2 && index.inline === true && !Array.isArray(index.entries)) {
      const body = readEnvelope(inlineFileOf(key), key)
      if (!body.found) {
        keyLost.delete(key)
        requireRecovery(key, 'inline-unreadable')
        return { found: false }
      }
      shardState.set(key, { entries: [], byName: new Map(), inlineDigest: digestOf(body.value), indexDirty: false })
      return { found: true, value: body.value }
    }
    const ids = new Set()
    if (index?.v !== 2 || index.inline === true || !Array.isArray(index.entries) ||
        index.entries.some(item => {
          if (!item || typeof item.id !== 'string' || !item.id || !Number.isFinite(item.d) || ids.has(item.id)) return true
          ids.add(item.id)
          return false
        })) {
      requireRecovery(key, 'index-invalid')
      return rebuildFromShards(key)
    }
    const value = []
    const entries = []
    // Older writers could save revision N with revision N+1's digest. Derive
    // these once from the readable body, then persist the upgraded manifest.
    const legacyDigests = index.commit !== 1
    for (const item of index.entries) {
      const name = nameOf(item.id)
      const read = readEnvelope(shardFileOf(key, name), key)
      if (read.found && validBody(read.value) && String(read.value.id) === item.id) {
        value.push(read.value)
        entries.push({ id: item.id, name, d: legacyDigests ? digestOf(read.value) : item.d })
      } else {
        // A readable index proves this is not a blank profile. Never shrink it
        // to the readable subset on the next automatic save or quit.
        keyLost.delete(key)
        requireRecovery(key, 'shard-unreadable')
      }
    }
    if (!blocked.has(key)) {
      shardState.set(key, { entries, byName: new Map(entries.map(entry => [entry.name, entry.d])), inlineDigest: null, indexDirty: legacyDigests })
    }
    return { found: true, value }
  }

  function validBody(value) {
    return value && typeof value === 'object' && !Array.isArray(value) &&
      (typeof value.id === 'number' || typeof value.id === 'string') && String(value.id) !== ''
  }

  function rebuildFromShards(key) {
    const names = fs.readdirSync(dirOf(key))
    // Foreign JSON files are not shards. Do not decode or quarantine them.
    const files = names.filter(name => /^[0-9a-f]{64}\.json$/.test(name))
    const inline = names.includes('_inline.json')
    if (names.some(name => /^(?:[0-9a-f]{64}|_inline)\.json\.corrupt-/.test(name))) {
      requireRecovery(key, 'shard-unreadable')
    }
    if (inline && files.length) requireRecovery(key, 'layout-conflict')
    if (!files.length && inline) {
      const body = readEnvelope(inlineFileOf(key), key)
      if (body.found) {
        shardState.set(key, { entries: [], byName: new Map(), inlineDigest: digestOf(body.value), indexDirty: true })
        return { found: true, value: body.value, rebuilt: true }
      }
      requireRecovery(key, 'inline-unreadable')
    }
    if (!files.length) {
      if (names.some(name => name.startsWith('index.json.corrupt-'))) requireRecovery(key, 'index-unreadable')
      return { found: false }
    }
    const value = []
    for (const name of files) {
      const read = readEnvelope(path.join(dirOf(key), name), key)
      if (read.found && validBody(read.value) && name === nameOf(read.value.id) + '.json') {
        value.push(read.value)
      } else {
        keyLost.delete(key)
        requireRecovery(key, 'shard-unreadable')
      }
    }
    if (!value.length) return { found: false }
    value.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
    const entries = value.map(el => ({ id: String(el.id), name: nameOf(String(el.id)), d: digestOf(el) }))
    shardState.set(key, { entries, byName: new Map(entries.map(entry => [entry.name, entry.d])), inlineDigest: null, indexDirty: true })
    return { found: true, value, rebuilt: true }
  }

  // This is only used when the index is missing and old storage still exists.
  // Timestamps and row counts cannot distinguish a partial first migration
  // from real edits/deletions. Only exact rows are evidence of inclusion.
  function includesRows(full, part) {
    if (!Array.isArray(full) || !Array.isArray(part) || !full.every(validBody) || !part.every(validBody)) return false
    const rows = new Map(full.map(row => [String(row.id), row]))
    if (rows.size !== full.length) return false
    return part.every(row => {
      const id = String(row.id)
      if (JSON.stringify(rows.get(id)) !== JSON.stringify(row)) return false
      rows.delete(id)
      return true
    })
  }

  function readExistingShards(key, fallback) {
    const current = readSharded(key)
    if (current.found && !current.rebuilt) return current
    if (current.keyLost) {
      if (fs.existsSync(fileOf(key)) || legacy?.has(key)) requireRecovery(key, 'source-conflict')
      return { found: true, value: fallback }
    }
    if (!current.found && !blocked.has(key)) return current // nothing committed: initial migration
    const absent = Symbol('absent')
    let old = absent
    if (fs.existsSync(fileOf(key))) {
      const file = readFile(key)
      if (file.found) old = file.value
      else requireRecovery(key, 'source-unreadable')
    } else if (legacy?.has(key)) {
      old = legacy.read(key, absent)
      if (old === absent) requireRecovery(key, 'source-unreadable')
    }
    if (!current.found) return { found: true, value: old === absent ? fallback : old }
    if (old !== absent && !includesRows(current.value, old)) {
      requireRecovery(key, 'source-conflict')
      if (includesRows(old, current.value)) return { found: true, value: old }
    }
    return current
  }

  // Build and read back a new dataset off to the side. Interrupted migrations
  // leave the original source or a complete publication, never a partial live
  // folder. Cleanup is restricted to this call's own staging directory.
  function installMigration(key, value, sourceUnchanged) {
    fs.mkdirSync(dir, { recursive: true })
    const root = fs.mkdtempSync(path.join(dir, '.bulk-migration-'))
    const shards = shardedActive(key)
    const target = shards ? dirOf(key) : fileOf(key)
    const options = { dir: root, encode, decode, isEnvelope, shardKeys: shards ? [key] : [] }
    const expected = JSON.stringify(value)
    try {
      const writer = create(options)
      writer.set(key, value)
      writer.flushSync()
      const staged = create(options)
      const back = staged.get(key, undefined)
      if (staged.integrity().unreadable.length || JSON.stringify(back) !== expected) {
        throw Error('migration verification failed')
      }
      if (!sourceUnchanged()) {
        requireRecovery(key, 'source-changed')
        throw Error('migration source changed')
      }
      if (fs.existsSync(target)) {
        // Only a genuinely empty stub can be left by a first interrupted
        // migration. A non-empty destination is evidence, not scratch space.
        if (!shards || fs.readdirSync(target).length) {
          requireRecovery(key, 'destination-not-empty')
          throw Error('migration target occupied')
        }
        fs.rmdirSync(target)
      }
      renameWithRetrySync(path.join(root, path.basename(target)), target)
      const live = shards ? readSharded(key) : readFile(key)
      if (!live.found || blocked.has(key) || JSON.stringify(live.value) !== expected) {
        requireRecovery(key, 'migration-unverified')
        throw Error('installed migration did not verify')
      }
    } catch (error) {
      if (fs.existsSync(target)) requireRecovery(key, 'migration-incomplete')
      throw error
    } finally {
      if (path.dirname(path.resolve(root)) === path.resolve(dir) && path.basename(root).startsWith('.bulk-migration-')) {
        try { fs.rmSync(root, { recursive: true, force: true }) } catch { onEvent('migrate-cleanup-failed', { key }) }
      }
    }
  }

  function migrateV1toV2(key, value) {
    const file = fileOf(key)
    const name = path.basename(file)
    let before
    try {
      before = hashBytes(fs.readFileSync(file))
      const backupFn = typeof preBackup === 'function' ? preBackup : preUpdateBackup.createBackup
      const backup = backupFn({ rootDir: dir, targets: [name], requiredFiles: [name], reason: `v1-to-v2:${key}`, onEvent })
      if (!backup?.ok || backup.skipped || !backup.files?.includes(name) || !backup.backupDir ||
          !preUpdateBackup.verifyBackupIntegrity(backup.backupDir).ok ||
          hashBytes(fs.readFileSync(path.join(backup.backupDir, name))) !== before) {
        throw Error('migration backup not verified')
      }
    } catch {
      stayV1.add(key)
      requireRecovery(key, 'backup-unverified')
      onEvent('migrate-v2-backup-failed', { key })
      return false
    }
    try {
      installMigration(key, value, () => hashBytes(fs.readFileSync(file)) === before)
    } catch {
      stayV1.add(key)
      onEvent('migrate-v2-failed', { key })
      return false
    }
    // Publication is already verified. Failed source cleanup must not undo it.
    try {
      renameWithRetrySync(file, `${file}.migrated-${Date.now()}-${randomUUID().slice(0, 8)}`)
    } catch { onEvent('migration-source-retained', { key }) }
    onEvent('migrated-v2', { key, files: shardState.get(key)?.entries?.length ?? 0 })
    return true
  }

  function migrate(key, fallback) {
    if (!legacy || !legacy.has(key)) return { value: fallback, migrated: false }
    const unreadable = Symbol('unreadable')
    const value = legacy.read(key, unreadable)
    if (value === unreadable) {
      requireRecovery(key, 'legacy-unreadable')
      onEvent('migration-unreadable', { key })
      return { value: fallback, migrated: false, keepLegacy: true }
    }
    try {
      // The settings adapter requires an explicit verified result. Preserve
      // compatibility with in-memory adapters whose backup hook returns void.
      const copy = legacy.backup?.()
      if ((legacy.requiresVerifiedBackup || copy !== undefined) && (!copy?.ok || copy.skipped)) {
        throw Error('backup unavailable')
      }
    } catch {
      requireRecovery(key, 'backup-unverified')
      return { value, migrated: false, keepLegacy: true }
    }
    const original = JSON.stringify(value)
    try {
      installMigration(key, value, () => JSON.stringify(legacy.read(key, unreadable)) === original)
    } catch {
      onEvent('migrate-failed', { key })
      return { value, migrated: false, keepLegacy: true }
    }
    try { legacy.drop(key) } catch { onEvent('migration-source-retained', { key }) }
    onEvent('migrated', { key, bytes: Buffer.byteLength(original) })
    return { value, migrated: true }
  }

  const stayLegacy = new Set()

  function get(key, fallback) {
    if (cache.has(key)) return cache.get(key)
    // Набор с потерянным ключом перечитывать бессмысленно: файл цел, причина до
    // перезапуска не изменится, а перечитывать 10 МБ на каждое обращение окна —
    // это ещё и тормоза. Пустой ответ здесь честен: он отдаётся вместе с
    // integrity(), по которому главный процесс говорит человеку, что случилось.
    if (keyLost.has(key)) return fallback
    if (stayLegacy.has(key)) return legacy.read(key, fallback)
    if (shardedActive(key) && fs.existsSync(dirOf(key))) {
      const current = readExistingShards(key, fallback)
      if (current.found) {
        cache.set(key, current.value)
        return current.value
      }
    }
    const read = readFile(key)
    if (read.found) {
      if (shardedActive(key)) migrateV1toV2(key, read.value)
      cache.set(key, read.value)
      return read.value
    }
    if (read.keyLost) return fallback
    // Файл остался на диске нечитаемым. Перенос из старого места пишет новый
    // файл поверх него, поэтому сюда не идём: читаем старое место, если оно
    // что-то хранит, и оставляем ключ заблокированным для записи.
    if (blocked.has(key)) {
      if (legacy?.has(key)) {
        stayLegacy.add(key)
        return legacy.read(key, fallback)
      }
      return fallback
    }
    const moved = migrate(key, fallback)
    if (moved.keepLegacy) {
      // Перенести не удалось — продолжаем работать со старым местом, как
      // раньше. Хуже по скорости, но ничего не теряется.
      stayLegacy.add(key)
      return moved.value
    }
    cache.set(key, moved.value)
    return moved.value
  }

  // localStorage must survive a failed/partial handoff. A warm cache and
  // even a successful flush are not proof: reopen the real index and bodies.
  async function importLegacyHistory(key, incoming) {
    const keep = { migrated: 0, verified: false }
    if (!Array.isArray(incoming) || !incoming.length || !includesRows(incoming, incoming)) return keep
    const current = get(key, undefined)
    if (!shardedActive(key) || stayLegacy.has(key) || blocked.has(key) || lostThisSession.has(key)) return keep
    // A committed empty list is a real deletion, not a new profile.
    const fresh = !shardState.has(key) && !dirty.has(key) &&
      (current === undefined || (Array.isArray(current) && !current.length)) &&
      !fs.existsSync(fileOf(key)) && (!fs.existsSync(dirOf(key)) || !fs.readdirSync(dirOf(key)).length)
    if (fresh) set(key, incoming)
    await flush()
    if (dirty.has(key) || !fs.existsSync(indexFileOf(key))) return keep
    const disk = readSharded(key)
    if (!disk.found || disk.rebuilt || blocked.has(key) || lostThisSession.has(key)) {
      requireRecovery(key, 'handoff-unverified')
      return keep
    }
    if (!includesRows(disk.value, incoming)) return keep
    return { migrated: fresh ? incoming.length : 0, verified: true }
  }

  function set(key, value, digests) {
    // Cold writes must honor the existing index, migration and key-loss policy.
    if (!cache.has(key) && !stayLegacy.has(key) && (shardKeysSet.has(key) || legacy?.has(key))) get(key, undefined)
    const blockedBecause = blocked.get(key)
    if (blockedBecause) throw new Error(`Не удалось сохранить ${key}: ${blockedBecause}; запись заблокирована, чтобы сохранить исходные данные.`)
    archiveKeyLost(key)
    if (stayLegacy.has(key)) return legacy.write(key, value)
    if (shardKeysSet.has(key)) {
      // Digest'ы окна принимаются только выровненные по списку; любые другие —
      // как будто их нет: хранилище посчитает их само (медленнее, но честно).
      const length = Array.isArray(value) ? value.length : -1
      valueDigests.set(key, Array.isArray(digests) && digests.length === length
        && digests.every(digest => typeof digest === 'number' && Number.isFinite(digest)) ? [...digests] : null)
    }
    cache.set(key, value)
    revisions.set(key, (revisions.get(key) || 0) + 1)
    dirty.add(key)
    clearTimeout(timer)
    timer = setTimeout(() => { timer = null; flush().catch(error => onEvent('write-failed', { error: reason(error) })) }, WRITE_DELAY_MS)
    timer.unref?.()
  }

  // Записи идут по очереди: пока пишется одна, следующая ждёт и потом пишет
  // самое свежее. Две записи одного файла одновременно — это гонка за .tmp.
  async function flush() {
    if (writing) {
      await writing
      // A set/flush can be queued after the drain has finished but before
      // its owner clears writing. Never acknowledge that set on the old run.
      if (dirty.size) return flush()
      return
    }
    clearTimeout(timer)
    timer = null
    const run = (async () => {
      while (dirty.size) {
        const errors = []
        for (const key of [...dirty]) {
          if (!dirty.has(key)) continue
          const revision = revisions.get(key), epoch = syncEpoch
          const started = Date.now()
          try {
            await writeValueAsync(key, cache.get(key), epoch, valueDigests.get(key))
            if (epoch === syncEpoch && revisions.get(key) === revision) dirty.delete(key)
            onEvent('written', { key, ms: Date.now() - started })
          } catch (error) {
            // Keep this and every unattempted key dirty. Continue other datasets.
            errors.push(error)
          }
        }
        if (errors.length) throw new AggregateError(errors, 'bulk-store: запись не завершена')
      }
    })()
    writing = run
    try {
      await run
    } catch (error) {
      // Ожидающий узнаёт ту же причину, что и журнал: иначе окно решает, что
      // история сохранена, и человек теряет написанное молча.
      settleIdle(error)
      throw error
    } finally { if (writing === run) writing = null }
    if (dirty.size) return flush()
    settleIdle()
  }

  function settleIdle(error) {
    const waiters = idleWaiters
    idleWaiters = []
    idlePromise = null
    for (const waiter of waiters) error ? waiter.reject(error) : waiter.resolve()
  }

  // Ждать склеенную запись, а не запускать новую: несколько set подряд делят
  // одну запись, и все ожидающие получают её исход.
  function whenIdle() {
    if (!dirty.size && !writing) return Promise.resolve()
    if (!idlePromise) idlePromise = new Promise((resolve, reject) => { idleWaiters.push({ resolve, reject }) })
    const wait = idlePromise
    // После неудачной записи таймера уже нет: не оставлять ожидающего навсегда.
    if (dirty.size && !timer && !writing) flush().catch(() => {})
    return wait
  }

  // При выходе ждать нельзя: всё несохранённое пишется синхронно.
  function flushSync() {
    clearTimeout(timer)
    timer = null
    syncEpoch++
    const errors = []
    for (const key of [...dirty]) {
      try {
        writeValueSync(key, cache.get(key), valueDigests.get(key))
        dirty.delete(key)
      } catch (error) { errors.push(error) }
    }
    if (errors.length) {
      const failure = new AggregateError(errors, 'bulk-store: сохранение при выходе не завершено')
      settleIdle(failure)
      throw failure
    }
    settleIdle()
  }

  // Что не читается и почему — для главного процесса: он обязан сказать человеку
  // причину вместо молча пустого списка чатов. `unreadable` — за всю сессию,
  // `keyLost` — что не читается прямо сейчас (пока это не уложено в архив),
  // `corrupt` — из тех, что не открылись за сессию, какие: файлы, которые не
  // удалось разобрать (карантин), а не целые конверты с чужим ключом.
  function integrity() {
    return { keyLost: [...keyLost], unreadable: [...lostThisSession], blocked: [...blocked.keys()], corrupt: [...corruptThisSession], recovery: Object.fromEntries(recovery) }
  }

  return { get, set, flush, flushSync, whenIdle, fileOf, pending: () => dirty.size, integrity, importLegacyHistory }
}

module.exports = { create, WRITE_DELAY_MS, digestOf }
