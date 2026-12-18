import { Quaternion, Vector3 } from 'three'
import { SimulationClock } from './clock'
import { PoseHistory } from './poses'
import { coupe } from './coupe'
import { createStand } from './scene'

const element = (id: string) => document.getElementById(id)!
const canvas = document.querySelector('canvas')!
const stand = createStand(canvas)
const initialPose = { position: new Vector3(), orientation: new Quaternion() }
const snapshots = new PoseHistory(initialPose)
const displayPose = { position: new Vector3(), orientation: new Quaternion() }
const clock = new SimulationClock(() => snapshots.push(initialPose))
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
element('reset').onclick = () => {
    clock.reset()
    snapshots.reset(initialPose)
}
window.addEventListener('blur', pause)
document.addEventListener('visibilitychange', () => {
    if (document.hidden) pause()
})

function render(nowMs: number) {
    clock.frame(nowMs)
    displayClock()
    snapshots.interpolate(displayPose, clock.alpha)
    stand.draw(displayPose)
    requestAnimationFrame(render)
}

requestAnimationFrame(render)
