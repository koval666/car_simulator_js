import assert from 'node:assert/strict'
import test from 'node:test'
import { MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer'
import { isPaintedPanel } from './modelMaterials.mjs'
import { assessPanel, optimizePanel } from './panelGeometry.mjs'

await Promise.all([MeshoptEncoder.ready, MeshoptSimplifier.ready])

test('Окрашенная панель распознаётся по материалу, шейдеру, текстуре или имени сетки', () => {
    const material = {name: 'Surface01', shader: 'ksPerPixelMultiMap', textures: {}}
    for (const name of ['body', 'RT_Skin', 'CAR_PAINT_04', 'Livery', 'Carrozzeria']) {
        assert.ok(isPaintedPanel({...material, name}, 'Geometry33_SUB2'), name)
    }
    assert.ok(isPaintedPanel({...material, shader: 'ksPerPixelMultiMap_damage_dirt'}, 'part'))
    assert.ok(isPaintedPanel({...material, textures: {txDiffuse: 'carpaint_diffuse.dds'}}, 'part'))
    assert.ok(isPaintedPanel(material, 'Door_LF'))
})

test('Стекло, шина, декор и вспомогательные части кузова не считаются окрашенными панелями', () => {
    const material = {name: 'body', shader: 'ksPerPixelMultiMap_damage_dirt', textures: {}}
    for (const name of ['body_glass', 'tyre', 'tire_design', 'body_decal', 'RT_Carbon']) {
        assert.equal(isPaintedPanel({...material, name}, 'Body'), false, name)
    }
    assert.equal(isPaintedPanel({...material, blend: 1}, 'Body'), false)
    assert.equal(isPaintedPanel({...material, alphaTest: true}, 'Body'), false)
    assert.equal(isPaintedPanel({name: 'black', shader: 'ksPerPixel'}, 'coupe_lod0_body_black_'), false)
    assert.equal(isPaintedPanel({name: 'PaintedMetal', shader: 'ksPerPixel'}, 'Chassis'), false)
})

function grid(height = 0) {
    const positions = [], normals = [], uv = [], indices = []
    const width = 12
    for (let y = 0; y < width; y++) {
        for (let x = 0; x < width; x++) {
            positions.push(x / 1024, y / 1024, (x * y) % 11 * height)
            normals.push(0, 0, 1, 0)
            uv.push(x, y)
            if (!x || !y) continue
            const i = y * width + x
            indices.push(i - width - 1, i - width, i, i - width - 1, i, i - 1)
        }
    }
    return {
        positions: new Float32Array(positions),
        normals: new Float32Array(normals),
        uv: new Float32Array(uv),
        indices: new Uint32Array(indices),
    }
}

test('Оценка отвергает неверные нормали, перевёрнутые грани и утрату площади', () => {
    const source = grid()
    const rotated = source.normals.map((_, i) => i % 4 === 1 ? 1 : 0)
    assert.equal(assessPanel(source, {...source, normals: rotated}).accepted, false)
    assert.equal(assessPanel(source, {...source, indices: source.indices.slice().reverse()}).accepted, false)
    assert.equal(assessPanel(source, {...source, indices: source.indices.slice(30)}).accepted, false)
})

test('Ближняя панель сохраняет сетку, плоская дальняя упрощается без изменения исходника', () => {
    const source = grid()
    const copy = structuredClone(source)
    const near = optimizePanel(source, 'exterior')
    assert.equal(near.geometry.indices.length, source.indices.length)
    const distant = optimizePanel(source, 'distant')
    assert.ok(distant.geometry.indices.length < source.indices.length)
    assert.ok(assessPanel(source, distant.geometry).accepted)
    assert.deepEqual(source, copy)
})

test('При потере площади мелкого рельефа импортёр отклоняет упрощение и сохраняет сетку', () => {
    const source = grid(1 / 2048)
    const {geometry, attempts} = optimizePanel(source, 'far')
    assert.equal(attempts[0].accepted, false)
    assert.equal(attempts.at(-1).fraction, 1)
    assert.equal(geometry.indices.length, source.indices.length)
    assert.ok(assessPanel(source, geometry).accepted)
})
