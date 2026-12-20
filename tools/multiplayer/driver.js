import { advance, contactGeometry, ENCOUNTER_MS, gap, resolveContact, sampleApproach } from './contact.js'

const forecastMs = 300
const confirmationWindowMs = 50
const accelerationForecastMs = 250
const maxAcceleration = 12
const maxSampleIntervalMs = 100
const correctionSpeed = 10
const maxMergeMs = 1000
const distanceTolerance = 1e-8
const durationToleranceMs = distanceTolerance * 1000 / correctionSpeed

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

function forecastDoubt(before, remoteIndex, remote, ageMs) {
    if (ageMs === 0) return null
    if (ageMs > accelerationForecastMs) return 'Снимок устарел'

    const { nx, ny } = contactGeometry(...before)
    const uniform = [...before]
    uniform[remoteIndex] = advance(remote.car, ageMs)
    const [a, b] = uniform
    const closingSpeed = (a.vx - b.vx) * nx + (a.vy - b.vy) * ny
    if (closingSpeed <= maxAcceleration * ageMs / 1000) return 'Скорость сближения неопределённа'

    const ownSeconds = confirmationWindowMs / 1000
    const remoteSeconds = (ageMs + confirmationWindowMs) / 1000
    const uncertaintyM = maxAcceleration * (remoteSeconds ** 2 + ownSeconds ** 2) / 2
    const projectedGap = gap(advance(a, confirmationWindowMs), advance(b, confirmationWindowMs))
    return projectedGap >= -uncertaintyM ? 'Касание на границе погрешности' : null
}

function hasPassedContact(before, agreedCars) {
    const [a, b] = before
    const { nx, ny } = contactGeometry(...agreedCars)
    const separation = (b.x - a.x) * nx + (b.y - a.y) * ny
    const closingSpeed = (a.vx - b.vx) * nx + (a.vy - b.vy) * ny
    return separation <= 0 || (gap(a, b) > distanceTolerance && closingSpeed <= 0)
}

function planMerge(own, target, startMs) {
    const x = own.x - target.x
    const y = own.y - target.y
    const vx = own.vx - target.vx
    const vy = own.vy - target.vy
    const speed = Math.hypot(vx, vy)
    const distance = Math.hypot(x, y)
    const seconds = (2 * speed + Math.sqrt(4 * speed ** 2 + 6 * maxAcceleration * distance)) / maxAcceleration
    const durationMs = Math.max(100, Math.ceil(1000 * seconds))
    if (durationMs > maxMergeMs) return null
    return { x, y, velocity: { vx, vy }, startMs, durationMs }
}

function mergeCar(car, correction, t) {
    const { x, y, velocity, durationMs } = correction
    const seconds = durationMs / 1000
    const offset = (1 + 2 * t) * (1 - t) ** 2
    const drift = t * (1 - t) ** 2 * seconds
    const offsetRate = -6 * t * (1 - t) / seconds
    const driftRate = (1 - t) * (1 - 3 * t)
    return {
        ...car,
        x: car.x + offset * x + drift * velocity.vx,
        y: car.y + offset * y + drift * velocity.vy,
        vx: car.vx + offsetRate * x + driftRate * velocity.vx,
        vy: car.vy + offsetRate * y + driftRate * velocity.vy,
    }
}

