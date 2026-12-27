export const airDensity = 1.225

function dragFactor(speed: number, dragArea: number) {
    return 0.5 * airDensity * dragArea * speed
}

export function airDrag(speed: number, dragArea: number) {
    return dragFactor(speed, dragArea) * speed
}

export function addAirDrag(forces: Float64Array,
    velocity: Float64Array,
    dragArea: number,
    dragReduction: number) {

    const x = velocity[0], y = velocity[1], z = velocity[2]
    const speed = Math.sqrt(x * x + y * y + z * z)
    const scale = dragFactor(speed, dragArea) * (1 - dragReduction)
    forces[0] -= scale * x
    forces[1] -= scale * y
    forces[2] -= scale * z
}
