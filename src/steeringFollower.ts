const targetSpeedDegPerSec = 90
const maxSpeedDegPerSec = 240
const speedFilterMs = 25
const maxErrorDeg = 24
const deadZoneDeg = 1
const springUnitsPerDeg = 20
const dampingUnitsPerDegPerSec = 2
const maxUnits = 200

export class SteeringFollower {
    private previousMs?: number
    private previousDeg = 0
    private referenceDeg = 0
    private speedDegPerSec = 0
    private progress?: { direction: number, angleDeg: number, atMs: number }

    update(targetDeg: number, actualDeg: number, atMs: number): number {
        if (!Number.isFinite(targetDeg) || !Number.isFinite(actualDeg) || !Number.isFinite(atMs)) {
            throw new Error('Некорректный угол или время доворота руля')
        }
        if (this.previousMs === undefined) {
            this.previousMs = atMs
            this.previousDeg = actualDeg
            this.referenceDeg = actualDeg
            return 0
        }

        const dtMs = atMs - this.previousMs
        if (dtMs <= 0 || dtMs >= 50) throw new Error('Нарушен интервал доворота руля')

        const travelDeg = actualDeg - this.previousDeg
        this.previousDeg = actualDeg
        this.previousMs = atMs
        this.speedDegPerSec += (1000 * travelDeg - this.speedDegPerSec * dtMs) / (speedFilterMs + dtMs)
        if (Math.abs(this.speedDegPerSec) >= maxSpeedDegPerSec || Math.abs(travelDeg) >= 10) {
            throw new Error('Слишком быстрое вращение руля')
        }

        const stepDeg = targetSpeedDegPerSec * dtMs / 1000
        this.referenceDeg += Math.max(-stepDeg, Math.min(stepDeg, targetDeg - this.referenceDeg))
        const errorDeg = this.referenceDeg - actualDeg
        if (Math.abs(errorDeg) >= maxErrorDeg) throw new Error('Слишком большое отклонение руля от заданного положения')

        const correctionDeg = Math.sign(errorDeg) * Math.max(0, Math.abs(errorDeg) - deadZoneDeg)
        this.checkProgress(Math.sign(correctionDeg), actualDeg, atMs)

        const units = springUnitsPerDeg * correctionDeg - dampingUnitsPerDegPerSec * this.speedDegPerSec
        return Math.round(Math.max(-maxUnits, Math.min(maxUnits, units)))
    }

    private checkProgress(direction: number, actualDeg: number, atMs: number) {
        if (!direction) {
            this.progress = undefined
            return
        }

        const start = this.progress
        if (!start || start.direction !== direction) {
            this.progress = { direction, angleDeg: actualDeg, atMs }
            return
        }

        const advanceDeg = (actualDeg - start.angleDeg) * direction
        if (advanceDeg <= -2) throw new Error('Руль вращается в обратную сторону')
        if (advanceDeg >= 0.5) {
            this.progress = { direction, angleDeg: actualDeg, atMs }
        } else if (atMs - start.atMs >= 400) {
            throw new Error('Руль не движется к заданному положению')
        }
    }
}
