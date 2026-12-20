import * as T from 'three'
import { bounds, curbs, heightAt, rows, storeBox } from '../../world/parking/parking'
import { brakeX, edgeRamp, halfWidth, laneEdge, lanes, startX } from '../../world/parking/lanes'

function markLanes(c: CanvasRenderingContext2D) {
    for (const lane of lanes) {
        const color = lane.curb ? '#ffbf38' : '#6de7e1'
        const entry = startX - 12
        c.save()
        c.translate(0, lane.z)
        c.rotate(Math.PI / 2)
        c.fillStyle = '#333c43'
        c.fillRect(-1.25, -50, 2.5, 50 - entry)
        c.fillStyle = color
        for (const side of [-1.25, 1.17]) c.fillRect(side, -brakeX, .08, brakeX - entry)
        c.fillRect(-1.25, -startX, 2.5, .18)

        const arrows = [entry + 2, startX + 2.5]
        for (let x = brakeX - 4; x > lane.endX + 1; x -= 9) arrows.push(x)
        for (const x of arrows) {
            c.beginPath()
            c.moveTo(-.7, -x + .6)
            c.lineTo(0, -x - .45)
            c.lineTo(.7, -x + .6)
            c.lineTo(0, -x + .06)
            c.fill()
        }
        c.fillStyle = '#ff9264'
        c.fillRect(-1.25, -brakeX, 2.5, .25)
        for (const side of [-1.25, .95]) {
            for (let x = brakeX; x < 50; x += 1.5) c.fillRect(side, -x - .8, .3, .8)
        }
        c.scale(1, 2)
        c.font = 'bold .55px sans-serif'
        c.fillText('ТОРМОЗ', 0, -(brakeX + 2) / 2, 2.1)
        c.fillStyle = '#fff9eb'
        c.fillText('ВЪЕЗД', 0, -entry / 2, 2.1)
        c.fillText(lane.curb ? 'ПОРЕБРИК' : 'КОЧКИ', 0, -(entry + 4) / 2, 2.1)
        lane.labels.forEach((label, i) => c.fillText(label, 0, -(entry + 6) / 2 - i, 2.1))
        c.fillText('СТАРТ', 0, -(startX - 1) / 2, 2.1)
        c.textBaseline = 'middle'
        for (const [i, obstacle] of lane.obstacles.entries()) {
            const previous = lane.obstacles[i - 1]
            const x = previous ? (previous.x + obstacle.x) / 2 : obstacle.x - 2
            const offset = .35 * Math.sign(obstacle.skew)
            c.fillText(Math.round(obstacle.height * 1000) + ' мм', offset, -x / 2, obstacle.skew ? 1.55 : 2.1)
        }
        c.restore()

        for (const obstacle of lane.obstacles) {
            c.save()
            c.translate(obstacle.x, obstacle.z)
            c.transform(1, 0, obstacle.skew, 1, 0, 0)
            const stripe = obstacle.halfWidth / 2
            for (let i = -2; i < 2; i++) {
                c.fillStyle = i % 2 ? color : '#20262a'
                c.fillRect(-lane.radius, i * stripe, 2 * lane.radius, stripe)
            }
            c.restore()
        }
    }
}

