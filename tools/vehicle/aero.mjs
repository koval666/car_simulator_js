import { rotateBodyVector } from '../../src/vehicle/profile.ts'

function readWing(section, centerShift, pitch) {
    const [x, y, z] = section.point('POSITION')
    const position = rotateBodyVector([-x, y, -z], pitch)
    const chord = section.number('CHORD')
    const span = section.number('SPAN')
    if (chord <= 0 || span <= 0) throw new Error('Проверьте размеры крыла ' + section.source)
    const liftGain = section.number('CL_GAIN')
    const dragGain = section.number('CD_GAIN')
    return {
        name: section.text('NAME'),
        area: chord * span,
        position: position.map((value, i) => value - centerShift[i]),
        angle: section.number('ANGLE'),
        drag: section.curve('LUT_AOA_CD', { allowConstant: true }).map(([angle, value]) => [angle, value * dragGain]),
        lift: section.curve('LUT_AOA_CL', { allowConstant: true }).map(([angle, value]) => [angle, value * liftGain]),
        heightDrag: section.text('LUT_GH_CD', '') ? section.curve('LUT_GH_CD') : undefined,
        heightLift: section.text('LUT_GH_CL', '') ? section.curve('LUT_GH_CL') : undefined,
        yawLiftGain: section.number('YAW_CL_GAIN', 0),
        controllers: []
    }
}

function readController(section) {
    const input = new Map([['BRAKE', 'brake'], ['SPEED_KMH', 'speed'], ['GAS', 'throttle']]).get(section.text('INPUT'))
    const operation = new Map([['ADD', 'add'], ['MULT', 'multiply']]).get(section.text('COMBINATOR'))
    if (!input || !operation) throw new Error('Неизвестный контроллер ' + section.source)
    const table = section.curve('LUT')
    return {
        input, operation,
        curve: input === 'speed' ? table.map(([speed, value]) => [speed / 3.6, value]) : table,
        filterTime: section.filterTime('FILTER'),
        minAngle: section.number('DOWN_LIMIT'),
        maxAngle: section.number('UP_LIMIT')
    }
}

export function readWings(ini, centerShift, pitch, staticAero) {
    const wings = ini.numbered('WING').map(section => readWing(section, centerShift, pitch))
    if (!wings.length) throw new Error('В aero.ini нет секций WING')
    if (staticAero) return wings
    for (const section of ini.numbered('DYNAMIC_CONTROLLER')) {
        const wing = wings[section.number('WING')]
        if (!wing) throw new Error('Неверный индекс крыла в ' + section.source)
        wing.controllers.push(readController(section))
    }
    return wings
}
