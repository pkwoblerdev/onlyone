/* Вход по подписке (OAuth 2.0 + PKCE) в Настройки -> Провайдеры для OpenAI / Anthropic. */
(function (root) {
  'use strict'

  const SUPPORTED = new Set(['openai', 'anthropic'])

  function create({ t, $, refreshProvider }) {
    let currentProvider = ''
    let wired = false
    let transientMsg = null // { provider, text, isError }

    const group = () => $('providerOAuthGroup')
    const badge = () => $('providerOAuthState')
    const clientInput = () => $('providerOAuthClientId')
    const msg = () => $('providerOAuthMessage')
    const btnLogin = () => $('btnOAuthLogin')
    const btnCancel = () => $('btnOAuthCancel')
    const btnRefresh = () => $('btnOAuthRefresh')
    const btnLogout = () => $('btnOAuthLogout')

    function setMsg(text, isError = false) {
      const el = msg()
      if (!el) return
      el.textContent = text || ''
      el.classList.toggle('error', Boolean(isError && text))
    }

    function applyStatus(st) {
      const box = group()
      if (!box) return
      if (!st || !st.supported) {
        box.hidden = true
        return
      }
      box.hidden = false
      const inp = clientInput()
      if (inp && document.activeElement !== inp) inp.value = st.clientId || ''

      const b = badge()
      if (b) {
        b.classList.remove('ok', 'warn')
        if (st.pending) { b.textContent = t('Ожидаем вход…'); b.classList.add('warn') }
        else if (st.connected && !st.expired) { b.textContent = t('Подключено'); b.classList.add('ok') }
        else if (st.connected && st.expired) { b.textContent = t('Сессия истекла'); b.classList.add('warn') }
        else if (!st.configured) { b.textContent = t('Нужен Client ID') }
        else { b.textContent = t('Не подключено') }
      }

      if (btnLogin()) {
        btnLogin().hidden = Boolean(st.pending)
        btnLogin().textContent = st.connected ? t('Переподключить') : t('Войти через браузер')
      }
      if (btnCancel()) btnCancel().hidden = !st.pending
      if (btnRefresh()) btnRefresh().hidden = !(st.connected && st.hasRefreshToken)
      if (btnLogout()) btnLogout().hidden = !st.connected
      if (st.lastError) setMsg(st.lastError, true)
    }

    async function sync(providerId) {
      const nextProvider = String(providerId || '')
      if (nextProvider !== currentProvider) transientMsg = null
      currentProvider = nextProvider
      const box = group()
      if (!box) return
      if (!SUPPORTED.has(currentProvider) || !root.electronAPI?.oauthStatus) {
        box.hidden = true
        return
      }
      wire()
      const preserved = transientMsg && transientMsg.provider === currentProvider ? transientMsg : null
      setMsg(preserved ? preserved.text : '', preserved ? preserved.isError : false)
      try {
        const st = await root.electronAPI.oauthStatus(currentProvider)
        if (currentProvider === nextProvider) {
          applyStatus(st)
          if (preserved && !st?.lastError) setMsg(preserved.text, preserved.isError)
          return true
        }
      } catch {
        if (currentProvider === nextProvider) box.hidden = true
      }
      return false
    }

    function wire() {
      if (wired) return
      wired = true
      clientInput()?.addEventListener('change', async () => {
        const pid = currentProvider
        if (!SUPPORTED.has(pid)) return
        transientMsg = null
        try {
          const res = await root.electronAPI.oauthSetConfig(pid, clientInput().value.trim())
          if (currentProvider !== pid) return
          if (res?.ok) { applyStatus(res.status); setMsg(t('Client ID сохранён')) }
          else setMsg(res?.message || t('Не удалось сохранить Client ID'), true)
        } catch (err) {
          if (currentProvider === pid) setMsg(err?.message || t('Не удалось сохранить Client ID'), true)
        }
      })
      btnLogin()?.addEventListener('click', async () => {
        const pid = currentProvider
        if (!SUPPORTED.has(pid)) return
        transientMsg = null
        const cid = clientInput()?.value.trim() || ''
        setMsg(t('Открываем браузер для входа…'))
        if (btnLogin()) btnLogin().hidden = true
        if (btnCancel()) btnCancel().hidden = false
        let applied = false
        try {
          const res = await root.electronAPI.oauthLogin(pid, cid)
          if (currentProvider !== pid) return
          if (res?.ok) {
            applyStatus(res.status)
            applied = true
            transientMsg = { provider: pid, text: t('OAuth-сессия подключена'), isError: false }
            setMsg(transientMsg.text)
            if (typeof refreshProvider === 'function') await refreshProvider()
          } else {
            applied = await sync(pid)
            if (currentProvider === pid) setMsg(res?.message || t('Вход не выполнен'), true)
          }
        } catch (err) {
          if (currentProvider === pid) {
            applied = await sync(pid)
            if (currentProvider === pid) setMsg(err?.message || t('Вход не выполнен'), true)
          }
        } finally {
          if (currentProvider === pid && !applied) {
            if (btnLogin()) btnLogin().hidden = false
            if (btnCancel()) btnCancel().hidden = true
          }
        }
      })
      btnCancel()?.addEventListener('click', async () => {
        const pid = currentProvider
        if (!SUPPORTED.has(pid)) return
        transientMsg = null
        try {
          await root.electronAPI.oauthCancel(pid)
        } finally {
          if (currentProvider === pid) {
            await sync(pid)
            if (currentProvider === pid) setMsg(t('Вход отменён'))
          }
        }
      })
      btnRefresh()?.addEventListener('click', async () => {
        const pid = currentProvider
        if (!SUPPORTED.has(pid)) return
        transientMsg = null
        if (btnRefresh()) btnRefresh().disabled = true
        try {
          const res = await root.electronAPI.oauthRefresh(pid)
          if (currentProvider !== pid) return
          if (res?.ok) {
            applyStatus(res.status)
            transientMsg = { provider: pid, text: t('Токен обновлён'), isError: false }
            setMsg(transientMsg.text)
            if (typeof refreshProvider === 'function') await refreshProvider()
          } else {
            setMsg(res?.message || t('Не удалось обновить токен'), true)
          }
        } catch (err) {
          if (currentProvider === pid) setMsg(err?.message || t('Не удалось обновить токен'), true)
        } finally {
          if (btnRefresh()) btnRefresh().disabled = false
        }
      })
      btnLogout()?.addEventListener('click', async () => {
        const pid = currentProvider
        if (!SUPPORTED.has(pid)) return
        transientMsg = null
        if (btnLogout()) btnLogout().disabled = true
        try {
          const res = await root.electronAPI.oauthLogout(pid)
          if (currentProvider !== pid) return
          if (res?.ok) {
            applyStatus(res.status)
            transientMsg = { provider: pid, text: t('Сессия отключена'), isError: false }
            setMsg(transientMsg.text)
            if (typeof refreshProvider === 'function') await refreshProvider()
          } else if (res?.message) {
            setMsg(res.message, true)
          }
        } catch (err) {
          if (currentProvider === pid) setMsg(err?.message || t('Не удалось отключить сессию'), true)
        } finally {
          if (btnLogout()) btnLogout().disabled = false
        }
      })
    }

    return { sync }
  }

  root.OnlyoneProviderOAuth = { create }
})(window)
