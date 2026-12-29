import { build } from 'vite'
import { readFile, writeFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'
import { contactSupports } from './contactSupports.mjs'
import { contactFive } from './contactFive.mjs'

async function readTsukubaSection() {
    const root = new URL('../public/tracks/tsukuba/', import.meta.url)
    const { materials, kerbs } = JSON.parse(await readFile(new URL('manifest.json', root), 'utf8'))
    const bytes = await readFile(new URL('surface.bin', root))
    const faces = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4)
    const data = []
    for (let i = 0; i < faces.length; i += 10) {
        const face = faces.subarray(i, i + 10)
        if (Math.max(face[0], face[3], face[6]) < 0 || Math.min(face[0], face[3], face[6]) > 60) continue
        if (Math.max(face[2], face[5], face[8]) < -110 || Math.min(face[2], face[5], face[8]) > -90) continue
        data.push(...face)
    }
    if (!data.length) throw new Error('Не найден участок поверхности Tsukuba')
    return { data, materials, kerbs }
}

const available = {
    A: { supports: 9, forces: 9 },
    B: { supports: 9, forces: 1 },
    C: { supports: 5, forces: 1 },
    D: { supports: 1, forces: 1 },
    E: { supports: 5, forces: 5 },
    F: { supports: 5, forces: 5, layout: 'staticCross' },
    G: { supports: 5, forces: 5, layout: 'loadCross' },
    H: { supports: 5, forces: 5, layout: 'limitedCross' },
    I: { supports: 9, forces: 5 }
}

function selectVariants(args) {
    const [flag, order = 'ABCDEFG'] = args
    const comparison = args.length === 2 && flag === '--order' && ['AEG', 'AGH', 'AGI'].includes([...order].sort().join(''))
    if (args.length && !comparison) {
        throw new Error('Для контрольного замера укажите --order и перестановку AEG, AGH или AGI')
    }

    return Object.fromEntries([...order].map(name => [name, available[name]]))
}

const htmlPath = process.argv[2] === '--html' ? process.argv[3] : undefined
if (process.argv[2] === '--html' && (!htmlPath || htmlPath === '--order')) {
    throw new Error('После --html укажите путь к новому файлу')
}
const variants = selectVariants(process.argv.slice(htmlPath ? 4 : 2))
const tsukuba = await readTsukubaSection()

async function bundle({ supports, forces, layout }) {
    const entry = 'virtual:contact-study'
    const source = `
        import { measureRuns, createDrive } from '/tools/contactRuns.ts'
        import { stepsPerSecond } from '/src/simulation/clock.ts'
        ${forces === 1 ? "import { installCombinedContact } from '/tools/contactModel.ts'; installCombinedContact()" : ''}
        self.onmessage = ({ data }) => {
            if (data === 'measure') return self.postMessage({ stepsPerSecond, runs: measureRuns() })
            const step = createDrive(data.surface)
            let sum = 0
            const start = performance.now()
            for (let i = 0; i < data.steps; i++) sum += step()
            const elapsed = performance.now() - start
            if (!Number.isFinite(sum)) throw Error('Нечисловой результат заезда')
            self.postMessage(elapsed * 1000 / data.steps)
        }
    `
    const result = await build({
        configFile: false,
        publicDir: false,
        logLevel: 'error',
        define: { __TSUKUBA__: JSON.stringify(tsukuba) },
        plugins: [supports === 9 && forces === 5 ? contactFive() : contactSupports(supports, layout), {
            name: 'contact-study',
            resolveId(id) { if (id === entry) return '\0' + entry },
            load(id) { if (id === '\0' + entry) return source }
        }],
        build: {
            write: false,
            target: 'es2022',
            rollupOptions: { input: entry, output: { format: 'es', inlineDynamicImports: true } }
        }
    })
    return result.output[0].code
}

