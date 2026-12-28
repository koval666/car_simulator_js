local sim = ac.getSim()
local config = ac.INIConfig.raceConfig()
local scenario = config:get('REFERENCE_DRIVE', 'SCENARIO', '')
local manual = scenario == 'manual'
local unloadGrip = scenario == 'settleUnloadGrip'
local settling = scenario == 'settle' or unloadGrip
local run = config:get('REFERENCE_DRIVE', 'RUN_ID', '')
local physicsMode = config:get('REFERENCE_DRIVE', 'PHYSICS_MODE', '')
if sim.isOnlineRace or sim.isReplayActive or run == '' then return end
if not manual and (ac.getTrackID() ~= 'ks_drag' or ac.getTrackLayout() ~= 'drag2000'
    or (scenario ~= 'brake' and scenario ~= 'coast' and scenario ~= 'steering' and not settling)) then return end

local car = ac.getCar(0)
local controls
local straight = scenario == 'brake' or scenario == 'coast'
local rollingTelemetry = scenario == 'coast' or settling
local rollingSample = 0
local startZ
local collisionCount = 0
local collisionRejected = false
local elapsed = 0
local phase = manual and 'manual' or 'ready'
local since = 0
local peak = 0
local shift = 0
local stoppedFor = 0
local rollDeadline = 0
local endSpeed = math.clamp(config:get('REFERENCE_DRIVE', 'END_SPEED', 78), 55, 78)
local nextSample = 0
local nextAudio = 0
local pressure = config:get('REFERENCE_DRIVE', 'PRESSURE_PSI', 0)
local compound = config:get('REFERENCE_DRIVE', 'COMPOUND', -1)
local fuel = config:get('REFERENCE_DRIVE', 'FUEL_LITRES', -1)
local ballast = config:get('REFERENCE_DRIVE', 'BALLAST_KG', -1)
local alignmentSpinner = config:get('REFERENCE_DRIVE', 'ALIGNMENT_SPINNER', '')
local alignmentValue = config:get('REFERENCE_DRIVE', 'ALIGNMENT_VALUE', 0)
local returnAlignment = config:get('REFERENCE_DRIVE', 'RETURN_ALIGNMENT', 0) == 1
local initialAlignment
local preparedAlignment
local pendingAlignment
local configured = false
local gripResetPending = false
local gripStartX, gripStartZ
local steeringSteps = {0, 0.05, 0.25, 0.5, 1, 0.5, 0.25, 0.05, 0, -0.05, -0.25, -0.5, -1, -0.5, -0.25, -0.05, 0}

ac.onCarCollision(0, function()
    if phase == 'ready' or phase == 'done' then return end
    collisionCount = collisionCount + 1
    collisionRejected = true
    nextSample = 0
end)

local function steeringCorrection(headingErrorDeg)
    if phase ~= 'accelerate' or peak >= 95 or car.steerLock <= 0 then return 0 end
    local gain = math.clamp((car.speedKmh - 8) / 12, 0, 1) * math.clamp((95 - car.speedKmh) / 15, 0, 1)
    return gain * math.clamp(-2.5 * headingErrorDeg / car.steerLock, -0.025, 0.025)
end

local function setSpinner(key, value)
    if ac.getSetupSpinnerValue(key, -1) == value then return true end
    if not ac.setSetupSpinnerValue(key, value) then
        ac.log('ReferencePilot cannot set ' .. key .. ' to ' .. value)
        phase = 'done'
        ac.shutdownAssettoCorsa()
    end
    return false
end

local function isAlignmentSpinner(name)
    return name:match('^CAMBER_[LR][FR]$') or name:match('^TOE_OUT_[LR][FR]$')
end

local function readAlignment(stage)
    local entries = {}
    for _, item in ipairs(ac.getSetupSpinners()) do
        if isAlignmentSpinner(item.name) then
            local current = ac.getSetupSpinnerValue(item.name, -2147483648)
            local row = {stage, item.name, current, item.min, item.max, item.step,
                item.displayMultiplier or '', item.readOnly and 1 or 0, item.defaultValue or '',
                item.showClicksMode or '', item.value}
            ac.log('ReferenceAlignment ' .. run .. ' ' .. table.concat(row, ','))
            entries[item.name] = {name = item.name, min = item.min, max = item.max, step = item.step,
                value = item.value, current = current, readOnly = item.readOnly}
        end
    end
    return entries
end

local function recordAlignment(stage)
    local ok, entries = pcall(readAlignment, stage)
    if ok then return entries end
    ac.log('ReferencePilot alignment unavailable: ' .. tostring(entries))
    return {}
