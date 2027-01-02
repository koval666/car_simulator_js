export const headerBytes = 94
export const forwardBytes = headerBytes + 4

export function snapshotBytesFor(limit) {
    return headerBytes + 8 * (limit - 1)
}
