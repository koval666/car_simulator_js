import { resolve } from 'node:path'

const origin = 'http://127.0.0.1'

export async function bundleProbe(entry) {
    const { build } = await import('vite')
    const root = resolve(import.meta.dirname, '../..')
    const [bundle] = await build({
        root,
        configFile: false,
        envDir: false,
        publicDir: false,
        logLevel: 'silent',
        build: {
            write: false,
            minify: false,
            lib: { entry: resolve(root, 'tools/multiplayer', entry), formats: ['es'] }
        }
    })
    return bundle.output.find(chunk => chunk.isEntry).code
}

export async function launchChrome(installedOnly) {
    // Отладочный журнал протокола Playwright может содержать аргументы evaluate.
    delete process.env.DEBUG
    delete process.env.PWDEBUG
    const { chromium } = await import('playwright-core')
    const executablePath = installedOnly ? undefined : process.env.CHROME_PATH
    return chromium.launch({
        ...(executablePath ? { executablePath } : { channel: 'chrome' }),
        headless: true, timeout: 20_000,
        handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false
    })
}

export async function openProbe(browser, code, onProgress, onReady) {
    const page = await browser.newPage({ serviceWorkers: 'block' })
    await page.route('**/*', route => {
        const url = route.request().url()
        if (url === origin + '/') {
            return route.fulfill({
                contentType: 'text/html',
                body: '<!doctype html><meta charset="utf-8"><title>WebRTC</title>'
            })
        }
        if (url === origin + '/probe.js') return route.fulfill({ contentType: 'text/javascript', body: code })
        return route.abort()
    })
    await page.routeWebSocket('**/*', socket => socket.close())
    await page.exposeFunction('reportProgress', onProgress)
    if (onReady) await page.exposeFunction('waitForRooms', onReady)
    await page.goto(origin, { timeout: 10_000 })
    return page
}
