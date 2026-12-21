import { Dynamics, type Command } from '../../src/physics/dynamics'
import { dt, stepsPerSecond } from '../../src/simulation/clock'
import { coupe } from '../../src/vehicle/coupe'
import { GrContacts, grPose, type GrContact } from '../../src/multiplayer/grContact'

type Driver = {
    x: number
    z: number
    speed: number
    yaw?: number
    steer?: (ms: number) => number
    brake?: (ms: number) => number
}

type Scenario = {
    id: string
    title: string
    description: string
    drivers: Driver[]
}

const lead = { x: 0, z: -11, speed: 25, brake: (ms: number) => ms >= 350 && ms < 2000 ? .8 : 0 }

function turn(ms: number) {
    return Math.min(1, ms / 300, Math.max(0, (2200 - ms) / 300)) * .04
}

export const grScenarios: Scenario[] = [
    {
        id: 'rear', title: 'Удар сзади',
        description: 'Обе машины идут 90 км/ч. B тормозит с 0,35 с, A начинает тормозить в 1,7 с.',
        drivers: [{ x: 0, z: 0, speed: 25, brake: ms => ms >= 1700 ? .48 : 0 }, lead],
    },
    {
        id: 'touch', title: 'Лёгкое касание',
        description: 'A заканчивает обгон слева. Под небольшим углом B задевает корму A.',
        drivers: [{ x: 0, z: 0, speed: 24 }, { x: 2, z: 1.15, speed: 20, yaw: .013 }],
    },
    {
        id: 'rub', title: 'Трение бортами',
        description: 'Оба водителя плавно поворачивают навстречу друг другу. A немного быстрее B.',
        drivers: [
            { x: -1, z: 0, speed: 21, steer: ms => -turn(ms) },
            { x: 1, z: -.5, speed: 20, steer: turn },
        ],
    },
    {
        id: 'spin', title: 'Удар в заднее крыло',
        description: 'A под углом догоняет B слева. После удара оба водителя держат руль прямо.',
        drivers: [{ x: -12, z: 4.9, speed: 28, yaw: -.51 }, { x: 0, z: 0, speed: 22 }],
    },
    {
        id: 'head', title: 'Лобовой удар',
        description: 'Встречные машины идут по одной прямой со скоростью 72 км/ч каждая.',
        drivers: [{ x: 0, z: 19, speed: 20 }, { x: 0, z: -19, speed: 20, yaw: Math.PI }],
    },
    {
        id: 'chain', title: 'Цепная авария',
        description: 'A догоняет B, который движется с той же скоростью, что и C.',
        drivers: [{ x: 0, z: 0, speed: 30 }, { x: 0, z: -12, speed: 18 }, { x: 0, z: -19, speed: 18 }],
    },
    {
        id: 'miss', title: 'Обгон без контакта',
        description: 'A обгоняет B по параллельной прямой. Между бортами остаётся 2 см.',
        drivers: [{ x: 0, z: 0, speed: 25 }, { x: coupe.width + .02, z: -6, speed: 20 }],
    },
    {
        id: 'avoid', title: 'Уклонение при обгоне',
        description: 'B смещается влево к обгоняющей A, затем поворачивает вправо. Минимальный зазор 1,39 см.',
        drivers: [
            { x: 0, z: 0, speed: 25 },
            {
                x: 3, z: -2, speed: 22, yaw: .08,
                steer: ms => -.16 * Math.max(0, Math.min(1, (ms - 400) / 140, (750 - ms) / 140)),
            },
        ],
    },
    {
        id: 'solo', title: 'Одиночное торможение',
        description: 'Машина повторяет команды B из сценария удара сзади на свободной дороге.',
        drivers: [lead],
    },
]

export function startGrDriver(driver: Driver) {
    const car = new Dynamics()
    car.startRolling(driver.x, driver.z, driver.yaw ?? 0, driver.speed)
    const command: Command = { steering: 0, gear: 0, throttle: 0, clutch: 1, handbrake: 0, brake: 0 }
    return { car, command, driver }
}

export function updateGrCommand({ command, driver }: ReturnType<typeof startGrDriver>, ms: number) {
    command.steering = driver.steer?.(ms) ?? 0
    command.brake = driver.brake?.(ms) ?? 0
}

export function sampleGrDriver({ car, command }: ReturnType<typeof startGrDriver>) {
    return {
        ...grPose(car),
        vx: car.linear.x,
        vz: car.linear.z,
        speed: Math.hypot(car.linear.x, car.linear.z),
        yawRate: car.angular.clone().applyQuaternion(car.orientation).y,
        steering: command.steering,
        brake: command.brake,
        torqueNm: car.steeringTorque.totalNm,
    }
}

export type Frame = {
    ms: number
    cars: ReturnType<typeof sampleGrDriver>[]
    contacts: GrContact[]
}

export function runGrScenario(id: string, collisions = true) {
    const scenario = grScenarios.find(item => item.id === id)
    if (!scenario) throw new Error('Неизвестный сценарий GR86')

    const begin = performance.now()
    const entries = scenario.drivers.map(startGrDriver)
    const cars = entries.map(entry => entry.car)
    const solver = collisions && cars.length > 1 ? new GrContacts() : undefined
    const frames: Frame[] = [{ ms: 0, cars: entries.map(sampleGrDriver), contacts: [] }]
    const stepMs = dt * 1000
    const costs = new Float64Array(3 * stepsPerSecond)

    for (let i = 0; i < costs.length; i++) {
        const ms = i * stepMs
        for (const entry of entries) updateGrCommand(entry, ms)

        const before = performance.now()
        for (const { car, command } of entries) car.step(dt, command)
        const contacts = solver?.solve(cars) ?? []
        costs[i] = performance.now() - before

        frames.push({ ms: ms + stepMs, cars: entries.map(sampleGrDriver), contacts })
    }

    costs.sort()
    return {
        frames, stepMs, elapsedMs: performance.now() - begin,
        stepMedianMs: costs[Math.floor(costs.length / 2)],
        stepP99Ms: costs[Math.ceil(costs.length * .99) - 1],
    }
}
