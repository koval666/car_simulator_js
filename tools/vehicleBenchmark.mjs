import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { chromium } from 'playwright-core'

const scenarios = ['tsukuba-off', 'tsukuba-on', 'parking-on', 'parking-off']
const { values, positionals } = parseArgs({
    options: {
        adb: { type: 'string', default: 'adb' },
        out: { type: 'string' },
        summary: { type: 'string' },
        help: { type: 'boolean' }
    },
    allowPositionals: true
})

function readSensors() {
    const command = [
        'for i in 20 21 22 23 24 25 26 27 28 29 30 31; do cat /sys/class/thermal/thermal_zone$i/temp; done',
        'for i in 0 4 7; do cd /sys/devices/system/cpu/cpufreq/policy$i && cat scaling_cur_freq scaling_max_freq cpuinfo_max_freq; done',
        'dumpsys thermalservice | grep -E "Thermal Status:|mName=(SKIN|AP),"',
        'dumpsys battery | grep -E "^ *(status|temperature): "'
    ].join('; ')
    return execFileSync(values.adb, ['shell', command], { encoding: 'utf8', timeout: 10000 }).trim()
}

function decodeSensors(raw) {
    const readings = raw.split(/\r?\n/).slice(0, 21).map(Number)
    if (readings.length !== 21 || readings.some(value => !Number.isFinite(value) || value <= 0)) {
        throw new Error('Проверьте доступ к датчикам и частотам Galaxy S21 FE')
    }
    function field(pattern) {
        const match = raw.match(pattern)
        if (!match) throw new Error('Нет показания ' + pattern)
        return Number(match[1])
    }

    return {
        cpu: Math.max(...readings.slice(0, 12)) / 1000,
        ap: field(/mValue=([.\d]+), mType=\d+, mName=AP,/),
        skin: field(/mValue=([.\d]+), mType=\d+, mName=SKIN,/),
        battery: field(/^\s*temperature: (\d+)/m) / 10,
        thermalStatus: field(/Thermal Status: (\d+)/),
        policies: [12, 15, 18].map(i => ({
            current: readings[i] / 1000,
            limit: readings[i + 1] / 1000,
            nominal: readings[i + 2] / 1000
        }))
    }
}

async function capture(page, name) {
    const [track, audio] = name.split('-')
    if (audio === 'off') await page.addInitScript(() => { window.AudioContext = undefined })
    await page.goto('http://127.0.0.1:5318/?track=' + track)
    await page.bringToFront()
    if (!await page.evaluate(() => window.contactStudy?.seconds === 360)) {
        throw new Error('Нужен node tools/contactGame.mjs A --long')
    }

    const version = await page.locator('.build-version').first().textContent()
    await page.locator('#solo-open').click()
    const vehicle = await page.locator('#start-screen h1').textContent()
    const venue = await page.locator('#venue-name').textContent()
    if (venue !== (track === 'parking' ? 'Парковка' : 'Tsukuba')) throw new Error('Выбрана другая трасса: ' + venue)
    await page.locator('#start').click()
    const started = new Date().toISOString()
    console.log(name, vehicle, version, started)
    const sensors = []
    let count = 0
    let progress = Date.now()
    while (count < 360) {
        const state = await page.evaluate(() => ({ n: window.contactStudy.blocks.length, t: performance.now() }))
        if (state.n > count) {
            count = state.n
            progress = Date.now()
        }
        if (!sensors.length || count - sensors.at(-1).n >= 10 || count >= 360) {
            const raw = readSensors()
            const end = await page.evaluate(() => performance.now())
            sensors.push({ ...state, raw, end })
            console.log(name, count, '/ 360')
        }
        if (Date.now() - progress > 15000) break
        if (count < 360) await page.waitForTimeout(800)
    }

    const camera = await page.evaluate(() => document.querySelector('#cameras button.active')?.textContent)
    const frames = await page.evaluate(() => window.contactStudy.frames)
    const blocks = []
    for (let i = 0; i < count; i += 12) {
        blocks.push(...await page.evaluate(i => window.contactStudy.blocks.slice(i, i + 12), i))
    }
    return { name, vehicle, camera, version, started, frames, blocks, sensors }
}

async function drive(browser, name, file) {
    const page = await browser.contexts()[0].newPage()
    try {
        const result = await capture(page, name)
        writeFileSync(file, JSON.stringify(result), { flag: 'wx' })
        return result
    } finally {
        await page.close()
    }
}

function stats(samples) {
    const sorted = samples.sort((a, b) => a - b)
    const count = sorted.length
    if (!count || sorted.some(value => !Number.isFinite(value))) throw new Error('Некорректная выборка')
    const percentile = p => sorted[Math.ceil(p * count) - 1]
    return {
        count, mean: sorted.reduce((sum, value) => sum + value, 0) / count,
        min: sorted[0], median: percentile(.5), p95: percentile(.95), p99: percentile(.99), max: sorted.at(-1)
    }
}

