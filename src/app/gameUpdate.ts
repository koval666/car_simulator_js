import { fetchGameVersion } from './gameVersion'

const current = import.meta.env.VITE_GAME_VERSION
const compare = new Intl.Collator('en', { numeric: true }).compare

export function startGameUpdates(atHome: () => boolean) {
    const address = new URL(location.href)
    const attempted = address.searchParams.get('gameUpdate')
    if (attempted === current) {
        address.searchParams.delete('gameUpdate')
        history.replaceState(history.state, '', address)
    }

    let available: string | undefined
    let checking = false
    let navigating = false

    async function check() {
        if (checking || navigating) return
        checking = true
        const version = await fetchGameVersion()
        checking = false
        if (!version) return
        available = compare(version, current) > 0 ? version : undefined
        tryUpdate()
    }

    function tryUpdate() {
        if (!available || navigating || document.hidden || !navigator.onLine || !atHome()) return
        if (attempted && compare(available, attempted) <= 0) return

        const target = new URL(location.href)
        target.searchParams.set('gameUpdate', available)
        navigating = true
        location.replace(target)
    }

    function homeOpened() {
        tryUpdate()
        void check()
    }

    window.setInterval(check, 5 * 60 * 1000)
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) void check()
    })
    document.addEventListener('close', () => {
        if (atHome()) homeOpened()
    }, true)
    void check()
    return homeOpened
}
