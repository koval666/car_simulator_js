import { orderedReports, reportCounts } from './trafficReportValidation.js'

export { reportCounts, validateReports } from './trafficReportValidation.js'

const headings = {
    batch: 'Распределение нагрузки',
    recovery: 'Восстановление потока и возврат контакта',
    profiles: 'Мобильные профили',
    congested: 'Перегрузка при 55% пропускной способности',
    partial: 'Частичный приём у клиента 10'
}

function scenario(mode, run) {
    if (mode === 'recovery') return run.recovery.title
    if (run.profile) {
        const { title, rttMs, pauseMs } = run.profile
        return `${title} · ${rttMs} мс${pauseMs ? ' + пауза ' + pauseMs + ' мс' : ''}`
    }
    if (run.scenario === 'dense') return 'Плотная группа'
    return { clean: 'Сближение', loss: 'Потери', congested: 'Перегрузка' }[run.fault]
}

function variant(mode, run) {
    if (mode === 'batch') return run.mode === 'adaptive' ? 'Адаптивная' : 'Равномерная'
    if (mode === 'partial') return run.selective ? 'По машинам' : 'Пачка'
    if (mode === 'congested') return run.display ? '500 мс, по машинам' : '250 мс, пачка'
    if (run.recovery?.agreement) return run.recovery.enabled ? 'По сети' : 'В памяти'
    return run.selective ? 'С досылкой' : 'Без досылки'
}

function text(value) {
    return String(value).replace(/[\r\n|]/g, ' ')
}

function format(value, digits) {
    if (value == null) return '—'
    if (typeof value === 'boolean') return value ? 'да' : 'нет'
    return value.toFixed(digits).replace('.', ',')
}

function table(lines, mode, current, previous, columns) {
    const names = columns.map(([name]) => name)
    lines.push(`| Условия | Вариант | ${names.join(' | ')} |`, `| --- | --- |${' ---: |'.repeat(names.length)}`)
    for (const [index, run] of current.entries()) {
        const row = [text(scenario(mode, run)), variant(mode, run)]
        for (const [, read, digits = 0] of columns) {
            const value = format(read(run), digits)
            const prior = previous && format(read(previous[index]), digits)
            row.push(prior && prior !== value ? `${prior} → ${value}` : value)
        }
        lines.push(`| ${row.join(' | ')} |`)
    }
    lines.push('')
}

const common = [
    ['Хост ↑, Мбит/с', run => run.roles.find(item => item.role === 'host').outMbps, 3],
    ['Клиент ↑, Мбит/с', run => run.roles.find(item => item.role === 'client').outMbps, 3],
    ['JS P95, мс', run => run.workP95Ms, 2],
    ['Пропусков такта', run => run.skipped]
]

function agreementSection(lines, current, previous) {
    lines.push('### Возврат контакта 15 ↔ 10 при RTT 200 мс', '',
        'Без досылки. По сети хост подтверждает исходный такт после ответа обеих машин. Локальное согласие одной или двух машин само по себе контакт не разрешает.', '',
        'Время указано от старта. Задержка допуска отсчитывается от восстановления связи у обеих машин.', '')
    table(lines, 'recovery', current, previous, [
        ['Проб', run => run.recovery.agreement.attempts],
        ['Согласны обе', run => run.recovery.agreement.bilateral],
        ['Согласна одна', run => run.recovery.agreement.unilateral],
        ['Из них опасных', run => run.recovery.agreement.unsafeUnilateral],
        ['Запрет по возрасту', run => run.recovery.agreement.staleBlocked],
        ['При пересечении', run => run.recovery.agreement.overlapBlocked],
        ['Итоговых допусков', run => run.recovery.agreement.admitted],
        ['Ложных допусков', run => run.recovery.agreement.unsafe]
    ])
    for (const index of current[0].recovery.agreement.periods.keys()) {
        const period = run => run.recovery.agreement.periods[index]
        const { pauseMs, pauseToMs, resumeFromMs, resumeToMs } = period(current[0])
        lines.push(index === 0 ? `Пауза доставки всей группе с ${pauseMs} до ${resumeFromMs} мс.`
            : `Паузы приёма у №15 с ${pauseMs} до ${resumeFromMs} мс и у №10 с ${pauseToMs} до ${resumeToMs} мс.`, '')
        const { startMs, endMs } = current[0].profile.stableIntervals[index]
        lines.push(`Отправки всей группы с ${startMs} до ${endMs} мс без искусственных потерь и перестановок. RTT остаётся 200 мс.`, '')
        table(lines, 'recovery', current, previous, [
            ['Вход в 30 м, мс', run => period(run).entryMs, 1],
            ['Допуск при входе', run => period(run).entryMs == null ? null : period(run).entryAdmitted],
            ['Готов №15, мс', run => period(run).readyFromMs, 1],
            ['Готов №10, мс', run => period(run).readyToMs, 1],
            ['Разошлись, мс', run => period(run).releaseMs, 1],
            ['Согласны обе, мс', run => period(run).bilateralMs, 1],
            ['Итоговый допуск, мс', run => period(run).contactMs, 1],
            ['Задержка допуска, мс', run => period(run).delayMs, 1]
        ])
    }
    table(lines, 'recovery', current, previous, [
        ['Отправлено статусов', run => run.recovery.agreement.sent],
        ['Получено', run => run.recovery.agreement.received],
        ['Отклонено', run => run.recovery.agreement.rejected],
        ['Статусы, Б', run => run.recovery.agreement.statusBytes],
        ['Группа, Б', run => run.recovery.bytes],
        ...common
    ])
}

