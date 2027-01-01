import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { build } from 'esbuild'

const { outputFiles } = await build({
    stdin: {
        resolveDir: import.meta.dirname,
        contents: `
            export { BotDrive, validBotState } from '../../src/multiplayer/botDrive'
            export { BotLine, botVehiclesForTrack } from '../../src/multiplayer/botLine'
            export { gr86Usdm } from '../../src/vehicle/catalog'
            export { TrackSurface } from '../../src/world/tracks/trackSurface'
        `
    },
    bundle: true, platform: 'node', format: 'esm', write: false
})
const { BotDrive, validBotState, BotLine, botVehiclesForTrack, gr86Usdm, TrackSurface } =
    await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`)

function floats(url) {
    const bytes = readFileSync(url)
    return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4)
}

const track = 'tsukuba'
const root = new URL(`../../public/tracks/${track}/`, import.meta.url)
const { course, materials, kerbs } = JSON.parse(readFileSync(new URL('manifest.json', root), 'utf8'))
const surface = new TrackSurface(floats(new URL('surface.bin', root)),
    materials,
    floats(new URL('walls.bin', root)),
    kerbs)
const path = floats(new URL(`../../src/multiplayer/lines/${track}.bin`, import.meta.url))
const vehicles = botVehiclesForTrack(track)

function measurePace(vehicle) {
    const line = new BotLine(path, course, surface, vehicle)
    const turns = []
    let peak = 0
    for (let distance = 0; distance < line.length; distance++) {
        const { speed, curvature } = line.sample(distance)
        assert.ok(Number.isFinite(speed) && speed > 0, `Скорость ${speed} на ${distance} м`)
        if (Math.abs(curvature) > .025) turns.push(speed)
        peak = Math.max(peak, speed)
    }
    const corner = turns.reduce((sum, speed) => sum + speed, 0) / turns.length
    assert.ok(peak > corner, 'В крутых поворотах бот должен замедляться')

    const bot = new BotDrive(line, 0)
    const restart = new BotDrive(line, 0, { ...bot.save(), speed: 10 })
    for (let frame = 0; frame < 60; frame++) restart.step()
    const gained = restart.save().speed - 10
    assert.ok(Number.isFinite(gained) && gained > 0, 'Бот должен разгоняться после замедления')
    assert.equal(restart.resets, 0)

    for (let frame = 0; frame < 60 * 240; frame++) {
        const lap = bot.step()
        assert.ok(validBotState(bot.save()), `Недопустимое состояние на шаге ${frame}`)
        assert.equal(bot.resets, 0)
        if (lap) {
            assert.ok(Number.isFinite(lap.time) && lap.time > 0)
            return { peak, corner, gained, time: lap.time }
        }
    }
    assert.fail('Бот не завершил круг за четыре минуты')
}

test('Темп AI на Tsukuba учитывает характеристики машины', async t => {
    const results = new Map()
    for (const vehicle of vehicles) {
        await t.test(vehicle.id, () => {
            results.set(vehicle.id, measurePace(vehicle))
        })
    }

    await t.test('Формула 4 и ВАЗ-2101', () => {
        const formula = results.get('smp_f4_gen2')
        const lada = results.get('smp_lada2101')
        assert.ok(formula.corner > lada.corner, 'Формула должна быстрее проходить повороты')
        assert.ok(formula.time < lada.time, 'Формула должна быстрее завершать круг')
    })

    const stock = results.get(gr86Usdm.id)
    await t.test('GR86 с увеличенной массой', () => {
        const heavy = structuredClone(gr86Usdm)
        heavy.body.mass *= 1.3
        assert.ok(stock.gained > measurePace(heavy).gained, 'Рост массы должен замедлять разгон')
    })

    await t.test('GR86 с ослабленными тормозами', () => {
        const weakBrakes = structuredClone(gr86Usdm)
        weakBrakes.brakes.torque *= .5
        assert.ok(stock.time < measurePace(weakBrakes).time, 'Снижение тормозного момента должно увеличивать время круга')
    })

    await t.test('GR86 с уменьшенным крутящим моментом', () => {
        const reduced = structuredClone(gr86Usdm)
        reduced.id = 'test-import-low-torque'
        for (const point of reduced.engine.torque) point[1] *= .65
        const slower = measurePace(reduced)
        assert.ok(stock.gained > slower.gained, 'Снижение момента должно замедлять разгон')
        assert.ok(stock.peak > slower.peak, 'Снижение момента должно уменьшать пиковую скорость')
        assert.ok(stock.time < slower.time, 'Снижение момента должно увеличивать время круга')
    })

    await t.test('GR86 с меньшим поперечным сцеплением', () => {
        const slippery = structuredClone(gr86Usdm)
        slippery.front.tire.compound.gripY *= .75
        slippery.rear.tire.compound.gripY *= .75
        assert.ok(stock.corner > measurePace(slippery).corner, 'Снижение сцепления должно замедлять машину в поворотах')
    })

    await t.test('GR86 с увеличенным сопротивлением воздуха', () => {
        const drag = structuredClone(gr86Usdm)
        for (const wing of drag.wings) {
            for (const point of wing.drag) point[1] *= 2
        }
        assert.ok(stock.peak > measurePace(drag).peak, 'Рост сопротивления должен уменьшать пиковую скорость')
    })
})
