export function smokeStrength(load: number, power: number) {
    if (load <= 0) return 0
    const onset = Math.min(23000, Math.max(10000, load * 4.5))
    if (power <= onset) return 0
    return Math.min(1, (power - onset) / (Math.min(40000, 2 * onset) - onset))
}
