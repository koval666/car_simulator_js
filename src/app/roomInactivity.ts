const timeoutMs = 20 * 60_000
const warningMs = 5 * 60_000

export function createRoomInactivity(displayWarning: (seconds: number | undefined) => void,
    tryLeave: () => boolean) {

    let deadline: number | undefined
    let timer: number | undefined
    let warning: number | undefined

    function show(seconds?: number) {
        if (warning === seconds) return
        warning = seconds
        displayWarning(seconds)
    }

    function stop() {
        deadline = undefined
        window.clearTimeout(timer)
        show()
    }

    function check() {
        if (deadline === undefined) return false
        window.clearTimeout(timer)
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
            if (tryLeave()) stop()
            else timer = window.setTimeout(check, 1000)
            return true
        }

        if (remaining > warningMs) {
            show()
            timer = window.setTimeout(check, remaining - warningMs)
        } else {
            const seconds = Math.ceil(remaining / 1000)
            show(seconds)
            timer = window.setTimeout(check, remaining - (seconds - 1) * 1000)
        }
        return false
    }

    function setAlone(alone: boolean) {
        if (!alone) return stop()
        deadline ??= Date.now() + timeoutMs
        check()
    }

    function recordActivity() {
        if (deadline === undefined) return
        const now = Date.now()
        if (now >= deadline) {
            check()
            return
        }
        deadline = now + timeoutMs
        show()
    }

    return { setAlone, recordActivity, check }
}
