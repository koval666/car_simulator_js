import { createServer } from 'vite'
import { contactSupports } from './contactSupports.mjs'
import { contactFive } from './contactFive.mjs'

const variant = process.argv[2]
const ports = { A: 5311, G: 5312, I: 5313 }
if (!Object.hasOwn(ports, variant)) throw new Error('Укажите вариант A, G или I')

function insertAfter(source, anchor, code) {
    if (!source.includes(anchor) || source.indexOf(anchor) !== source.lastIndexOf(anchor)) {
        throw new Error('Не найдено однозначное место измерения: ' + anchor)
    }
    return source.replace(anchor, anchor + '\n' + code)
}

function gameStudy() {
    return {
        name: 'contact-game',
        enforce: 'pre',
        transformIndexHtml() {
            return [{
                tag: 'script',
                injectTo: 'head-prepend',
                children: `
                    const study = window.contactStudy = { variant: '${variant}', blocks: [], frames: [] }
                    const channel = new BroadcastChannel('contact-study')
                    channel.onmessage = ({ data }) => {
                        data.time -= performance.timeOrigin
                        study.blocks.push(data)
                    }
                    requestAnimationFrame(function frame() {
                        study.frames.push(performance.now())
                        if (study.blocks.length < 12) requestAnimationFrame(frame)
                    })
                `
            }]
        },
        transform(source, id) {
            if (/[?&]worker(?:&|$)/.test(id)) return
            const path = id.split('?')[0]
            if (path.endsWith('/src/simulation/simulation.ts')) {
                return insertAfter(source,
                    'const command = this.replay ? this.replay.command(clock.steps) : this.controls.command(car, dueMs)',
                    `if (!this.replay && !this.multiplayer) {
                        if (clock.steps === 0) this.studyDrive = new Replay(maneuvers[1])
                        Object.assign(command, clock.steps < 2500
                            ? { gear: 0, handbrake: 0, brake: .46, clutch: 1, throttle: 0, steering: 0 }
                            : this.studyDrive.command(clock.steps - 2500))
                    }`)
            }
            if (!path.endsWith('/src/simulation/simulation-worker.ts')) return

            source = insertAfter(source, 'const stepDurations = new Float64Array(stepsPerSecond)', `
                const studyChannel = new BroadcastChannel('contact-study')
                const durations = new Float64Array(stepsPerSecond)
                const lags = new Float64Array(stepsPerSecond)`)
            return insertAfter(source, 'clock.stepMs = completedMs - startedMs', `
                const index = (clock.steps - 1) % stepsPerSecond
                durations[index] = clock.stepMs
                lags[index] = lagMs
                if (index === stepsPerSecond - 1 && clock.steps <= 6000) {
                    const { center, speed, wheels } = run.car
                    studyChannel.postMessage({
                        step: clock.steps, time: completedMs, speed, x: center.x, z: center.z,
                        supports: wheels[0].patch.samples.length,
                        forces: (wheels[0].solvers ?? wheels[0].traction).length,
                        durations: Array.from(durations), lags: Array.from(lags)
                    })
                }`)
        }
    }
}

const server = await createServer({
    cacheDir: 'node_modules/.vite-contact-' + variant,
    server: {
        host: '127.0.0.1',
        port: ports[variant],
        hmr: false,
        headers: {
            'Cross-Origin-Opener-Policy': 'same-origin',
            'Cross-Origin-Embedder-Policy': 'require-corp'
        }
    },
    plugins: [variant === 'G' && contactSupports(5, 'loadCross'), variant === 'I' && contactFive(), gameStudy()]
})
await server.listen()
server.printUrls()