async function compare(sources) {
    const workers = {}
    function request(name, data) {
        return new Promise((resolve, reject) => {
            const worker = workers[name]
            worker.onmessage = event => resolve(event.data)
            worker.onerror = event => reject(Error(name + ' ' + (event.message || 'Не удалось загрузить Worker')))
            worker.postMessage(data)
        })
    }

    const names = Object.keys(sources)
    const steps = 1000
    const warmup = 7
    const blocks = 21
    const runs = {}
    let stepsPerSecond
    async function measureTime(surface) {
        const timing = Object.fromEntries(names.map(name => [name, []]))
        for (let round = 0; round < warmup + blocks; round++) {
            for (let i = 0; i < names.length; i++) {
                const name = names[(round + i) % names.length]
                const duration = await request(name, { surface, steps })
                if (round >= warmup) timing[name].push(duration)
            }
        }
        const summary = {}
        for (const name of names) {
            const sorted = [...timing[name]].sort((a, b) => a - b)
            const middle = Math.floor(sorted.length / 2)
            summary[name] = {
                median: (sorted[sorted.length - 1 - middle] + sorted[middle]) / 2,
                p95: sorted[Math.ceil(.95 * sorted.length) - 1],
                blocks: timing[name]
            }
        }
        return summary
    }

    try {
        for (const name of names) {
            const url = URL.createObjectURL(new Blob([sources[name]], { type: 'text/javascript' }))
            workers[name] = new Worker(url)
            try {
                const result = await request(name, 'measure')
                stepsPerSecond ??= result.stepsPerSecond
                if (result.stepsPerSecond !== stepsPerSecond) throw Error('Разные частоты физики в вариантах')
                runs[name] = result.runs
            } finally {
                URL.revokeObjectURL(url)
            }
        }

        const microsecondsPerStep = {}
        for (const surface of ['flat', 'parking', 'tsukuba']) microsecondsPerStep[surface] = await measureTime(surface)
        return { browser: navigator.userAgent, stepsPerSecond, stepsPerBlock: steps, warmup, blocks, microsecondsPerStep, runs }
    } finally {
        for (const worker of Object.values(workers)) worker.terminate()
    }
}

const sources = {}
for (const [name, variant] of Object.entries(variants)) sources[name] = await bundle(variant)

if (htmlPath) {
    const data = JSON.stringify(sources).replaceAll('<', '\\u003c')
    const html = `<!doctype html><html lang="ru"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Сравнение контакта шин</title>
<style>
body{background:#101822;color:#f6f7fc;font:16px/1.5 system-ui;max-width:48rem;margin:3rem auto;padding:0 1rem}
h1{line-height:1.1} strong{color:#77e8cc}pre{overflow:auto;font-size:14px}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
td,th{padding:.6rem 0;border-bottom:1px solid #394451;text-align:right}
td:first-child,th:first-child{text-align:left}a{color:#77e8cc}summary{cursor:pointer}details{margin:1rem 0}
</style>
<strong>GR86 · <span id="frequency"></span>12/24 прохода</strong>
<h1>Контакт шины с дорогой</h1>
<p id="status">Идёт измерение. Оставьте вкладку открытой.</p>
<section hidden>
<table><thead><tr><th>Опоры / силы</th><th>Плоскость</th><th>Парковка</th><th>Tsukuba</th></tr></thead><tbody></tbody></table>
<p id="timing"></p>
${variants.I
    ? '<p>A и I используют девять опор. У I и G по пять независимых расчётов касательных сил.</p>'
    : variants.H
    ? '<p>G и H используют пять опор крестом. У H поправка к нагрузке центра ограничена средней реакцией продольных опор.</p>'
    : '<p>E использует центр и углы. У F и G опоры расположены крестом. У F веса постоянны, у G зависят от сжатия и его скорости.</p>'}
<a download="contact-study.json">Сохранить JSON</a>
<details><summary>Данные заездов</summary><pre></pre></details>
</section>
<script type="module">
const status = document.querySelector('#status')
try {
    const report = await (${compare})(${data})
    document.querySelector('#frequency').textContent = report.stepsPerSecond + ' Гц · '
    const variants = ${JSON.stringify(variants)}
    const { flat, parking, tsukuba } = report.microsecondsPerStep
    document.querySelector('#timing').textContent = 'Время шага в мкс по средним значениям ' +
        report.blocks + ' блоков по ' + report.stepsPerBlock + ' шагов. Без графики и звука.'
    for (const [name, { supports, forces }] of Object.entries(variants)) {
        const row = document.querySelector('tbody').insertRow()
        const label = name + ' · ' + supports + ' / ' + forces
        for (const value of [label, flat[name].median.toFixed(2), parking[name].median.toFixed(2), tsukuba[name].median.toFixed(2)]) {
            row.insertCell().textContent = value
        }
    }
    const json = JSON.stringify(report, null, 2)
    document.querySelector('pre').textContent = json
    document.querySelector('a').href = URL.createObjectURL(new Blob([json], {type:'application/json'}))
    document.querySelector('section').hidden = false
    status.textContent = 'Медиана времени шага. Для повторного запуска обновите страницу.'
} catch (error) {
    status.textContent = String(error)
}
</script></html>`
    await writeFile(htmlPath, html, { flag: 'wx' })
} else {
    const browser = await chromium.launch({ channel: 'chrome', headless: true })
    try {
        const page = await browser.newPage()
        await page.route('http://localhost/', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }))
        await page.goto('http://localhost/')
        const report = await page.evaluate(compare, sources)
        console.log(JSON.stringify(report, null, 2))
    } finally {
        await browser.close()
    }
}
