const versionPattern = /^[1-9]\d{3}\.[1-9]\d*\.(0|[1-9]\d*)$/

export async function fetchGameVersion(): Promise<string | undefined> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 10_000)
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
        return version
    } catch {
        return undefined
    } finally {
        clearTimeout(timeout)
    }
}
