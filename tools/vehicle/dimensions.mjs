import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { readKn5 } from '../kn5.mjs'

function axle(transforms, end) {
    function hub(side) {
        const name = 'WHEEL_' + side + end
        const nodes = transforms.filter(node => node.name === name)
        if (nodes.length !== 1) throw new Error('Ожидается один узел ' + name + ' в LOD_0')
        return nodes[0].world
    }
    const left = hub('L'), right = hub('R')
    const track = Math.abs(left[12] - right[12])
    const z = (left[14] + right[14]) / 2
    if (!(track > 0) || !Number.isFinite(z + track)) throw new Error('Некорректная ось KN5 ' + end)
    return { track, z }
}

function bounds(buffer, exterior = false) {
    const low = [Infinity, Infinity, Infinity]
    const high = [-Infinity, -Infinity, -Infinity]
    readKn5(buffer, ({ vertices, indices, active, visible, renderable, lodIn }) => {
        if (!active || (exterior && (!visible || !renderable || lodIn > 0))) return
        for (const index of indices) {
            for (let axis = 0; axis < 3; axis++) {
                const value = vertices[index * 3 + axis]
                low[axis] = Math.min(low[axis], value)
                high[axis] = Math.max(high[axis], value)
            }
        }
    })
    if (!low.every((v, i) => Number.isFinite(high[i] - v) && high[i] > v)) {
        throw new Error('Некорректные границы модели KN5')
    }
    return { low, high }
}

export function readDimensions(data, directory) {
    const file = data.ini('lods.ini').section('LOD_0').text('FILE')
    if (!/^[^/\\:]+\.kn5$/i.test(file)) throw new Error('Ожидается имя файла KN5 в LOD_0')
    const root = dirname(directory)
    const model = readFileSync(join(root, file))
    const { transforms } = readKn5(model, () => {})
    const front = axle(transforms, 'F'), rear = axle(transforms, 'R')
    // У SMP F4 и Vesta Drift коллайдер охватывает только часть кузова.
    const exterior = ['smp_f4_gen2.kn5', 'smp_lada_vesta_drift.kn5'].includes(file.toLowerCase())
    const source = exterior ? 'LOD_0' : 'collider.kn5'
    const { low, high } = exterior ? bounds(model, true) : bounds(readFileSync(join(root, source)))
    if (!(high[2] > front.z && front.z > rear.z && rear.z > low[2])) {
        throw new Error('Проверьте направление оси Z и положение осей LOD_0 относительно collider.kn5')
    }
    return {
        detail: file + ' WHEEL, база ' + (front.z - rear.z).toFixed(5) + ' м, колеи '
            + front.track.toFixed(5) + '/' + rear.track.toFixed(5)
            + ' м. Свесы и габариты по ' + source + ' с учётом осей и шин INI',
        measureBody(body, frontAxle, rearAxle) {
            const frontOverhang = Math.max(high[2] - front.z, frontAxle.tire.radius)
            const rearOverhang = Math.max(rear.z - low[2], rearAxle.tire.radius)
            return {
                frontOverhang,
                length: frontOverhang + body.wheelbase + rearOverhang,
                width: Math.max(high[0] - low[0], frontAxle.track + frontAxle.tire.width,
                    rearAxle.track + rearAxle.tire.width),
                height: high[1] - low[1]
            }
        }
    }
}
