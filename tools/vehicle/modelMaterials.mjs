import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { decodeImage, parseDDSHeader } from 'dds-ktx-parser'
import jpeg from 'jpeg-js'
import { PNG } from 'pngjs'
import { Color, SRGBColorSpace } from 'three'

const brakeLights = new Set(['phare_stop_ar', 'BRAKE', 'bmw_m5_09_lod0_glassR_tail_light_lod0_', 'TAIL-2'])
const runningLights = new Set(['phares_av_ext', 'drl2'])
const screens = new Set(['computer', 'digitalshit', 'gauge_emissive', 'gauge_needle', 'INT_needles', 'RT_STEER_Display'])
const glass = new Set(['glass', 'window', 'normalrearglass', 'detail_glass_clear', 'redtailglass'])
const carbon = new Set(['RT_Carbon', 'RT_COCKPIT_carbon'])
const lightAtlases = new Set(['lights_lod0.dds', 'e60_lights_lod0_red.dds'])
const liveries = new Set(['BODYL', 'skin', 'carpaint', 'carpaint_skin'])
const painted = new Set(['body', 'RT_Skin', 'carbody', ...liveries])

const panelLabel = /(?:^|[^a-z])(?:car_?paint|body(?:work|paint)?|paint|skin(?:base)?|livery|carrozzeria|bonnet|hood|fender|bumper|door|roof|trunk)(?:[^a-z]|$)/i
const trimLabel = /glass|window|cockpit|interior|tyre|tire|wheel|rim|badge|decal|sticker|chrome|carbon|trim|light|lamp|rubber|grille|handle/i

export function isPaintedPanel(material, meshName) {
    const name = materialName(material, meshName)
    if (transparency(material).alphaMode || trimLabel.test(name) || trimLabel.test(material.shader)) return false
    const diffuse = material.textures?.txDiffuse ?? ''
    if (panelLabel.test(name) || panelLabel.test(diffuse) || /carpaint/i.test(material.shader)) return true
    if (trimLabel.test(meshName) || trimLabel.test(diffuse)) return false
    return /^(?:body|bodywork|carpaint|hood|bonnet|fender|bumper|door|roof|trunk)(?:_[lr][fr]?)?\d*$/i.test(meshName)
        || /^ksPerPixelMultiMap_damage_dirt$/i.test(material.shader)
}

export function materialName(material, meshName) {
    if (brakeLights.has(meshName)) return 'brake_lights'
    if (runningLights.has(meshName)) return 'running_lights'
    return material.name
}

function reduce(image, limit) {
    if (Math.max(image.width, image.height) <= limit) return image

    const width = Math.ceil(image.width / 2)
    const height = Math.ceil(image.height / 2)
    const data = Buffer.alloc(width * height * 4)
    for (let y = 0; y < height; y++) {
        const nextY = Math.min(y * 2 + 1, image.height - 1)
        for (let x = 0; x < width; x++) {
            const top = (y * 2 * image.width + x * 2) * 4
            const bottom = (nextY * image.width + x * 2) * 4
            const right = x * 2 + 1 < image.width ? 4 : 0
            for (let c = 0; c < 4; c++) {
                data[(y * width + x) * 4 + c] = (image.data[top + c] + image.data[top + right + c]
                    + image.data[bottom + c] + image.data[bottom + right + c] + 2) >> 2
            }
        }
    }
    return reduce({width, height, data}, limit)
}

function decode(name, bytes, limit) {
    if (!bytes) throw new Error(`Не найдена текстура KN5 «${name}»`)
    if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return reduce(PNG.sync.read(bytes), limit)
    if (bytes.readUInt16BE(0) === 0xffd8) return reduce(jpeg.decode(bytes), limit)

    if (bytes.length >= 128 && bytes.toString('ascii', 0, 4) === 'DDS '
        && bytes.readUInt32LE(80) === 0x20001 && bytes.readUInt32LE(88) === 16
        && bytes.readUInt32LE(92) === 255 && bytes.readUInt32LE(104) === 0xff00) {
        const width = bytes.readUInt32LE(16), height = bytes.readUInt32LE(12)
        if (!width || !height || 128 + width * height * 2 > bytes.length) throw new Error('Неполная DDS A8L8 ' + name)
        const data = Buffer.alloc(width * height * 4)
        for (let i = 0; i < data.length; i += 4) {
            data[i] = data[i + 1] = data[i + 2] = bytes[128 + i / 2]
            data[i + 3] = bytes[129 + i / 2]
        }
        return reduce({width, height, data}, limit)
    }
    const dds = parseDDSHeader(bytes)
    if (!dds) throw new Error(`Не удалось прочитать текстуру KN5 «${name}»`)
    const layer = dds.layers.find(({shape}) => Math.max(shape.width, shape.height) <= limit) ?? dds.layers[0]
    const data = decodeImage(bytes, dds.format, layer)
    return reduce({...layer.shape, data}, limit)
}

function tiled(texture, repeat) {
    if (!(repeat > 0) || repeat === 1) return texture
    return {...texture, extensions: {KHR_texture_transform: {scale: [repeat, repeat]}}}
}

function finish({name, properties}) {
    if (glass.has(name)) return [0.1, 0.09]
    if (painted.has(name)) return [0.2, 0.24]
    if (/^(mirrors?|chrome|newchrome|rearchrome)$/i.test(name)) return [0.88, 0.14]
    if (/tyre|tire|pneus|rubber|carpet|mousse|fabric/i.test(name)) return [0, 0.86]
    if (/metal|rim|alloy|brakedisk|exhaust|rotor/i.test(name)) return [0.56, 0.38]
    const exponent = properties.ksSpecularEXP?.[0] ?? 16
    return [0, Math.max(0.23, Math.min(0.8, (2 / (exponent + 2)) ** 0.25))]
}

