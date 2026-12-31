import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { measureBank } from './bankMeasurements.mjs'
import { readBank } from './fmod.mjs'
import { readBankSamples } from './fsb.mjs'
import { readSound } from './sound.mjs'

function words(...values) {
    const data = Buffer.alloc(4 * values.length)
    values.forEach((value, index) => data.writeUInt32LE(value, index * 4))
    return data
}

function sampleBank() {
    const headers = Buffer.alloc(16)
    headers.writeBigUInt64LE((2n << 34n) | (8n << 1n))
    headers.writeBigUInt64LE((1n << 34n) | (1n << 7n) | (1n << 5n) | (9n << 1n), 8)
    const names = Buffer.concat([words(8, 13), Buffer.from('tone\0tone\0')])
    const pcm = Buffer.alloc(36)
    pcm.writeInt16LE(-100)
    pcm.writeInt16LE(200, 34)
    return Buffer.concat([
        Buffer.from('FSB5'), words(1, 2, headers.length, names.length, pcm.length, 2), Buffer.alloc(32),
        headers, names, pcm
    ])
}

test('Одинаковые имена FSB5 сохраняют отдельные индексы и границы моно и стерео', () => {
    assert.deepEqual(readBankSamples(sampleBank()), [
        { index: 0, name: 'tone', channels: 1, sampleRate: 44100, pcm: Buffer.from([156, 255, 0, 0]) },
        { index: 1, name: 'tone', channels: 2, sampleRate: 48000, pcm: Buffer.from([0, 0, 200, 0]) }
    ])
})

test('FSB5 отклоняет неверные размеры, ссылки, перекрытие дорожек и неподдерживаемые кодеки', () => {
    for (const [offset, value, error] of [
        [8, 3, /размеры/], [20, 35, /размеры/], [24, 15, /PCM16/], [76, 18, /имя/],
        [68, 0, /дорожка/], [72, 8, /дорожка/]
    ]) {
        const fsb = sampleBank()
        fsb.writeUInt32LE(value, offset)
        assert.throws(() => readBankSamples(fsb), error)
    }
})

function chunk(tag, ...data) {
    const body = Buffer.concat(data)
    return Buffer.concat([Buffer.from(tag), words(body.length), body, Buffer.alloc(body.length % 2)])
}

test('FEV выбирает FSB5 по SNDH и проверяет версию, размер и смещение', () => {
    const fsb = sampleBank()
    const bank = chunk('RIFF', Buffer.from('FEV '), chunk('FMT ', words(0x50, 0x46)),
        chunk('LIST', Buffer.from('PROJ'), chunk('SNDH', words(0x80003, 72, fsb.length))),
        chunk('SND ', Buffer.from('FSB5'), fsb))
    assert.deepEqual(readBank(bank).fsb, fsb)
    assert.throws(() => readBank(bank.subarray(1)), /RIFF/)
    assert.throws(() => readBank(bank.subarray(0, -2)), /RIFF/)
    for (const [offset, error] of [[20, /версия/], [52, /SNDH/]]) {
        const broken = Buffer.from(bank)
        broken.writeUInt32LE(0, offset)
        assert.throws(() => readBank(broken), error)
    }
})

function engineSample(index) {
    const sampleRate = 32768
    const pcm = Buffer.alloc(sampleRate * 2)
    for (let i = 0; i < sampleRate; i++) {
        const phase = 2 * Math.PI * 200 * i / sampleRate
        pcm.writeInt16LE(Math.round(16000 * Math.sin(phase) + 8000 * Math.sin(3 * phase)), 2 * i)
    }
    return { index, name: 'tone', channels: 1, sampleRate, pcm }
}

test('Частота вспышек 200 Гц соответствует 2400 об/мин V10 и 6000 об/мин четырёхцилиндрового двигателя', () => {
    const samples = [engineSample(0), engineSample(1), engineSample(2)]
    for (const [cylinders, rpm] of [[10, 2400], [4, 6000]]) {
        const event = { event: 'engine_int', loop: -1, rpm: [rpm * .8, rpm * 1.2] }
        const { rows, skipped } = measureBank(samples, [
            { ...event, index: 0, throttle: [.1, 1] },
            { ...event, index: 1, throttle: [0, .9] },
            { ...event, index: 2, throttle: [.1, 1], loop: 0 }
        ], cylinders)
        assert.deepEqual(rows.map(row => [row.index, row.group, row.measured]), [
            [0, 'cabin-on', rpm], [1, 'cabin-off', rpm]
        ])
        assert.deepEqual(skipped.map(row => row.index), [2])
        assert.ok(rows[0].harmonicPct > 99)
    }
})

test('Кривая громкости группы разделяет тягу и сброс при общей дорожке и полном диапазоне газа', () => {
    const event = { event: 'engine_ext', index: 0, loop: -1, rpm: [2000, 2800], throttle: [0, 1] }
    const events = [[0, -60], [-60, 0]].map(([a, b]) => ({
        ...event, groupCurves: [{ param: 'throttle', property: 0, points: [[0, a], [1, b]] }]
    }))
    const { rows, skipped } = measureBank([engineSample(0)], events, 10)
    assert.deepEqual(rows.map(row => row.group).sort(), ['exterior-off', 'exterior-on'])
    assert.deepEqual(skipped, [])
})

test('Калибровка проверяет банк и цилиндры, сохраняет прежний CSV и учитывает мощность полуцелых гармоник', t => {
    const root = mkdtempSync(join(tmpdir(), 'sound-bank-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const sfx = join(root, 'car', 'sfx')
    mkdirSync(sfx, { recursive: true })
    const bank = sampleBank()
    writeFileSync(join(sfx, 'car.bank'), bank)
    const hash = createHash('sha256').update(bank).digest('hex')
    const measurements = join(root, 'measurements.csv')
    const engine = { idleRpm: 900, revLimit: 8000, turbos: [], torque: [], coast: [] }
    function calibrate(cylinders, power) {
        const header = 'name,group,measured,peaksHz,rmsDb,400-1000'
        const rows = ['drive,exhaust-on,2400,100 200 300,-20,-30', 'coast,exhaust-off,2400,100 200 300,-25,-35']
        const lines = power ? [header + ',bankSha256,cylinders,halfOrderPct',
            ...rows.map(row => row + ',' + hash + ',10,' + power)] : [header, ...rows]
        writeFileSync(measurements, lines.join('\n'))
        return readSound({ optional: () => undefined }, root, engine, { sfx, measurements, cylinders }).sound
    }
    const power = '25 30 16 10 0 0'
    assert.equal(calibrate(10).exhaustDrive[0].length, 4)
    const sound = calibrate(10, power)
    assert.deepEqual(sound.exhaustDrive[0].slice(4), [.5, .24])
    assert.deepEqual(sound.exhaustCoast[0].slice(4), [.5, .24])
    assert.throws(() => calibrate(10, '90 30 0 0 0 0'), /доли мощности/)
    assert.throws(() => calibrate(4, power), /Число цилиндров/)
    writeFileSync(join(sfx, 'car.bank'), Buffer.alloc(0))
    assert.throws(() => calibrate(10, power), /не соответствуют банку/)
})
