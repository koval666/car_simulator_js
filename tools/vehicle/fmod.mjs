const emptyId = '0'.repeat(32)

function check(condition, message) {
    if (!condition) throw new Error('FMOD: ' + message)
}

function id(data, offset = 0) {
    check(offset + 16 <= data.length, 'оборван GUID')
    return data.toString('hex', offset, offset + 16)
}

function number(data, offset) {
    check(offset + 4 <= data.length, 'оборвано число')
    const value = data.readFloatLE(offset)
    check(Number.isFinite(value), 'некорректное число')
    return value
}

function chunks(data) {
    const result = []
    for (let offset = 0; offset < data.length;) {
        check(offset + 8 <= data.length, 'оборван заголовок RIFF')
        const tag = data.toString('latin1', offset, offset + 4)
        const length = data.readUInt32LE(offset + 4)
        const start = offset + 8
        const end = start + length
        offset = end + (length & 1)
        check(offset <= data.length, 'некорректная длина ' + tag)
        if (tag === 'LIST') {
            check(length >= 4, 'отсутствует тип LIST')
            result.push({ tag: data.toString('latin1', start, start + 4), data: data.subarray(start + 4, end), list: true })
        } else result.push({ tag, data: data.subarray(start, end), list: false })
    }
    return result
}

function section(entries, tag, list = false) {
    const matches = entries.filter(entry => entry.tag === tag)
    check(matches.length === 1 && matches[0].list === list, 'ожидался один раздел ' + tag)
    return matches[0].data
}

function readLayout(format) {
    check(format.length === 8, 'неподдерживаемый заголовок FEV')
    const version = format.readUInt32LE(0)
    const minimum = format.readUInt32LE(4)
    if (version === 0x50 && minimum === 0x46) return { instrumentSize: 123, waveOffset: 16, waveSize: 30 }
    if (version === 0x37 && minimum === 0x32) return { instrumentSize: 111, waveOffset: 20, waveSize: 26 }
    throw new Error('FMOD: неподдерживаемая версия FEV ' + version.toString(16) + '/' + minimum.toString(16))
}

export function readBank(bank) {
    check(Buffer.isBuffer(bank) && bank.length >= 12 && bank.toString('latin1', 0, 4) === 'RIFF'
        && bank.readUInt32LE(4) + 8 === bank.length && bank.toString('latin1', 8, 12) === 'FEV ', 'ожидается банк RIFF/FEV')
    const entries = chunks(bank.subarray(12))
    const layout = readLayout(section(entries, 'FMT '))
    const project = chunks(section(entries, 'PROJ', true))
    const header = section(project, 'SNDH')
    check(header.length === 12 && header.readUInt32LE(0) === 0x80003, 'ожидается один встроенный FSB5')
    const sound = section(entries, 'SND ')
    const start = header.readUInt32LE(4)
    const size = header.readUInt32LE(8)
    const end = sound.byteOffset - bank.byteOffset + sound.length
    check(size >= 60 && size <= sound.length && start + size === end
        && bank.toString('latin1', start, start + 4) === 'FSB5', 'некорректная ссылка SNDH на FSB5')
    return { project, fsb: bank.subarray(start, end), layout }
}

function records(entries, collection, tag, body) {
    const rows = chunks(section(entries, collection, true))
    if (!rows.length) return []
    const count = section(rows, 'LCNT')
    check(count.length === 4 && count.readUInt32LE(0) === rows.length - 1, 'неверный размер ' + collection)
    return rows.slice(1).map((row, index) => {
        check(row.tag === tag && row.list === Boolean(body), 'неподдерживаемая запись ' + collection)
        const parts = body ? chunks(row.data) : []
        const data = body ? section(parts, body) : row.data
        return { data, parts, index }
    })
}

function table(rows, tag) {
    const result = new Map()
    for (const row of rows) {
        const key = id(row.data)
        check(key !== emptyId && !result.has(key), 'некорректный GUID ' + tag)
        result.set(key, row)
    }
    return result
}

function offsets(data, start, stride) {
    check(start + 2 <= data.length, 'нет длины массива FEV')
    const code = data.readUInt16LE(start)
    const count = code >> 1
    const base = start + (count ? 4 : 2)
    check((code & 1) && base + count * stride <= data.length && (!count || data.readUInt16LE(start + 2) === stride),
        'неподдерживаемый массив FEV')
    return Array.from({ length: count }, (_, i) => base + i * stride)
}

