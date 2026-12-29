import { readFile } from 'node:fs/promises'

const statuses = {
    ok: 'успех',
    partial: 'частичный отказ или мало времени до истечения пароля',
    failed: 'нет подтверждённых соединений',
    error: 'ошибка проверки'
}

const causes = {
    token: 'не задан секрет TURNIX_API_TOKEN',
    forbidden: 'отказ в доступе, проверьте разрешения проекта',
    region: 'проверьте регион и параметры запроса',
    usage: 'не удалось подтвердить текущий период, расход и квоту Turnix',
    plan: 'выдача разрешена только на тарифе Free без платного превышения',
    reserve: 'выдача остановлена по порогу расхода квоты организации',
    quota: 'Turnix вернул 429, проверьте квоту организации в панели Turnix',
    upstream: 'ошибка сервиса выдачи Turnix',
    timeout: 'истекло время ожидания ответа',
    write: 'не удалось записать временные данные',
    arguments: 'ошибка параметров проверки',
    file: 'не удалось прочитать локальный файл',
    http: 'неожиданный HTTP-ответ',
    network: 'ошибка сети при запросе',
    invalid: 'неверный формат, срок или регион доступа',
    expired: 'пароль истёк',
    browser: 'сбой запуска Chrome или выполнения теста',
    auth: 'ошибка авторизации'
}

const phases = {
    offer: 'предложение ICE',
    answer: 'ответ ICE',
    open: 'открытие канала',
    barrier: 'потеря связи до старта',
    echo: 'эхо',
    route: 'проверка маршрута'
}

function number(value) {
    return Number.isFinite(value) ? value : '—'
}

function describeSeries(series) {
    console.log('\n| Транспорт | Готовы | Эхо через реле | RTT p50 / p95, мс | Причины отказов | События ICE |')
    console.log('|---|---:|---:|---:|---|---|')
    for (const row of series) {
        const transport = row.mode === 'udp' ? 'UDP 3478' : 'TLS 443'
        const failures = Object.entries(phases)
            .filter(([key]) => row.failures[key])
            .map(([key, label]) => `${label} × ${number(row.failures[key])}`)
        const errors = Object.entries(row.iceErrors)
            .filter(([code]) => /^\d{3}$/.test(code))
            .map(([code, count]) => `${code} × ${number(count)}`)
        const rtt = `${number(row.rttMs?.p50)} / ${number(row.rttMs?.p95)}`
        console.log(`| ${transport} | ${number(row.ready)} | ${number(row.passed)}/${number(row.pairs)} | ${rtt} | ${failures.join(', ') || '—'} | ${errors.join(', ') || '—'} |`)
    }
    console.log('\nОтдельные события ICE возможны и при успешном обмене. Замер выполнен из сети GitHub.')
}

async function main() {
    const [, , operation, file] = process.argv
    const title = operation === 'issue' ? 'Выдача пароля' : 'Проверка сайта и реле'
    console.log(`## Turnix · ${title}\n`)
    const report = JSON.parse(await readFile(file, 'utf8'))
    console.log(`**${statuses[report.status] ?? 'нет результата'}**`)
    if (report.request === 'usage') console.log(' · проверка расхода')
    if (report.request === 'credentials') console.log(' · запрос пароля')
    if (report.httpStatus) console.log(` · HTTP ${number(report.httpStatus)}`)
    if (report.error) console.log(` · ${causes[report.error] ?? 'неизвестная ошибка'}`)
    if (report.request === 'usage' && report.httpStatus === 401) {
        console.log(' · проверьте также наличие активной подписки у организации')
    }
    if (Number.isFinite(report.usageGb) && Number.isFinite(report.limitGb)) {
        console.log(`\nРасход организации за период — ${report.usageGb} из ${report.limitGb} ГБ.`)
    }
    if (report.remainingSeconds > 0) {
        console.log(`\nСрок действия пароля истекает через ${Math.floor(report.remainingSeconds / 60)} мин.`)
    }
    if (report.series?.length) describeSeries(report.series)
}

main().catch(() => {
    console.log('Нет корректного отчёта. Проверьте запуск инструмента в журнале задачи.')
    process.exitCode = 1
})
