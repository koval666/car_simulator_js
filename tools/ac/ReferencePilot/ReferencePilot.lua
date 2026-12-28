local sim = ac.getSim()
local config = ac.INIConfig.raceConfig()
local scenario = config:get('REFERENCE_DRIVE', 'SCENARIO', '')
if sim.isOnlineRace or sim.isReplayActive or ac.getTrackID() ~= 'ks_drag'
    or ac.getTrackLayout() ~= 'drag2000'
    or (scenario ~= 'brake' and scenario ~= 'coast') then return end

local car = ac.getCar(0)
local controls
local elapsed = 0
local phase = 'ready'
local since = 0
local peak = 0
local shift = 0
local endSpeed = math.clamp(config:get('REFERENCE_DRIVE', 'END_SPEED', 78), 55, 78)
local run = config:get('REFERENCE_DRIVE', 'RUN_ID', '')
local nextSample = 0
local pressure = config:get('REFERENCE_DRIVE', 'PRESSURE_PSI', 0)
local configured = false

local function prepareSetup()
    if pressure == 0 then return true end
    if not ac.isSetupAvailableToEdit() then return false end
    for _, corner in ipairs({'LF', 'RF', 'LR', 'RR'}) do
        local key = 'PRESSURE_' .. corner
        if ac.getSetupSpinnerValue(key) ~= pressure then
            ac.setSetupSpinnerValue(key, pressure)
            return false
        end
    end
    return true
end

local function recordForces()
    local state = ac.getCarPhysics(0)
    if not state or not state.isAvailable then return end
    local cd, cl = 0, 0
    for i = 0, #state.wings - 1 do
        local wing = state.wings[i]
        cd, cl = cd + wing.cd, cl + wing.cl
    end
    local row = {elapsed, phase, car.speedKmh, car.gear, car.rpm, car.mass, car.fuel,
        sim.windSpeedKmh, state.airDensity, #state.wings, cd, cl, car.drivetrainTorque,
        car.absInAction and 1 or 0, car.tractionControlInAction and 1 or 0,
        car.rideHeight[0], car.rideHeight[1], car.ballast, car.restrictor}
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
    end
    ac.log('ReferenceForces ' .. run .. ' ' .. table.concat(row, ','))
end

local function enter(nextPhase)
    phase, since = nextPhase, elapsed
    ac.log(string.format('ReferencePilot %s %.3f s %.2f km/h %d rpm', phase, elapsed, car.speedKmh, math.floor(car.rpm)))
end

ac.log('ReferencePilot armed: ' .. scenario)
function script.update(dt)
    if sim.isOnlineRace or sim.isReplayActive or phase == 'done' then return end
    if sim.isInMainMenu then
        if phase == 'ready' then
            configured = configured or prepareSetup()
            if configured then ac.tryToStart(true) end
        end
        return
    end
    if not sim.isLive or dt <= 0 then return end
    if not controls then
        controls = ac.overrideCarControls(0)
        if not controls then return end
        enter('hold')
    end
    elapsed = elapsed + dt
    if run ~= '' and elapsed >= nextSample then
        nextSample = elapsed + 0.05
        local ok, err = pcall(recordForces)
        if not ok then
            ac.log('ReferenceForces unavailable: ' .. tostring(err))
            run = ''
        end
    end
    peak = math.max(peak, car.speedKmh)
    controls.steer, controls.handbrake = 0, 0
    controls.gas, controls.brake, controls.clutch = 0, 0, 0
    if phase == 'hold' then
        controls.brake = 1
        if elapsed > 1 then enter('accelerate') end
    elseif phase == 'accelerate' then
        controls.gas = 1
        controls.clutch = math.min(1, (elapsed - since) / 1.5)
        if elapsed >= shift and (car.gear == 0 or (car.rpm > 6800 and car.gear < car.gearCount)) then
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
        if (car.speedKmh < 0.5 and elapsed - since > 2) or elapsed - since > 8 then
            enter('done')
            ac.shutdownAssettoCorsa()
        end
    end
end
