import type { Shift, ShiftBindings } from './wheelProfile'

export function createShifter(bindings: ShiftBindings) {
    let previous: Set<string> | undefined
    let pending: Shift | undefined

    function clear() {
        previous = pending = undefined
    }

    function read(pressed: Set<string>, driving: boolean) {
        const last = previous
        previous = pressed
        if (!driving) pending = undefined
        if (!last) return []
        if (!driving) return [...pressed].filter(source => !last.has(source))

        const up = pressed.has(bindings.up) && !last.has(bindings.up)
        const down = pressed.has(bindings.down) && !last.has(bindings.down)
        if (up !== down) pending = up ? 'up' : 'down'
        return []
    }

    function consume() {
        const shift = pending
        pending = undefined
        if (shift) return shift === 'up' ? 'KeyE' : 'KeyQ'
    }

    return { read, clear, consume }
}
