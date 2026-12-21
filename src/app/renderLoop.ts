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

    const snapshots = new PoseHistory()
    const displayPose = createPose()
    let fps = 0
    let frames = 0
    let fpsStart = performance.now()

    function resetTiming() {
        snapshots.keepLatest()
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
        snapshots.push(data.previous.step, restorePose(data.previous.pose))
        snapshots.push(data.current.step, current)
        stand.updateSmoke(data.current.step * dt, current, data.signals.at(-1))
        for (const step of data.chase) stand.stepChase(step, dt)
        return current
    }

    function draw(frame: Display, time: number) {
        const trackDrive = session.track && session.mode.kind === 'drive'
        const timestamp = trackDrive ? performance.timeOrigin + time : nowMs()
        const elapsedSteps = (timestamp - frame.current.dueMs) * frame.playbackRate * stepsPerSecond / 1000
        // Два пакета по два шага оставляют запас на неравномерную доставку снимков.
        const delay = trackDrive ? 4 - elapsedSteps : Math.min(1, 1 - elapsedSteps)
        const stepsAgo = snapshots.interpolate(displayPose, session.paused ? 0 : delay)
        const ghost = timeAttack.update(displayPose, frame.timing, frame.instruments.linear, stepsAgo * dt)
        const { camera, inside, fixed } = stand.draw(displayPose, stepsAgo, ghost)
        showCockpit(inside)
        sound.view(camera, inside, fixed)
    }

    return { measure, resetTiming, accept, draw, get fps() { return fps } }
}