function engineIds(guids) {
    const events = new Map()
    const pattern = /^\s*\{([\da-f]{8})-([\da-f]{4})-([\da-f]{4})-([\da-f]{4})-([\da-f]{12})\}\s+event:\/cars\/[^/\r\n]+\/(engine_int|engine_ext)\s*$/i
    for (const line of guids.split(/\r?\n/)) {
        const match = pattern.exec(line)
        if (!match) continue
        const guid = Buffer.from(match.slice(1, 6).join(''), 'hex')
        guid.subarray(0, 4).reverse()
        guid.subarray(4, 6).reverse()
        guid.subarray(6, 8).reverse()
        const key = id(guid)
        check(!events.has(key), 'повтор GUID события двигателя')
        events.set(key, match[6].toLowerCase())
    }
    return events
}

function readParameters(project, eventId) {
    const names = table(records(project, 'PRMS', 'PARM', 'PRMB'), 'PRMB')
    const parameters = new Map()
    for (const { data, parts } of records(project, 'PMLS', 'PMLO', 'PMLB')) {
        if (id(data, 32) !== eventId) continue
        const key = id(data)
        const parameter = names.get(key)?.data
        check(parameter?.length >= 23 && id(data, 16) === key, 'неизвестный параметр PMLB')
        const end = 23 + parameter.readUInt16LE(21)
        const name = parameter.toString('utf8', 23, end)
        const range = [number(parameter, end), number(parameter, end + 4)]
        check(range[0] < range[1] && !parameters.has(name), 'некорректный параметр ' + name)
        const regions = new Map()
        for (const offset of offsets(data, 48, 24)) {
            const wait = id(data, offset)
            const start = number(data, offset + 16)
            const length = number(data, offset + 20)
            check(length > 0 && !regions.has(wait), 'неподдерживаемая область ' + name)
            regions.set(wait, [start, start + length])
        }
        const controls = section(parts, 'CTRO')
        const curves = new Set(offsets(controls, 0, 16).map(offset => id(controls, offset)))
        parameters.set(name, { name, key, range, regions, curves })
    }
    check(parameters.has('rpms') && parameters.has('throttle'), 'ожидаются параметры rpms и throttle')
    return parameters
}

function readCurves(target, properties, parameters, tables) {
    const result = []
    for (const { data } of records(target.parts, 'PRPS', 'PROP')) {
        if (data.length === 28 && id(data, 8) === emptyId && data.readUInt32LE(24) === 0x10001) continue
        check(data.length >= 26, 'оборванная запись PROP')
        const property = data.readUInt32LE(0)
        check(properties.includes(property), 'неподдерживаемая автоматизация инструмента или шины ' + property)
        const map = tables.maps.get(id(data, 8))?.data
        check(map, 'неизвестная шкала MAP')
        const mapping = offsets(map, 16, 8).map(offset => [number(map, offset), number(map, offset + 4)])
        for (const offset of offsets(data, 24, 16)) {
            const key = id(data, offset)
            const control = tables.controls.get(key)?.data
            const curve = tables.curves.get(key)?.data
            check(control?.length === 68 && id(control, 16) === id(target.data) && id(control, 48) === key
                && control.readUInt32LE(64) === property && curve && id(curve, 16) === key, 'разорвана связь PROP → CTRL → CURV')
            const parameter = [...parameters.values()].find(p => p.key === id(control, 32))
            check(parameter?.curves.has(key), 'кривая отсутствует в CTRO параметра события')
            const points = offsets(curve, 32, 16).map(i => [
                number(curve, i), number(curve, i + 4), number(curve, i + 8), curve.readUInt32LE(i + 12)
            ])
            check(points.length && mapping.length, 'пустая кривая или шкала FMOD')
            result.push({ param: parameter.name, property, points, mapping })
        }
    }
    return result
}

function route(instrument, tables) {
    check(instrument.length === tables.layout.instrumentSize, 'неподдерживаемый формат INST')
    let key = id(instrument, 83)
    const groups = []
    if (key === emptyId) return { groups }
    while (tables.groups.has(key)) {
        const group = tables.groups.get(key)
        check(!groups.includes(group), 'цикл в иерархии GBUS')
        groups.push(group)
        key = id(group.data, 18)
    }
    check(tables.masters.has(key), 'отсутствует шина MBUS для INST')
    return { groups, master: key }
}

function readWait(wait, instrument, tables) {
    const { waveOffset, waveSize } = tables.layout
    check(wait.data.length === waveOffset + 16 && (waveOffset === 16 || wait.data.readUInt32LE(16) === 0),
        'неподдерживаемый формат WAIB')
    const wave = tables.waves.get(id(wait.data, waveOffset))?.data
    check(wave?.length === waveSize && wave.readUInt16LE(16) === waveSize - 18 && wave.readUInt32LE(18) === 0,
        'неизвестная ссылка WAIT → WAV')
    const index = wave.readUInt32LE(22)
    check(index < tables.sampleCount, 'неизвестный индекс FSB5 ' + index)
    return { index, wait: wait.index, loop: instrument.readInt32LE(24) }
}

