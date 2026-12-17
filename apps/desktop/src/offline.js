(() => {
  const retryBtn = document.getElementById('retry-btn')
  const statusEl = document.getElementById('reconnect-status')
  const routeEl = document.getElementById('target-route')
  const bridge = window.reelArkDesktop

  let countdown = 5
  let reconnecting = false

  async function initState() {
    if (!bridge || typeof bridge.getOfflineState !== 'function') return
    try {
      const state = await bridge.getOfflineState()
      if (state && state.lastRoute && state.lastRoute !== '/' && routeEl) {
        routeEl.textContent = `恢复连接后将自动回到：${state.lastRoute}`
      }
    } catch {
      // Ignore state lookup error
    }
  }

  async function attemptReconnect(manual) {
    if (reconnecting || !bridge || typeof bridge.retryConnect !== 'function') return
    reconnecting = true
    if (retryBtn) retryBtn.disabled = true
    if (statusEl) {
      statusEl.textContent = manual ? '正在重新连接舟影云端服务…' : '正在自动探测网络连接…'
    }
    try {
      const ok = await bridge.retryConnect()
      if (!ok && statusEl) {
        countdown = 5
        statusEl.textContent = `仍未恢复连接，${countdown} 秒后自动重试`
      }
    } catch {
      countdown = 5
      if (statusEl) statusEl.textContent = `连接失败，${countdown} 秒后自动重试`
    } finally {
      reconnecting = false
      if (retryBtn) retryBtn.disabled = false
    }
  }

  if (retryBtn) {
    retryBtn.addEventListener('click', () => {
      void attemptReconnect(true)
    })
  }

  window.addEventListener('online', () => {
    void attemptReconnect(false)
  })

  window.setInterval(() => {
    if (reconnecting) return
    countdown -= 1
    if (countdown <= 0) {
      countdown = 5
      void attemptReconnect(false)
    } else if (statusEl) {
      statusEl.textContent = `${countdown} 秒后自动尝试重新连接`
    }
  }, 1000)

  void initState()
})()
