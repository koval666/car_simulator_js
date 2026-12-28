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

local function enter(nextPhase)
    phase, since = nextPhase, elapsed
    ac.log(string.format('ReferencePilot %s %.3f s %.2f km/h %d rpm', phase, elapsed, car.speedKmh, math.floor(car.rpm)))
end

ac.log('ReferencePilot armed: ' .. scenario)
function script.update(dt)
    if sim.isOnlineRace or sim.isReplayActive or phase == 'done' then return end
    if sim.isInMainMenu then
        if phase == 'ready' then ac.tryToStart(true) end
        return
    end
    if not sim.isLive or dt <= 0 then return end
    if not controls then
        controls = ac.overrideCarControls(0)
        if not controls then return end
        enter('hold')
    end
    elapsed = elapsed + dt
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
        if car.speedKmh < 78 or elapsed - since > 25 then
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
