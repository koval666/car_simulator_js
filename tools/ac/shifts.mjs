function frameKey(speed, loads) {
    return [speed, ...loads].map(Math.fround).join(',')
}

function alignFrames(acceleration, samples) {
    const byState = new Map()
    for (const [index, sample] of samples.entries()) {
        const key = frameKey(sample.speed, sample.loads)
        byState.set(key, byState.has(key) ? null : index)
    }

    let offset
    let previous
    return acceleration.map(frame => {
        const index = byState.get(frameKey(frame.speed, frame.loads))
        if (index === undefined) throw new Error(`Нет кадра Python для CSP на ${frame.time} с`)
        if (index === null) throw new Error(`Неоднозначный кадр Python для CSP на ${frame.time} с`)
        const sample = samples[index]
        if (Math.fround(sample.rpm) !== Math.fround(frame.rpm)) {
            throw new Error(`Обороты Python и CSP расходятся на ${frame.time} с`)
        }
        offset ??= sample.time - frame.time
        if (Math.abs(sample.time - frame.time - offset) > 1e-9) {
            throw new Error(`Изменился сдвиг часов Python и CSP на ${frame.time} с`)
        }
        if (previous !== undefined && (index !== previous + 1
            || Math.abs(sample.time - samples[previous].time - sample.delta) > 1e-9)) {
            throw new Error(`Пропуск кадров разгона на ${frame.time} с`)
        }
        previous = index
        return { ...frame, index, sample }
    })
}

function checkPedals(frame) {
    const { throttle, clutch, brake } = frame.sample.command
    if (frame.gas !== 1 || frame.clutch !== 1 || throttle !== 1 || clutch !== 0 || brake !== 0) {
        throw new Error(`При повышении на ${frame.time} с нужен полный газ без выжима сцепления и тормоза`)
    }
}

export function detectShifts(acceleration, samples, profile) {
    const frames = alignFrames(acceleration, samples)
    const limit = profile.engine.revLimit
    const threshold = limit > 200 ? Math.min(6800, limit - 200) : 6800
    const first = frames.findIndex(frame => frame.gear === 1 && frame.sample.command.gear === 1)
    if (first < 0) throw new Error('Нет подтверждённой первой передачи на разгоне')

    const shifts = []
    let unlocked = frames[0].time + .45
    for (let i = first + 1; i < frames.length; i++) {
        const decision = frames[i - 1]
        const response = frames[i]
        const target = response.gear
        if (target === decision.gear && response.sample.command.gear === target) continue
        if (target !== decision.gear + 1 || target > profile.transmission.gearRatios.length
            || response.sample.command.gear !== 0) {
            throw new Error(`Ожидались следующая передача CSP и нейтраль Python на ${response.time} с`)
        }
        const before = frames[i - 2]
        if (!before || before.gear !== decision.gear || before.rpm > threshold
            || decision.rpm <= threshold || decision.time < unlocked) {
            throw new Error(`Не удалось восстановить запрос повышения при ${threshold} об/мин на ${decision.time} с`)
        }

        checkPedals(decision)
        while (i < frames.length && frames[i].sample.command.gear === 0 && frames[i].gear === target) {
            checkPedals(frames[i])
            i++
        }
        const engaged = frames[i]
        if (!engaged || engaged.gear !== target || engaged.sample.command.gear !== target) {
            throw new Error(`Нет подтверждения передачи ${target} после нейтрали на ${response.time} с`)
        }
        checkPedals(engaged)
        shifts.push({ decision, response, lastNeutral: frames[i - 1], engaged, target })
        unlocked = decision.time + .45
    }
    if (!shifts.length) throw new Error('В фазе разгона нет повышений через нейтраль')
    return { events: shifts, limit, threshold }
}

export function directShifts(samples, shifts, timing) {
    const replay = samples.slice()
    for (const shift of shifts) {
        for (let i = shift[timing].index; i < shift.engaged.index; i++) {
            const sample = samples[i]
            replay[i] = { ...sample, command: { ...sample.command, gear: shift.target } }
        }
    }
    return replay
}

function interpolate(rows, time) {
    const index = rows.findIndex(row => row.time >= time)
    if (index < 1) throw new Error(`Нет двух отсчётов модели для сравнения на ${time} с`)
    const a = rows[index - 1], b = rows[index]
    const fraction = (time - a.time) / (b.time - a.time)
    return {
        speed: a.speed + (b.speed - a.speed) * fraction,
        rpm: a.rpm + (b.rpm - a.rpm) * fraction
    }
}

export function reportShifts({ events, limit, threshold }, start, simulations) {
    console.log(`Порог пилота ${threshold} об/мин. В CSV нет rpmLimiter CSP, принят предел профиля ${limit} об/мин.`)
    console.log('A — передачи Python, B — прямой запрос в кадре решения, B+ — в первом кадре отклика CSP')
    for (const { decision, response, lastNeutral, engaged, target } of events) {
        const gap = (response.sample.time - decision.sample.time) * 1000
        const neutral = (engaged.sample.time - response.sample.time) * 1000
        console.log(`${decision.gear} → ${target}, решение CSP ${decision.time.toFixed(6)} с,`,
            `до отклика ${gap.toFixed(3)} мс, от первой N до включения по Python ${neutral.toFixed(3)} мс`)
        const frames = { 'Решение': decision, 'Первая N': response, 'Последняя N': lastNeutral, 'Включение': engaged }
        console.table(Object.entries(frames).map(([phase, { sample }]) => {
            const row = { 'Кадр AC': phase, 'От старта, с': (sample.time - start).toFixed(6) }
            for (const [name, rows] of Object.entries(simulations)) {
                const { speed, rpm } = rows ? interpolate(rows, sample.time) : sample
                row[name + ', км/ч'] = speed.toFixed(3)
                row[name + ', об/мин'] = rpm.toFixed(1)
            }
            return row
        }))
    }
}