function section(lines, mode, current, previous) {
    lines.push(`## ${headings[mode]}`, '')
    if (mode === 'batch') {
        table(lines, mode, current, previous, [
            ['Группа ↑, Мбит/с', run => run.outMbps, 3],
            ['Возраст P95, мс', run => run.approach.p95Ms],
            ['Пауза клиента, мс', run => run.transfer.gapMs, 1],
            ['Макс. пауза потока, мс', run => run.streams.gapMs, 1],
            ['Восстановлено из 195', run => run.streams.recovered],
            ...common
        ])
    } else if (mode === 'recovery') {
        const start = current.findIndex(run => run.recovery.agreement)
        table(lines, mode, current.slice(0, start), previous?.slice(0, start), [
            ['Пауза, мс', run => run.recovery.gapMs, 1],
            ['Досылок', run => run.recovery.retries],
            ['Квитанции, Б', run => run.recovery.ackBytes],
            ['Группа, Б', run => run.recovery.bytes],
            ['Ложных допусков', run => run.recovery.safety?.unsafe],
            ...common
        ])
        agreementSection(lines, current.slice(start), previous?.slice(start))
    } else if (mode === 'partial') {
        table(lines, mode, current, previous, [
            ['Такт пачки', run => run.partial.targetTick],
            ['Принят №1', run => run.partial.received.accepted],
            ['Отмена №1, такт', run => run.partial.received.cancelTick],
            ['Принят №15', run => run.partial.refused.accepted],
            ['Отмена №15, такт', run => run.partial.refused.cancelTick],
            ['Досылка №15, такт', run => run.partial.refused.retryTick],
            ['До приёма, мс', run => run.partial.refused.retryDeliveryMs, 1],
            ['Ложных отмен', run => run.delivery.falseCancellations],
            ['Квитанции, Б', run => run.delivery.ackBytes],
            ...common
        ])
    } else {
        table(lines, mode, current, previous, [
            ['2 Гц P99, мс', run => run.distant.p99Ms],
            ['Незакрытых', run => run.distant.unfinished],
            ['Макс. незакрытая, мс', run => run.distant.unfinishedMaxMs, 1],
            ['Возраст P95, мс', run => (run.near ?? run.approach).p95Ms],
            ['Ложных допусков', run => run.contact.unsafe],
            ['Ложных отмен', run => run.delivery.falseCancellations],
            ['Полезных досылок', run => run.delivery.retryUseful],
            ['Лишних', run => run.delivery.retryExtra],
            ['Квитанции, Б', run => run.delivery.ackBytes],
            ...common
        ])
    }
}

function describe(snapshot) {
    const parts = [text(snapshot.startedAt), `сборка ${text(snapshot.version)}`, `Chrome ${text(snapshot.chrome)}`]
    if (snapshot.commit) parts.push(`коммит ${text(snapshot.commit)}`)
    if (typeof snapshot.dirty === 'boolean') {
        parts.push(snapshot.dirty ? 'локальные изменения стенда' : 'без локальных изменений стенда')
    }
    return parts.join(' · ')
}

export function compareReports(current, baseline) {
    const modes = current.mode === 'all' ? Object.keys(reportCounts) : [current.mode]
    const lines = ['# Нагрузка мультиплеера', '', `Текущий запуск · ${describe(current)}`, '']
    let previous
    if (baseline) {
        lines.push(`Предыдущий запуск · ${describe(baseline)}`, '')
        if (current.baselineFile) lines.push(`Файл сравнения · ${text(current.baselineFile)}`, '')
        if (baseline.mode !== current.mode || baseline.chrome !== current.chrome) {
            lines.push('Режим или версия Chrome отличаются. Сравнение пропущено.', '')
        } else {
            try {
                previous = Object.fromEntries(modes.map(mode => [mode, orderedReports(mode, baseline.runs[mode])]))
                lines.push('Изменения показаны в порядке «предыдущее → текущее». Совпавшие после округления значения приведены один раз.', '')
            } catch (error) {
                lines.push(`Сравнение пропущено. Несовместимый прошлый экспорт. ${text(error.message)}`, '')
            }
        }
    }
    lines.push(
        '16 участников. Каждый прогон длится 6 с, перегрузка при RTT 200 мс — 18 с. Прочерк означает отсутствие замера.',
        '',
        'Поток приложения с заголовками указан на одного отправителя роли. JS P95 — время работы за такт для всей группы. Квитанции суммируются по группе.',
        '',
        'Паузы 2 Гц включают незакрытые превышения периода на конец замера. Возраст измерен при входе в 30 м, в плотной группе — после прогрева, в серии распределения нагрузки при сближении — на 30–60 м. Допуск проверяет модель без расчёта удара.',
        ''
    )
    for (const mode of modes) {
        const runs = orderedReports(mode, current.runs[mode])
        section(lines, mode, runs, previous?.[mode])
    }
    return lines.join('\n')
}
