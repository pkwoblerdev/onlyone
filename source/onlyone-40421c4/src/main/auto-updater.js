'use strict'

const UPDATE_FEED_KEY = 'updateFeedUrl'
const UPDATE_AUTO_KEY = 'updateAutoCheck'

function normalizeNotes(info) {
  const notes = info?.releaseNotes
  if (!notes) return null
  if (typeof notes === 'string') return notes.replace(/<[^>]+>/g, '').trim().slice(0, 2000)
  if (Array.isArray(notes)) {
    return notes.map(n => String(n?.note || '').replace(/<[^>]+>/g, '').trim()).filter(Boolean).join('\n\n').slice(0, 2000)
  }
  return null
}

// electron-updater surfaces HTTP and YAML failures as raw stack text.
function describeUpdateError(error) {
  const raw = String(error?.message || error || '')
  const text = raw.toLowerCase()

  const gotHtml = /<!doctype html|<html[\s>]/i.test(raw)
  if (gotHtml || /yamlexception|cannot parse update info|document separator/i.test(raw)) {
    return gotHtml
      ? 'По этому адресу сервер отдаёт страницу сайта вместо latest.yml. Файл не выложен, либо сервер перенаправляет любой путь на index.html — раздайте папку как статические файлы.'
      : 'latest.yml по этому адресу повреждён или это не YAML.'
  }

  if (error?.code === 'ERR_UPDATER_NO_CHECKSUM' || /no file checksum/i.test(raw)) {
    return 'В latest.yml нет контрольной суммы sha512 — установщик ещё не качался и не мог повредиться. Перевыложите latest.yml рядом с установщиком.'
  }
  if (/cannot read properties|no files provided/i.test(raw)) {
    return 'Не разобрали latest.yml: файл пуст или это не YAML. Перевыложите его рядом с установщиком.'
  }

  if (/404|not found/.test(text)) return 'По адресу обновлений нет файла latest.yml. Положите его рядом с установщиком.'
  if (/enotfound|getaddrinfo/.test(text)) return 'Адрес обновлений не резолвится — проверьте домен.'
  if (/econnrefused|fetch failed|network|econnreset|socket|timeout/.test(text)) return 'Сервер обновлений недоступен.'
  if (/certificate|self-signed|ssl|tls/.test(text)) return 'Проблема с сертификатом HTTPS у сервера обновлений.'
  if (/403|unauthorized|401/.test(text)) return 'Сервер обновлений закрыт авторизацией.'
  if (/checksum|sha512|integrity/.test(text)) return 'Файл обновления повреждён — контрольная сумма не сошлась.'
  if (/dev-app-update|is not packaged/i.test(raw)) return 'Обновления работают только в установленной версии, не в режиме разработки.'

  const code = String(error?.code || '').replace(/[^\w.-]/g, '').slice(0, 40)
  return code ? 'Не удалось проверить обновления. Код ошибки: ' + code : 'Не удалось проверить обновления.'
}

