import { runDistribution } from './distribution.js'
import { createLoadMetrics } from './loadMetrics.js'

function sampleApproach(car, id, seconds) {
    if (id === 3 || id === 4) {
        const direction = id === 3 ? 1 : -1
        car.vx = direction * 50
        car.vz = 0
        car.x = car.vx * (seconds - 2)
        car.z = direction * 2
    } else if (id === 5 || id === 6) {
        const radius = id === 5 ? 27 : 31
        const omega = (id === 5 ? 1 : -1) * Math.PI / 4
        const angle = omega * (seconds - 3)
        car.x = radius * Math.sin(angle)
        car.z = 220 + radius * Math.cos(angle)
        car.vx = omega * (car.z - 220)
        car.vz = -omega * car.x
    } else if (id === 7 || id === 8) {
        car.vx = id === 7 ? 35 : 0
        car.vz = id === 8 ? 35 : 0
        car.x = car.vx * (seconds - 2.5)
        car.z = 720 + car.vz * (seconds - 2.5)
    } else {
        car.vx = 25
        car.vz = 0
        car.x = seconds * car.vx
        car.z = id < 3 ? -80 - id * 250 : 1200 + (id - 9) * 300
    }
}

function sampleDenseGroup(car, id, seconds) {
    car.vx = 32
    car.vz = 3 * Math.cos(seconds)
    car.x = seconds * car.vx - Math.floor(id / 4) * 6
    car.z = id % 4 * 3 + 3 * Math.sin(seconds)
}

export async function compareLoad({ count, scenario, fault, durationMs, signal, onProgress }) {
    const settings = { count, scenario, fault, durationMs }
    const sampleCar = scenario === 'dense' ? sampleDenseGroup : sampleApproach
    const cars = Array.from({ length: count }, () => ({ x: 0, z: 0, vx: 0, vz: 0 }))

    function sample(id, step) {
        const car = cars[id]
        sampleCar(car, id, step / 500)
        return car
    }

    async function measure(mode) {
        signal?.throwIfAborted()
        const metrics = createLoadMetrics(settings, cars)
        const result = await runDistribution({
            count, mode, fault, durationMs, sample, metrics, signal,
            onProgress: fraction => onProgress?.(mode, fraction)
        })
        return { ...settings, mode, ...result, ...metrics.report(result.elapsedMs) }
    }

    return [await measure('uniform'), await measure('adaptive')]
}
