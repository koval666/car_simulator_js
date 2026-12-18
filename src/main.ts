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
const clock = new SimulationClock(dt => {
    car.step(dt)
    snapshots.push(capture())
})
const views = ['orbit', 'plan', 'side']

function showView(view: string) {
    stand.setView(view)
    for (const id of views) element(id).classList.toggle('active', id === view)
}

for (const id of views) element(id).onclick = () => showView(id)
showView('orbit')
canvas.onpointerdown = () => {
    for (const id of views) element(id).classList.remove('active')
}

const mm = (value: number) => Math.round(value * 1000)
element('size').textContent = `Сетка 1 м · База ${mm(coupe.wheelbase)} мм · Колея ${mm(coupe.frontTrack)} / ${mm(coupe.rearTrack)} мм`

function displayClock() {
    element('pause').textContent = clock.paused ? 'Продолжить' : 'Пауза'
    element('status').textContent = clock.paused ? 'ПАУЗА' : 'ТАЙМЕР · 360 ГЦ'
    element('timer').textContent = clock.seconds.toFixed(3) + ' с'
    element('counter').textContent = 'Шаги ' + clock.steps
    document.querySelector('output')!.textContent = [
        Math.round(clock.fps) + ' FPS',
        'Шаг стенда ' + clock.stepMs.toFixed(3) + ' мс',
        'Отставание ' + clock.lagMs.toFixed(1) + ' мс'
    ].join('\n')
}

function pause() {
    clock.pause()
    displayClock()
}

element('pause').onclick = () => clock.togglePause()
element('step').onclick = () => clock.singleStep()
function restart(roll = 0, lift = 0) {
    car = new Dynamics(roll, lift)
    clock.reset()
    snapshots.reset(capture())
}
element('reset').onclick = () => restart()
element('tilt').onclick = () => restart(Math.PI / 60)
element('drop').onclick = () => restart(0, .15)
window.addEventListener('blur', pause)
document.addEventListener('visibilitychange', () => {
    if (document.hidden) pause()
})

function render(nowMs: number) {
    clock.frame(nowMs)
    displayClock()
    updateInstruments(car.wheels, car.roll)
    snapshots.interpolate(displayPose, clock.alpha)
    stand.draw(displayPose)
    requestAnimationFrame(render)
}

requestAnimationFrame(render)
