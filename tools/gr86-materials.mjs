import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { decodeImage, parseDDSHeader } from 'dds-ktx-parser'
import jpeg from 'jpeg-js'
import { PNG } from 'pngjs'
import { Color } from 'three'

export const tachometerMaterial = 'int_dash_digitial_rev'

function decodeTexture(name, bytes) {
    if (!bytes) throw new Error(`Не найдена текстура GR86: ${name}`)
    if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return PNG.sync.read(bytes)

    const info = parseDDSHeader(bytes)
    if (info) {
        const data = decodeImage(bytes, info.format, info.layers[0])
        return {...info.shape, data: Buffer.from(data)}
    }

    // Декодер DDS не распознаёт формат яркость + альфа (A8L8) у коврика.
    if (bytes.length >= 128 && bytes.toString('ascii', 0, 4) === 'DDS ' &&
        bytes.readUInt32LE(80) === 0x20001 && bytes.readUInt32LE(88) === 16 &&
        bytes.readUInt32LE(92) === 0xff && bytes.readUInt32LE(104) === 0xff00) {
        const width = bytes.readUInt32LE(16)
        const height = bytes.readUInt32LE(12)
        if (width * height * 2 !== bytes.length - 128) throw new Error(`Неверный размер ${name}`)
        const data = Buffer.alloc(width * height * 4)
        for (let i = 0, j = 128; i < data.length; i += 4, j += 2) {
            data[i] = data[i + 1] = data[i + 2] = bytes[j]
            data[i + 3] = bytes[j + 1]
        }
        return {width, height, data}
    }
    throw new Error(`Не удалось прочитать текстуру GR86: ${name}`)
}

function paintMask(ao, gloss, detail, repeat) {
    const {width, height, data} = gloss
    if (ao.width !== 2 * width || ao.height !== 2 * height) throw new Error('Не совпадают размеры карт кузова')

    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const i = (y * width + x) * 4
            const top = (y * ao.width + x) * 8
            const bottom = top + ao.width * 4
            const u = Math.floor(x * repeat * detail.width / width) % detail.width
            const v = Math.floor(y * repeat * detail.height / height) % detail.height
            const flakes = detail.data[(v * detail.width + u) * 4 + 3]
            const roughness = 54 + (255 - data[i]) * 0.35 + (flakes - 77) * 0.05
            data[i] = (ao.data[top] + ao.data[top + 4] + ao.data[bottom] + ao.data[bottom + 4]) / 4
            data[i + 1] = Math.round(roughness)
            data[i + 2] = 255
        }
    }
    return gloss
}

function surface(rgb, metallicFactor, roughnessFactor, alpha = 1) {
    return {baseColorFactor: [...new Color(rgb).toArray(), alpha], metallicFactor, roughnessFactor}
}

