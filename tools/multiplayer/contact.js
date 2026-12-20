export const CAR_LENGTH = 4.4
export const CAR_WIDTH = 1.8
export const ENCOUNTER_MS = 1500

const restitution = 0.2
const contactTolerance = 1e-9
const accelerationSeconds = 0.25

export function advance(car, deltaMs) {
    const seconds = deltaMs / 1000
    return { ...car, x: car.x + car.vx * seconds, y: car.y + car.vy * seconds }
}

function sampleCar({ x, y, vx, vy, ax = 0, ay = 0 }, seconds, accelerationEnd) {
    const t = Math.max(-accelerationSeconds, Math.min(seconds, accelerationEnd))
    const car = {
        x: x + vx * t + ax * t * t / 2,
        y: y + vy * t + ay * t * t / 2,
        vx: vx + ax * t,
        vy: vy + ay * t,
        angle: vx < 0 ? Math.PI : 0,
    }
    return advance(car, (seconds - t) * 1000)
}

const halfLength = CAR_LENGTH / 2
const halfWidth = CAR_WIDTH / 2
const missOffset = halfWidth + 0.01
const encounters = {
    headOn: [
        { x: -halfLength, y: 0, vx: 50, vy: 0, ax: -8 },
        { x: halfLength, y: 0, vx: -30, vy: 0, ax: 6 },
    ],
    side: [
        { x: 0, y: -halfWidth, vx: 25, vy: 2.2, ay: 5 },
        { x: 0, y: halfWidth, vx: 27, vy: -2.2, ay: -6 },
    ],
    rear: [
        { x: -halfLength, y: 0, vx: 50, vy: 0, ax: -4 },
        { x: halfLength, y: 0, vx: 30, vy: 0, ax: -9 },
    ],
    miss: [
        { x: 0, y: -missOffset, vx: 15, vy: 0, ay: -8 },
        { x: 0, y: missOffset, vx: -15, vy: 0, ay: 8 },
    ],
}

export function sampleApproach(scenario, timeMs) {
    const seconds = (timeMs - ENCOUNTER_MS) / 1000
    const accelerationEnd = scenario === 'miss' ? accelerationSeconds : 0
    return encounters[scenario].map(car => sampleCar(car, seconds, accelerationEnd))
}

function separation(a, b) {
    return { x: Math.abs(b.x - a.x) - CAR_LENGTH, y: Math.abs(b.y - a.y) - CAR_WIDTH }
}

export function gap(a, b) {
    const { x, y } = separation(a, b)
    return x > 0 && y > 0 ? Math.hypot(x, y) : Math.max(x, y)
}

export function resolveContact(a, b) {
    const { x, y } = separation(a, b)
    if (x > contactTolerance || y > contactTolerance) return null

    const nx = x >= y ? Math.sign(b.x - a.x) : 0
    const ny = x < y ? Math.sign(b.y - a.y) : 0
    const closingSpeed = (a.vx - b.vx) * nx + (a.vy - b.vy) * ny
    if (closingSpeed <= 0) return null

    const displacement = Math.max(0, -Math.max(x, y)) / 2
    const deltaSpeed = closingSpeed * (1 + restitution) / 2
    function separate(car, direction) {
        return {
            ...car,
            x: car.x + direction * nx * displacement,
            y: car.y + direction * ny * displacement,
            vx: car.vx + direction * nx * deltaSpeed,
            vy: car.vy + direction * ny * deltaSpeed,
        }
    }
    return [separate(a, -1), separate(b, 1)]
}
