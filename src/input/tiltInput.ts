export interface TiltSettings {
    deadZone: number
    range: number
    smoothing: number
    sensitivity: number
    highSpeedSensitivity: number
    inverted: boolean
}

const storageKey = 'car-simulator.tilt.v1'
const radians = Math.PI / 180
const minProjection = Math.sin(15 * radians)
const accessDenied = 'Доступ к датчикам запрещён. Проверьте разрешения сайта.'

function normalizeSettings(settings: Partial<TiltSettings>): TiltSettings {
    function limit(value: number | undefined, min: number, max: number, fallback: number) {
        if (value === undefined || !Number.isFinite(value)) return fallback
        return Math.max(min, Math.min(max, value))
    }

    const sensitivity = limit(settings.sensitivity, 0, 100, 48)
    return {
        deadZone: limit(settings.deadZone, 0, 5, 2),
        range: limit(settings.range, 15, 90, 35),
        smoothing: limit(settings.smoothing, 0, 150, 50),
        sensitivity,
        highSpeedSensitivity: limit(settings.highSpeedSensitivity, 0, 100, Math.max(85, sensitivity)),
        inverted: settings.inverted === true
    }
}

export type TiltResponse = Pick<TiltSettings, 'sensitivity' | 'highSpeedSensitivity' | 'smoothing'>

export function tiltTarget(travel: number, speedMps: number, response: TiltResponse) {
    const progress = Math.max(0, Math.min(1, (Math.abs(speedMps) * 3.6 - 30) / 130))
    const blend = progress * progress * (3 - 2 * progress)
    const { sensitivity, highSpeedSensitivity } = response
    const softening = sensitivity + (highSpeedSensitivity - sensitivity) * blend
    return travel * (1 - (1 - Math.abs(travel)) * softening / 100)
}

function loadSettings() {
    try {
        return normalizeSettings(JSON.parse(localStorage.getItem(storageKey) ?? '{}'))
    } catch {
        return normalizeSettings({})
    }
}

function signedDegrees(angle: number) {
    return angle - 360 * Math.floor((angle + 180) / 360)
}

function screenTilt(beta: number, gamma: number) {
    const x = -Math.cos(beta * radians) * Math.sin(gamma * radians)
    const y = Math.sin(beta * radians)
    if (Math.hypot(x, y) < minProjection) return null

    const rotation = screen.orientation?.angle ?? window.orientation ?? 0
    return signedDegrees(Math.atan2(x, y) / radians - rotation)
}

export class TiltInput {
    private readonly onLoss: () => void
    private session?: AbortController
    private position: number | null = null
    private center: number | null = null
    settings = loadSettings()
    status = ''
    failed = false
    rate = 0

    constructor(onLoss: () => void) {
        this.onLoss = onLoss
    }

    get ready() { return this.position !== null }
    get calibrated() { return this.center !== null }

    get angle() {
        if (this.position === null) return null
        return signedDegrees(this.position - (this.center ?? 0))
    }

    get travel() {
        const angle = this.angle
        if (angle === null) return 0

        const { deadZone, range, inverted } = this.settings
        const travel = Math.min(1, Math.max(0, (Math.abs(angle) - deadZone) / (range - deadZone)))
        return Math.sign(angle) * travel * (inverted ? -1 : 1)
    }

    configure(settings: TiltSettings) {
        this.settings = normalizeSettings(settings)
        try {
            localStorage.setItem(storageKey, JSON.stringify(this.settings))
        } catch {
            return
        }
    }

    start() {
        this.stop()
        if (!window.isSecureContext) {
            this.invalidate('Откройте игру по HTTPS для доступа к датчикам.', true)
            return
        }
        if (!window.DeviceOrientationEvent) {
            this.invalidate('Браузер не поддерживает датчик ориентации.', true)
            return
        }

        this.session = new AbortController()
        void this.requestAccess(this.session.signal)
    }

    stop() {
        this.session?.abort()
        this.session = undefined
        this.status = ''
        this.failed = false
        this.position = null
        this.center = null
    }

    interrupt() {
        if (this.ready) this.invalidate('После возвращения установите центр заново.', false)
    }

    calibrate() {
        if (this.position === null) return false

        this.center = this.position
        this.status = 'Центр установлен.'
        return true
    }

    private async requestAccess(signal: AbortSignal) {
        const sensor = DeviceOrientationEvent as typeof DeviceOrientationEvent & {
            requestPermission?: () => Promise<PermissionState>
        }
        if (sensor.requestPermission) {
            this.status = 'Разрешите доступ к датчикам.'
            try {
                const result = await sensor.requestPermission()
                if (signal.aborted) return
                if (result !== 'granted') {
                    this.invalidate(accessDenied, true)
                    return
                }
            } catch {
                if (!signal.aborted) this.invalidate('Не удалось получить разрешение на доступ к датчикам.', true)
                return
            }
        }

        this.listen(signal)
        void this.watchPermission('accelerometer', signal)
        void this.watchPermission('gyroscope', signal)
    }

    private async watchPermission(name: 'accelerometer' | 'gyroscope', signal: AbortSignal) {
        let permission: PermissionStatus
        try {
            permission = await navigator.permissions.query({ name: name as PermissionName })
        } catch {
            return
        }
        if (signal.aborted) return

        const check = () => {
            if (permission.state !== 'denied') return
            this.session?.abort()
            this.invalidate(accessDenied, true)
        }
        permission.addEventListener('change', check, { signal })
        check()
    }

    private listen(signal: AbortSignal) {
        this.status = 'Ожидание показаний. Слегка поверните телефон.'
        let events = 0
        let start = performance.now()
        const interval = window.setInterval(() => {
            const now = performance.now()
            this.rate = Math.round(events * 1000 / (now - start))
            events = 0
            start = now
        }, 500)
        const timeout = window.setTimeout(() => {
            this.invalidate('Нет показаний. Подвигайте телефон или проверьте разрешения сайта.', true)
        }, 3000)

        signal.addEventListener('abort', () => {
            clearInterval(interval)
            clearTimeout(timeout)
            this.rate = 0
        })

        const rotate = () => this.invalidate('Экран повёрнут. Установите центр заново.', false)
        if (screen.orientation) screen.orientation.addEventListener('change', rotate, { signal })
        else window.addEventListener('orientationchange', rotate, { signal })

        window.addEventListener('deviceorientation', event => {
            if (document.hidden || !document.hasFocus()) return
            clearTimeout(timeout)
            events++
            this.readOrientation(event)
        }, { signal })
    }

    private readOrientation({ beta, gamma }: DeviceOrientationEvent) {
        if (beta === null || gamma === null || !(Math.abs(beta) <= 180 && Math.abs(gamma) <= 90)) {
            this.invalidate('Датчик не передаёт корректные углы.', true)
            return
        }

        const tilt = screenTilt(beta, gamma)
        if (tilt === null) {
            this.invalidate('Приподнимите телефон, он лежит почти плашмя.', false)
            return
        }

        this.position = tilt
        this.failed = false
        if (!this.calibrated) this.status = 'Датчик работает. Установите центр.'
    }

    private invalidate(reason: string, failed: boolean) {
        const wasCalibrated = this.calibrated
        this.status = reason
        this.failed = failed
        this.position = null
        this.center = null
        if (wasCalibrated) this.onLoss()
    }
}
