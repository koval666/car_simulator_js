import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { basename, join, resolve } from 'node:path'
import { json } from 'node:stream/consumers'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { chromium } from 'playwright-core'
import { createServer as createViteServer } from 'vite'
import { viteFiles } from '../viteFiles.mjs'
import { compareReports, reportCounts, validateReports } from './trafficReport.js'

const root = resolve(import.meta.dirname, '../..')
const directory = join(root, 'reports/multiplayer')
const modes = Object.keys(reportCounts)
const usage = `npm run multiplayer:headless -- [all|${modes.join('|')}] [--baseline <файл.json>]`

function readRevision() {
    const git = (...args) => execFileSync('git', args, {
        cwd: root, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
    try {
        const commit = git('rev-parse', '--short', 'HEAD')
        const dirty = Boolean(git('status', '--porcelain', '--', 'tools/multiplayer'))
        return { commit, dirty }
    } catch {
        return { commit: null, dirty: null }
    }
}

async function readBaseline(mode, path) {
    const report = JSON.parse(await readFile(path, 'utf8'))
    if (report.mode !== mode) throw new Error(`Для режима ${mode} нужна база того же режима`)
    for (const name of mode === 'all' ? modes : [mode]) validateReports(name, report.runs[name])
    console.log(`База сравнения · ${path}`)
    return { baseline: report, baselineFile: basename(path) }
}

async function previousReport(mode, baseline) {
    if (baseline) return readBaseline(mode, baseline)
    const files = await readdir(directory)
    for (const name of files.sort().reverse()) {
        if (!name.startsWith(mode + '-') || !name.endsWith('.json')) continue
        try {
            return await readBaseline(mode, join(directory, name))
        } catch (error) {
            console.warn(`Пропущена база ${name} · ${error.message}`)
        }
    }
    return { baseline: null, baselineFile: null }
}

async function runSeries(page, mode) {
    console.log(`Запуск · ${mode}`)
    await page.locator(`#${mode}`).click()
    const status = page.locator('#status')
    try {
        await page.locator('#stop').waitFor({ state: 'hidden', timeout: 240_000 })
    } catch (error) {
        if (error.name !== 'TimeoutError') throw error
        throw new Error(`${mode} · истекло время ожидания · ${await status.innerText()}`, { cause: error })
    }

    const message = await status.innerText()
    if (!message.startsWith('Готово')) throw new Error(`${mode} · ${message || 'нет результата'}`)
    const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.locator('#download').click()
    ])
    const reports = await json(await download.createReadStream())
    validateReports(mode, reports)
    console.log(`${mode} · ${message}`)
    return reports
}

async function measure(run, origin) {
    const executablePath = process.env.CHROME_PATH
    const browser = await chromium.launch(executablePath
        ? { executablePath, headless: true }
        : { channel: 'chrome', headless: true })
    try {
        console.log(`Chrome · ${browser.version()}`)
        const page = await browser.newPage({ serviceWorkers: 'block', acceptDownloads: true })
        page.setDefaultTimeout(20_000)
        await page.route('**/*', route => {
            const url = new URL(route.request().url())
            return url.origin === origin ? route.continue() : route.abort()
        })
        let pageError
        page.on('pageerror', error => {
            pageError = error
            void page.close().catch(() => {})
        })
        try {
            await page.goto(`${origin}/tools/multiplayer/traffic.html`)
            await page.locator('#count option').first().waitFor({ state: 'attached' })
            return { chrome: browser.version(), runs: await run(page) }
        } catch (error) {
            throw pageError ?? error
        }
    } finally {
        await browser.close()
    }
}

export async function runLab(run) {
    const server = createServer()
    const vite = await createViteServer({
        root,
        configFile: false,
        envFile: false,
        publicDir: false,
        optimizeDeps: { noDiscovery: true, include: [] },
        server: { middlewareMode: true, watch: null, hmr: { server }, fs: viteFiles }
    })
    try {
        server.on('request', vite.middlewares)
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        return await measure(run, `http://127.0.0.1:${server.address().port}`)
    } finally {
        server.close()
        server.closeAllConnections()
        await vite.close()
    }
}

async function main() {
    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: { baseline: { type: 'string' }, help: { type: 'boolean', short: 'h' } }
    })
    if (values.help) return console.log(usage)
    const [mode = 'all'] = positionals
    if (positionals.length > 1 || !['all', ...modes].includes(mode) || values.baseline === '') throw new Error(usage)

    await mkdir(directory, { recursive: true })
    const { baseline, baselineFile } = await previousReport(mode, values.baseline)
    const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
    const { commit, dirty } = readRevision()
    const startedAt = new Date().toISOString()
    const { chrome, runs } = await runLab(async page => {
        const series = {}
        for (const name of mode === 'all' ? modes : [mode]) series[name] = await runSeries(page, name)
        return series
    })
    const completedAt = new Date().toISOString()
    const report = { mode, startedAt, completedAt, chrome, version, commit, dirty, baselineFile, runs }
    const comparison = compareReports(report, baseline)
    const path = join(directory, `${mode}-${completedAt.replaceAll(':', '-')}`)
    await writeFile(path + '.md', comparison, { flag: 'wx' })
    await writeFile(path + '.json', JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
    console.log(`Отчёт · ${path}.json\nСравнение · ${path}.md`)
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(error => {
    console.error(error)
    process.exitCode = 1
})