function readPlaylist(playlist, instrument, tables) {
    const data = section(playlist.parts, 'PLST')
    check(playlist.data.length === 16 && instrument.readInt32LE(24) === 0 && data.length >= 12
        && data.readUInt32LE(0) === 2 && data.readUInt32LE(4) === 1, 'неподдерживаемый формат MUIT')
    const entries = offsets(data, 8, 20)
    check(entries.length && data.length === 12 + 20 * entries.length, 'неверный размер PLST')
    return entries.map(offset => {
        const wait = tables.waits.get(id(data, offset))
        const weight = number(data, offset + 16)
        check(wait && weight > 0, 'неизвестный WAIT или неверный вес в PLST')
        const child = section(wait.parts, 'INST')
        check(child.length === tables.layout.instrumentSize && id(child, 83) === emptyId
            && number(child, 16) === 0 && number(child, 20) === 0 && id(child, 53) === emptyId
            && number(child, 69) === 1 && !records(wait.parts, 'PRPS', 'PROP').length,
            'неподдерживаемые настройки вложенного WAIT' + wait.index)
        return { ...readWait(wait, child, tables), playlist: playlist.index, weight }
    })
}

function readPlacement(target, instrument, groups, engine, tables) {
    const { event, parameters } = engine
    const key = id(target.data)
    const rpms = parameters.get('rpms')
    const throttle = parameters.get('throttle')
    const rpm = rpms.regions.get(key)
    const pedal = throttle.regions.get(key)
    check((rpm || pedal) && groups.length, 'нет области rpms/throttle или шины GBUS для ' + key)
    const binding = id(instrument, 53)
    const anchor = number(instrument, 69)
    check(binding === emptyId ? anchor === 1 : binding === rpms.key && rpm && anchor > 0,
        'неподдерживаемая привязка тона для ' + key)

    return {
        event, group: 'GBUS' + groups[0].index,
        rpm: rpm ?? rpms.range, throttle: pedal ?? throttle.range,
        referenceRpm: binding === emptyId ? null : anchor,
        db: number(instrument, 16), pitch: number(instrument, 20),
        curves: readCurves(target, [0, 1, 4], parameters, tables),
        groupCurves: groups.flatMap(group => readCurves(group, [0], parameters, tables))
    }
}

export function readEngineEvents({ project, fsb, layout }, guids) {
    const ids = engineIds(guids)
    const tables = {
        layout,
        sampleCount: fsb.readUInt32LE(8),
        waits: table(records(project, 'WAIS', 'WAIT', 'WAIB'), 'WAIT'),
        waves: table(records(project, 'WAVS', 'WAV '), 'WAV'),
        groups: table(records(project, 'GBSS', 'GBUS', 'GBSB'), 'GBUS'),
        masters: table(records(project, 'MBSS', 'MBUS', 'MBSB'), 'MBUS'),
        maps: table(records(project, 'MPGS', 'MAP '), 'MAP'),
        controls: table(records(project, 'CTRS', 'CTRL'), 'CTRL'),
        curves: table(records(project, 'CRVS', 'CURV'), 'CURV')
    }
    const engines = new Map()
    for (const { data } of records(project, 'EVTS', 'EVNT', 'EVTB')) {
        const event = ids.get(id(data))
        if (!event) continue
        const master = id(data, 64)
        check(tables.masters.has(master) && !engines.has(master), 'неверный мастер события ' + event)
        engines.set(master, { event, parameters: readParameters(project, id(data)), instruments: new Set() })
    }
    check(engines.size === 2 && new Set([...engines.values()].map(engine => engine.event)).size === 2,
        'нужны engine_int и engine_ext из GUIDs.txt этого банка')

    const placements = []
    const playlists = records(project, 'MUIS', 'MUIT', 'MUIB')
    for (const target of [...tables.waits.values(), ...playlists]) {
        const instrument = section(target.parts, 'INST')
        const { groups, master } = route(instrument, tables)
        const engine = engines.get(master)
        if (!engine) continue
        const key = id(target.data)
        check(!engine.instruments.has(key), 'повтор GUID инструмента ' + key)
        engine.instruments.add(key)

        const placement = readPlacement(target, instrument, groups, engine, tables)
        const sources = tables.waits.get(key) === target
            ? [readWait(target, instrument, tables)]
            : readPlaylist(target, instrument, tables)
        for (const source of sources) placements.push({ ...placement, ...source })
    }
    for (const { event, parameters, instruments } of engines.values()) {
        check(instruments.size, 'нет инструментов для ' + event)
        for (const parameter of parameters.values()) {
            for (const key of parameter.regions.keys()) {
                check(instruments.has(key), 'область ' + parameter.name + ' не связана с инструментом события ' + event)
            }
        }
    }
    return placements
}