function createAutoUpdater({ app, BrowserWindow, ipcMain, store, latency, tr, getMcpManager, isMainAppSender,
  loadUpdater = () => require('electron-updater').autoUpdater, timers = globalThis,
  releaseChannel = require('../../package.json').onlyoneChannel }) {
  const allowBetaUpdates = releaseChannel === 'experimental'
  let firstTimer = null, periodicTimer = null, periodicEligible = false
  let configuredFeed = null
  let updaterWired = false
  let updateState = { status: 'idle', version: null, notes: null, percent: 0, error: null }

  function updateFeedUrl() {
    const fallback = 'https://github.com/pkwoblerdev/onlyone/releases'
    const value = String(store.get(UPDATE_FEED_KEY) || '').trim()
    if (!value) return fallback
    try {
      const parsed = new URL(value)
      const host = parsed.hostname.toLowerCase().replace(/\.$/, '')
      const normalized = `${parsed.protocol}//${host}${parsed.port ? ':' + parsed.port : ''}${parsed.pathname}`.replace(/\/+$/, '')
      if (normalized === fallback && !parsed.username && !parsed.password && !parsed.search && !parsed.hash) return fallback
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password || ['pkwobler.best', 'pkwobler.dev'].some(domain => host === domain || host.endsWith('.' + domain))) return fallback
      return value
    } catch { return fallback }
  }

  // Automatic installation is limited to the project release channel.
  function autoUpdateEnabled() {
    return !process.env.PORTABLE_EXECUTABLE_FILE && store.get(UPDATE_AUTO_KEY) !== false && updateFeedUrl() === 'https://github.com/pkwoblerdev/onlyone/releases'
  }

  function sendUpdateState(patch = {}) {
    updateState = { ...updateState, ...patch }
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send('update-state', updateState)
    }
  }

  function getAutoUpdater() {
    const autoUpdater = loadUpdater()

    if (!updaterWired) {
      updaterWired = true
      autoUpdater.autoDownload = false
      autoUpdater.autoInstallOnAppQuit = false
      autoUpdater.logger = null
      const supportsUpdate = autoUpdater.isUpdateSupported?.bind(autoUpdater)
      // A prerelease manifest must not leak into stable even if it is published as the latest release.
      autoUpdater.isUpdateSupported = info =>
        (allowBetaUpdates || !/^\s*v?\d+\.\d+\.\d+-/.test(info?.version || '')) &&
        (supportsUpdate ? supportsUpdate(info) : true)

      let endUpdateSpan = null
      const updateSpan = label => {
        endUpdateSpan?.()
        endUpdateSpan = label ? latency.begin(label) : null
      }
      autoUpdater.on('checking-for-update', () => {
        updateSpan('update check')
        sendUpdateState({ status: 'checking', error: null })
      })
      autoUpdater.on('update-available', info => {
        updateSpan(`update download ${info?.version || ''}`.trim())
        latency.write(`update available ${info?.version || '?'}`)
        sendUpdateState({ status: 'available', version: info?.version || null, notes: normalizeNotes(info), error: null })
      })
      autoUpdater.on('update-not-available', () => {
        updateSpan(null)
        sendUpdateState({ status: 'current', version: app.getVersion(), notes: null, percent: 0, error: null })
      })
      autoUpdater.on('download-progress', progress => sendUpdateState({
        status: 'downloading', percent: Math.round(progress?.percent || 0)
      }))
      autoUpdater.on('update-downloaded', info => {
        updateSpan(null)
        latency.write(`update downloaded ${info?.version || '?'}`)
        sendUpdateState({ status: 'ready', version: info?.version || null, percent: 100, error: null })
      })
      autoUpdater.on('error', error => {
        updateSpan(null)
        latency.write(`update error ${String(error?.message || error).slice(0, 160)}`)
        sendUpdateState({ status: 'error', error: describeUpdateError(error) })
      })
    }

    autoUpdater.autoDownload = autoUpdateEnabled()
    autoUpdater.autoInstallOnAppQuit = autoUpdateEnabled()
    const feed = updateFeedUrl()
    autoUpdater.allowPrerelease = allowBetaUpdates
    if (feed === configuredFeed) return autoUpdater
    if (feed === 'https://github.com/pkwoblerdev/onlyone/releases') {
      autoUpdater.setFeedURL({ provider: 'github', owner: 'pkwoblerdev', repo: 'onlyone' })
    } else if (feed) {
      autoUpdater.setFeedURL({ provider: 'generic', url: feed })
    }
    configuredFeed = feed
    return autoUpdater
  }

  function startPeriodicChecks({ cliJob } = {}) {
    periodicEligible = !cliJob
    syncPeriodicChecks()
  }

  function syncPeriodicChecks() {
    // Тихая проверка через несколько секунд после старта. Изменение настройки
    // немедленно создаёт или снимает оба таймера, в том числе после старта.
    if (periodicEligible && app.isPackaged && autoUpdateEnabled()) {
      const look = () => {
        if (!autoUpdateEnabled() || !periodicEligible) return
        try {
          getAutoUpdater().checkForUpdates().catch(error => {
            sendUpdateState({ status: 'error', error: describeUpdateError(error) })
          })
        } catch (error) { sendUpdateState({ status: 'error', error: describeUpdateError(error) }) }
      }
      if (periodicTimer !== null) return
      firstTimer = timers.setTimeout(() => { firstTimer = null; look() }, 4000)
      periodicTimer = timers.setInterval(look, 6 * 60 * 60 * 1000)
      firstTimer?.unref?.()
      periodicTimer?.unref?.()
    } else {
      if (firstTimer !== null) timers.clearTimeout(firstTimer)
      if (periodicTimer !== null) timers.clearInterval(periodicTimer)
      firstTimer = null
      periodicTimer = null
    }
  }

  function registerIpc() {
    ipcMain.handle('get-update-state', async event => {
      if (typeof isMainAppSender === 'function' && !isMainAppSender(event)) return null
      return {
        ...updateState,
        currentVersion: app.getVersion(),
        feedUrl: updateFeedUrl(),
        autoCheck: autoUpdateEnabled(),
        packaged: app.isPackaged
      }
    })

    ipcMain.handle('set-update-settings', async (event, { feedUrl, autoCheck } = {}) => {
      if (typeof isMainAppSender === 'function' && !isMainAppSender(event)) throw new Error('forbidden')
      if (feedUrl !== undefined) {
        const value = String(feedUrl || '').trim()
        if (value) {
          let parsed
          try {
            parsed = new URL(value)
          } catch {
            throw new Error('Укажите корректный адрес вида https://example.com/updates/')
          }
          if (!['https:'].includes(parsed.protocol)) {
            throw new Error('Адрес обновлений должен быть HTTPS: по http фид подменяется в пути, и приложение ставит чужой файл.')
          }
          const host = parsed.hostname.toLowerCase().replace(/\.$/, '')
          if (parsed.username || parsed.password || ['pkwobler.best', 'pkwobler.dev'].some(domain => host === domain || host.endsWith('.' + domain))) {
            throw new Error('Указанный адрес обновлений не поддерживается политикой безопасности.')
          }
        }
        store.set(UPDATE_FEED_KEY, value && !value.endsWith('/') ? value + '/' : value)
      }
      if (typeof autoCheck === 'boolean') store.set(UPDATE_AUTO_KEY, autoCheck)
      // No new updater instance or network request just for opening settings.
      // An already-wired updater, however, must obey the new policy on quit.
      if (updaterWired) getAutoUpdater()
      syncPeriodicChecks()
      return {
        feedUrl: updateFeedUrl(),
        autoCheck: autoUpdateEnabled()
      }
    })

    ipcMain.handle('check-for-update', async event => {
      if (typeof isMainAppSender === 'function' && !isMainAppSender(event)) throw new Error('forbidden')
      if (process.env.PORTABLE_EXECUTABLE_FILE) throw new Error(tr('Автообновление доступно только в установленной версии. Скачайте новую portable-версию на странице выпусков.'))
      if (!app.isPackaged) {
        const message = 'Обновления работают только в установленной версии, не в режиме разработки.'
        sendUpdateState({ status: 'error', error: message })
        throw new Error(message)
      }
      if (!updateFeedUrl()) throw new Error('Адрес обновлений не настроен или недоступен.')
      try {
        await getAutoUpdater().checkForUpdates()
      } catch (error) {
        const message = describeUpdateError(error)
        sendUpdateState({ status: 'error', error: message })
        throw new Error(message)
      }
      return updateState
    })

    ipcMain.handle('download-update', async event => {
      if (typeof isMainAppSender === 'function' && !isMainAppSender(event)) throw new Error('forbidden')
      if (process.env.PORTABLE_EXECUTABLE_FILE) throw new Error(tr('Автообновление доступно только в установленной версии. Скачайте новую portable-версию на странице выпусков.'))
      if (!updateFeedUrl()) throw new Error('Адрес обновлений не настроен или недоступен.')
      try {
        await getAutoUpdater().downloadUpdate()
      } catch (error) {
        const message = describeUpdateError(error)
        sendUpdateState({ status: 'error', error: message })
        throw new Error(message)
      }
      return updateState
    })

    ipcMain.handle('install-update', async event => {
      if (typeof isMainAppSender === 'function' && !isMainAppSender(event)) throw new Error('forbidden')
      if (process.env.PORTABLE_EXECUTABLE_FILE) throw new Error(tr('Автообновление доступно только в установленной версии. Скачайте новую portable-версию на странице выпусков.'))
      if (updateState.status !== 'ready') throw new Error('Обновление ещё не скачано.')
      try { await getMcpManager?.()?.disconnectAll() } catch {}
      setImmediate(() => getAutoUpdater().quitAndInstall(true, true))
      return true
    })
  }

  return {
    updateFeedUrl,
    autoUpdateEnabled,
    sendUpdateState,
    getAutoUpdater,
    startPeriodicChecks,
    registerIpc
  }
}

module.exports = {
  UPDATE_FEED_KEY,
  UPDATE_AUTO_KEY,
  normalizeNotes,
  describeUpdateError,
  createAutoUpdater
}
