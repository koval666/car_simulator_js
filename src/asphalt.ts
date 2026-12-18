import * as T from 'three'
import { bounds, curbs, heightAt, rows, storeBox } from './parking'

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
    c.strokeRect(-57,-42,114,99)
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
    for (let i = -bounds; i <= bounds; i++) values.add(i)
    for (const [start,end,count] of ranges) {
        for (let i = 0; i < count; i++) values.add(start + (end-start)*i/count)
    }
    return [...values].sort((a,b) => a-b)
}

export function buildAsphalt() {
    const xs = coordinates([[-4,4,80]])
    const zs = coordinates([[-16,-9,70], ...curbs.map(({z}) => [z-1,z+1,80])])
    const geometry = new T.PlaneGeometry(1,1,xs.length-1,zs.length-1)
    let i = 0
    for (const z of zs) {
        for (const x of xs) {
            geometry.attributes.position.setXYZ(i,x,heightAt(x,z),z)
            geometry.attributes.uv.setXY(i++, .5+x/(2*bounds), .5-z/(2*bounds))
        }
    }
    geometry.computeVertexNormals()
    return new T.Mesh(geometry, new T.MeshLambertMaterial({ map: pavement() }))
}
