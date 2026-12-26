import { botDrivers } from '../../src/profile'
import { botCount } from '../../src/multiplayer/groupTypes'

export const botProfiles = botDrivers.map(({ nickname, color }) => ({ nickname: 'AI · ' + nickname, color }))

function count(occupants) {
    return botCount(occupants.filter(Boolean).length)
}

export function assignBots(previous, occupants) {
    const size = count(occupants)
    const seats = previous?.bots?.slice(0, size) ?? []
    for (let index = 0; index < size; index++) {
        if (seats[index] !== undefined && !occupants[seats[index]]) continue
        seats[index] = occupants.findLastIndex((value, peer) => !value && !seats.includes(peer))
    }
    return seats
}

export function validBots({ bots, occupants }) {
    return Array.isArray(bots) && bots.length === count(occupants)
        && new Set(bots).size === bots.length
        && bots.every(peer => Number.isInteger(peer) && occupants[peer] === 0)
}
