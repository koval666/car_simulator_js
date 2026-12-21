import { stunServers } from './stunServers.js'
import { getBrowserInfo } from './phoneReport.js'
import { runStunProbes, PROBE_TIMEOUT_MS } from './stunProbe.js'

const $ = id => document.getElementById(id)
const checks = [{ name: 'Контроль без STUN', url: null }, ...stunServers]
const statuses = {
    complete: 'Сбор завершён',
    timeout: 'Время истекло',
    error: 'Ошибка WebRTC',
    cancelled: 'Остановлено',
    unsupported: 'WebRTC недоступен'
}

function createRow({ name, url }) {
    const row = document.createElement('div')
    const label = document.createElement('dt')
    label.textContent = name
    if (url) {
        const endpoint = document.createElement('span')
        endpoint.textContent = url
        label.append(endpoint)
    }

    const status = document.createElement('dd')
    row.append(label, status)
    return { row, status }
}

const progress = new Map()
for (const check of checks) {
    const { row, status } = createRow(check)
    $('services').append(row)
    progress.set(check.url, status)
}

function describeResult(result) {
    if (result.srflx.count) return `Есть srflx · ${result.firstSrflxMs} мс`
    if (result.status !== 'complete') return statuses[result.status]
    if (result.url) return 'Нет srflx'
    return `host · ${result.host.count}`
}

function describeCandidates({ count, families, protocols }) {
    return [count, ...families, ...protocols].join(' ')
}

function formatReport(started, summary, results) {
    const { platform, browser, version } = getBrowserInfo()
    const agent = browser ? `${browser} ${version}` : 'браузер не определён'
    const lines = [
        `Проверка STUN · ${started}`,
        `${platform ?? 'ОС не определена'} · ${agent}`,
        `Сеть · ${$('network').value} / VPN · ${$('vpn').value}`,
        `Лимит на проверку · ${PROBE_TIMEOUT_MS} мс`,
        summary
    ]
    for (const { name, url } of checks) {
        const result = results.get(url)
        lines.push('', url ? `${name} · ${url}` : name)
        if (!result) {
            lines.push('Нет результата')
            continue
        }

        lines.push(`${statuses[result.status]} · ${result.elapsedMs} мс`,
            `host · ${describeCandidates(result.host)}`,
            `srflx · ${describeCandidates(result.srflx)}`)
        if (result.firstSrflxMs !== null) lines.push(`Первый srflx через ${result.firstSrflxMs} мс`)
        if (result.errorCodes.length) lines.push(`Ошибки ICE · ${result.errorCodes.join(', ')}`)
    }
    return lines.join('\n')
}

function setRunning(running) {
    $('network').disabled = running
    $('vpn').disabled = running
    $('start').hidden = running
    $('stop').hidden = !running
    $('result').hidden = running
    $('copyStatus').hidden = true
}

async function startCheck() {
    const controller = new AbortController()
    const stop = () => controller.abort()
    const started = new Date().toISOString()
    const results = new Map()
    setRunning(true)
    $('stop').onclick = stop
    window.addEventListener('pagehide', stop)
    for (const status of progress.values()) status.textContent = 'В очереди'
    $('checkStatus').textContent = `Идёт проверка · до ${PROBE_TIMEOUT_MS / 1000} с на службу…`

    let summary
    try {
        await runStunProbes(stunServers.map(server => server.url), {
            signal: controller.signal,
            onStart(url) {
                progress.get(url).textContent = 'Проверка…'
            },
            onResult(result) {
                results.set(result.url, result)
                progress.get(result.url).textContent = describeResult(result)
                $('checkStatus').textContent = `Получено результатов · ${results.size} из ${checks.length}`
            }
        })
        const successes = stunServers.filter(({ url }) => results.get(url)?.srflx.count).length
        if (controller.signal.aborted) summary = 'Проверка остановлена.'
        else if (results.get(null)?.status === 'unsupported') summary = statuses.unsupported
        else summary = `Служб, через которые получен внешний адрес (srflx) · ${successes} из ${stunServers.length}.`
    } catch {
        summary = 'Проверка прервана из-за ошибки браузера.'
    } finally {
        window.removeEventListener('pagehide', stop)
        $('stop').onclick = null
        setRunning(false)
    }

    for (const [url, status] of progress) {
        if (!results.has(url)) status.textContent = 'Нет результата'
    }
    $('checkStatus').textContent = summary
    $('report').textContent = formatReport(started, summary, results)
    $('start').textContent = 'Повторить проверку'
}

async function copyReport() {
    const report = $('report')
    $('start').disabled = $('copy').disabled = true
    try {
        await navigator.clipboard.writeText(report.textContent)
        $('copyStatus').textContent = 'Отчёт скопирован.'
    } catch {
        window.getSelection()?.selectAllChildren(report)
        $('copyStatus').textContent = 'Скопируйте текст отчёта вручную.'
    } finally {
        $('copyStatus').hidden = false
        $('start').disabled = $('copy').disabled = false
    }
}

$('start').onclick = startCheck
$('start').disabled = false
$('copy').onclick = copyReport
