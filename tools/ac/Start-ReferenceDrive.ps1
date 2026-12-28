param(
    [string]$Game = 'C:\Program Files (x86)\Steam\steamapps\common\assettocorsa',
    [string]$Car = 'tbb_toyota_gr86_premium',
    [string]$Track = 'ks_drag',
    [string]$Layout = 'drag2000',
    [ValidateSet('manual','brake','coast','steering','settle')][string]$Scenario = 'manual',
    [ValidateRange(10,3600)][int]$Seconds = 60,
    [ValidateRange(55,78)][int]$CoastEndKmh = 78,
    [ValidateRange(15,40)][int]$PressurePsi,
    [ValidateRange(-1,99)][int]$Compound = -1,
    [ValidateRange(-1,1000)][int]$FuelLitres = -1,
    [ValidateRange(0,200)][int]$BallastKg,
    [switch]$DisableTC,
    [switch]$NativePhysics,
    [switch]$SdkFormula,
    [switch]$UnloadGrip,
    [ValidateSet('CAMBER_LF','CAMBER_RF','CAMBER_LR','CAMBER_RR','TOE_OUT_LF','TOE_OUT_RF','TOE_OUT_LR','TOE_OUT_RR')]
    [string]$AlignmentSpinner,
    [int]$AlignmentValue,
    [switch]$ReturnAlignment
)

