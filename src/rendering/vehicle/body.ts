import * as T from 'three'
import { coupe, hubs } from '../../vehicle/coupe'
import { bodyModelOffset, type VehicleProfile } from '../../vehicle/profile'

const blue = 0x1274ef
const edge = 0x45a7ff
const shadow = 0x0849ad
const trim = 0x182334
const black = 0x080d16
const chrome = 0xc8deed
const red = 0xff1544

type Vertex = [x: number, y: number, z: number, color: number]

class Panels {
    private positions: number[] = []
    private colors: number[] = []
    private indices: number[] = []

    surface(rows: Vertex[][]) {
        const stride = rows[0].length
        for (const [i, row] of rows.entries()) {
            for (const [j, [x, y, z, color]] of row.entries()) {
                const n = this.positions.length / 3
                this.positions.push(x, y, z)
                this.colors.push(...new T.Color(color).toArray())
                if (i && j) this.indices.push(n-stride-1, n-stride, n, n-stride-1, n, n-1)
            }
        }
    }

    mesh(material: T.Material) {
        const geometry = new T.BufferGeometry()
        geometry.setAttribute('position', new T.Float32BufferAttribute(this.positions, 3))
        geometry.setAttribute('color', new T.Float32BufferAttribute(this.colors, 3))
        geometry.setIndex(this.indices)
        geometry.computeVertexNormals()
        return new T.Mesh(geometry, material)
    }
}

function buildFlank(body: Panels, side: number, nose: number, tail: number) {
    const halfWidth = coupe.width / 2
    const stations = [
        [nose+.03, .746, .61], [-1.98, .836, .674], [-1.74, .87, .726],
        [-1.33, halfWidth, .778], [-.83, .862, .799], [-.3, .855, .81],
        [.35, .86, .825], [.82, .875, .846], [1.31, halfWidth, .865],
        [1.76, .88, .875], [1.97, .853, .882], [tail-.046, .795, .863]
    ]
    const sections: Vertex[][] = []
    for (let i = 1; i < stations.length; i++) {
        const [z0, w0, h0] = stations[i-1]
        const [z1, w1, h1] = stations[i]
        const steps = Math.ceil((z1-z0)/.025)
        for (let j = i === 1 ? 0 : 1; j <= steps; j++) {
            const z = T.MathUtils.lerp(z0, z1, j/steps)
            const w = T.MathUtils.lerp(w0, w1, j/steps)
            const h = T.MathUtils.lerp(h0, h1, j/steps)
            const hub = z < 0 ? hubs[0] : hubs[2]
            const distance = Math.abs(z-hub[2])
            const radius = coupe.radius + .046
            const sill = .137
            const arch = distance <= radius
                ? hub[1] + Math.sqrt(radius**2 - distance**2) * 1.13
                : Math.max(sill, hub[1] - (distance-radius)*5)
            const flare = T.MathUtils.smoothstep(arch, sill, .29)
            const point = (x: number, y: number, color: number): Vertex => [x*side,y,z,color]
            sections.push([
                point(.48, sill, black), point(.55, arch, black),
                point(w-.04*(1-flare), arch, trim), point(w-.025*(1-flare), arch+.027, shadow),
                point(w-.041*(1-flare), T.MathUtils.lerp(arch, h, .35), shadow),
                point(w-.01, T.MathUtils.lerp(arch, h, .8), blue),
                point(w, h-.035, edge), point(w-.032, h+.009, blue),
                point(w-.092, h+.026, edge), point(w-.18, h-.004, blue),
                point(.47, h-.012, blue), point(0, h, blue)
            ])
        }
    }

    body.surface(sections)
    body.surface(sections.map(row => [[0,.137,row[0][2],black], row[0]]))
    for (const row of [sections[0], sections[sections.length-1]]) {
        body.surface([row, row.map(([,y,z,color]) => [0,y,z,color])])
    }
}

