import { fetchGameVersion, updatedPage } from './gameVersion'

const current = import.meta.env.VITE_GAME_VERSION

export function startGameUpdates(atHome: () => boolean) {
    let available: string | undefined
    let checking = false
    let navigating = false
    let retry = window.setTimeout(check, 30_000)

    function canUpdate() {
        return !document.hidden && navigator.onLine && atHome()
    }

    async function check() {
        if (checking || navigating || document.hidden || !navigator.onLine) return
        checking = true
        clearTimeout(retry)
        try {
            available ??= await fetchGameVersion(current)
            if (!available || !canUpdate()) return

            const address = location.href
            const target = await updatedPage(available)
            if (!target) {
                available = undefined
                retry = window.setTimeout(check, 30_000)
                return
            }
            if (!canUpdate() || location.href !== address) return
            navigating = true
            location.replace(target)
        } finally {
            checking = false
        }
    }

    window.setInterval(check, 5 * 60 * 1000)
    window.addEventListener('online', check)
    window.addEventListener('pageshow', event => {
        if (event.persisted) void check()
    })
    document.addEventListener('visibilitychange', check)
    document.addEventListener('close', () => {
        if (atHome()) void check()
    }, true)
    return check
}
