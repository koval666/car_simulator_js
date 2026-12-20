import { advance, ENCOUNTER_MS, gap, resolveContact, sampleApproach } from './contact.js'

const forecastMs = 300
const accelerationForecastMs = 250
const maxAcceleration = 12
const maxSampleIntervalMs = 100
const correctionSpeed = 10
const distanceTolerance = 1e-8

export const encounterId = 'A:1/B:1/1'

function forecast(previous, latest, ageMs) {
    const durationMs = Math.min(forecastMs, ageMs)
    const car = latest.car
    const uniform = advance(car, durationMs)
    if (!previous) return uniform

    const interval = latest.timeMs - previous.timeMs
    if (interval <= 0 || interval > maxSampleIntervalMs) return uniform
    const ax = (car.vx - previous.car.vx) * 1000 / interval
    const ay = (car.vy - previous.car.vy) * 1000 / interval
    if (Math.hypot(ax, ay) > maxAcceleration) return uniform

    const seconds = Math.min(accelerationForecastMs, durationMs) / 1000
    const displacement = seconds * (durationMs / 1000 - seconds / 2)
    return {
        ...uniform, x: uniform.x + ax * displacement, y: uniform.y + ay * displacement,
        vx: car.vx + ax * seconds, vy: car.vy + ay * seconds,
    }
}

export class Driver {
    id
    index
    claim = null
    decision = null
    reaction = null
    correction = null
    history = []
    metrics = {
        reactionMs: null, decisionMs: null, gapM: null, impulses: 0,
        correctionM: 0, correctionMs: 0, divergenceM: 0, peakDivergenceM: 0,
        status: 'Ожидание',
    }

    constructor(index, scenario, mode, acceleration, log) {
        this.index = index
        this.id = index ? 'B' : 'A'
        this.scenario = scenario
        this.mode = mode
        this.acceleration = acceleration
        this.log = (timeMs, text) => log(timeMs, this.id, text)
        this.remote = { timeMs: 0, car: sampleApproach(scenario, 0)[1 - index] }
    }

    receivePose(pose) {
        if (pose.timeMs < this.remote.timeMs) return
        if (this.acceleration) this.previous = this.remote
        this.remote = pose
    }

    ownCar(timeMs) {
        const car = this.reaction
            ? advance(this.reaction.cars[this.index], timeMs - this.reaction.timeMs)
            : sampleApproach(this.scenario, timeMs)[this.index]
        if (!this.correction) return car

        const { x, y, startMs } = this.correction
        const remaining = Math.max(0, 1 - (timeMs - startMs) * correctionSpeed / (1000 * this.metrics.correctionM))
        return { ...car, x: car.x + x * remaining, y: car.y + y * remaining }
    }

    view(timeMs) {
        const sentMs = this.remote.timeMs
        const own = this.ownCar(timeMs)
        const other = this.reaction && this.reaction.timeMs >= sentMs
            ? advance(this.reaction.cars[1 - this.index], Math.min(forecastMs, timeMs - this.reaction.timeMs))
            : forecast(this.previous, this.remote, timeMs - sentMs)
        return this.index ? [other, own] : [own, other]
    }

    snapshot(timeMs, freeCar) {
        this.history.push({ timeMs, car: freeCar })
        if (this.history.length > 3) this.history.shift()
        return { type: 'snapshot', timeMs, car: this.ownCar(timeMs), history: this.history }
    }

    detectContact(timeMs) {
        if (this.claim || this.decision || timeMs - this.remote.timeMs > forecastMs) return null
        const before = this.view(timeMs)
        const cars = resolveContact(...before)
        if (!cars) return null

        this.claim = { type: 'claim', id: encounterId, timeMs, before }
        if (this.mode === 'predict') {
            this.applyImpulse(timeMs, before, { timeMs, cars })
            this.log(timeMs, 'Предварительный удар и заявка хосту')
        } else {
            this.log(timeMs, 'Заявка отправлена, ожидаем решения')
        }
        return this.claim
    }

    applyImpulse(timeMs, before, reaction) {
        this.metrics.impulses++
        this.metrics.reactionMs = timeMs - ENCOUNTER_MS
        this.metrics.gapM = gap(...before)
        this.reaction = reaction
    }

    receiveDecision(timeMs, decision) {
        if (decision.id !== encounterId) return
        if (this.decision) {
            this.log(timeMs, 'Повтор события проигнорирован')
            return
        }
        const before = this.view(timeMs)
        if (decision.reconciledMs !== undefined && !this.reaction) {
            const fresh = this.remote.timeMs >= decision.reconciledMs && timeMs - this.remote.timeMs <= forecastMs
            if (!fresh || !resolveContact(...before)) {
                decision = { id: encounterId, skipped: true }
                this.log(timeMs, 'К моменту доставки актуальный контакт не подтверждён')
            }
        }
        this.decision = decision
        if (decision.skipped) {
            this.metrics.status = 'Пропущен'
            this.log(timeMs, 'Спор закрыт, текущее движение сохранено')
            return
        }

        this.metrics.decisionMs = timeMs - ENCOUNTER_MS
        if (decision.cars) {
            this.metrics.status = 'Подтверждён'
            if (this.reaction) {
                this.reaction = decision
                this.log(timeMs, 'Удар подтверждён без второго импульса')
            } else {
                this.applyImpulse(timeMs, before, decision)
                this.log(timeMs, 'Первый отклик по решению хоста')
            }
        } else {
            this.reaction = null
            this.metrics.status = this.metrics.impulses ? 'Отклонён' : 'Нет удара'
            this.log(timeMs, this.claim ? 'Хост отклонил заявку' : 'Подтверждено разминовение')
        }

        const target = this.ownCar(timeMs)
        const x = before[this.index].x - target.x
        const y = before[this.index].y - target.y
        const distance = Math.hypot(x, y)
        if (distance > distanceTolerance) {
            this.metrics.correctionM = distance
            this.correction = { x, y, startMs: timeMs }
            this.log(timeMs, `Начало коррекции на ${distance.toFixed(3)} м`)
        }
    }

    measure(timeMs, view, reference) {
        const own = view[this.index]
        const target = reference[this.index]
        const distance = Math.hypot(own.x - target.x, own.y - target.y)
        this.metrics.divergenceM = distance
        this.metrics.peakDivergenceM = Math.max(this.metrics.peakDivergenceM, distance)
        if (!this.correction) return

        this.metrics.correctionMs = timeMs - this.correction.startMs
        if (this.metrics.correctionMs * correctionSpeed / 1000 >= this.metrics.correctionM - distanceTolerance) {
            this.correction = null
            this.log(timeMs, 'Коррекция завершена')
        }
    }
}
