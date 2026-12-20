export type WallDirection = { x: number, z: number }

export type WallSegment = {
    x: number
    z: number
    endX: number
    endZ: number
    length: number
    tx: number
    tz: number
    bottom: number
    top: number
    atStart: WallDirection[]
    atEnd: WallDirection[]
}

export interface Walls {
    near(x: number, z: number): readonly WallSegment[] | undefined
}

export type Box = { minX: number, maxX: number, minZ: number, maxZ: number }
export type Facade = { minX: number, maxX: number, z: number, height: number }
