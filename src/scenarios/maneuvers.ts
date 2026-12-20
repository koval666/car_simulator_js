import type { Command } from '../physics/dynamics'
import { stepsPerSecond } from '../simulation/clock'

type Frame = [seconds: number, throttle: number, steering?: number, clutch?: number, brake?: number]

function at([seconds, throttle, steering = 0, clutch = 0, brake = 0]: Frame) {
    return { step: Math.round(seconds * stepsPerSecond), command: { gear: 1, handbrake: 0, throttle, steering, clutch, brake } }
}

function record(name: string, frames: Frame[]) {
    const changes: { step: number, command: Command }[] = []
    let start = at([0, 0, 0, 1])
    changes.push(start)
    for (const frame of frames) {
        const end = at(frame)
        const a = start.command
        const b = end.command
        if (a.throttle !== b.throttle || a.steering !== b.steering || a.clutch !== b.clutch || a.brake !== b.brake) {
            for (let step = start.step + 1; step < end.step; step++) {
                const t = (step - start.step) / (end.step - start.step)
                const command = {
                    gear: 1,
                    handbrake: 0,
                    throttle: a.throttle + (b.throttle - a.throttle) * t,
                    steering: a.steering + (b.steering - a.steering) * t,
                    clutch: a.clutch + (b.clutch - a.clutch) * t,
                    brake: a.brake + (b.brake - a.brake) * t
                }
                changes.push({ step, command })
            }
            changes.push(end)
        }
        start = end
    }
    return { name, steps: start.step, changes }
}

const launch: Frame[] = [[.4, .45, 0, .8], [1, .45]]
const turn: Frame[] = [...launch, [3, .45], [3.3, .139, .65]]

export const maneuvers = [
    record('Старт', [...launch, [4, .45]]),
    record('Прямое торможение', [...launch, [4, .45], [4.25, 0, 0, 1, .46], [7, 0, 0, 1, .46]]),
    record('Восьмёрка', [
        ...turn, [10.95, .139, .65], [11.75, .139, -.65], [19.35, .139, -.65], [19.65, .139], [20, .139]
    ]),
    record('Круг с газом', [...turn, [11.4, .139, .65], [11.9, 1, .65], [15, 1, .65]]),
    record('Перекладка', [
        ...launch, [4, .45], [4.4, .14, .4], [5.5, .14, .4], [6.1, .14, -.4], [7.2, .14, -.4], [7.6, .14], [8, .14]
    ]),
    { ...record('Старт · слева лёд', [...launch,[1.25,1],[4,1]]), surface: 'split' as const },
    { ...record('Торможение · скользко', [...launch,[4,.45],[4.15,0,0,1,1],[9,0,0,1,1]]),
        surface: 'slippery' as const },
    record('Прогрев шин', [...turn, [11.4, .139, .65], [11.4 + 1 / stepsPerSecond, .22, .65], [80, .22, .65]])
]
