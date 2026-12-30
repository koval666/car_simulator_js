import type { Frame } from '../audio/signals'
import { stepsPerSecond } from '../simulation/clock'
import { wheelSpinMask } from '../simulation/vibration'

const pulses = {
    wall: { duration: 110, interval: 210, priority: 7 },
    suspension: { duration: 60, interval: 125, priority: 3 },
    shift: { duration: 16, interval: 150, priority: 5 },
    abs: { duration: 10, interval: 110, priority: 4 },
    spin: { duration: 12, interval: 80, priority: 2 }
}

export type Effect = keyof typeof pulses
export type VibrationSettings = Record<Effect, boolean> & { enabled: boolean, intensity: number }

class SuspensionFeedback {
    private readonly levels = new Float64Array(4)
    private remaining = 0
    private peak = 0

    reset() {
        this.levels.fill(0)
        this.remaining = this.peak = 0
    }

    step(frame: Frame, vibrationMask: number) {
        for (const event of frame.events) {
            if (event.kind === 'impact') {
                if (event.boost && !this.levels[event.wheel]) continue
                const level = event.boost ? this.levels[event.wheel] + event.level : event.level
                this.levels[event.wheel] = level
                if (!(vibrationMask & (1 << event.wheel))) continue
                if (level >= .36) this.peak = Math.max(this.peak, Math.min(.75, level * level))
            } else if (event.kind === 'stop' && event.level >= .35) {
                this.peak = Math.max(this.peak, event.level >= .7 ? 1 : event.level)
            }
        }
        if (!this.peak) return 0
        if (!this.remaining) this.remaining = Math.round(.02 * stepsPerSecond)
        this.remaining--
        if (this.remaining > 0 && this.peak < 1) return 0

        const strength = this.peak
        this.reset()
        return strength
    }
}

export function createVibration(settings: VibrationSettings) {
    const suspension = new SuspensionFeedback()
    let next = 0
    let priority = 0
    const cooldown = new Map<Effect, number>()

    function stop() {
        suspension.reset()
        if (cooldown.size) navigator.vibrate(0)
        cooldown.clear()
        next = priority = 0
    }

    function play(frames: Frame[], vibrationMasks: number[], abs: boolean) {
        if (!settings.enabled || document.hidden) return
        const now = performance.now()
        let selected: Effect | undefined
        let strength = 0
        let selectedPriority = 0

        function offer(effect: Effect, level = 1) {
            if (!settings[effect]) return
            const rank = effect === 'suspension' && level >= .5 ? 6 : pulses[effect].priority
            if (now < next && (rank <= priority || rank < pulses.shift.priority)) return
            if (rank < selectedPriority) return
            strength = selected === effect ? Math.max(strength, level) : level
            selected = effect
            selectedPriority = rank
        }

        if (abs) offer('abs')
        for (let index = 0; index < frames.length; index++) {
            const frame = frames[index]
            const mask = vibrationMasks[index]
            if (settings.suspension) {
                const level = suspension.step(frame, mask)
                if (level) offer('suspension', level)
            }
            for (const event of frame.events) {
                if (event.kind === 'shift') offer('shift')
                if (event.kind === 'wall' && event.level >= .08) offer('wall', .3 + .7 * event.level)
            }
            if (mask & wheelSpinMask) offer('spin')
        }

        if (!selected || now < (cooldown.get(selected) ?? 0)) return
        const pulse = pulses[selected]
        const scale = settings.intensity / 100
        const duration = Math.round(pulse.duration * strength * scale)
        navigator.vibrate(duration)
        priority = selectedPriority
        next = now + Math.max(duration + 30, 75)
        cooldown.set(selected, now + pulse.interval * (1.5 - .5 * scale))
    }

    return { play, stop }
}
