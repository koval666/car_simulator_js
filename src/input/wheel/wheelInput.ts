import { gamepadIdentity, readGamepads } from '../gamepad'
import { calibrated } from './calibration'
import { createShifter } from './shiftBindings'
import { controls, restoreProfile, profileSignature, savedSignature } from './wheelProfile'

export type ProfileObservation = {
    isSteeringDevice(pad: Gamepad): boolean
    compare(): {
        activeUnchanged: boolean
        savedUnchanged: boolean | null
        savedMatchesActive: boolean | null
    }
}

export function createWheelInput(onDevicesChanged: () => void) {
    const sources = new Map<string, string>()
    const values = new Map<string, number>()
    const buttons = new Map<string, string>()
    const keys = new Map<number, { axes: string[], buttons: string[] }>()
    let devicesChanged = true
    let signature = ''
    let connected = false
    let hasSample = false
    let generation = 0

    const profile = restoreProfile()
    const shifts = createShifter(profile.shifts)
    const axes = controls.map(() => ({ raw: undefined as number | undefined, command: undefined as number | undefined }))

    function startProfileObservation(): ProfileObservation {
        const source = profile.steering.source
        const active = profileSignature(profile)
        const stored = savedSignature()

        return {
            isSteeringDevice(pad: Gamepad) {
                const id = gamepadIdentity(pad)
                return pad.axes.some((_, i) => source === `${id}:${i}`)
            },
            compare() {
                const current = profileSignature(profile)
                const savedNow = savedSignature()
                return {
                    activeUnchanged: current === active,
                    savedUnchanged: stored === null || savedNow === null ? null : stored === savedNow,
                    savedMatchesActive: savedNow === null ? null : savedNow === current,
                }
            },
        }
    }

    function clear() {
        hasSample = false
        shifts.clear()
    }

    function disarm() {
        clear()
        connected = false
    }

    function onDeviceChange() {
        devicesChanged = true
        disarm()
        onDevicesChanged()
    }

    let simucubeAxis: string | undefined
    function updateSources(pads: Gamepad[]) {
        const bases = pads.filter(pad => /16d0.*0d60/i.test(pad.id))
        simucubeAxis = bases.length === 1 ? gamepadIdentity(bases[0]) + ':0' : undefined
        sources.clear()
        keys.clear()
        buttons.clear()
        generation++
        const ids = pads.map(gamepadIdentity)
        for (const pad of pads) {
            const id = gamepadIdentity(pad)
            const duplicate = ids.indexOf(id) !== ids.lastIndexOf(id)
            const device = duplicate ? `temporary:${generation}:${pad.index}` : id
            const axisKeys = pad.axes.map((_, i) => {
                const key = `${device}:${i}`
                sources.set(key, `#${pad.index} · A${i} · ${pad.id}`)
                return key
            })
            const buttonKeys = pad.buttons.map((_, i) => {
                const key = `${device}:B${i}`
                buttons.set(key, `#${pad.index} · B${i} · ${pad.id}`)
                return key
            })
            keys.set(pad.index, { axes: axisKeys, buttons: buttonKeys })
        }
        devicesChanged = false
        disarm()
    }

    function poll(driving: boolean, configuring: boolean) {
        const pads = readGamepads()
        if (!pads) {
            if (!devicesChanged) onDeviceChange()
            return
        }

        const next = pads.map(pad => pad.index + gamepadIdentity(pad)).join('|')
        if (devicesChanged || signature !== next) {
            signature = next
            updateSources(pads)
        }
        if (!configuring && !connected) return

        values.clear()
        const pressed = new Set<string>()
        for (const pad of pads) {
            const { axes: axisKeys, buttons: buttonKeys } = keys.get(pad.index)!
            pad.buttons.forEach((button, i) => {
                if (button.pressed) pressed.add(buttonKeys[i])
            })
            pad.axes.forEach((v, i) => {
                if (Number.isFinite(v)) values.set(axisKeys[i], v)
            })
        }

        const fresh = shifts.read(pressed, driving && connected && !configuring)
        const valid = controls.map((control, i) => {
            const axis = profile[control]
            const raw = values.get(axis.source)
            axes[i].raw = raw
            axes[i].command = raw === undefined ? undefined : calibrated(raw, axis, control === 'steering')
            return !axis.source || axes[i].command !== undefined
        }).every(Boolean)
        const assigned = controls.map(control => profile[control].source).filter(Boolean)
        const unique = assigned.length === new Set(assigned).size
        const available = Object.values(profile.shifts).every(source => !source || buttons.has(source))
        const ready = valid && unique && available && assigned.length > 0
        if (!ready && connected) disarm()
        hasSample = connected
        return { pads, fresh, ready, valid, unique, available }
    }

    function sample() {
        const [steering, throttle, brake, clutch] = axes.map(axis => hasSample ? axis.command ?? 0 : 0)
        return { steering, throttle, brake, clutch, handbrake: 0 }
    }

    window.addEventListener('gamepadconnected', onDeviceChange)
    window.addEventListener('gamepaddisconnected', onDeviceChange)
    return {
        profile, sources, buttons, axes, poll, sample, clear, disarm, startProfileObservation, takeShift: shifts.consume,
        get generation() { return generation },
        confirm() { connected = true },
        get connected() { return connected },
        get steering() { return hasSample && profile.steering.source ? axes[0].command ?? 0 : null },
        get steeringConfirmed() { return connected && !!profile.steering.source },
        get simucubeSteering() { return connected && !!simucubeAxis && profile.steering.source === simucubeAxis },
    }
}