function transparency(material) {
    if (glass.has(material.name)) return {alphaMode: 'BLEND', doubleSided: true}
    if (material.alphaTest || material.name === 'RT_Decals' || material.name === 'badge') {
        return {alphaMode: 'MASK', alphaCutoff: 0.4}
    }
    return material.blend ? {alphaMode: 'BLEND'} : {}
}

function emission(name, texture) {
    if (name === 'brake_lights') return {emissiveFactor: [1, 0.01, 0.002]}
    if (name === 'running_lights') return {emissiveFactor: [0.6, 0.56, 0.42]}
    if (screens.has(name)) return {emissiveTexture: texture, emissiveFactor: [0.55, 0.55, 0.55]}
    return {}
}

export function createMaterials({textures, skin, addTexture, interior, carId}) {
    const originals = new Map()
    for (const [name, bytes] of textures) originals.set(name.toLowerCase(), bytes)
    const overrides = new Map()
    if (skin) {
        for (const entry of readdirSync(skin, {withFileTypes: true})) {
            if (entry.isFile()) overrides.set(entry.name.toLowerCase(), join(skin, entry.name))
        }
        // В ливрее Sodi №13 расширение продублировано в самом имени текстуры.
        if (!overrides.has('drivernumber.dds') && overrides.has('drivernumberdds.dds')) {
            overrides.set('drivernumber.dds', overrides.get('drivernumberdds.dds'))
        }
    }
    const indices = new Map()
    const colors = new Map()

    function read(name, limit) {
        const key = name.toLowerCase()
        const path = overrides.get(key)
        return decode(name, path ? readFileSync(path) : originals.get(key), limit)
    }

    function color(name) {
        if (!colors.has(name)) {
            const {data} = read(name, 1)
            colors.set(name, new Color().setRGB(data[0] / 255, data[1] / 255, data[2] / 255, SRGBColorSpace).toArray())
        }
        return colors.get(name)
    }

    function texture(name, limit, alpha = false) {
        const key = name.toLowerCase() + ':' + limit + ':' + alpha
        if (!indices.has(key)) {
            const image = read(name, limit)
            const png = alpha || image.width * image.height <= 65536
            const encoded = png ? PNG.sync.write(image) : jpeg.encode(image, 91).data
            indices.set(key, addTexture(name, encoded, png ? 'image/png' : 'image/jpeg'))
        }
        return {index: indices.get(key)}
    }

    function diffuse(name, preview, alpha) {
        const key = name.toLowerCase()
        if (lightAtlases.has(key)) return texture(name, 512, true)
        if (key === 'mat_carbon.dds') return texture(name, 256)
        if (key === 'stickers.dds' || key === 'skinbase.dds') return texture(name, 2048)
        if (!interior && key === 'volant.dds') return texture(name, 512)
        return texture(name, preview ? 256 : 1024, alpha)
    }

    function normalMap({textures, properties}, preview) {
        if (preview || properties.nmObjectSpace?.[0]) return
        const {txNormalDetail, txNormal, txDiffuse} = textures
        const blend = properties.detailNormalBlend?.[0]
        if (txNormalDetail && blend > 0) {
            const repeat = properties.detailUVMultiplier[0]
            return {...tiled(texture(txNormalDetail, 256), repeat), scale: blend * 0.6}
        }
        if (!txNormal || txNormal === txDiffuse || /^(flat_n|skin_nm|damage_)/i.test(txNormal)) return
        return {...tiled(texture(txNormal, 512), properties.normalMult?.[0]), scale: 0.7}
    }

    return function exportMaterial(material, meshName) {
        const name = materialName(material, meshName)
        const {txDiffuse, txDetail} = material.textures
        const detail = material.properties.useDetail?.[0] && txDetail
        const paint = painted.has(name)
        const preview = !interior && ((detail && !paint) || /cockpit|steer|interior|gauge|computer/i.test(txDiffuse))
        const [metallicFactor, roughnessFactor] = finish(material)
        const layer = transparency(material)
        if (name === 'glass' && ['smp_lada2101', 'smp_lada_vesta_touring', 'smp_lada_vesta_drift'].includes(carId)) {
            delete layer.doubleSided
        }
        const pbr = {metallicFactor, roughnessFactor}
        if (carbon.has(name)) {
            pbr.baseColorTexture = tiled(texture(txDetail, 256), material.properties.detailUVMultiplier[0])
        } else if (txDiffuse) {
            pbr.baseColorTexture = liveries.has(name) ? texture(txDiffuse, 2048) : diffuse(txDiffuse, preview, !!layer.alphaMode)
            if (detail && !liveries.has(name) && name !== 'RT_Skin' && name !== 'RT_COCKPIT_protezione') {
                pbr.baseColorFactor = [...color(txDetail), 1]
            }
        }
        if (name === 'detail_glass_clear') pbr.baseColorFactor = [1, 1, 1, 0.26]
        if (name === 'redtailglass') pbr.baseColorFactor = [1, 1, 1, 0.45]
        return {
            name,
            pbrMetallicRoughness: pbr,
            normalTexture: normalMap(material, preview),
            ...(paint && {extensions: {KHR_materials_clearcoat: {clearcoatFactor: 0.8, clearcoatRoughnessFactor: 0.18}}}),
            ...layer,
            ...emission(name, pbr.baseColorTexture)
        }
    }
}