$ErrorActionPreference = 'Stop'
if ($UnloadGrip -and $Scenario -ne 'settle') { throw '-UnloadGrip requires -Scenario settle' }
$probeAlignment = $PSBoundParameters.ContainsKey('AlignmentSpinner')
if ($probeAlignment -ne $PSBoundParameters.ContainsKey('AlignmentValue') -or ($ReturnAlignment -and !$probeAlignment)) {
    throw 'Specify both -AlignmentSpinner and -AlignmentValue for an alignment probe'
}
if ($probeAlignment) {
    if ($Scenario -ne 'settle') { throw 'Alignment probes require -Scenario settle' }
    $AlignmentSpinner = $AlignmentSpinner.ToUpperInvariant()
}
$Game = (Resolve-Path -LiteralPath $Game).Path
$documents = Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Assetto Corsa'
$cfg = Join-Path $documents 'cfg'
$python = Join-Path $Game 'apps\python\ReferenceDrive'
$source = Join-Path $PSScriptRoot 'ReferenceDrive\ReferenceDrive.py'
$target = Join-Path $python 'ReferenceDrive.py'
$pilot = Join-Path $Game 'apps\lua\ReferencePilot'
$automatic = $Scenario -ne 'manual'
if ($Scenario -eq 'settle' -and !$PSBoundParameters.ContainsKey('Seconds')) {
    $Seconds = if ($UnloadGrip) { 134 } else { 110 }
}
$physicsMode = if ($NativePhysics) { 'native' } else { 'extended' }
$carPath = Join-Path $Game "content\cars\$Car"
$sourceCar = $carPath
if ($SdkFormula) {
    if ($PSBoundParameters.ContainsKey('Car')) { throw 'Do not combine -SdkFormula with -Car' }
    $Car = 'formula_k'
    $carPath = Join-Path $Game 'content\cars\formula_k'
    $sourceCar = Join-Path $Game 'sdk\dev\content\cars\formula_k'
    if (Get-Item -Force -LiteralPath $carPath -ErrorAction SilentlyContinue) { throw "Existing car at $carPath" }
}
$setBallast = $PSBoundParameters.ContainsKey('BallastKg')
$changedSetup = $PressurePsi -or $Compound -ge 0 -or $DisableTC -or $FuelLitres -ge 0 -or $setBallast -or $probeAlignment
if ($changedSetup -and !$automatic) { throw 'Setup changes require the automatic pilot' }
$pilotFiles = @('manifest.ini', 'ReferencePilot.lua')
$exe = Join-Path $Game 'acs.exe'
foreach ($value in @($Car, $Track, $Layout)) {
    if ($value -and $value -notmatch '^[a-zA-Z0-9_-]+$') { throw 'Invalid car, track or layout ID' }
}
if (!$Car -or !$Track) { throw 'Specify a car and a track' }
if (Get-Process -Name acs,acs_x86,AssettoCorsa -ErrorAction SilentlyContinue) { throw 'Assetto Corsa is already running' }
if (!(Get-Process -Name steam -ErrorAction SilentlyContinue)) { throw 'Start Steam first' }
if (Test-Path -LiteralPath $python) { throw "Existing app, refusing to replace $python" }
if ($automatic -and ($Track -ne 'ks_drag' -or $Layout -ne 'drag2000')) {
    throw 'The pilot requires ks_drag/drag2000'
}
if (!(Test-Path -LiteralPath "$Game\dwrite.dll")) { throw 'ReferenceDrive requires CSP' }
if (Test-Path -LiteralPath $pilot) { throw "Existing app, refusing to replace $pilot" }
$skin = Get-ChildItem -Directory -LiteralPath "$sourceCar\skins" | Sort-Object Name | Select-Object -First 1 -ExpandProperty Name
if (!$skin -or $skin -notmatch '^[a-zA-Z0-9_-]+$') { throw 'Missing or unsupported skin' }
foreach ($file in @($exe, $source, "$Game\content\tracks\$Track\$Layout\data\surfaces.ini")) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing $file" }
}
$runId = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
$pilotScenario = $Scenario
if ($UnloadGrip) {
    $pilotScenario = 'settleUnloadGrip'
    $runId += '-unload-grip'
}
if ($probeAlignment) { $runId += '-alignment' }
if ($UnloadGrip -or $probeAlignment) {
    $session = Join-Path $env:USERPROFILE "ReferenceDriveDiagnostics\$runId"
} else {
    $session = Join-Path $env:USERPROFILE "ReferenceDrive\$runId"
}
$backup = Join-Path $session 'original'
New-Item -ItemType Directory -Path $backup | Out-Null
$lastSetup = Join-Path $documents "setups\$Car\generic\last.ini"
$savedSetup = Join-Path $backup 'last.ini'
function Get-LastSetup {
    if (!(Test-Path -LiteralPath $lastSetup)) { return }
    $file = Get-Item -Force -LiteralPath $lastSetup
    if ($file.PSIsContainer -or $file.LinkType) { throw "Unexpected setup path: $lastSetup" }
    return $file
}
function Restore-LastSetup {
    $file = Get-LastSetup
    if ($file) {
        if ($hadSetup -and (Get-FileHash -LiteralPath $lastSetup).Hash -eq (Get-FileHash -LiteralPath $savedSetup).Hash) {
            return
        }
        $model = [regex]::Escape($Car)
        $matchesCar = [IO.File]::ReadAllText($lastSetup) -match "(?im)^\[CAR\]\s+MODEL=$model\s*$"
        if (!$matchesCar -or $file.LastWriteTimeUtc -lt $startedUtc -or
            $file.LastWriteTimeUtc -gt $process.ExitTime.ToUniversalTime() -or
            (!$hadSetup -and $file.CreationTimeUtc -lt $startedUtc)) {
            throw "Cannot attribute $lastSetup to this session"
        }
    }
    if ($hadSetup) {
        Copy-Item -LiteralPath $savedSetup -Destination $lastSetup -Force
    } elseif ($file) {
        Remove-Item -LiteralPath $lastSetup
    }
}
$temporary = @{}
function Set-SessionConfig([string]$Name, [string]$Text) {
    $path = Join-Path $cfg $Name
    Copy-Item -LiteralPath $path -Destination $backup
    $temporary[$Name] = $Text
    [IO.File]::WriteAllText($path, $Text, [Text.Encoding]::ASCII)
}
$extension = Join-Path $cfg 'extension'
$general = Join-Path $extension 'general.ini'
$savedGeneral = Join-Path $backup 'general.ini'
$physicsConfig = @{ createdDirectory = $false; written = $false }
function Get-PhysicsConfig([string]$Text, [int]$Enabled) {
    $lines = $Text -split '\r?\n'
    $section = -1
    $inside = $false
    $key = -1
    for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($lines[$i] -match '^\s*\[([^\]]+)\]') {
            $inside = $Matches[1].Trim() -eq 'PHYSICS_EXPERIMENTS'
            if ($inside) {
                if ($section -ge 0) { throw "Duplicate PHYSICS_EXPERIMENTS in $general" }
                $section = $i
            }
        } elseif ($inside -and $lines[$i] -match '^\s*EXTENDED_PHYSICS\s*=') {
            if ($key -ge 0) { throw "Duplicate EXTENDED_PHYSICS in $general" }
            $key = $i
        }
    }
    $entry = "EXTENDED_PHYSICS=$Enabled"
    if ($key -ge 0) {
        $lines[$key] = $entry
    } elseif ($section -ge 0) {
        $lines[$section] += [Environment]::NewLine + $entry
    } else {
        $lines += @('[PHYSICS_EXPERIMENTS]', $entry, '')
    }
    return $lines -join [Environment]::NewLine
}
function Set-SessionPhysics {
    if (!(Test-Path -LiteralPath $extension)) {
        New-Item -ItemType Directory -Path $extension | Out-Null
        $physicsConfig.createdDirectory = $true
    }
    if ((Get-Item -Force -LiteralPath $extension).LinkType) { throw "Unexpected link at $extension" }
    $text = ''
    $encoding = [Text.UTF8Encoding]::new($false, $true)
    $physicsConfig.existed = Test-Path -LiteralPath $general
    if ($physicsConfig.existed) {
        $file = Get-Item -Force -LiteralPath $general
        if ($file.PSIsContainer -or $file.LinkType) { throw "Unexpected config path: $general" }
        Copy-Item -LiteralPath $general -Destination $savedGeneral
        $text = [IO.File]::ReadAllText($savedGeneral, $encoding)
    }
    $updated = Get-PhysicsConfig $text ([int](!$NativePhysics))
    $pending = Join-Path $extension "ReferenceDrive-$runId.tmp"
    $stream = [IO.File]::Open($pending, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
    try {
        try {
            $bytes = $encoding.GetBytes($updated)
            $stream.Write($bytes, 0, $bytes.Length)
        } finally {
            $stream.Dispose()
        }
        $physicsConfig.hash = (Get-FileHash -LiteralPath $pending).Hash
        if ($physicsConfig.existed) {
            if ((Get-FileHash -LiteralPath $general).Hash -ne (Get-FileHash -LiteralPath $savedGeneral).Hash) {
                throw "Changed outside launcher: $general"
            }
            [IO.File]::Replace($pending, $general, [NullString]::Value)
        } else {
            [IO.File]::Move($pending, $general)
        }
        $physicsConfig.written = $true
    } finally {
        if (!$physicsConfig.written) { [IO.File]::Delete($pending) }
    }
}
function Restore-SessionPhysics {
    if ($physicsConfig.written) {
        $file = Get-Item -Force -LiteralPath $general
        if ($file.LinkType -or (Get-Item -Force -LiteralPath $extension).LinkType -or
            (Get-FileHash -LiteralPath $general).Hash -ne $physicsConfig.hash) {
            throw "Changed outside launcher: $general"
        }
        if ($physicsConfig.existed) {
            Copy-Item -LiteralPath $savedGeneral -Destination $general -Force
        } else {
            Remove-Item -LiteralPath $general
        }
    }
    if ($physicsConfig.createdDirectory -and !(Get-ChildItem -Force -LiteralPath $extension)) {
        [IO.Directory]::Delete($extension)
    }
}
function Get-ConfigEntries([string]$Text) {
    $section = ''
    foreach ($line in ($Text -split '\r?\n')) {
        if ($line -match '^\s*\[([^\]]+)\]\s*$') { $section = $Matches[1] }
        if ($line.Trim()) { "$section/$($line.Trim())" }
    }
}
$race = @"
[RACE]
TRACK=$Track
CONFIG_TRACK=$Layout
MODEL=$Car
MODEL_CONFIG=
CARS=1
AI_LEVEL=98
FIXED_SETUP=0
PENALTIES=0
[SESSION_0]
NAME=Practice
TYPE=1
DURATION_MINUTES=0
SPAWN_SET=PIT
[CAR_0]
MODEL=-
SKIN=$skin
DRIVER_NAME=ReferenceDrive
AI_LEVEL=98
SETUP=
[REMOTE]
ACTIVE=0
[REPLAY]
ACTIVE=0
[GHOST_CAR]
RECORDING=0
PLAYING=0
ENABLED=0
[LIGHTING]
SUN_ANGLE=0
TIME_MULT=1
[TEMPERATURE]
AMBIENT=22
ROAD=27
[WEATHER]
NAME=3_clear
[DYNAMIC_TRACK]
SESSION_START=100
SESSION_TRANSFER=100
RANDOMNESS=0
LAP_GAIN=1
[REFERENCE_DRIVE]
SCENARIO=$pilotScenario
PHYSICS_MODE=$physicsMode
RUN_ID=$runId
END_SPEED=$CoastEndKmh
PRESSURE_PSI=$PressurePsi
COMPOUND=$Compound
FUEL_LITRES=$FuelLitres
BALLAST_KG=$(if ($setBallast) { $BallastKg } else { -1 })
ALIGNMENT_SPINNER=$AlignmentSpinner
ALIGNMENT_VALUE=$AlignmentValue
RETURN_ALIGNMENT=$([int]$ReturnAlignment.IsPresent)
"@
$video = [IO.File]::ReadAllText("$cfg\video.ini")
$video = $video -replace '(?im)^(WIDTH|HEIGHT|FULLSCREEN|FPS_CAP_MS|VSYNC)=.*\n?', ''
$video = $video -replace '(?im)^\[VIDEO\]', ("[VIDEO]" + [Environment]::NewLine + (@('FULLSCREEN=0','WIDTH=960','HEIGHT=540','FPS_CAP_MS=16.666','VSYNC=0') -join [Environment]::NewLine))
$pythonIni = [IO.File]::ReadAllText("$cfg\python.ini")
if ($pythonIni -match '(?im)^\[REFERENCEDRIVE\]') { throw 'ReferenceDrive already configured' }
$replay = [IO.File]::ReadAllText("$cfg\replay.ini") -replace '(?im)^ENABLED=1\b','ENABLED=0'
$oldDirectory = $env:REFERENCE_DRIVE_DIRECTORY
$oldBytecode = $env:PYTHONDONTWRITEBYTECODE
$oldAppId = $env:SteamAppId
$created = $false
$pilotCreated = $false
$linked = $false
$process = $null
Write-Output "Session $session"
try {
    if ($SdkFormula) {
        New-Item -ItemType Junction -Path $carPath -Target $sourceCar | Out-Null
        $linked = $true
    }
    New-Item -ItemType Directory -Path $python | Out-Null
    $created = $true
    Copy-Item -LiteralPath $source -Destination $target
    New-Item -ItemType Directory -Path $pilot | Out-Null
    $pilotCreated = $true
    foreach ($file in $pilotFiles) {
        Copy-Item -LiteralPath "$PSScriptRoot\ReferencePilot\$file" -Destination $pilot
    }
    if ($automatic) {
        $assists = [IO.File]::ReadAllText("$cfg\assists.ini")
        $assists = $assists -replace '(?im)^(AUTO_SHIFTER|AUTO_BRAKE|STABILITY_CONTROL|FUEL_RATE|TYRE_WEAR|DAMAGE)=.*', '$1=0'
        $assists = $assists -replace '(?im)^AUTO_CLUTCH=.*', 'AUTO_CLUTCH=1'
        if ($DisableTC) {
            if ($assists -notmatch '(?im)^TRACTION_CONTROL=') { throw 'No traction control setting' }
            $assists = $assists -replace '(?im)^TRACTION_CONTROL=.*', 'TRACTION_CONTROL=0'
        }
        Set-SessionConfig 'assists.ini' $assists
    }
    Set-SessionConfig 'race.ini' $race
    Set-SessionConfig 'video.ini' $video
    Set-SessionConfig 'replay.ini' $replay
    Set-SessionConfig 'python.ini' (($pythonIni.TrimEnd(), '', '[REFERENCEDRIVE]', 'ACTIVE=1', '') -join [Environment]::NewLine)
    $env:REFERENCE_DRIVE_DIRECTORY = $session
    $env:PYTHONDONTWRITEBYTECODE = '1'
    $env:SteamAppId = '244210'
    $hadSetup = [bool](Get-LastSetup)
    if ($hadSetup) { Copy-Item -LiteralPath $lastSetup -Destination $savedSetup }
    Set-SessionPhysics
    $startedUtc = [DateTime]::UtcNow
    $process = Start-Process -FilePath $exe -WorkingDirectory $Game -PassThru -WindowStyle Hidden
    Write-Output "acs.exe PID $($process.Id)"
    $timedOut = !$process.WaitForExit($Seconds * 1000)
    if ($timedOut) {
        if (!$process.CloseMainWindow() -or !$process.WaitForExit(8000)) {
            $process.Kill()
            $process.WaitForExit()
        }
    }
    Write-Output "Exit $($process.ExitCode)"
} finally {
    $env:REFERENCE_DRIVE_DIRECTORY = $oldDirectory
    $env:PYTHONDONTWRITEBYTECODE = $oldBytecode
    $env:SteamAppId = $oldAppId
    $physicsError = $null
    try {
        Restore-SessionPhysics
    } catch {
        $physicsError = "Check $general and $backup. $_"
        Write-Warning $physicsError
    }
    $setupError = $null
    if ($process) {
        try {
            if (!$process.HasExited) { throw 'Assetto Corsa is still running' }
            Restore-LastSetup
        } catch {
            $setupError = "Check $lastSetup and $backup. $_"
            Write-Warning $setupError
        }
    }
    if ($linked) {
        try {
            $link = Get-Item -Force -LiteralPath $carPath
            if ($link.LinkType -eq 'Junction' -and $link.LinkTarget -eq $sourceCar) {
                [IO.Directory]::Delete($carPath)
            } else {
                Write-Warning "Changed outside launcher: $carPath"
            }
        } catch {
            Write-Warning "Check temporary junction at $carPath. $_"
        }
    }
    foreach ($name in $temporary.Keys) {
        $path = Join-Path $cfg $name
        $current = [IO.File]::ReadAllText($path)
        if ($current -ceq $temporary[$name] -or
            !(Compare-Object -CaseSensitive (Get-ConfigEntries $current) (Get-ConfigEntries $temporary[$name]))) {
            Copy-Item -LiteralPath "$backup\$name" -Destination $path -Force
        } else {
            Write-Warning "Changed outside launcher: $name. Original in $backup"
        }
    }
    if ($created -and (Test-Path -LiteralPath $target) -and (Get-FileHash $source).Hash -eq (Get-FileHash $target).Hash) {
        Remove-Item -LiteralPath $target
        if (!(Get-ChildItem -Force -LiteralPath $python)) { [IO.Directory]::Delete($python) }
    }
    if ($pilotCreated) {
        foreach ($file in $pilotFiles) {
            if ((Test-Path -LiteralPath "$pilot\$file") -and
                (Get-FileHash "$pilot\$file").Hash -eq (Get-FileHash "$PSScriptRoot\ReferencePilot\$file").Hash) {
                Remove-Item -LiteralPath "$pilot\$file"
            }
        }
        if (!(Get-ChildItem -Force -LiteralPath $pilot)) { [IO.Directory]::Delete($pilot) }
    }
}
$csv = Get-ChildItem -LiteralPath $session -Filter 'drive_*.csv' | Select-Object -First 1
if ($setupError) { throw $setupError }
if ($physicsError) { throw $physicsError }
if (!$csv) { throw "No telemetry, exit $($process.ExitCode). Check Steam and $documents\logs\log.txt" }
$samples = @(Import-Csv -LiteralPath $csv.FullName)
if (!$samples.Count) { throw "No samples in $($csv.FullName)" }
if ($samples[0].car -ne $Car -or $samples[0].track -ne $Track -or $samples[0].layout -ne $Layout) {
    throw "Unexpected car or track in $($csv.FullName)"
}
$peak = ($samples | ForEach-Object { [double]$_.SpeedKMH } | Measure-Object -Maximum).Maximum
Write-Output "$($csv.FullName), $($samples.Count) samples, peak $peak km/h"
function Join-ReferenceTelemetryRows($Forces,
    $Rows,
    [string[]]$Fields,
    [string]$Name,
    [switch]$CheckSequence) {

    if ($Rows.Count -ne $Forces.Count) {
        throw "Telemetry mismatch. Found $($Forces.Count) force and $($Rows.Count) $Name rows"
    }
    $previousTime = 0
    $number = 0.0
    for ($i = 0; $i -lt $Forces.Count; $i++) {
        $parts = $Rows[$i] -split ','
        $time = $parts[0]
        if ($time -cne ($Forces[$i] -split ',', 2)[0] -or $parts.Count -ne ($Fields.Count + 1)) {
            throw "Missing or misaligned $Name data at row $($i + 1)"
        }
        if ($CheckSequence -and $parts[1] -cne [string]($i + 1)) {
            throw "Unexpected $Name sample $($parts[1]) at row $($i + 1)"
        }
        foreach ($part in $parts) {
            if (![double]::TryParse($part, [Globalization.NumberStyles]::Float,
                [Globalization.CultureInfo]::InvariantCulture, [ref]$number) -or ![double]::IsFinite($number)) {
                throw "Invalid $Name number '$part' at row $($i + 1)"
            }
        }
        if ([double]$time -le $previousTime) { throw "Non-increasing $Name time at row $($i + 1)" }
        $previousTime = [double]$time
        $Forces[$i] + $Rows[$i].Substring($time.Length)
    }
}

function Export-AlignmentTelemetry([Collections.Generic.List[string]]$Rows) {
    if (!$Rows.Count) {
        if ($probeAlignment) { throw 'Missing alignment probe data. Check custom_shaders_patch.log' }
        Write-Warning 'No CAMBER or TOE_OUT spinners reported by CSP'
        return
    }
    $path = Join-Path $session 'alignment.csv'
    $Rows.Insert(0, 'stage,name,value,min,max,step,displayMultiplier,readOnly,defaultValue,showClicksMode,listedValue')
    [IO.File]::WriteAllLines($path, $Rows)
    if (!$probeAlignment) { return }

    $entries = @(Import-Csv -LiteralPath $path)
    $initial = @($entries | Where-Object { $_.stage -eq 'initial' -and $_.name -eq $AlignmentSpinner })
    if ($initial.Count -ne 1 -or !$initial[0].value -or [int]$initial[0].value -eq $AlignmentValue) {
        throw "Missing or unchanged initial position of $AlignmentSpinner in $path"
    }
    $positions = [ordered]@{ initial = $initial[0].value; prepared = $initial[0].value; applied = [string]$AlignmentValue }
    if ($ReturnAlignment) { $positions.returned = $initial[0].value }
    foreach ($stage in $positions.Keys) {
        $observed = @($entries | Where-Object { $_.stage -eq $stage -and $_.name -eq $AlignmentSpinner })
        if ($observed.Count -ne 1 -or $observed[0].value -cne $positions[$stage] -or
            $observed[0].listedValue -cne $positions[$stage]) {
            throw "Unconfirmed $stage position of $AlignmentSpinner in $path"
        }
    }
    Write-Host "Diagnostic only. $AlignmentSpinner positions $($positions.Values -join ' -> '). See $path"
}

function Export-ReferenceTelemetry {
    $log = Join-Path $documents 'logs\custom_shaders_patch.log'
    $columns = 'elapsed_s,phase,kmh,gear,rpm,mass,fuel,windKmh,airDensity,wings,cdArea,clArea,drivetrainTorque,abs,tc,rideFront,rideRear,ballast,restrictor,compound,tcMode,absMode,limiter,gas,clutchState,steerLock,steer' -split ','
    foreach ($wheel in 'FL','FR','RL','RR') {
        foreach ($field in 'load','fx','fy','toeIn','brakeTorque','surfaceDamping','staticPsi','dynamicPsi','angularInertia','heading','camber','travel','hubHeight','headingAxis') {
            $columns += "${field}_$wheel"
        }
    }
    $columns += @('extendedPhysics', 'physicsMode')
    $columns += @('collisionCount', 'collisionDepth', 'collisionRejected', 'steerCorrection', 'headingErrorDeg', 'lateralOffsetM')
    if ($Scenario -eq 'settle') {
        $columns += @('brake', 'handbrake', 'isInPitlane', 'isInPit', 'gravity', 'settleResult')
        $balance = [Collections.Generic.List[string]]::new()
    }
    $rollingTelemetry = $Scenario -in 'coast','settle'
    if ($rollingTelemetry) { $rolling = [Collections.Generic.List[string]]::new() }
    $audio = [Collections.Generic.List[string]]::new()
    $alignment = [Collections.Generic.List[string]]::new()
    $forces = @(
        if (Test-Path -LiteralPath $log) {
            foreach ($line in [IO.File]::ReadLines($log)) {
                if ($line -match "ReferenceForces $runId (.+)$" -and ($Matches[1] -split ',').Count -eq $columns.Count) {
                    $Matches[1]
                } elseif ($Scenario -eq 'settle' -and $line -match "ReferenceBalance $runId (.+)$") {
                    $balance.Add($Matches[1])
                } elseif ($rollingTelemetry -and $line -match "ReferenceRolling $runId (.+)$") {
                    $rolling.Add($Matches[1])
                } elseif ($rollingTelemetry -and $line -match "ReferenceRollingGap $runId (.+)$") {
                    throw "Missing physics telemetry at $($Matches[1]) s"
                } elseif ($line -match "ReferenceAudio $runId (.+)$" -and ($Matches[1] -split ',').Count -eq 8) {
                    $audio.Add($Matches[1])
                } elseif ($line -match "ReferenceAlignment $runId (.+)$") {
                    $alignment.Add($Matches[1].Trim())
                }
            }
        }
    )
    Export-AlignmentTelemetry $alignment
    if ($Scenario -eq 'settle') {
        $fields = @('physicsTimestampMs', 'carVelocityY', 'carAccGY')
        foreach ($vector in 'carPosition','transformPosition','carLook','carUp') {
            $fields += @("${vector}X", "${vector}Y", "${vector}Z")
        }
        foreach ($wheel in 'FL','FR','RL','RR') {
            foreach ($vector in 'contactPoint','contactNormal','hubPosition','outside') {
                $fields += @("${vector}X_$wheel", "${vector}Y_$wheel", "${vector}Z_$wheel")
            }
            $fields += @("hubVelocityY_$wheel", "tyreLoadedRadius_$wheel")
        }
        $forces = @(Join-ReferenceTelemetryRows $forces $balance $fields 'balance')
        $columns += $fields
    }
    if ($rollingTelemetry) {
        $fields = @('rollingSample', 'airPressureKPa', 'ambientTemperatureC')
        foreach ($wheel in 'FL','FR','RL','RR') {
            foreach ($field in 'feedbackTorque','shaftVelocity','shaftInertia','handbrakeTorque','electricTorque','angularSpeed') {
                $fields += "${field}_$wheel"
            }
        }
        $forces = @(Join-ReferenceTelemetryRows $forces $rolling $fields 'rolling' -CheckSequence)
        $columns += $fields
    }
    if ($audio.Count) {
        $audio.Insert(0, 'elapsed_s,phase,rpm,gas,intRpms,intThrottle,extRpms,extThrottle')
        [IO.File]::WriteAllLines("$session\audio-parameters.csv", $audio)
    }
    if ($forces.Count) {
        [IO.File]::WriteAllLines("$session\forces.csv", @(($columns -join ',')) + $forces)
        Import-Csv -LiteralPath "$session\forces.csv"
    } else {
        throw 'Cannot verify physics without CSP force samples. Check custom_shaders_patch.log'
    }
}
$forceSamples = @(Export-ReferenceTelemetry)
$last = $forceSamples[-1]
Write-Output "CSP forces: $($forceSamples.Count) samples, requested $physicsMode, extendedPhysics=$($last.extendedPhysics)"
if ($last.extendedPhysics -notin '0','1' -or ($forceSamples | Where-Object {
    $_.physicsMode -cne $physicsMode -or $_.extendedPhysics -cne $last.extendedPhysics
})) { throw 'Missing or inconsistent CSP physics markers in forces.csv' }
if (!$NativePhysics -and $last.extendedPhysics -ne '1') { throw 'CSP extended physics was not activated' }
if ($Scenario -ne 'manual' -and ($timedOut -or $process.ExitCode -ne 0)) {
    throw "Rejected $Scenario. Timeout: $timedOut, acs.exe exit: $($process.ExitCode). See $session"
}
if ($Scenario -in 'brake','coast','settle') {
    foreach ($sample in $forceSamples) {
        if (!$sample.collisionDepth -or !$sample.steerCorrection -or !$sample.headingErrorDeg -or !$sample.lateralOffsetM) {
            throw 'Missing collision or direction data in forces.csv'
        }
        if ($sample.collisionRejected -ne '0' -or $sample.collisionCount -ne '0' -or [double]$sample.collisionDepth -gt 0) {
            throw "Rejected $Scenario at $($sample.elapsed_s) s. Collision count $($sample.collisionCount), depth $($sample.collisionDepth) m. See forces.csv"
        }
        $correction = [Math]::Abs([double]$sample.steerCorrection)
        if ($correction -gt 0.025 -or ($correction -gt 0 -and ($sample.phase -ne 'accelerate' -or [double]$sample.kmh -ge 95))) {
            throw "Unexpected steering correction at $($sample.elapsed_s) s in forces.csv"
        }
        if ($sample.phase -eq 'coast' -and [double]$sample.steer -ne 0) {
            throw "Coast requires centred steering at $($sample.elapsed_s) s in forces.csv"
        }
    }
    if ($Scenario -ne 'settle' -and ($last.phase -ne 'brake' -or [double]$last.kmh -gt 1)) {
        throw 'Collision monitoring ended before the final stop. See forces.csv'
    }
}
if ($automatic) {
    if ($changedSetup) {
        if ($setBallast) {
            $settled = @($forceSamples | Where-Object { [double]$_.elapsed_s -ge 0.5 })
            if (!$settled.Count -or ($settled | Where-Object {
                [string]::IsNullOrWhiteSpace($_.ballast) -or !([Math]::Abs([double]$_.ballast - $BallastKg) -le 0.01)
            })) { throw "Unexpected ballast, expected $BallastKg kg" }
        }
        if ($Compound -ge 0 -and [int]$last.compound -ne $Compound) { throw 'Unexpected tyre compound' }
        if ($FuelLitres -ge 0 -and [Math]::Abs([double]$last.fuel - $FuelLitres) -gt 0.01) {
            throw 'Unexpected fuel level'
        }
        if ($DisableTC -and ($forceSamples | Where-Object { [int]$_.tcMode -or [int]$_.tc })) {
            throw 'Traction control was not disabled'
        }
        if ($PressurePsi) {
            foreach ($wheel in 'FL','FR','RL','RR') {
                if ([Math]::Abs([double]$last."staticPsi_$wheel" - $PressurePsi) -gt 0.01) {
                    throw "Unexpected static pressure on $wheel"
                }
            }
        }
    }
    if ($Scenario -eq 'settle') {
        if ($last.settleResult -eq 'stopTimeout') {
            throw "Natural stop not reached within 60 s. Last speed $($last.kmh) km/h. See forces.csv"
        }
        $expectedResult = if ($UnloadGrip) { 'gripProbeComplete' } else { 'stopped' }
        if ($last.settleResult -ne $expectedResult) {
            throw "Settle incomplete in phase $($last.phase) ($($last.settleResult)). See forces.csv"
        }
        if ($peak -lt 10 -or $peak -gt 16 -or $forceSamples.phase -notcontains 'roll') {
            throw 'Missing low-speed launch or free roll in settle'
        }
        $restStart = $null
        $restEnd = $null
        $gripOffEnd = $null
        foreach ($sample in $forceSamples) {
            if (!$sample.steer -or [double]$sample.steer -ne 0 -or [double]$sample.steerCorrection -ne 0) {
                throw "Settle requires centred steering at $($sample.elapsed_s) s"
            }
            if ($sample.phase -in 'roll','rest','gripOff','gripRestored') {
                if (!$sample.gear -or !$sample.gas -or !$sample.brake -or !$sample.handbrake -or
                    [int]$sample.gear -ne 0 -or [double]$sample.gas -ge 0.05 -or
                    [double]$sample.brake -ne 0 -or [double]$sample.handbrake -ne 0) {
                    throw "Settle requires neutral and released pedals at $($sample.elapsed_s) s"
                }
            }
            if ($UnloadGrip -and $null -ne $restEnd) {
                $expectedPhase = if ($null -eq $gripOffEnd) { 'gripOff' } else { 'gripRestored' }
                if ($sample.phase -ne $expectedPhase -or [Math]::Abs([double]$sample.kmh) -gt 1 -or
                    $sample.isInPitlane -ne '0' -or $sample.isInPit -ne '0') {
                    throw "Invalid grip probe at $($sample.elapsed_s) s. See forces.csv"
                }
                if ($sample.settleResult -eq 'restoreGrip') { $gripOffEnd = [double]$sample.elapsed_s }
                continue
            }
            if ($sample.phase -ne 'rest' -or [double]$sample.kmh -ge 0.1) {
                $restStart = $null
            } elseif ($null -eq $restStart) {
                $restStart = [double]$sample.elapsed_s
            }
            if ($sample.phase -eq 'rest' -and $sample.settleResult -eq 'stopped') {
                $restEnd = [double]$sample.elapsed_s
            }
        }
        if ($null -eq $restStart -or $null -eq $restEnd -or $restEnd - $restStart -lt 5) {
            throw 'Incomplete rest window after free roll. See forces.csv'
        }
        if ($UnloadGrip) {
            if ($null -eq $gripOffEnd -or $gripOffEnd - $restEnd -lt 29.99 -or
                [double]$last.elapsed_s - $gripOffEnd -lt 2.99 -or $last.phase -ne 'gripRestored') {
                throw 'Incomplete grip probe or missing restoration window. See forces.csv'
            }
            Write-Output "Diagnostic only. Grip decrease requested at $restEnd s and reset at $gripOffEnd s. Check wheel forces in $session\forces.csv."
        }
        Write-Output "Natural stop recorded. Rest window begins at $restStart s in forces.csv"
        return
    }
    if ($Scenario -eq 'steering') {
        if ($peak -gt 2) { throw 'Invalid stationary steering run' }
        $range = $forceSamples | ForEach-Object { [double]$_.steer } | Measure-Object -Minimum -Maximum
        $lock = [double]$last.steerLock
        if ($last.phase -ne 'steer17' -or $lock -le 0 -or [Math]::Abs([double]$last.steer) -gt 1 -or
            $range.Minimum -gt -0.95 * $lock -or $range.Maximum -lt 0.95 * $lock) {
            throw 'Incomplete steering range or no return to centre'
        }
        return
    }
    $reachedSpeed = $false
    $coasting = $false
    $braking = $false
    foreach ($sample in $samples) {
        if (!$sample.SpeedKMH -or !$sample.Brake -or !$sample.Gas -or !$sample.Clutch -or !$sample.Gear) {
            throw "Missing telemetry in $($csv.FullName)"
        }
        if ($braking) { continue }
        $speed = [double]$sample.SpeedKMH
        if (!$reachedSpeed) {
            $reachedSpeed = $speed -ge 105
            continue
        }
        if ($Scenario -eq 'coast' -and $speed -ge ($CoastEndKmh + 2) -and $speed -le 100) {
            if ([double]$sample.Gas -ge 0.05 -or [double]$sample.Brake -ge 0.05 -or [int]$sample.Gear -ne 1) {
                throw 'Coast requires neutral and released pedals throughout the measured interval'
            }
            $coasting = $true
        }
        if ([double]$sample.Brake -gt 0.9) {
            if (($Scenario -eq 'brake' -and $speed -lt 95) -or
                ($Scenario -eq 'coast' -and [Math]::Abs($speed - $CoastEndKmh) -gt 2)) {
                throw "Unexpected brake onset at $speed km/h"
            }
            $braking = $true
        }
    }
    if (!$braking -or (($Scenario -eq 'coast') -ne $coasting) -or [double]$samples[-1].SpeedKMH -gt 1) {
        throw 'Incomplete run. Check ReferencePilot in custom_shaders_patch.log'
    }
}
