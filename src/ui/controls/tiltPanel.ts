import { TiltInput, tiltTarget } from '../../input/tiltInput'

function button(id: string) {
    return document.querySelector<HTMLButtonElement>('#tilt-' + id)!
}

function reading(value: number | null, unit: string) {
    if (value === null) return '—'
    const rounded = Math.round(value)
    const direction = rounded === 0 ? '' : rounded > 0 ? '← ' : '→ '
    return direction + Math.abs(rounded) + unit
}

export class TiltPanel {
    private readonly input = new TiltInput(() => this.open())
    private readonly dialog = document.querySelector<HTMLDialogElement>('#tilt-panel')!
    private readonly center = button('center')
    private readonly retry = button('retry')
    private readonly apply = button('apply')
    private readonly angle = document.querySelector('#tilt-angle')!
    private readonly command = document.querySelector('#tilt-command')!
    private readonly rate = document.querySelector('#tilt-rate')!
    private readonly status = document.querySelector('#tilt-status')!
    private frame = 0

    constructor(private readonly speedMps: () => number,
        private readonly onOpen: () => void,
        private readonly onClose: (finger: boolean) => void) {
        this.retry.onclick = () => this.input.start()
        this.center.onclick = () => this.input.calibrate()
        this.apply.onclick = () => {
            if (this.input.calibrated) this.close()
        }
        button('finger').onclick = () => {
            this.input.stop()
            this.close(true)
        }
        this.dialog.oncancel = event => {
            event.preventDefault()
            this.disable()
        }

        const units = { range: '°', deadZone: '°', sensitivity: '%', highSpeedSensitivity: '%', smoothing: ' мс' }
        for (const key of Object.keys(units) as (keyof typeof units)[]) {
            const slider = this.dialog.querySelector<HTMLInputElement>('#tilt-' + key)!
            const label = slider.parentElement!.querySelector('b')!
            slider.valueAsNumber = this.input.settings[key]
            label.textContent = slider.value + units[key]
            slider.oninput = () => {
                this.input.configure({ ...this.input.settings, [key]: slider.valueAsNumber })
                label.textContent = slider.value + units[key]
            }
        }
        const inverted = this.dialog.querySelector<HTMLInputElement>('#tilt-inverted')!
        inverted.checked = this.input.settings.inverted
        inverted.onchange = () => this.input.configure({ ...this.input.settings, inverted: inverted.checked })
    }

    get opened() { return this.dialog.open }
    get active() { return !this.opened && this.input.calibrated }

    requestCalibration() {
        this.open()
        if (!this.input.calibrated) this.input.start()
    }

    private open() {
        if (this.opened) return
        this.onOpen()
        this.dialog.showModal()
        this.preview()
    }

    private preview() {
        const input = this.input
        this.center.hidden = input.failed
        this.center.disabled = !input.ready
        this.retry.hidden = !input.failed
        this.apply.disabled = !input.calibrated
        this.angle.textContent = reading(input.angle, '°')
        const target = this.target
        this.command.textContent = reading(input.ready ? target * 100 : null, '%')
        this.rate.textContent = Math.round(input.rate) + ' Гц'
        this.status.textContent = input.status
        this.dialog.style.setProperty('--turn', String(target))
        this.frame = requestAnimationFrame(() => this.preview())
    }

    private close(finger = false) {
        if (!this.opened) return
        cancelAnimationFrame(this.frame)
        this.dialog.close()
        this.onClose(finger)
    }

    disable() {
        this.input.stop()
        this.close()
    }

    get target() { return tiltTarget(this.travel, this.speedMps(), this.input.settings) }
    get travel() { return this.input.travel }

    get response() {
        const { sensitivity, highSpeedSensitivity, smoothing } = this.input.settings
        return { sensitivity, highSpeedSensitivity, smoothing }
    }

    interrupt() { this.input.interrupt() }
}
