import type { AxleProfile, VehicleProfile } from './profile'

export function openWheelDimensions(body: VehicleProfile['body'], front: AxleProfile) {
    const { wheelbase, width, height, frontOverhang } = body
    const nose = -wheelbase / 2 - frontOverhang
    const wingFitsAhead = frontOverhang > front.tire.radius + front.tire.width / 2 + .21
    const wheelGap = (front.track - front.tire.width) / 2 - .06
    return {
        nose, tail: nose + body.length,
        wingHalfWidth: wingFitsAhead ? width / 2 : Math.min(width / 2, wheelGap),
        wingBottom: .11 * height,
        noseTop: .48 * height,
        intakeZ: .13 * wheelbase,
        rearWingHalfWidth: .315 * width,
        rearWingTop: .97 * height,
        cockpitHalfWidth: .14 * width,
        cockpitFrontZ: -.15 * wheelbase,
        cockpitFrontTop: .62 * height,
        cockpitRearZ: .08 * wheelbase,
        cockpitRearTop: .61 * height
    }
}
