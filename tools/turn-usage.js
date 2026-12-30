import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { runLab } from './multiplayer/headless.js'

const sizes = [2, 4, 8, 16]
const usage = 'node tools/turn-usage.js ([--share 0.25] [--seconds 10] | --provider файл.json) '
    + '[--quota-gb N [--used-gb 0]] [--usd-per-gb N]'

async function measureRooms(page, durationMs) {
    const rooms = []
    for (const count of sizes) {
        console.log(`Участников · ${count}`)
        rooms.push(await page.evaluate(async ({ count, durationMs }) => {
            const { measureLoad, sampleDenseGroup } = await import('/tools/multiplayer/load.js')
            const settings = {
                count, durationMs, mode: 'adaptive', scenario: 'dense', fault: 'clean',
                migrate: false, measureTransport: true
            }
            const result = await measureLoad(settings, sampleDenseGroup)
            const { links, elapsedMs, skipped, receivedBytes, roles } = result
            const applicationBytes = roles.reduce((sum, role) => sum + role.receivedBytes, 0)
            return { count, links, elapsedMs, skipped, receivedBytes, applicationBytes }
        }, { count, durationMs }))
    }
    return rooms
}

function validateSession({ count, elapsedMs, share, relayReceivedBytes, providerBytes }) {
    if (!sizes.includes(count) || !Number.isFinite(elapsedMs) || elapsedMs <= 0
        || !Number.isFinite(share) || share < 0 || share > 1
        || !Number.isSafeInteger(relayReceivedBytes) || relayReceivedBytes < 0
        || !Number.isSafeInteger(providerBytes) || providerBytes < 0
        || (share === 0) !== (relayReceivedBytes === 0)) {
        throw new Error('Проверьте count, elapsedMs, share, relayReceivedBytes и providerBytes в данных сеанса')
    }
}

function estimate(session, { availableGB, usdPerGB }) {
    const { count, elapsedMs, providerBytes, relayReceivedBytes } = session
    const personHours = count * elapsedMs / 3600000
    const gbPerPersonHour = (providerBytes ?? relayReceivedBytes) / 1e9 / personHours
    return {
        ...session, personHours, gbPerPersonHour,
        deltaBytes: providerBytes == null ? null : providerBytes - relayReceivedBytes,
        availablePersonHours: availableGB != null && gbPerPersonHour > 0 ? Math.floor(availableGB / gbPerPersonHour) : null,
        overageUsdPerPersonHour: usdPerGB == null ? null : gbPerPersonHour * usdPerGB
    }
}

function summary(report) {
    const local = report.source === 'local'
    const lines = [
        local ? '# Локальная оценка TURN' : '# Сверка с данными провайдера TURN',
        '',
        local
            ? 'Chrome ' + report.chrome + '. Прямой WebRTC, плотная группа, без смены хоста. Входящий транспорт с подключением. Доля задана по байтам. Расход TURN и накладные расходы сервера здесь не измерены.'
            : 'Для расчёта взяты байты провайдера. Δ = провайдер минус входящие байты WebRTC на локальных relay-кандидатах за тот же сеанс.',
        '',
        '1 ГБ = 10⁹ Б. При нуле байтов прогноз часов не приводится.',
        ...(report.availableGB == null ? [] : [`Остаток трафика — ${report.availableGB} ГБ.`]),
        ...(report.usdPerGB == null ? [] : [`Цена сверх квоты — ${report.usdPerGB} USD/ГБ.`]),
        '',
        '| Игроки | Секунды | Доля | Приём через TURN, Б | Провайдер, Б | Δ, Б | ГБ/чел·ч | Осталось чел·ч | USD/чел·ч сверх квоты |',
        '| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'
    ]
    for (const row of report.sessions) {
        const cells = [row.count, (row.elapsedMs / 1000).toFixed(3), row.share,
            row.relayReceivedBytes, row.providerBytes, row.deltaBytes, row.gbPerPersonHour.toFixed(6),
            row.availablePersonHours, row.overageUsdPerPersonHour?.toFixed(6)]
        lines.push('| ' + cells.map(value => value ?? '—').join(' | ') + ' |')
    }
    if (local) {
        lines.push('', '| Игроки | Связи | Приём приложения, Б | Приём WebRTC, Б | Пропуски тактов |',
            '| ---: | ---: | ---: | ---: | ---: |')
        for (const room of report.runs) {
            lines.push(`| ${room.count} | ${room.links} | ${room.applicationBytes} | ${room.receivedBytes} | ${room.skipped} |`)
        }
    }
    return lines.join('\n') + '\n'
}

function amount(value) {
    if (value === undefined) return null
    const number = Number(value)
    if (!value.trim() || !Number.isFinite(number) || number < 0) throw new Error(usage)
    return number
}

async function main() {
    const { values } = parseArgs({ options: {
        provider: { type: 'string' }, share: { type: 'string' }, seconds: { type: 'string' },
        'quota-gb': { type: 'string' }, 'used-gb': { type: 'string' },
        'usd-per-gb': { type: 'string' }, help: { type: 'boolean', short: 'h' }
    } })
    if (values.help) return console.log(usage)
    const quotaGB = amount(values['quota-gb'])
    const usedGB = amount(values['used-gb'])
    const usdPerGB = amount(values['usd-per-gb'])
    const share = Number(values.share ?? 0.25)
    const seconds = Number(values.seconds ?? 10)
    if (quotaGB == null && usedGB != null
        || !(share > 0 && share < 1) || !Number.isInteger(seconds) || seconds < 1 || seconds > 3600
        || values.provider?.trim() === '' || (values.provider && (values.share || values.seconds))) {
        throw new Error(usage)
    }

    const availableGB = quotaGB == null ? null : Math.max(0, quotaGB - (usedGB ?? 0))
    const report = { source: values.provider ? 'provider' : 'local', availableGB, usdPerGB }
    let sessions
    if (values.provider) {
        const data = JSON.parse((await readFile(values.provider, 'utf8')).replace(/^\uFEFF/, ''))
        if (!Array.isArray(data) || !data.length) throw new Error('Нужен непустой массив сеансов')
        sessions = data.map(session => {
            validateSession(session)
            const { count, elapsedMs, share, relayReceivedBytes, providerBytes } = session
            return { count, elapsedMs, share, relayReceivedBytes, providerBytes }
        })
    } else {
        const { chrome, runs } = await runLab(page => measureRooms(page, seconds * 1000))
        report.chrome = chrome
        report.runs = runs
        sessions = runs.flatMap(({ count, elapsedMs, receivedBytes }) => [share, 1].map(fraction => ({
            count, elapsedMs, share: fraction, relayReceivedBytes: Math.round(receivedBytes * fraction)
        })))
    }

    report.sessions = sessions.map(session => estimate(session, report))
    report.completedAt = new Date().toISOString()
    const directory = join(import.meta.dirname, '../reports/multiplayer')
    await mkdir(directory, { recursive: true })
    const path = join(directory, `turn-${report.source}-${report.completedAt.replaceAll(':', '-')}`)
    await writeFile(path + '.md', summary(report), { flag: 'wx' })
    await writeFile(path + '.json', JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
    console.log(`Сводка · ${path}.md\nДанные · ${path}.json`)
}

main().catch(error => {
    console.error(error)
    process.exitCode = 1
})
