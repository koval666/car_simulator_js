param(
    [string]$Game = 'C:\Program Files (x86)\Steam\steamapps\common\assettocorsa',
    [string]$Car = 'tbb_toyota_gr86_premium',
    [string]$Track = 'ks_drag',
    [string]$Layout = 'drag2000',
    [ValidateSet('manual','brake','coast','steering')][string]$Scenario = 'manual',
    [ValidateRange(10,3600)][int]$Seconds = 60,
    [ValidateRange(55,78)][int]$CoastEndKmh = 78,
    [ValidateRange(15,40)][int]$PressurePsi,
    [ValidateRange(-1,99)][int]$Compound = -1,
    [ValidateRange(-1,1000)][int]$FuelLitres = -1,
    [ValidateRange(0,200)][int]$BallastKg,
    [switch]$DisableTC,
    [switch]$SdkFormula
)

$ErrorActionPreference = 'Stop'
$Game = (Resolve-Path -LiteralPath $Game).Path
$documents = Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Assetto Corsa'
$cfg = Join-Path $documents 'cfg'
$python = Join-Path $Game 'apps\python\ReferenceDrive'
$source = Join-Path $PSScriptRoot 'ReferenceDrive\ReferenceDrive.py'
$target = Join-Path $python 'ReferenceDrive.py'
$pilot = Join-Path $Game 'apps\lua\ReferencePilot'
$automatic = $Scenario -ne 'manual'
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
$changedSetup = $PressurePsi -or $Compound -ge 0 -or $DisableTC -or $FuelLitres -ge 0 -or $setBallast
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
if ($automatic) {
    if ($Track -ne 'ks_drag' -or $Layout -ne 'drag2000') { throw 'The pilot requires ks_drag/drag2000' }
    if (!(Test-Path -LiteralPath "$Game\dwrite.dll")) { throw 'The pilot requires CSP' }
    if (Test-Path -LiteralPath $pilot) { throw "Existing app, refusing to replace $pilot" }
}
$skin = Get-ChildItem -Directory -LiteralPath "$sourceCar\skins" | Sort-Object Name | Select-Object -First 1 -ExpandProperty Name
if (!$skin -or $skin -notmatch '^[a-zA-Z0-9_-]+$') { throw 'Missing or unsupported skin' }
foreach ($file in @($exe, $source, "$Game\content\tracks\$Track\$Layout\data\surfaces.ini")) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing $file" }
}
$runId = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
$session = Join-Path $env:USERPROFILE "ReferenceDrive\$runId"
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
SCENARIO=$Scenario
RUN_ID=$runId
END_SPEED=$CoastEndKmh
PRESSURE_PSI=$PressurePsi
COMPOUND=$Compound
FUEL_LITRES=$FuelLitres
BALLAST_KG=$(if ($setBallast) { $BallastKg } else { -1 })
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
    if ($automatic) {
        New-Item -ItemType Directory -Path $pilot | Out-Null
        $pilotCreated = $true
        foreach ($file in $pilotFiles) {
            Copy-Item -LiteralPath "$PSScriptRoot\ReferencePilot\$file" -Destination $pilot
        }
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
    $startedUtc = [DateTime]::UtcNow
    $process = Start-Process -FilePath $exe -WorkingDirectory $Game -PassThru -WindowStyle Hidden
    Write-Output "acs.exe PID $($process.Id)"
    if (!$process.WaitForExit($Seconds * 1000)) {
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
if (!$csv) { throw "No telemetry, exit $($process.ExitCode). Check Steam and $documents\logs\log.txt" }
$samples = @(Import-Csv -LiteralPath $csv.FullName)
if (!$samples.Count) { throw "No samples in $($csv.FullName)" }
if ($samples[0].car -ne $Car -or $samples[0].track -ne $Track -or $samples[0].layout -ne $Layout) {
    throw "Unexpected car or track in $($csv.FullName)"
}
$peak = ($samples | ForEach-Object { [double]$_.SpeedKMH } | Measure-Object -Maximum).Maximum
Write-Output "$($csv.FullName), $($samples.Count) samples, peak $peak km/h"
if ($automatic) {
    $log = Join-Path $documents 'logs\custom_shaders_patch.log'
    $columns = 'elapsed_s,phase,kmh,gear,rpm,mass,fuel,windKmh,airDensity,wings,cdArea,clArea,drivetrainTorque,abs,tc,rideFront,rideRear,ballast,restrictor,compound,tcMode,absMode,limiter,gas,clutchState,steerLock,steer' -split ','
    foreach ($wheel in 'FL','FR','RL','RR') {
        foreach ($field in 'load','fx','fy','toeIn','brakeTorque','surfaceDamping','staticPsi','dynamicPsi','angularInertia','heading','camber','travel','hubHeight','headingAxis') {
            $columns += "${field}_$wheel"
        }
    }
    $audio = [Collections.Generic.List[string]]::new()
    $forces = @(
        if (Test-Path -LiteralPath $log) {
            foreach ($line in [IO.File]::ReadLines($log)) {
                if ($line -match "ReferenceForces $runId (.+)$" -and ($Matches[1] -split ',').Count -eq $columns.Count) {
                    $Matches[1]
                } elseif ($line -match "ReferenceAudio $runId (.+)$" -and ($Matches[1] -split ',').Count -eq 8) {
                    $audio.Add($Matches[1])
                }
            }
        }
    )
    if ($audio.Count) {
        $audio.Insert(0, 'elapsed_s,phase,rpm,gas,intRpms,intThrottle,extRpms,extThrottle')
        [IO.File]::WriteAllLines("$session\audio-parameters.csv", $audio)
    }
    if ($forces.Count) {
        [IO.File]::WriteAllLines("$session\forces.csv", @(($columns -join ',')) + $forces)
        Write-Output "CSP forces: $($forces.Count) samples"
        $forceSamples = @(Import-Csv -LiteralPath "$session\forces.csv")
        $last = $forceSamples[-1]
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
    } else {
        if ($changedSetup) { throw 'Cannot verify setup without CSP telemetry' }
        Write-Warning 'No CSP force samples. Check custom_shaders_patch.log'
    }
    if ($Scenario -eq 'steering') {
        if (!$forces.Count -or $peak -gt 2) { throw 'Invalid stationary steering run' }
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
