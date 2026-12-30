type Turnstile = {
    render(container: HTMLElement, options: Record<string, unknown>): string
    remove(id: string): void
}

type Challenge = {
    sitekey: string
    action: string
    signal: AbortSignal
    interactive: boolean
    onInteractive(): void
}

type Confirm = (signal: AbortSignal) => Promise<boolean>

let loading: Promise<Turnstile> | undefined
let pauseAttempt: AbortController | undefined
let reminderSince: number | undefined

function loadTurnstile() {
    if (loading) return loading
    loading = new Promise<Turnstile>((resolve, reject) => {
        const script = document.createElement('script')
        const timeout = setTimeout(fail, 12_000)
        function fail() {
            clearTimeout(timeout)
            script.remove()
            loading = undefined
            reject(new Error('Не удалось загрузить проверку Cloudflare.'))
        }

        script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
        script.onerror = fail
        script.onload = () => {
            const api = (window as Window & { turnstile?: Turnstile }).turnstile
            if (!api) return fail()
            clearTimeout(timeout)
            resolve(api)
        }
        document.head.append(script)
    })
    return loading
}

function confirmationPanel() {
    if (pauseAttempt) return document.querySelector<HTMLElement>('#pause-menu:not([hidden]) .turn-check')
    return document.querySelector<HTMLElement>('#room-loading[open] .turn-check')
}

export async function requestTurnstile({ sitekey, action, signal, interactive, onInteractive }: Challenge) {
    signal.throwIfAborted()
    const panel = interactive ? confirmationPanel() : null
    const container = document.createElement('div')
    container.inert = true
    container.hidden = !panel
    const parent = panel ?? document.body
    parent.append(container)
    let api: Turnstile | undefined
    let id: string | undefined
    const events = new AbortController()

    try {
        return await new Promise<string>((resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { signal: events.signal })

            function fail() {
                reject(new Error('Не удалось пройти проверку Cloudflare.'))
                return true
            }

            function showChallenge() {
                if (signal.aborted || events.signal.aborted) return
                if (!panel || panel !== confirmationPanel()) {
                    reject(new DOMException('Требуется подтверждение.', 'InteractionRequiredError'))
                    return
                }
                if (!panel.hidden) return
                panel.hidden = false
                container.inert = false
                panel.scrollIntoView({ block: 'nearest' })
                onInteractive()
            }

            loadTurnstile().then(widget => {
                signal.throwIfAborted()
                api = widget
                id = api.render(container, {
                    sitekey, action, appearance: 'interaction-only', theme: 'dark', language: 'ru',
                    size: panel && panel.parentElement!.clientWidth < 350 ? 'compact' : 'normal',
                    retry: 'never', 'response-field': false, 'feedback-enabled': false,
                    callback: resolve,
                    'before-interactive-callback': showChallenge,
                    'error-callback': fail,
                    'timeout-callback': fail,
                    'expired-callback': fail,
                    'unsupported-callback': fail
                })
            }).catch(reject)
        })
    } finally {
        events.abort()
        if (panel) panel.hidden = true
        if (id !== undefined) api?.remove(id)
        container.remove()
    }
}

export function turnConfirmationHint() {
    if (reminderSince === undefined || (performance.now() - reminderSince) % 120_000 >= 15_000) return ''
    return 'Для продолжения игры через сервер потребуется подтверждение в меню паузы.'
}

export function cancelPauseConfirmation() {
    if (!pauseAttempt) return
    pauseAttempt.abort()
    pauseAttempt = undefined
    const button = document.querySelector<HTMLButtonElement>('#turn-reminder button')!
    button.disabled = false
    button.textContent = 'Подтвердить'
}

export function setTurnConfirmationRequired(confirm: Confirm | undefined) {
    cancelPauseConfirmation()
    if (typeof document === 'undefined') return
    const reminder = document.getElementById('turn-reminder')
    if (!reminder) return
    const button = reminder.querySelector('button')!
    reminder.hidden = !confirm
    reminderSince = confirm ? performance.now() : undefined
    button.disabled = false
    button.textContent = 'Подтвердить'
    button.onclick = confirm ? async () => {
        const attempt = pauseAttempt = new AbortController()
        button.disabled = true
        button.textContent = 'Проверяем…'
        const confirmed = await confirm(attempt.signal).catch(() => false)
        if (pauseAttempt !== attempt) return
        pauseAttempt = undefined
        if (confirmed) return setTurnConfirmationRequired(undefined)
        button.disabled = false
        button.textContent = 'Повторить проверку'
    } : null
}
