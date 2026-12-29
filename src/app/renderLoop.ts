import { recordDrivingInterval } from './analytics'
import type { Session } from './session'
import type { Sound } from '../audio/sound'
import type { createStand } from '../rendering/scene'
import type { TimeAttack } from '../scenarios/timeAttack'
import { createPose, PoseHistory, historySteps } from '../rendering/poses'
import { interpolateOpponent } from '../multiplayer/interpolation'
import { dt, nowMs, stepsPerSecond, viewHz } from '../simulation/clock'
import type { Display } from '../simulation/simulationProtocol'
import type { OpponentPose } from '../multiplayer/types'
import { restorePose } from '../simulation/telemetry'
import { showCockpit } from '../ui/instruments'
import { createDriverNames } from '../ui/driverNames'
import { createCircuitMap } from '../ui/circuitMap'
import { paintHex, type DriverProfile } from '../profile'
import type { GroupSlot } from '../multiplayer/groupTypes'

const maxPoseInterval = Math.ceil(stepsPerSecond / viewHz)

type OpponentHistory = { step: number, pose: OpponentPose }[]

function recordOpponent(history: OpponentHistory, step: number, remote: OpponentPose | null) {
    const last = history.at(-1)
    if (!remote || last && (step < last.step || remote.generation !== last.pose.generation)) history.length = 0
    if (!remote) return
    if (history.at(-1)?.step === step) history.pop()
    history.push({ step, pose: remote })
    while (history.length > 1 && history[1].step < step - historySteps) history.shift()
}

function opponentAt(history: OpponentHistory, step: number) {
    if (!history.length) return undefined
    let i = history.length - 1
    while (i > 0 && history[i - 1].step >= step) i--
    const next = history[i]
    if (!i) return next.pose
    const previous = history[i - 1]
    return interpolateOpponent(previous.pose, next.pose, (step - previous.step) / (next.step - previous.step))
}

export function createRenderLoop(session: Session,
    stand: ReturnType<typeof createStand>,
    timeAttack: TimeAttack,
    sound: Sound,
    opponentProfile: (slot: GroupSlot) => DriverProfile | undefined) {

    const snapshots = new PoseHistory()
    const displayPose = createPose()
    const histories: OpponentHistory[] = []
    const opponents: (OpponentPose | undefined)[] = []
    const profiles: (DriverProfile | undefined)[] = []
    const updateNames = createDriverNames()
    const circuitMap = createCircuitMap()
    let fps = 0
    let frames = 0
    let fpsStart = performance.now()

    function resetMap() {
        const timed = session.timedTrack
        const course = session.multiplayer ? session.track?.geometry.course ?? 'parking' : timed?.geometry.course
        circuitMap.start(course, !!timed)
    }

    function resetTiming() {
        snapshots.keepLatest()
        for (const history of histories) {
            if (history.length > 1) history.splice(0, history.length - 1)
        }
        frames = 0
        fpsStart = performance.now()
    }

    function measure(time: number) {
        frames++
        if (time - fpsStart >= 500) {
            if (!session.paused && session.mode.kind === 'drive') {
                recordDrivingInterval((time - fpsStart) / 1000, frames, stand.cameraView)
            }
            fps = frames * 1000 / (time - fpsStart)
            fpsStart = time
            frames = 0
        }
    }

    function accept(data: Display) {
        const { step, poseStep } = data.current
        const latest = snapshots.latest
        const current = poseStep > 0 && latest?.step === poseStep ? latest.pose : restorePose(data.current.pose)
        if (latest && data.previous.poseStep > latest.step) {
            snapshots.push(data.previous.poseStep, restorePose(data.previous.pose))
        }
        snapshots.push(poseStep, current)

        const count = data.group?.opponents.length ?? (data.pair ? 1 : 0)
        histories.length = count
        for (let i = 0; i < count; i++) {
            const remote = data.group ? data.group.opponents[i].remote : data.pair!.remote
            recordOpponent(histories[i] ??= [], step, remote)
        }
        stand.updateSmoke(step * dt, current, data.signals.at(-1))
        for (const step of data.chase) stand.stepChase(step, dt)
        return current
    }

    function draw(frame: Display, time: number) {
        const trackDrive = session.track && session.mode.kind === 'drive'
        const timestamp = trackDrive ? performance.timeOrigin + time : nowMs()
        const elapsedSteps = (timestamp - frame.current.dueMs) * frame.playbackRate * stepsPerSecond / 1000
        // Два пакета по два шага оставляют запас на неравномерную доставку снимков.
        const poseAge = frame.current.step - frame.current.poseStep
        const maxPoseAge = frame.playbackRate < 1 ? 0 : maxPoseInterval - 1
        const delay = (trackDrive ? 4 - elapsedSteps : Math.min(1, 1 - elapsedSteps)) + maxPoseAge
        const viewStepsAgo = snapshots.interpolate(displayPose, session.paused ? 0 : delay - poseAge)
        const step = frame.current.poseStep - viewStepsAgo
        const ghost = timeAttack.update(displayPose, frame.timing, frame.instruments.linear, (poseAge + viewStepsAgo) * dt)
        opponents.length = histories.length
        for (let i = 0; i < histories.length; i++) {
            opponents[i] = opponentAt(histories[i], step)
            const profile = opponentProfile(frame.group?.opponents[i].slot ?? session.pairOpponentSlot)
            if (i >= profiles.length || profiles[i]?.color !== profile?.color) {
                stand.setOpponentColor(i, profile && paintHex(profile.color))
            }
            profiles[i] = profile
        }
        profiles.length = histories.length
        circuitMap.update(displayPose, frame.instruments.speed, opponents, time)
        const { camera, inside, fixed } = stand.draw(displayPose, viewStepsAgo, ghost, opponents, step * dt, frame.group?.protected)
        updateNames(camera, opponents, profiles, frame.group)
        showCockpit(inside)
        sound.view(camera, inside, fixed)
    }

    return { measure, resetTiming, resetMap, accept, draw, get fps() { return fps } }
}
