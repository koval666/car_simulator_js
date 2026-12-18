import * as T from 'three'

export function buildCabin() {
    const cabin = new T.Group()
    const graphite = new T.MeshStandardMaterial({ color: 0x171e26 })
    const metal = new T.MeshStandardMaterial({ color: 0x647080 })
    const rim = new T.Group()
    function panel(w: number, h: number, depth: number, x: number, y: number, z: number) {
        const mesh = new T.Mesh(new T.BoxGeometry(w,h,depth),graphite)
        mesh.position.set(x,y,z)
        cabin.add(mesh)
        return mesh
    }
    panel(1.75,.43,.55,0,.57,-.77)
    panel(1.65,.055,.7,0,.787,-.81).rotation.x = -.075
    for (const side of [-1,1]) {
        const pillar = panel(.07,1.42,.095,side*.73,1.07,-.55)
        pillar.rotation.x = .89
        pillar.rotation.z = side*.14
    }
    for (const side of [-1,1]) panel(.12,.5,1.35,side*.85,.535,-.18)
    const hood = panel(1.62,.055,1.07,0,.72,-1.55)
    hood.material = new T.MeshStandardMaterial({ color: 0x1274ef })
    hood.rotation.x = -.13
    rim.position.set(-.36,.725,-.37)
    rim.rotation.x = -.35
    rim.add(new T.Mesh(new T.TorusGeometry(.172,.018,12,64),graphite))
    const center = new T.Mesh(new T.CylinderGeometry(.063,.065,.05,24),graphite)
    center.rotation.x = Math.PI/2
    rim.add(center)
    for (const angle of [0,Math.PI,-Math.PI/2]) {
        const spoke = new T.Mesh(new T.BoxGeometry(.135,.03,.022),metal)
        spoke.position.set(.1*Math.cos(angle),.1*Math.sin(angle),0)
        spoke.rotation.z = angle
        rim.add(spoke)
    }
    const stripe = new T.Mesh(new T.BoxGeometry(.014,.038,.038),new T.MeshBasicMaterial({ color: 0xffb53e }))
    stripe.position.y = .172
    rim.add(stripe)
    cabin.add(rim)
    return { cabin, rim }
}