const finishes = {
    ext_smooth_plastic: surface(0x303135, 0, 0.57),
    ext_plastic_gloss: surface(0x1c1d1f, 0.12, 0.22),
    ext_metal: surface(0x626368, 0.7, 0.44),
    ext_chrome: surface(0xd9d9d9, 0.92, 0.17),
    ext_rim_black: surface(0x37383d, 0.52, 0.32),
    ext_rim_chrome: surface(0xa8aaad, 0.84, 0.25),
    ext_tyre: surface(0xffffff, 0, 0.87),
    disk: surface(0x929295, 0.74, 0.45),
    caliper: surface(0x676767, 0.57, 0.44),
    mirror: surface(0xc3d1d8, 0.94, 0.06),
    ext_glass_windows: surface(0x304a54, 0.3, 0.08, 0.23),
    ext_glass: surface(0x8799a4, 0.18, 0.09, 0.14),
    ext_headlight_glass: surface(0x29303b, 0.2, 0.09, 0.28),
    ext_reverse_glass: surface(0xb6bdc0, 0.2, 0.15, 0.38),
    ext_tail_glass_detail: surface(0xb60c10, 0.23, 0.16),
    ext_headlight_detail: surface(0x991018, 0.36, 0.17),
    ext_headlight_detail_white: surface(0xd0d3d5, 0.75, 0.23),
    ext_tail_light_detail_middle: surface(0xa4a4a4, 0.7, 0.2),
    brake_lights: surface(0xad0612, 0.25, 0.22),
    running_lights: surface(0xf3f6ff, 0.52, 0.18),
    int_glass: surface(0x464851, 0.1, 0.15, 0.07),
    int_tinted_glass: surface(0x14171c, 0.1, 0.15, 0.32),
    int_screen: surface(0x191b1d, 0.22, 0.19),
    int_metal: surface(0xa1a2a6, 0.68, 0.35),
    int_leather_dash: surface(0x3a393c, 0, 0.69),
    int_steering_wheel_rim: surface(0x2a292b, 0, 0.51),
    int_smooth_plastic: surface(0x2c2c30, 0, 0.54),
    int_plastic_rough: surface(0x343438, 0, 0.74),
    int_cushion: surface(0x363638, 0, 0.72),
    int_alcantara: surface(0x343337, 0, 0.85),
    int_carpet: surface(0xffffff, 0, 0.96),
    int_carpet_matts: surface(0xffffff, 0, 0.96),
    int_seat_dotted: surface(0x909090, 0, 0.8)
}

export function materialName(material, meshName) {
    if (['73.001', '73.003', '66_T.001'].includes(meshName)) return 'brake_lights'
    if (meshName === '73.002') return 'running_lights'
    return material.name
}

function tiled(texture, repeat) {
    return {...texture, extensions: {KHR_texture_transform: {scale: [repeat, repeat]}}}
}

function cabinPreview(image) {
    const {width, height, data} = image
    if (Math.min(width, height) <= 256) return image

    const w = Math.floor(width / 2)
    const h = Math.floor(height / 2)
    const pixels = Buffer.alloc(w * h * 4)
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const top = (y * width + x) * 8
            const bottom = top + width * 4
            for (let c = 0; c < 4; c++) {
                pixels[(y * w + x) * 4 + c] =
                    (data[top + c] + data[top + c + 4] + data[bottom + c] + data[bottom + c + 4]) / 4
            }
        }
    }
    return cabinPreview({width: w, height: h, data: pixels})
}

function transparency(name, alphaTest, opacity) {
    if (alphaTest || name === 'int_climate_lights' || name === 'int_stitching_gear') {
        return {alphaMode: 'MASK', alphaCutoff: 0.36}
    }
    if (name === 'ext_glass_windows') return {doubleSided: true, alphaMode: 'BLEND'}
    if (opacity < 1 || name === 'ext_window_top_tint') return {alphaMode: 'BLEND'}
    return {}
}

