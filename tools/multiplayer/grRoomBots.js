const driverCount = 3

export function validBotRoster(roster, limit) {
    return roster === undefined || limit === 16 && Array.isArray(roster)
        && roster.length > 0 && roster.length <= driverCount && new Set(roster).size === roster.length
        && roster.every(index => Number.isInteger(index) && index >= 0 && index < driverCount)
}

export function maxBots(players, limit) {
    return Math.max(0, Math.min(limit, 5 - players))
}

export function assignBots(previous, occupants, botLimit) {
    const size = maxBots(occupants.filter(Boolean).length, botLimit)
    const seats = previous?.bots?.slice(0, size) ?? []
    for (let index = 0; index < size; index++) {
        if (seats[index] !== undefined && !occupants[seats[index]]) continue
        seats[index] = occupants.findLastIndex((value, peer) => !value && !seats.includes(peer))
    }
    return seats
}

export function validBots({ bots, occupants, botLimit }, roster) {
    return Number.isInteger(botLimit) && botLimit >= 0 && botLimit <= (roster?.length ?? 0)
        && Array.isArray(bots) && bots.length === maxBots(occupants.filter(Boolean).length, botLimit)
        && new Set(bots).size === bots.length
        && bots.every(peer => Number.isInteger(peer) && occupants[peer] === 0)
}
