function availablePit(pits, pitCount) {
    const counts = new Map()
    for (const [, pit] of pits) counts.set(pit, (counts.get(pit) ?? 0) + 1)
    for (let pit = 0; pit < pitCount; ++pit) {
        if (!counts.has(pit)) return pit
    }

    const minimum = Math.min(...counts.values())
    return pits.find(([, pit]) => counts.get(pit) === minimum)[1]
}

export function assignPits(previous, occupants, pitCount) {
    const pits = previous?.pits.filter(([slot]) => occupants[slot] === previous.occupants[slot]) ?? []
    for (const [slot, occupant] of occupants.entries()) {
        if (!occupant || occupant === previous?.occupants[slot]) continue
        pits.push([slot, availablePit(pits, pitCount)])
    }
    return pits
}

export function validPits(previous, { occupants, pits }, pitCount) {
    if (!Array.isArray(pits) || pits.length !== occupants.filter(Boolean).length) return false
    const seen = new Set()
    for (const entry of pits) {
        if (!Array.isArray(entry) || entry.length !== 2) return false
        const [slot, pit] = entry
        if (!Number.isInteger(slot) || !occupants[slot] || seen.has(slot)
            || !Number.isInteger(pit) || pit < 0 || pit >= pitCount) return false
        seen.add(slot)
    }
    if (pitCount >= occupants.length && new Set(pits.map(([, pit]) => pit)).size !== pits.length) return false
    return !previous || previous.pits.every(([slot, pit]) => occupants[slot] !== previous.occupants[slot]
        || pits.some(([peer, assigned]) => peer === slot && assigned === pit))
}