function thermalSummary(samples) {
    function range(key) {
        return { first: samples[0][key], peak: Math.max(...samples.map(s => s[key])), last: samples.at(-1)[key] }
    }

    return {
        count: samples.length, cpu: range('cpu'), ap: range('ap'), skin: range('skin'),
        battery: range('battery'), thermalStatus: range('thermalStatus'),
        policiesMHz: [0, 4, 7].map((policy, index) => {
            const readings = samples.map(sample => sample.policies[index])
            return {
                policy, nominal: readings[0].nominal,
                median: stats(readings.map(r => r.current)).median,
                minLimit: Math.min(...readings.map(r => r.limit)),
                limited: readings.filter(r => r.limit < r.nominal).length
            }
        })
    }
}

function summarize(name, { vehicle, camera, version, started, blocks, frames, sensors }) {
    if (blocks.length !== 360) throw new Error(name + ' прерван. Получено секунд: ' + blocks.length)
    const withSound = name.endsWith('-on')
    const [width, height] = blocks[0].canvas[0]
    const stepsPerSecond = blocks[0].stepsPerSecond ?? 500
    if (!Number.isInteger(stepsPerSecond) || stepsPerSecond <= 0) throw new Error('Неверная частота замера')
    for (const [index, block] of blocks.entries()) {
        if (block.stepsPerSecond !== blocks[0].stepsPerSecond || block.step !== (index + 1) * stepsPerSecond ||
            block.supports !== 9 || block.forces !== 9 ||
            block.durations.length !== stepsPerSecond || block.lags.length !== stepsPerSecond) {
            throw new Error('Неверная частота или модель контакта на шаге ' + block.step)
        }
        const [w, h] = block.canvas[0]
        if (block.visible !== 'visible' || w !== width || h !== height) {
            throw new Error('Изменилась видимость или размер холста на шаге ' + block.step)
        }
        if (index >= 59 && (withSound ? block.state !== 'running' || !block.sound : block.state !== 'off')) {
            throw new Error('Проверьте режим звука на шаге ' + block.step)
        }
    }
    const readings = sensors.map(({ n, raw }) => ({ second: n, ...decodeSensors(raw) }))

    function interval(start, end) {
        const before = blocks[start - 1]
        const after = blocks[end - 1]
        const data = blocks.slice(start, end)
        const times = frames.filter(t => t >= before.time && t <= after.time)
        const samples = readings.filter(s => s.second >= start && s.second <= end)
        if (!samples.length) throw new Error('Нет показаний датчиков за интервал')
        return {
            elapsedMs: after.time - before.time,
            stepMs: stats(data.flatMap(b => b.durations)),
            lagMs: stats(data.flatMap(b => b.lags)),
            finalLagMs: after.lags.at(-1),
            frameMs: stats(times.slice(1).map((t, i) => t - times[i])),
            audio: withSound ? {
                underruns: after.sound.underruns - before.sound.underruns,
                skipped: after.sound.skipped - before.sound.skipped
            } : null,
            heapMiB: data.every(b => Number.isFinite(b.memory)) ? stats(data.map(b => b.memory / 1048576)) : null,
            thermal: thermalSummary(samples)
        }
    }

    return {
        name, vehicle, camera, version, started, width, height, stepsPerSecond,
        full: interval(60, 360), firstMinute: interval(60, 120), lastMinute: interval(300, 360)
    }
}

async function run() {
    if (values.help) {
        console.log('node tools/contactGame.mjs A --long')
        console.log('adb reverse tcp:5318 tcp:5318')
        console.log('adb forward tcp:9327 localabstract:chrome_devtools_remote')
        console.log('node tools/vehicleBenchmark.mjs [--adb путь] [--out каталог] [--summary каталог] [' + scenarios.join(' ') + ']')
        return
    }
    const names = positionals.length ? positionals : scenarios
    if (names.some(name => !scenarios.includes(name)) || new Set(names).size !== names.length) {
        throw new Error('Укажите разные заезды из списка: ' + scenarios.join(', '))
    }
    const folder = values.summary ?? values.out ?? join('references', 'vehicle-' + Date.now())
    console.log(folder)
    let browser
    if (!values.summary) {
        mkdirSync(folder, { recursive: true })
        for (const name of names) {
            if (existsSync(join(folder, name + '.json'))) throw new Error('В папке уже есть заезд ' + name)
        }
        decodeSensors(readSensors())
        browser = await chromium.connectOverCDP('http://127.0.0.1:9327', { timeout: 15000 })
    }

    const rows = []
    try {
        for (const name of names) {
            const file = join(folder, name + '.json')
            const result = browser ? await drive(browser, name, file) : JSON.parse(readFileSync(file, 'utf8'))
            const summary = summarize(name, result)
            writeFileSync(join(folder, name + '-summary.json'), JSON.stringify(summary, null, 2) + '\n')
            const { stepMs, lagMs, frameMs, audio } = summary.full
            rows.push({
                name, stepsPerSecond: summary.stepsPerSecond, median: stepMs.median, p95: stepMs.p95, p99: stepMs.p99,
                lag99: lagMs.p99, frame99: frameMs.p99, underruns: audio?.underruns, skipped: audio?.skipped
            })
        }
    } finally {
        if (browser) await browser.close()
    }
    console.table(rows)
}

run().catch(error => {
    console.error(error.message)
    process.exitCode = 1
})
