import type { Vector3 } from 'three'

export type SurfaceMaterial = 'asphalt' | 'curb' | 'grass' | 'gravel'

export interface Surface {
    readonly staticContacts?: boolean
    maximumHeightIn?(minX: number, minZ: number, maxX: number, maxZ: number): number
    heightAt(x: number, z: number, referenceY?: number): number
    contactAt(x: number, z: number, normal: Vector3, referenceY?: number): { material: SurfaceMaterial, friction: number } | undefined
}

export type SurfaceFriction = (x: number, z: number) => number
