import type { Vector3 } from 'three'

export type SurfaceMaterial = 'asphalt' | 'curb' | 'grass' | 'gravel'

export interface Surface {
    heightAt(x: number, z: number): number
    contactAt(x: number, z: number, normal: Vector3): { material: SurfaceMaterial, friction: number } | undefined
}

export type SurfaceFriction = (x: number, z: number) => number