function pavement() {
    const tile = document.createElement('canvas')
    tile.width = tile.height = 4096
    const c = tile.getContext('2d')!
    const size = 2 * bounds
    c.scale(tile.width / size, tile.height / size)
    c.translate(bounds, bounds)
    c.fillStyle = '#626568'
    c.fillRect(-bounds,-bounds,size,size)
    for (let z = -60; z < 60; z += 4) {
        c.fillStyle = z % 8 ? '#ffffff04' : '#00000004'
        c.fillRect(-60,z,120,4)
    }
    const white = '#efece0'
    const gold = '#ffbf38'
    c.lineWidth = .12
    c.strokeStyle = white
    c.strokeRect(-57,-42,114,101)
    c.font = 'bold 1.1px sans-serif'
    c.textAlign = 'center'
    for (const [row, z] of rows.entries()) {
        for (const sign of [-1,1]) {
            c.save()
            c.scale(sign, 1)
            c.strokeRect(7,z-2.5,45,5)
            for (let i = 1; i < 18; i++) {
                c.fillStyle = white
                c.fillRect(7 + i * 2.5 - .06,z-2.5,.12,5)
            }
            c.fillStyle = gold
            c.fillRect(5.5,z-2.5,1.5,5)
            c.scale(sign, 1)
            c.fillStyle = '#343637'
            c.fillText('ABCD'[row], sign * 6.25, z+.4)
            c.restore()
        }
    }
    c.fillStyle = white
    for (let x = -5; x <= 5; x++) c.fillRect(x-.28,storeBox.maxZ+2,.56,4)
    for (const z of [-28.5,28.5]) {
        for (let x = -51; x <= 51; x += 3) {
            if (Math.abs(x) > 6) c.fillRect(x-1,z-.06,2,.12)
        }
    }
    for (const x of [-40,-16,16,40]) {
        for (const z of [-28.5,28.5]) {
            for (const side of [-1,1]) {
                c.save()
                c.translate(x,z+1.5*side)
                c.scale(side,1)
                c.fillRect(-1.5,-.13,2,.26)
                c.beginPath()
                c.moveTo(1.5,0)
                c.lineTo(.35,-.6)
                c.lineTo(.35,.6)
                c.fill()
                c.restore()
            }
        }
    }
    for (const curb of curbs) {
        for (let i = -7; i < 7; i++) {
            c.fillStyle = i % 2 ? gold : '#292c31'
            c.fillRect(curb.x+i*.5,curb.z-.45,.51,.9)
        }
    }
    for (const x of [-3.6,3.6]) {
        c.fillStyle = gold
        for (let z = -34; z < -3; z += 2) c.fillRect(x-.06,z,.12,1)
        for (const z of [-10,-15,-26,-32]) c.fillText(String(-z),x*1.32,z+.4)
    }
    for (const [x,z] of [[-.8,-10],[.8,-15]]) {
        c.strokeStyle = gold
        c.beginPath()
        c.moveTo(x-.8,z+.8)
        c.lineTo(x,z+.3)
        c.lineTo(x+.8,z+.8)
        c.stroke()
    }
    markLanes(c)
    const pixels = c.getImageData(0,0,tile.width,tile.height)
    const data = pixels.data
    let seed = 150
    for (let i = 0; i < data.length; i += 4) {
        seed = Math.imul(seed, 1664525) + 1013904223 | 0
        const grain = (seed >> 24) * .19
        data[i] += grain
        data[i+1] += grain
        data[i+2] += grain
    }
    c.putImageData(pixels,0,0)
    const map = new T.CanvasTexture(tile)
    map.colorSpace = T.SRGBColorSpace
    map.anisotropy = 8
    return map
}

function coordinates(ranges: number[][]) {
    const values = new Set<number>()
    for (const [start,end,count] of ranges) {
        for (let i = 0; i <= count; i++) values.add(Math.fround(start + (end-start)*i/count))
    }
    return [...values].sort((a,b) => a-b)
}

function surface(columns: { x: number, skew?: number }[],
    zs: number[],
    material: T.MeshLambertMaterial,
    centerZ = 0) {
    const geometry = new T.PlaneGeometry(1,1,columns.length-1,zs.length-1)
    let i = 0
    for (const z of zs) {
        const dz = T.MathUtils.clamp(z - centerZ, -halfWidth, halfWidth)
        for (const column of columns) {
            const x = Math.fround(column.x + (column.skew ?? 0) * dz)
            geometry.attributes.position.setXYZ(i,x,heightAt(x,z),z)
            geometry.attributes.uv.setXY(i++, .5+x/(2*bounds), .5-z/(2*bounds))
        }
    }
    geometry.computeVertexNormals()
    return new T.Mesh(geometry, material)
}

function rampSegments(height: number) {
    return Math.ceil(Math.sqrt(height / .0001))
}

export function buildAsphalt() {
    const material = new T.MeshLambertMaterial({ map: pavement() })
    const asphalt = new T.Group()
    let edge = laneEdge
    const xs = coordinates([[-bounds,bounds,2*bounds], [-4,4,80]])
    const zs = coordinates([[-bounds,edge,bounds+edge], [-16,-9,70], ...curbs.map(({z}) => [z-1,z+1,80])])
    asphalt.add(surface(xs.map(x => ({ x })), zs, material))

    for (const [index, lane] of lanes.entries()) {
        const next = lanes[index + 1]
        const end = next ? (next.z + lane.z) / 2 : bounds
        const edgeSegments = rampSegments(Math.max(...lane.obstacles.map(obstacle => obstacle.height)))
        const slopes = lane.obstacles.flatMap(({z, halfWidth}) => [
            [z - halfWidth, z - halfWidth + edgeRamp, edgeSegments],
            [z + halfWidth - edgeRamp, z + halfWidth, edgeSegments]
        ])
        const across = coordinates([[edge, end, 1], ...slopes])
        const profiles = lane.obstacles.flatMap(({x, height, skew}) => {
            const segments = rampSegments(height)
            const xs = coordinates([
                [x - lane.radius, x - lane.halfTop, segments],
                [x + lane.halfTop, x + lane.radius, segments]
            ])
            return xs.map(x => ({ x, skew }))
        })
        const along = [{ x: -bounds }, ...profiles, { x: bounds }]
        asphalt.add(surface(along, across, material, lane.z))
        edge = end
    }
    return asphalt
}