export class Driver {
    id
    index
    scenario
    mode
    acceleration
    log
    remote
    previous
    claim
    decision
    reaction
    correction
    reactionMs
    decisionMs
    gapM
    responseSource
    mergeMs
    waiting
    waitReason
    history = new Array()
    metrics = {
        impulses: 0, waitMs: 0,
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

    summary(endMs) {
        const pendingMs = this.waiting ? endMs - this.waiting.startMs : 0
        return {
            ...this.metrics,
            waitMs: this.metrics.waitMs + pendingMs,
            waitReason: this.waitReason ?? null,
            responseSource: this.responseSource ?? null,
            mergeMs: this.mergeMs ?? null,
            reactionMs: this.reactionMs ?? null,
            decisionMs: this.decisionMs ?? null,
            gapM: this.gapM ?? null,
        }
    }

    receivePose(pose) {
        if (pose.timeMs < this.remote.timeMs) return
        if (this.acceleration) this.previous = this.remote
        this.remote = pose
    }

    ownCar(timeMs) {
        const trajectory = this.reaction ?? this.decision
        const car = trajectory?.cars
            ? advance(trajectory.cars[this.index], timeMs - trajectory.timeMs)
            : sampleApproach(this.scenario, timeMs)[this.index]
        if (!this.correction) return car

        const { x, y, startMs, durationMs } = this.correction
        const t = Math.min(1, (timeMs - startMs) / durationMs)
        if (this.correction.velocity) return mergeCar(car, this.correction, t)
        const remaining = 1 - t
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
        if (this.decision || this.reaction) return null
        if (this.claim && this.mode !== 'adaptive') return null
        if (this.waiting?.poseMs === this.remote.timeMs) return null
        const ageMs = timeMs - this.remote.timeMs
        if (ageMs > forecastMs) return null

        const before = this.view(timeMs)
        const cars = resolveContact(...before)
        if (!cars) {
            if (this.waiting) {
                this.finishWait(timeMs)
                this.log(timeMs, 'Новый снимок не подтверждает касание')
            }
            return null
        }

        const claim = this.claim ? null : { type: 'claim', id: encounterId, timeMs, before }
        if (claim) this.claim = claim
        if (this.mode === 'wait') {
            this.log(timeMs, 'Заявка отправлена, ожидаем решения')
            return claim
        }

        if (this.mode === 'adaptive') {
            const reason = forecastDoubt(before, 1 - this.index, this.remote, ageMs)
            if (reason) {
                this.deferImpulse(timeMs, reason, claim)
                return claim
            }
        }

        this.finishWait(timeMs)
        this.applyImpulse(timeMs, before, { timeMs, cars }, 'prediction')
        const action = claim ? 'Предварительный удар и заявка хосту' : 'Предварительный удар по новому снимку'
        const reason = this.mode === 'adaptive' ? `. Уверенное сближение, снимку ${ageMs} мс` : ''
        this.log(timeMs, action + reason)
        return claim
    }

    deferImpulse(timeMs, reason, claim) {
        const poseMs = this.remote.timeMs
        if (this.waiting?.reason !== reason) {
            const action = claim ? 'Заявка отправлена' : 'Повторная оценка'
            this.log(timeMs, `${action}. ${reason}, ждём уточнения (снимку ${timeMs - poseMs} мс)`)
        }
        this.waitReason ??= reason
        this.waiting = { startMs: this.waiting?.startMs ?? timeMs, poseMs, reason }
    }

    finishWait(timeMs) {
        if (!this.waiting) return
        this.metrics.waitMs += timeMs - this.waiting.startMs
        this.waiting = undefined
    }

    applyImpulse(timeMs, before, reaction, source) {
        this.responseSource = source
        this.metrics.impulses++
        this.reactionMs = timeMs - ENCOUNTER_MS
        this.gapM = gap(...before)
        this.reaction = reaction
    }

    receiveDecision(timeMs, decision) {
        if (decision.id !== encounterId) return
        if (this.decision) {
            this.log(timeMs, 'Повтор события проигнорирован')
            return
        }
        const before = this.view(timeMs)
        this.finishWait(timeMs)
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

        this.decisionMs = timeMs - ENCOUNTER_MS
        if (this.mode === 'adaptive' && decision.cars && !this.reaction && decision.reconciledMs === undefined) {
            const stale = timeMs - this.remote.timeMs > forecastMs
            if (stale || hasPassedContact(before, decision.cars)) {
                this.log(timeMs, stale ? 'Снимок устарел, поздний удар исключён' : 'Машины разошлись, поздний удар исключён')
                this.resolveLateContact(timeMs, before[this.index], decision)
                return
            }
        }

        if (decision.cars) {
            this.metrics.status = 'Подтверждён'
            if (this.reaction) {
                this.reaction = decision
                this.log(timeMs, 'Удар подтверждён без второго импульса')
            } else {
                this.applyImpulse(timeMs, before, decision, 'host')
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
            this.correction = { x, y, startMs: timeMs, durationMs: distance * 1000 / correctionSpeed }
            this.log(timeMs, `Начало коррекции на ${distance.toFixed(3)} м`)
        }
    }

    resolveLateContact(timeMs, own, decision) {
        const target = advance(decision.cars[this.index], timeMs - decision.timeMs)
        const merge = planMerge(own, target, timeMs)
        if (!merge) {
            this.decision = { id: encounterId, skipped: true }
            this.metrics.status = 'Пропущен'
            this.log(timeMs, 'Слишком велика поправка за секунду, движение сохранено')
            return
        }

        this.correction = merge
        this.mergeMs = merge.durationMs
        this.metrics.correctionM = Math.hypot(merge.x, merge.y)
        this.metrics.status = 'Сведение без удара'
        this.log(timeMs, `Подтверждено касание. Плавное сведение за ${merge.durationMs} мс`)
    }

    measure(timeMs, view, reference) {
        const own = view[this.index]
        const target = reference[this.index]
        const distance = Math.hypot(own.x - target.x, own.y - target.y)
        this.metrics.divergenceM = distance
        this.metrics.peakDivergenceM = Math.max(this.metrics.peakDivergenceM, distance)
        if (!this.correction) return

        this.metrics.correctionMs = timeMs - this.correction.startMs
        if (this.metrics.correctionMs >= this.correction.durationMs - durationToleranceMs) {
            this.correction = null
            this.log(timeMs, 'Коррекция завершена')
        }
    }
}
