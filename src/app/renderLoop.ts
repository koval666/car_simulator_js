import { recordDrivingInterval } from './analytics'
import type { Session } from './session'
import type { Sound } from '../audio/sound'
import type { createStand } from '../rendering/scene'
import type { TimeAttack } from '../scenarios/timeAttack'
import { createPose, PoseHistory } from '../rendering/poses'
import { dt, nowMs, stepsPerSecond } from '../simulation/clock'
import type { Display } from '../simulation/simulationProtocol'
import { restorePose } from '../simulation/telemetry'
import { showCockpit } from '../ui/instruments'

export function createRenderLoop(session: Session,
    stand: ReturnType<typeof createStand>,
    timeAttack: TimeAttack,
    sound: Sound) {

    const snapshots = new PoseHistory(createPose())
    const displayPose = createPose()
    let fps = 0
    let frames = 0
    let fpsStart = performance.now()

    function resetTiming() {
        frames = 0
        fpsStart = performance.now()
    }

    function measure(time: number) {
        frames++
        if (time - fpsStart >= 500) {
            if (!session.paused && session.mode.kind === 'drive') recordDrivingInterval((time - fpsStart) / 1000, frames)
            fps = frames * 1000 / (time - fpsStart)
            fpsStart = time
            frames = 0
        }
    }

    function accept(data: Display) {
        const current = restorePose(data.current.pose)
        snapshots.reset(restorePose(data.previous.pose))
        snapshots.push(current)
        stand.updateSmoke(data.current.step * dt, current, data.signals.at(-1))
        for (const step of data.chase) stand.stepChase(step, dt)
        return current
    }

    function draw(frame: Display) {
        const elapsed = (nowMs() - frame.current.dueMs) * frame.playbackRate
        const alpha = session.paused ? 1 : Math.max(0, Math.min(1, elapsed * stepsPerSecond / 1000))
        snapshots.interpolate(displayPose, alpha)
        const ghost = timeAttack.update(displayPose, frame.timing, frame.instruments.linear, (1 - alpha) * dt)
        const { camera, inside, fixed } = stand.draw(displayPose, alpha, ghost)
        showCockpit(inside)
        sound.view(camera, inside, fixed)
    }

    return { measure, resetTiming, accept, draw, get fps() { return fps } }
}