function buildCabin(body: Panels, side: number) {
    const profiles = [
        [-.86, .777, .797], [-.77, .771, .861], [-.57, .731, 1.016],
        [-.25, .646, 1.208], [-.15, .617, 1.258], [.04, .598, 1.297],
        [.34, .59, coupe.height], [.57, .594, 1.299], [.75, .601, 1.268],
        [.98, .614, 1.208], [1.31, .65, 1.075], [1.66, .707, .924], [1.78, .732, .864]
    ]
    for (let i = 1; i < profiles.length; i++) {
        const windshield = i >= 2 && i <= 4
        const backlight = i >= 9 && i <= 11
        const sideGlass = i >= 2 && i <= 9
        const rows = profiles.slice(i-1,i+1).map(([z,w,h]): Vertex[] => {
            const bottom = .788 + .032*(z+.85)
            const glass = h > 1.24 ? 0x355676 : 0x162940
            const margin = backlight ? .08 + (z-.75)*.08 : .05
            const point = (x: number, y: number, color: number): Vertex => [x*side,y,z,color]
            return [
                point(.799, bottom-.046, blue), point(.785, bottom+.021, sideGlass ? black : blue),
                point(.78, bottom+.035, sideGlass ? trim : blue),
                point(w+.04, h-.066, sideGlass ? glass : blue),
                point(w+.029, h-.044, sideGlass ? black : blue),
                point(w, h-.023, edge), point(w-margin+.012, h-.017, blue),
                point(w-margin, h-.016, windshield || backlight ? black : blue),
                point(w-margin-.035, h-.014, windshield || backlight ? glass : blue),
                point(0, h, windshield || backlight ? glass : blue)
            ]
        })
        body.surface(rows)
        if (i === 1 || i === profiles.length-1) {
            const row = rows[i === 1 ? 0 : 1]
            body.surface([row, row.map(([x,,z]) => [x,.74,z,blue])])
        }
    }
    body.surface([.39,.449].map(z => [
        [side*.788,.845,z,black], [side*.628,1.263,z,trim]
    ]))
}


type Band = [width: number, lower: number, upper: number]

function fascia(panels: Panels, side: number, z: number, color: number, ...bands: Band[]) {
    panels.surface(bands.map(([x, bottom, top]) => [
        [x*side, bottom, z, color], [x*side, top, z, color]
    ]))
}

function buildRear(body: Panels, lights: Panels, side: number, tail: number) {
    fascia(body, side, tail-.043, trim, [0,.635,.79], [.46,.63,.799], [.755,.666,.825], [.792,.726,.796])
    fascia(body, side, tail-.04, 0x851334, [.3,.655,.75], [.735,.677,.811], [.77,.74,.802])
    fascia(lights, side, tail-.037, red, [0,.724,.735], [.34,.724,.735], [.755,.776,.801])
    fascia(lights, side, tail-.036, red, [.336,.674,.69], [.702,.694,.713], [.742,.764,.79], [.755,.776,.8])
    fascia(lights, side, tail-.035, 0xff8690, [.47,.752,.76], [.73,.784,.79])
    fascia(body, side, tail-.033, chrome, [0,.66,.689], [.049,.733,.733])
    fascia(body, side, tail-.042, shadow, [0,.392,.58], [.28,.392,.58], [.445,.44,.58])
    fascia(body, side, tail-.039, trim, [0,.417,.56], [.246,.417,.56])
    fascia(body, side, tail-.035, chrome, [0,.433,.544], [.231,.433,.544])
    fascia(body, side, tail-.031, blue, [.19,.433,.544], [.231,.433,.544])
    fascia(body, side, tail-.04, trim, [0,.138,.349], [.42,.138,.349], [.73,.138,.311], [.785,.138,.21])
    fascia(body, side, tail-.036, black, [.42,.152,.32], [.68,.152,.301], [.736,.196,.257])
    fascia(lights, side, tail-.031, red, [.57,.357,.373], [.746,.381,.404])
    for (const x of [.085,.235,.385]) {
        fascia(body, side, tail-.022, black, [x,.115,.294], [x+.02,.115,.294])
    }
    const pipe: Vertex[][] = []
    for (let i = 0; i <= 24; i++) {
        const angle = Math.PI*i/12
        const ring = (r: number, z: number, color: number): Vertex =>
            [side*(.578+r*Math.cos(angle)), .231+r*Math.sin(angle), tail-z, color]
        pipe.push([ring(.069,.045,trim),ring(.069,0,chrome),ring(.056,0,chrome),
            ring(.055,.014,black),ring(0,.026,black)])
    }
    body.surface(pipe)
    body.surface([[0,.916],[.635,.916],[.779,.882]].map(([x,y]) => [
        [side*x,.839,tail-.173,blue], [side*x,y,tail-.036,edge],
        [side*x,y,tail,trim], [side*x,y-.024,tail,black], [side*x,.83,tail-.046,shadow]
    ]))
}

