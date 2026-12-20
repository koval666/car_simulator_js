export function readGamepads() {
    try {
        return Array.from(navigator.getGamepads()).filter((pad): pad is Gamepad => !!pad?.connected)
    } catch {
        return null
    }
}

export function gamepadIdentity(pad: Gamepad) {
    return JSON.stringify([pad.id, pad.mapping, pad.axes.length, pad.buttons.length])
}