end

local function rejectAlignment(reason)
    ac.log('ReferencePilot alignment rejected: ' .. reason)
    phase = 'done'
    ac.shutdownAssettoCorsa()
    return false
end

local function advanceAlignmentProbe()
    if not settling or not run:match('%-alignment$') or sim.carsCount ~= 1
        or config:get('SESSION_0', 'TYPE', 0) ~= 1 or not isAlignmentSpinner(alignmentSpinner) then
        return rejectAlignment('invalid session')
    end
    local item = preparedAlignment[alignmentSpinner]
    local original = initialAlignment[alignmentSpinner]
    if not item or not original or item.readOnly or original.value ~= item.value
        or original.current ~= original.value or item.current ~= item.value then
        return rejectAlignment('missing, read-only or changed spinner')
    end
    if not pendingAlignment then
        if alignmentValue == item.value or alignmentValue < item.min or alignmentValue > item.max
            or item.step <= 0 or (alignmentValue - item.min) % item.step ~= 0 then
            return rejectAlignment('invalid starting position or target')
        end
        pendingAlignment = {stage = 'applied', value = alignmentValue, frames = 1}
    else
        if ac.getSetupSpinnerValue(item.name, -2147483648) ~= pendingAlignment.value then
            if pendingAlignment.frames >= 120 then return rejectAlignment('position not confirmed') end
            pendingAlignment.frames = pendingAlignment.frames + 1
            return false
        end
        local snapshot = recordAlignment(pendingAlignment.stage)
        for name, previous in pairs(preparedAlignment) do
            local expected = name == item.name and pendingAlignment.value or previous.value
            if not snapshot[name] or snapshot[name].value ~= expected or snapshot[name].current ~= expected then
                return rejectAlignment('unexpected position of ' .. name)
            end
        end
        if not returnAlignment or pendingAlignment.stage == 'returned' then return true end
        pendingAlignment = {stage = 'returned', value = original.value, frames = 1}
    end
    if not ac.setSetupSpinnerValue(item.name, pendingAlignment.value) then
        return rejectAlignment('write failed')
    end
    return false
end

local function prepareDrivingSetup()
    if pressure == 0 and compound < 0 and fuel < 0 then return true end
    if compound >= 0 and not setSpinner('COMPOUND', compound) then return false end
    if fuel >= 0 and not setSpinner('FUEL', fuel) then return false end
    if pressure == 0 then return true end
    for _, corner in ipairs({'LF', 'RF', 'LR', 'RR'}) do
        if not setSpinner('PRESSURE_' .. corner, pressure) then return false end
    end
    return true
end

local function prepareSetup()
    if (alignmentSpinner ~= '' or pressure > 0 or compound >= 0 or fuel >= 0)
        and not ac.isSetupAvailableToEdit() then return false end
    initialAlignment = initialAlignment or recordAlignment('initial')
    if not preparedAlignment then
        if not prepareDrivingSetup() then return false end
        preparedAlignment = recordAlignment('prepared')
    end
    if alignmentSpinner == '' then return true end
    local ok, ready = pcall(advanceAlignmentProbe)
    if not ok then return rejectAlignment(tostring(ready)) end
    return ready
end

local function trySetBallast()
    if ballast == -1 then return true end
    if not configured or run == '' or config:get('SESSION_0', 'TYPE', 0) ~= 1
        or ballast < 0 or ballast > 200 or ballast % 1 ~= 0
        or not physics or not physics.allowed or not physics.allowed() or not physics.setCarBallast then
        ac.log('ReferencePilot cannot set ballast')
        return false
    end
    local ok, err = pcall(physics.setCarBallast, 0, ballast)
    if not ok then ac.log('ReferencePilot ballast failed: ' .. tostring(err)) end
    return ok
end

