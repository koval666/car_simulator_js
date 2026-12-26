export const paints = {
    trackRed: { name: 'Track bRED', hex: 0xd51d30 },
    haloWhite: { name: 'Halo White', hex: 0xf1f1ec },
    steelSilver: { name: 'Steel Silver', hex: 0xa5adb4 },
    pavementGrey: { name: 'Pavement Grey', hex: 0x515963 },
    ravenBlack: { name: 'Raven Black', hex: 0x17191e },
    neptune: { name: 'Neptune', hex: 0x1487d4 }
} as const

export type PaintId = keyof typeof paints
export type DriverProfile = { nickname: string, color: PaintId }

export const botDrivers: readonly (DriverProfile & { pace: number })[] = [
    { nickname: 'Igor', color: 'neptune', pace: 1 },
    { nickname: 'Slava', color: 'trackRed', pace: .94 },
    { nickname: 'Nikita', color: 'haloWhite', pace: .87 }
]

export const botProfiles = botDrivers.map(({ nickname, color }) => ({ nickname: 'AI · ' + nickname, color }))

export function paintHex(id: PaintId): number {
    return paints[id].hex
}

export function isPaintId(value: unknown): value is PaintId {
    return typeof value === 'string' && Object.hasOwn(paints, value)
}

export const nicknameLimit = 20

export function validNickname(value: unknown): value is string {
    return typeof value === 'string' && value === value.trim() && [...value].length <= nicknameLimit
        && /[\p{L}\p{N}\p{P}\p{S}]/u.test(value) && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)
}
