export function readText(key: string) {
    try {
        return localStorage.getItem(key)
    } catch {
        return null
    }
}

export function readJson(key: string): unknown {
    const raw = readText(key)
    if (raw === null) return
    try {
        return JSON.parse(raw)
    } catch {
        return
    }
}

export function readObject(key: string): Record<string, unknown> {
    const value = readJson(key)
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function trySaveText(key: string, value: string) {
    try {
        localStorage.setItem(key, value)
        return true
    } catch {
        return false
    }
}

export function trySaveJson(key: string, value: object) {
    try {
        return trySaveText(key, JSON.stringify(value))
    } catch {
        return false
    }
}

export function tryRemove(key: string) {
    try {
        localStorage.removeItem(key)
        return true
    } catch {
        return false
    }
}