local function appendVector(row, vector)
    row[#row + 1] = vector and vector.x or ''
    row[#row + 1] = vector and vector.y or ''
    row[#row + 1] = vector and vector.z or ''
end

local function recordBalance()
    local row = {elapsed, car.timestamp, car.velocity.y, car.acceleration.y}
    appendVector(row, car.position)
    appendVector(row, car.transform.position)
    appendVector(row, car.look)
    appendVector(row, car.up)
    for i = 0, 3 do
        local wheel = car.wheels[i]
        appendVector(row, wheel.contactPoint)
        appendVector(row, wheel.contactNormal)
        appendVector(row, wheel.position)
        appendVector(row, wheel.outside)
        row[#row + 1] = wheel.velocity.y
        row[#row + 1] = wheel.tyreLoadedRadius
    end
    ac.log('ReferenceBalance ' .. run .. ' ' .. table.concat(row, ','))
end

local function recordRolling(state)
    rollingSample = rollingSample + 1
    local row = {elapsed, rollingSample, ac.getAirPressure(car.position), sim.ambientTemperature}
    for i = 0, 3 do
        local wheel = state.wheels[i]
        row[#row + 1] = wheel.feedbackTorque
        row[#row + 1] = wheel.shaftVelocity
        row[#row + 1] = wheel.shaftInertia
        row[#row + 1] = wheel.handbrakeTorque
        row[#row + 1] = wheel.electricTorque
        row[#row + 1] = car.wheels[i].angularSpeed
    end
    ac.log('ReferenceRolling ' .. run .. ' ' .. table.concat(row, ','))
end

local function recordForces(correction, headingErrorDeg, settleResult)
    local state = ac.getCarPhysics(0)
    if not state or not state.isAvailable then
        if phase == 'coast' or phase == 'roll' then
            ac.log('ReferenceRollingGap ' .. run .. ' ' .. phase .. ' ' .. elapsed)
        end
        if unloadGrip then error('Grip probe requires physics telemetry') end
        return
    end
    local cd, cl = 0, 0
    for i = 0, #state.wings - 1 do
        local wing = state.wings[i]
        cd, cl = cd + wing.cd, cl + wing.cl
    end
    local row = {elapsed, phase, car.speedKmh, car.gear, car.rpm, car.mass, car.fuel,
        sim.windSpeedKmh, state.airDensity, #state.wings, cd, cl, car.drivetrainTorque,
        car.absInAction and 1 or 0, car.tractionControlInAction and 1 or 0,
        car.rideHeight[0], car.rideHeight[1], car.ballast, car.restrictor, car.compoundIndex,
        car.tractionControlMode, car.absMode, car.isEngineLimiterOn and 1 or 0, car.gas, state.clutchState,
        car.steerLock, car.steer}
    for i = 0, 3 do
        local wheel = car.wheels[i]
        row[#row + 1] = wheel.load
        row[#row + 1] = wheel.fx
        row[#row + 1] = wheel.fy
        row[#row + 1] = wheel.toeIn
        row[#row + 1] = state.wheels[i].brakeTorque
        row[#row + 1] = wheel.surfaceDamping
        row[#row + 1] = wheel.tyreStaticPressure
        row[#row + 1] = wheel.tyrePressure
        row[#row + 1] = state.wheels[i].angularInertia
        row[#row + 1] = math.deg(math.atan2(wheel.look:dot(car.side), wheel.look:dot(car.look)))
        row[#row + 1] = wheel.camber
        row[#row + 1] = wheel.suspensionTravel
        row[#row + 1] = wheel.position.y - wheel.contactPoint.y
        local side = wheel.outside:dot(car.side)
        local sign = side < 0 and -1 or 1
        row[#row + 1] = math.deg(math.atan2(-sign * wheel.outside:dot(car.look), sign * side))
    end
    row[#row + 1] = car.extendedPhysics == nil and 'unknown' or (car.extendedPhysics and 1 or 0)
    row[#row + 1] = physicsMode
    row[#row + 1] = collisionCount
    row[#row + 1] = car.collisionDepth
    row[#row + 1] = collisionRejected and 1 or 0
    row[#row + 1] = correction
    row[#row + 1] = headingErrorDeg or ''
    row[#row + 1] = startZ and car.position.z - startZ or ''
    if settling then
        row[#row + 1] = car.brake
        row[#row + 1] = car.handbrake
        row[#row + 1] = car.isInPitlane and 1 or 0
        row[#row + 1] = car.isInPit and 1 or 0
        row[#row + 1] = sim.gravity
        row[#row + 1] = settleResult or 'running'
    end
    ac.log('ReferenceForces ' .. run .. ' ' .. table.concat(row, ','))
    if settling then recordBalance() end
    if rollingTelemetry then recordRolling(state) end
end

local function recordAudioParameters()
    local row = {elapsed, phase, car.rpm, car.gas}
    for _, event in ipairs({ac.CarAudioEventID.EngineInt, ac.CarAudioEventID.EngineExt}) do
        for _, key in ipairs({'rpms', 'throttle'}) do
            local value = ac.CarAudioTweak.getParameter(event, key)
            row[#row + 1] = value and value == value and value or ''
        end
    end
    ac.log('ReferenceAudio ' .. run .. ' ' .. table.concat(row, ','))
end

local function enter(nextPhase)
    phase, since = nextPhase, elapsed
    if settling then nextSample = 0 end
    ac.log(string.format('ReferencePilot %s %.3f s %.2f km/h %d rpm', phase, elapsed, car.speedKmh, math.floor(car.rpm)))
end

local function resetControls(correction)
    controls.steer, controls.handbrake = correction, 0
    controls.gas, controls.brake, controls.clutch = 0, 0, 0
end

local function atRest()
    if car.speedKmh >= 0.1 then return false end
    for i = 0, 3 do
        if math.abs(car.wheels[i].angularSpeed) >= 0.2 then return false end
    end
    return true
end

local function canUnloadGrip()
    return unloadGrip and configured and run ~= '' and config:get('SESSION_0', 'TYPE', 0) == 1
        and sim.carsCount == 1 and not sim.isOnlineRace and not sim.isReplayActive
        and not car.isInPit and not car.isInPitlane and physics and physics.allowed and physics.allowed()
        and physics.setGripDecrease and ac.Wheel and ac.Wheel.All
end

local function tryRestoreGrip()
    if not gripResetPending then return true end
    local ok, err = pcall(physics.setGripDecrease, 0, ac.Wheel.All, 0)
    gripResetPending = not ok
    if not ok then ac.log('ReferencePilot grip reset failed: ' .. tostring(err)) end
    return ok
end

local function tryStartGripProbe()
    if not canUnloadGrip() then
        ac.log('ReferencePilot grip probe unavailable')
        return false
    end
    gripStartX, gripStartZ = car.position.x, car.position.z
    gripResetPending = true
    local ok, err = pcall(physics.setGripDecrease, 0, ac.Wheel.All, 1)
    if not ok then
        ac.log('ReferencePilot grip decrease failed: ' .. tostring(err))
        return false
    end
    enter('gripOff')
    return true
end

local function advanceGripProbe()
    local dx, dz = car.position.x - gripStartX, car.position.z - gripStartZ
    if not canUnloadGrip() then return 'gripUnavailable' end
    if math.abs(car.speedKmh) > 1 or dx * dx + dz * dz > 0.25 then return 'gripDrift' end
    if phase == 'gripOff' and elapsed - since >= 30 then return 'restoreGrip' end
    if phase == 'gripRestored' and elapsed - since >= 3 then return 'gripProbeComplete' end
end

local function advanceSettle(dt)
    if collisionRejected then return 'collision' end
    if peak > 16 then return 'overspeed' end
    if phase == 'hold' then
        controls.brake = 1
        if car.gear ~= 0 then ac.switchToNeutralGear() end
        if elapsed >= 2 then enter('launch') end
    elseif phase == 'launch' then
        if elapsed - since > 10 then return 'launchTimeout' end
        if car.gear == 1 and car.speedKmh >= 11 then
            ac.switchToNeutralGear()
            enter('neutral')
        elseif car.gear == 1 then
            controls.gas = 0.45 * math.min(1, (elapsed - since) / 0.75)
            controls.clutch = math.min(1, (elapsed - since) / 1.5)
        elseif car.gear == 0 and elapsed >= shift then
            controls.gearUp = true
            shift = elapsed + 0.45
        end
    elseif phase == 'neutral' then
        if elapsed - since > 3 then return 'neutralTimeout' end
        if car.gear ~= 0 then
            ac.switchToNeutralGear()
        elseif car.gas < 0.05 then
            rollDeadline = elapsed + 60
            enter('roll')
        end
    elseif car.gear ~= 0 then
        return 'lostNeutral'
    elseif phase == 'gripOff' or phase == 'gripRestored' then
        return advanceGripProbe()
    elseif not atRest() then
        stoppedFor = 0
        if phase == 'rest' then enter('roll') end
        if elapsed >= rollDeadline then return 'stopTimeout' end
    elseif phase == 'roll' then
        stoppedFor = stoppedFor + dt
        if stoppedFor >= 1 then enter('rest') end
    elseif elapsed - since >= 6 then
        return 'stopped'
    end
end

ac.log('ReferencePilot armed: ' .. scenario)
local function updatePilot(dt)
    if sim.isOnlineRace or sim.isReplayActive or phase == 'done' then return end
    if not manual and sim.isInMainMenu then
        if phase == 'ready' then
            configured = configured or prepareSetup()
            if configured then ac.tryToStart(true) end
        end
        return
    end
    if (not manual and not sim.isLive) or dt <= 0 then return end
    if not manual and not controls then
        if alignmentSpinner ~= '' and not configured then
            rejectAlignment('session started before confirmation')
            return
        end
        controls = ac.overrideCarControls(0)
        if not controls then return end
        if not trySetBallast() then
            phase = 'done'
            ac.shutdownAssettoCorsa()
            return
        end
        if straight or settling then startZ = car.position.z end
        enter('hold')
    elseif manual and elapsed == 0 then
        recordAlignment('live')
    end
    elapsed = elapsed + dt
    peak = math.max(peak, car.speedKmh)
    if not collisionRejected and car.collisionDepth > 0 then
        collisionRejected = true
        nextSample = 0
    end
    local headingErrorDeg = (straight or settling) and math.deg(math.atan2(car.look.z, car.look.x)) or nil
    local correction = straight and steeringCorrection(headingErrorDeg) or 0
    local settleResult
    if settling then
        resetControls(0)
        settleResult = advanceSettle(dt)
        if settleResult then nextSample = 0 end
    end
    if not manual and run ~= '' and elapsed >= nextAudio then
        nextAudio = elapsed + 0.05
        local ok, err = pcall(recordAudioParameters)
        if not ok then
            ac.log('ReferenceAudio unavailable: ' .. tostring(err))
            nextAudio = math.huge
        end
    end
    if run ~= '' and elapsed >= nextSample then
        local everyFrame = phase == 'accelerate' or phase == 'coast' or phase == 'roll'
        nextSample = elapsed + (everyFrame and 0 or 0.05)
        local ok, err = pcall(recordForces, correction, headingErrorDeg, settleResult)
        if not ok then
            ac.log('ReferenceForces unavailable: ' .. tostring(err))
            run = ''
            if unloadGrip then settleResult = 'telemetryError' end
        end
    end
    if settleResult then
        if unloadGrip and settleResult == 'stopped' and tryStartGripProbe() then return end
        if unloadGrip then
            local restored = tryRestoreGrip()
            if settleResult == 'restoreGrip' and restored then
                enter('gripRestored')
                return
            end
        end
        enter('done')
        ac.shutdownAssettoCorsa()
    end
    if manual or settling then return end
    resetControls(correction)
    if scenario == 'steering' then
        controls.brake = 1
        local step = math.floor(elapsed / 1.5) + 1
        if step > #steeringSteps or peak > 2 then
            enter('done')
            ac.shutdownAssettoCorsa()
            return
        end
        controls.steer = steeringSteps[step]
        local label = 'steer' .. step
        if phase ~= label then enter(label) end
    elseif phase == 'hold' then
        controls.brake = 1
        if elapsed > 1 then enter('accelerate') end
    elseif phase == 'accelerate' then
        controls.gas = 1
        controls.clutch = math.min(1, (elapsed - since) / 1.5)
        local shiftRpm = car.rpmLimiter > 200 and math.min(6800, car.rpmLimiter - 200) or 6800
        if elapsed >= shift and (car.gear == 0 or (car.rpm > shiftRpm and car.gear < car.gearCount)) then
            controls.gearUp = true
            shift = elapsed + 0.45
        end
        if car.speedKmh >= 105 then enter(scenario)
        elseif elapsed > 22 or peak - car.speedKmh > 15 then enter('abort') end
    elseif phase == 'coast' then
        if car.gear ~= 0 then ac.switchToNeutralGear() end
        if car.speedKmh < endSpeed or elapsed - since > 65 then
            enter('brake')
        end
    else
        controls.brake = 1
        stoppedFor = car.speedKmh < 0.5 and stoppedFor + dt or 0
        if stoppedFor >= 1.2 or elapsed - since > 10 then
            enter('done')
            ac.shutdownAssettoCorsa()
        end
    end
end

if unloadGrip then
    ac.onRelease(tryRestoreGrip)
    function script.update(dt)
        if gripResetPending and (sim.isOnlineRace or sim.isReplayActive or sim.isInMainMenu or not sim.isLive) then
            tryRestoreGrip()
            enter('done')
            ac.shutdownAssettoCorsa()
            return
        end
        local ok, err = pcall(updatePilot, dt)
        if not ok then
            tryRestoreGrip()
            ac.log('ReferencePilot grip probe failed: ' .. tostring(err))
            phase = 'done'
            ac.shutdownAssettoCorsa()
        end
    end
else
    script.update = updatePilot
end
