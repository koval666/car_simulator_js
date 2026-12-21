import { nowMs } from '../../src/simulation/clock'
import { GrDrive } from './grDrive'
import type { DriveCommand } from './grDriveTypes'

let drive: GrDrive | undefined

self.onmessage = ({ data }: MessageEvent<DriveCommand>) => {
    if (data.type === 'start') drive = new GrDrive(data.host, data.hz, output => self.postMessage(output))
    else drive?.command(data, nowMs())
}

setInterval(() => drive?.tick(nowMs()), 4)
