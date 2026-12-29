import { MeshoptSimplifier } from 'meshoptimizer'

const translucent = new Set(['fences.dds', 'groove.dds', 'lcd.dds'])
const markingLift = new Map([['line_white.dds', .008], ['groove.dds', .012]])

function decorIndices({vertices, indices, uv, material}) {
    if (indices.length < 900) return indices
    const name = material.textures.txDiffuse
    const error = name === 'bord1a.dds' ? .01 : name.startsWith('tire') ? .021 : .045
    const target = Math.floor(indices.length * .11 / 3) * 3
    const [result] = MeshoptSimplifier.simplifyWithAttributes(new Uint32Array(indices),
        new Float32Array(vertices), 3, uv, 2, [.015, .015], null, target, error, ['ErrorAbsolute', 'Permissive'])
    return result
}

export function addDecor(meshes, output, faces) {
    const {textures, blended} = output
    for (const foliage of [false, true]) {
        for (const mesh of meshes) {
            const {material, vertices, uv} = mesh
            if ((material.shader === 'ksTree') !== foliage) continue
            const name = material.textures.txDiffuse
            const blend = translucent.has(name)
            const masked = blend || foliage || material.alphaTest
            const layer = textures.register('argamak.kn5', mesh, foliage, masked)
            const buffer = blend ? blended : textures.vertices
            const lift = markingLift.get(name) ?? 0
            if (foliage || lift || mesh.name === 'terrain' || mesh.name.startsWith('1KERB')) {
                for (const v of mesh.indices) {
                    buffer.push(vertices[v * 3], vertices[v * 3 + 1] + lift, vertices[v * 3 + 2],
                        uv[v * 2], uv[v * 2 + 1], layer)
                }
                continue
            }

            const indices = masked ? mesh.indices : decorIndices(mesh)
            for (let i = 0; i < indices.length; i += 3) {
                faces.append(buffer, mesh, [indices[i], indices[i + 1], indices[i + 2]], layer)
            }
        }
    }
}
