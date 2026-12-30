export type Gate = [number, number, number, number]
export type Course = {
    gates: Gate[]
    corridor: number[]
    left: number[]
    right: number[]
    validSurfaces?: string[]
    pitLane?: number[]
}

export function supportsLapTiming(trackId: string) {
    return trackId !== 'bridge' && trackId !== 'parking'
}
