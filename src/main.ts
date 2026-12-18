import { Quaternion, Vector3 } from 'three'
import { Keyboard, DriverAssists } from './driver'
import { Recording, Replay, type Run } from './recording'
import { maneuvers } from './maneuvers'
import { SimulationClock } from './clock'
import { createPose, PoseHistory } from './poses'
import { coupe, sprungCenter } from './coupe'
import { Dynamics } from './dynamics'
import { updateInstruments } from './instruments'
import { createStand } from './scene'

const element = (id: string) => document.getElementById(id)!
const canvas = document.querySelector('canvas')!
const stand = createStand(canvas)
let car = new Dynamics()
const sample = createPose()
const displayPose = createPose()
function capture() {
    sample.orientation.copy(car.orientation)
    sample.position.fromArray(sprungCenter).negate().applyQuaternion(car.orientation).add(car.center)
    for (const w of car.wheels) {
        const wheel = sample.wheels[w.index]
        wheel.travel = w.travel
        wheel.load = w.load
        wheel.pressureX = w.patch.pressureCenter.x
        wheel.pressureZ = w.patch.pressureCenter.z
        wheel.steer = w.steer
        wheel.spin = w.spin
        wheel.fx = w.fx
        wheel.fy = w.fy
    }
    return sample
}

const snapshots = new PoseHistory(capture())
const keys = new Keyboard()
let assists = new DriverAssists()
let recording = new Recording()
let replay: Replay | undefined
const acceleration = new Vector3()
const inverse = new Quaternion()
let handbrake = 0
const autoClutch = document.querySelector<HTMLInputElement>('#clutch')!
const autoShift = document.querySelector<HTMLInputElement>('#shift')!
const clock = new SimulationClock(dt => {
    assists.autoClutch = autoClutch.checked
    assists.autoShift = autoShift.checked
    const command = replay ? replay.command(clock.steps)
        : assists.command(dt, keys.sample(dt, car.drive.gear), car)
    if (!replay) recording.append(command)
    handbrake = command.handbrake
    acceleration.copy(car.linear)
    car.step(dt, command)
    acceleration.sub(car.linear).multiplyScalar(-1 / dt).applyQuaternion(inverse.copy(car.orientation).invert())
    snapshots.push(capture())
})
const views = ['chase', 'orbit', 'plan', 'side']
let diagnostics = true
element('diagnostics').classList.add('active')
element('diagnostics').onclick = () => {
    diagnostics = !diagnostics
    document.querySelector('main')!.classList.toggle('clean', !diagnostics)
    element('diagnostics').classList.toggle('active', diagnostics)
    stand.setDiagnostics(diagnostics)
}

function showView(view: string) {
    stand.setView(view)
    for (const id of views) element(id).classList.toggle('active', id === view)
}

for (const id of views) element(id).onclick = () => showView(id)
showView('chase')
canvas.onpointerdown = () => {
    for (const id of ['side','orbit']) element(id).classList.remove('active')
}

const mm = (value: number) => Math.round(value * 1000)
element('size').textContent = `Сетка 1 м · База ${mm(coupe.wheelbase)} мм · Колея ${mm(coupe.frontTrack)} / ${mm(coupe.rearTrack)} мм`

function displayClock() {
    element('pause').textContent = finished() ? 'Ещё раз' : clock.paused ? 'Продолжить' : 'Пауза'
    element('status').textContent = (replay ? 'ПОВТОР' : 'ЗАПИСЬ') + (clock.paused ? ' · ПАУЗА' : ' · 360 ГЦ')
    replayButton.disabled = !recording.steps
    element('reset').textContent = replay ? 'За руль' : 'Сброс'
    autoClutch.disabled = autoShift.disabled = !!replay
    element('timer').textContent = clock.seconds.toFixed(3) + ' с'
    element('counter').textContent = 'Шаги ' + clock.steps
    document.querySelector('output')!.textContent = [
        Math.round(clock.fps) + ' FPS',
        'Шаг стенда ' + clock.stepMs.toFixed(3) + ' мс',
        'Отставание ' + clock.lagMs.toFixed(1) + ' мс'
    ].join('\n')
}

function pause() {
    keys.clear()
    clock.pause()
    displayClock()
}

function finished() {
    return replay && clock.steps >= replay.run.steps
}

function togglePause() {
    if (finished()) play(replay!.run)
    else if (clock.paused) clock.togglePause()
    else pause()
}

function restart(roll = 0, lift = 0) {
    keys.clear()
    assists = new DriverAssists()
    acceleration.setScalar(0)
    handbrake = 0
    car = new Dynamics(roll, lift)
    clock.reset()
    snapshots.reset(capture())
    if (!replay) recording = new Recording(roll, lift)
}

function reset(roll = 0, lift = 0) {
    if (replay && clock.paused) clock.togglePause()
    replay = undefined
    restart(roll, lift)
}

function play(run: Run) {
    if (!run.steps) return
    replay = new Replay(run)
    if (run instanceof Recording) restart(run.roll, run.lift)
    else restart()
    if (clock.paused) clock.togglePause()
}

const replayButton = document.querySelector<HTMLButtonElement>('#replay')!
replayButton.onclick = () => play(recording)
const runs = document.querySelector<HTMLSelectElement>('#runs')!
maneuvers.forEach((run, i) => runs.add(new Option(run.name, String(i))))
runs.onchange = () => {
    play(maneuvers[Number(runs.value)])
    runs.value = ''
    runs.blur()
}

element('pause').onclick = togglePause
element('step').onclick = () => {
    if (!finished()) clock.singleStep()
}
element('reset').onclick = () => reset()
element('tilt').onclick = () => reset(Math.PI / 60)
element('drop').onclick = () => reset(0, .15)
window.addEventListener('keydown', event => {
    if (event.ctrlKey || event.altKey || event.metaKey || event.target === runs) return
    const code = event.code
    if (code === 'Space' || code.startsWith('Arrow') || code === 'Backspace') event.preventDefault()
    if (event.repeat) return
    if (code === 'KeyP') togglePause()
    else if (code === 'Backspace') reset()
    else if (!replay) keys.press(code)
})
window.addEventListener('keyup', event => keys.release(event.code))
window.addEventListener('blur', pause)
document.addEventListener('visibilitychange', () => {
    if (document.hidden) pause()
})

function render(nowMs: number) {
    clock.frame(nowMs, replay ? replay.run.steps - clock.steps : Infinity)
    if (finished() && !clock.paused) pause()
    displayClock()
    updateInstruments(car, acceleration, handbrake, diagnostics)
    snapshots.interpolate(displayPose, clock.alpha)
    stand.draw(displayPose)
    requestAnimationFrame(render)
}

requestAnimationFrame(render)
