const versionPattern = /^[1-9]\d{3}\.[1-9]\d*\.(0|[1-9]\d*)$/
const compare = new Intl.Collator('en', { numeric: true }).compare

export async function fetchGameVersion(current: string, timeoutMs = 10_000): Promise<string | undefined> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), timeoutMs)
    try {
        const response = await fetch(`version.json?t=${Date.now()}`, {
            cache: 'no-store',
            signal: controller.signal
        })
        if (!response.ok) return

        const manifest: unknown = await response.json()
        if (!manifest || typeof manifest !== 'object' || !('version' in manifest)) return

        const { version } = manifest
        if (typeof version !== 'string' || !versionPattern.test(version)) return
        if (!version.split('.').every(part => Number.isSafeInteger(Number(part)))) return
        if (compare(version, current) > 0) return version
    } catch {
        return undefined
    } finally {
        clearTimeout(timeout)
    }
}

export async function updatedPage(version: string): Promise<URL | undefined> {
    const target = new URL(location.href)
    target.searchParams.set('gameUpdate', version)
    target.searchParams.set('gameCheck', String(Date.now()))
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 5000)
    try {
        const response = await fetch(target, { signal: controller.signal })
        if (!response.ok) return
        const html = await response.text()
        if (html.includes(`<meta name="game-version" content="${version}">`)) return target
    } catch {
        return undefined
    } finally {
        clearTimeout(timeout)
    }
}

async function checkBeforeStart(current: string) {
    const address = new URL(location.href)
    const attempted = address.searchParams.get('gameUpdate')
    if (attempted !== null) {
        address.searchParams.delete('gameUpdate')
        address.searchParams.delete('gameCheck')
        history.replaceState(history.state, '', address)
        if (versionPattern.test(attempted) && compare(attempted, current) > 0) return false
    }

    const version = await fetchGameVersion(current, 2500)
    if (!version) return false
    const target = await updatedPage(version)
    if (!target) return false
    location.replace(target)
    return true
}

export async function startGame(current: string, load: () => Promise<unknown>) {
    if (await checkBeforeStart(current)) return
    try {
        await load()
    } catch (error) {
        const message = document.createElement('dialog')
        message.textContent = 'Не удалось загрузить игру. Проверяем обновление…'
        const retry = document.createElement('button')
        retry.textContent = 'Повторить'
        retry.onclick = () => location.reload()
        message.append(retry)
        document.body.append(message)
        message.showModal()
        window.setInterval(() => checkBeforeStart(current), 30_000)
        window.addEventListener('online', () => checkBeforeStart(current))
        throw error
    }
}