function buildFront(body: Panels, lights: Panels, side: number, nose: number) {
    fascia(body, side, nose+.027, black, [0,.16,.476], [.402,.16,.476], [.523,.16,.194])
    for (const y of [.208,.259,.31,.361,.412]) {
        fascia(body, side, nose+.021, trim, [0,y,y+.013], [.556-y*.36,y,y+.013])
    }
    fascia(body, side, nose+.019, trim, [0,.117,.163], [.755,.117,.163])
    fascia(body, side, nose+.024, black, [.545,.21,.283], [.612,.21,.418], [.725,.21,.444])
    fascia(body, side, nose+.021, trim, [.406,.532,.541], [.65,.451,.585], [.745,.474,.591])
    fascia(lights, side, nose+.01, 0xe1ffff, [.431,.53,.539], [.724,.536,.571])
    fascia(lights, side, nose+.01, 0xc5efff, [.625,.476,.491], [.724,.478,.57])
    fascia(body, side, nose, chrome, [0,.507,.534], [.049,.565,.565])
}

function buildMirrors(body: Panels, side: number) {
    body.surface([
        [.76,.823,.919], [.895,.878,.905], [.924,.867,.95], [1.004,.873,.951], [1.039,.898,.939]
    ].map(([x,bottom,top]) => [
        [x*side, bottom,-.415,trim], [x*side,bottom,-.535,black],
        [x*side,top,-.56,blue], [x*side,top,-.415,edge], [x*side,bottom,-.415,trim]
    ]))
    fascia(body, side, -.414, chrome, [.928,.882,.937], [1.016,.894,.935])
}

export function createPanelPaint(material: T.MeshStandardMaterial) {
    const paint = new T.Color(-1, -1, -1)
    material.onBeforeCompile = shader => {
        shader.uniforms.panelPaint = { value: paint }
        shader.vertexShader = 'uniform vec3 panelPaint;\n' + shader.vertexShader.replace('#include <color_vertex>', `
            #include <color_vertex>
            if (panelPaint.r >= 0.0 && color.b > 0.3 && color.r < 0.1) {
                vColor.rgb = panelPaint * color.b;
            }
        `)
    }
    return (color?: number) => {
        if (color === undefined) paint.setRGB(-1, -1, -1)
        else paint.setHex(color)
    }
}

export function buildBody(): T.Group {
    const nose = -coupe.wheelbase / 2 - coupe.frontOverhang
    const tail = nose + coupe.length
    const body = new Panels()
    const lights = new Panels()
    for (const side of [-1, 1]) {
        buildFlank(body, side, nose, tail)
        buildCabin(body, side)
        buildFront(body, lights, side, nose)
        buildRear(body, lights, side, tail)
        buildMirrors(body, side)
    }

    const group = new T.Group()
    group.add(body.mesh(new T.MeshStandardMaterial({
        name: 'panels', vertexColors: true, side: T.DoubleSide, roughness: .29, metalness: .18
    })))
    group.add(lights.mesh(new T.MeshBasicMaterial({ vertexColors: true, side: T.DoubleSide })))
    return group
}

export function createBodyGroup(body: VehicleProfile['body'] = coupe) {
    const group = new T.Group()
    group.rotation.x = body.pose?.pitch ?? 0
    group.position.fromArray(bodyModelOffset(body))
    group.matrixAutoUpdate = false
    group.updateMatrix()
    return group
}