export function createMaterials({textures, skin, addTexture, interior}) {
    const indices = new Map()
    const paint = decodeTexture('metal_detail.dds', readFileSync(join(skin, 'metal_detail.dds')))
    const paintColor = paint.data.readUIntBE(0, 3)

    function read(name) {
        return decodeTexture(name, textures.get(name))
    }

    function texture(name, preview = false) {
        if (!indices.has(name)) {
            const original = read(name)
            const image = preview ? cabinPreview(original) : original
            const lossy = /_ao\.dds$/i.test(name) || name === 'tyre_colour.dds'
            const encoded = lossy ? jpeg.encode(image, 87).data : PNG.sync.write(image)
            const index = addTexture(name, encoded, lossy ? 'image/jpeg' : 'image/png')
            indices.set(name, index)
        }
        return {index: indices.get(name)}
    }

    function bodyPaint(material) {
        const {txDiffuse, txNormal, txDetail, txMaps} = material.textures
        if (txDetail !== 'metal_detail.dds' || txNormal !== 'flat_nm.dds' ||
            txDiffuse !== 'ext_body_Mixed_AO.dds' || txMaps !== 'ext_body_Mixed_GLOSS.dds') {
            throw new Error('Изменился набор карт кузова GR86')
        }
        const repeat = material.properties.detailUVMultiplier[0]
        const mask = paintMask(read(txDiffuse), read(txMaps), paint, repeat)
        const index = addTexture('paint_orm', PNG.sync.write(mask), 'image/png')
        return {
            name: material.name,
            pbrMetallicRoughness: {...surface(paintColor, 0.2, 1), metallicRoughnessTexture: {index}},
            occlusionTexture: {index, strength: 0.83},
            extensions: {KHR_materials_clearcoat: {clearcoatFactor: 0.86, clearcoatRoughnessFactor: 0.14}}
        }
    }

    function normalMap(material) {
        const {txNormalDetail, txNormal} = material.textures
        if (txNormalDetail) {
            const scale = material.properties.detailNormalBlend[0] * 0.5
            const repeat = material.properties.detailUVMultiplier[0]
            if (scale) return {...tiled(texture(txNormalDetail), repeat), scale}
        } else if (txNormal && txNormal !== 'flat_nm.dds') {
            return {...texture(txNormal), scale: 0.8}
        }
    }

    function emission(name, baseColorTexture, txMaps) {
        if (name === 'brake_lights') return {emissiveFactor: [1, 0.01, 0.002]}
        if (name === 'running_lights') return {emissiveFactor: [0.55, 0.6, 0.7]}
        if (name === 'int_digi_gauge_1' || name === 'int_engine_start') {
            const emissiveTexture = name === 'int_engine_start' ? texture(txMaps) : baseColorTexture
            return {emissiveTexture, emissiveFactor: [0.65, 0.65, 0.65]}
        }
        return {}
    }

    return function exportMaterial(material, meshName) {
        const name = materialName(material, meshName)
        if (name === 'ext_body') return bodyPaint(material)
        if (name === 'ext_plate') {
            const plate = readFileSync(new URL('./gr86-plate.png', import.meta.url))
            const index = addTexture(name, plate, 'image/png')
            return {
                name,
                pbrMetallicRoughness: { ...surface(0xffffff, 0, 0.55), baseColorTexture: {index} },
            }
        }
        if (name === tachometerMaterial) {
            return {
                name,
                pbrMetallicRoughness: {baseColorTexture: texture(material.textures.txDiffuse)},
                extensions: {KHR_materials_unlit: {}},
            }
        }

        const finish = name.replace(/_skinned$/, '')
        const {txDiffuse, txDetail, txMaps} = material.textures
        const preview = !interior && name.startsWith('int_')
        const ao = /_ao\.dds$/i.test(txDiffuse)
        const pbr = {...(finishes[finish] ?? surface(0xffffff, 0, 0.55))}

        if (name === 'ext_door_handle_divet') {
            return {name, pbrMetallicRoughness: surface(paintColor, 0.2, 0.22), normalTexture: normalMap(material)}
        }
        if (['int_carpet', 'int_carpet_matts', 'int_seat_dotted'].includes(name)) {
            if (preview) pbr.baseColorFactor = surface(0x303033, 0, 1).baseColorFactor
            else pbr.baseColorTexture = tiled(texture(txDetail), material.properties.detailUVMultiplier[0])
        } else if (!finishes[finish] || name === 'ext_tyre') {
            pbr.baseColorTexture = texture(txDiffuse, preview)
        }

        return {
            name,
            pbrMetallicRoughness: pbr,
            occlusionTexture: ao && !preview ? {...texture(txDiffuse), strength: 0.78} : undefined,
            normalTexture: preview ? undefined : normalMap(material),
            ...transparency(finish, material.alphaTest, pbr.baseColorFactor[3]),
            ...emission(name, pbr.baseColorTexture, txMaps)
        }
    }
}
