[CmdletBinding()]
param(
  [string[]]$ExtensionId = @()
)

$ErrorActionPreference = 'Stop'

$HostName = 'com.freevideodownloader.companion'
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoDir = Split-Path -Parent $ScriptDir
$BinDir = Join-Path $ScriptDir 'bin'
$HostMjsPath = Join-Path $ScriptDir 'host.mjs'
$HostCmdPath = Join-Path $ScriptDir 'host.cmd'
$ManifestPath = Join-Path $ScriptDir "$HostName.json"
$Utf8NoBom = New-Object System.Text.UTF8Encoding $false

function Write-Utf8NoBom {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][string]$Content
  )
  [System.IO.File]::WriteAllText($Path, $Content, $Utf8NoBom)
}

function Normalize-FsPath {
  param([string]$InputPath)
  if ([string]::IsNullOrWhiteSpace($InputPath)) { return '' }
  try {
    return ([System.IO.Path]::GetFullPath($InputPath)).TrimEnd('\', '/').ToLowerInvariant()
  } catch {
    return $InputPath.Trim().TrimEnd('\', '/').ToLowerInvariant()
  }
}

function Resolve-NodePath {
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($cmd -and (Test-Path $cmd.Source)) {
    return $cmd.Source
  }
  $cmd2 = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd2 -and (Test-Path $cmd2.Source)) {
    return $cmd2.Source
  }
  $fallbacks = @(
    (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe')
  )
  foreach ($p in $fallbacks) {
    if ($p -and (Test-Path $p)) { return $p }
  }
  throw 'Node.js (node.exe) was not found. Please install Node.js 18+ and re-run this installer.'
}

function Find-MediaBinary {
  param([string]$ExeName)
  $localCandidate = Join-Path $BinDir $ExeName
  if (Test-Path $localCandidate) {
    return (Resolve-Path $localCandidate).Path
  }
  $cmd = Get-Command $ExeName -ErrorAction SilentlyContinue
  if ($cmd -and (Test-Path $cmd.Source)) {
    return $cmd.Source
  }
  return $null
}

function Install-StaticFfmpeg {
  if (-not (Test-Path $BinDir)) {
    New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
  }

  $tempRoot = if (Test-Path 'D:\DevTools') { 'D:\DevTools\temp' } else { $env:TEMP }
  if (-not (Test-Path $tempRoot)) {
    New-Item -ItemType Directory -Path $tempRoot -Force | Out-Null
  }

  $zipPath = Join-Path $tempRoot ("fvd-ffmpeg-" + [Guid]::NewGuid().ToString('N') + ".zip")
  $urls = @(
    'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip',
    'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip'
  )

  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $downloaded = $false

  foreach ($url in $urls) {
    try {
      Write-Host "Downloading static FFmpeg build from $url ..."
      Invoke-WebRequest -Uri $url -OutFile $zipPath -UseBasicParsing
      if ((Test-Path $zipPath) -and ((Get-Item $zipPath).Length -gt 5MB)) {
        $downloaded = $true
        break
      }
    } catch {
      Write-Warning "Download failed from $url : $($_.Exception.Message)"
      if (Test-Path $zipPath) { Remove-Item $zipPath -Force -ErrorAction SilentlyContinue }
    }
  }

  if (-not $downloaded) {
    throw 'Could not download static FFmpeg build. Place ffmpeg.exe and ffprobe.exe in native-host\bin\ manually and re-run.'
  }

  try {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
    try {
      $targets = @('ffmpeg.exe', 'ffprobe.exe')
      foreach ($exeName in $targets) {
        $entry = $archive.Entries | Where-Object {
          $_.Name -ieq $exeName -and $_.FullName -match '(?i)(^|[/\\])bin[/\\]'
        } | Select-Object -First 1
        if (-not $entry) {
          $entry = $archive.Entries | Where-Object { $_.Name -ieq $exeName } | Select-Object -First 1
        }
        if (-not $entry) {
          throw "Archive did not contain $exeName."
        }
        $destPath = Join-Path $BinDir $exeName
        Write-Host "Extracting $exeName -> $destPath"
        [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $destPath, $true)
      }
    } finally {
      $archive.Dispose()
    }
  } finally {
    if (Test-Path $zipPath) {
      Remove-Item $zipPath -Force -ErrorAction SilentlyContinue
    }
  }
}

function Clean-ExtensionId {
  param([string]$Raw)
  if ([string]::IsNullOrWhiteSpace($Raw)) { return $null }
  $v = $Raw.Trim()
  $v = $v -replace '^chrome-extension://', ''
  $v = $v.TrimEnd('/').ToLowerInvariant()
  if ($v -match '^[a-p]{32}$') {
    return $v
  }
  return $null
}

function Find-UnpackedExtensionIds {
  param([string]$TargetRepoDir)

  $normalizedRepo = Normalize-FsPath $TargetRepoDir
  $found = New-Object System.Collections.Generic.HashSet[string]

  $browserRoots = @(
    @{ Name = 'Edge'; Path = (Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\User Data') },
    @{ Name = 'Chrome'; Path = (Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data') }
  )

  foreach ($browser in $browserRoots) {
    if (-not (Test-Path $browser.Path)) { continue }

    $profileDirs = @()
    try {
      $profileDirs = Get-ChildItem -Path $browser.Path -Directory -ErrorAction SilentlyContinue | Where-Object {
        $_.Name -eq 'Default' -or $_.Name -like 'Profile *'
      }
    } catch {
      continue
    }

    foreach ($prof in $profileDirs) {
      foreach ($prefName in @('Preferences', 'Secure Preferences')) {
        $prefPath = Join-Path $prof.FullName $prefName
        if (-not (Test-Path $prefPath)) { continue }

        try {
          $raw = [System.IO.File]::ReadAllText($prefPath, [System.Text.Encoding]::UTF8)
          $json = $raw | ConvertFrom-Json
          $settings = $json.extensions.settings
          if (-not $settings) { continue }

          foreach ($prop in $settings.PSObject.Properties) {
            $extId = $prop.Name
            $entry = $prop.Value
            if (-not $entry -or -not $entry.path) { continue }
            if ((Normalize-FsPath $entry.path) -eq $normalizedRepo) {
              $clean = Clean-ExtensionId $extId
              if ($clean) {
                [void]$found.Add($clean)
                Write-Host "Detected unpacked extension ID ($($browser.Name) / $($prof.Name)): $clean"
              }
            }
          }
        } catch {
          # Ignore locked or non-standard profile preference files
        }
      }
    }
  }

  return @($found)
}

function Test-NativeHostPing {
  param([string]$CmdPath)

  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = 'cmd.exe'
  $psi.Arguments = "/c `"$CmdPath`""
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true

  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi
  [void]$proc.Start()

  try {
    $payloadBytes = [System.Text.Encoding]::UTF8.GetBytes('{"type":"ping"}')
    $lenBytes = [System.BitConverter]::GetBytes([uint32]$payloadBytes.Length)
    if (-not [System.BitConverter]::IsLittleEndian) {
      [Array]::Reverse($lenBytes)
    }

    $inStream = $proc.StandardInput.BaseStream
    $inStream.Write($lenBytes, 0, 4)
    $inStream.Write($payloadBytes, 0, $payloadBytes.Length)
    $inStream.Flush()
    $inStream.Close()

    $outStream = $proc.StandardOutput.BaseStream
    $respLenBuf = New-Object byte[] 4
    $readTotal = 0
    while ($readTotal -lt 4) {
      $n = $outStream.Read($respLenBuf, $readTotal, 4 - $readTotal)
      if ($n -le 0) { break }
      $readTotal += $n
    }

    if ($readTotal -lt 4) {
      $errText = $proc.StandardError.ReadToEnd()
      throw "Native host closed stdout before sending 4-byte header. Stderr: $errText"
    }

    if (-not [System.BitConverter]::IsLittleEndian) {
      [Array]::Reverse($respLenBuf)
    }
    $respLen = [System.BitConverter]::ToUInt32($respLenBuf, 0)
    if ($respLen -eq 0 -or $respLen -gt 10485760) {
      throw "Invalid pong length from native host: $respLen"
    }

    $respBuf = New-Object byte[] $respLen
    $bodyRead = 0
    while ($bodyRead -lt $respLen) {
      $n = $outStream.Read($respBuf, $bodyRead, $respLen - $bodyRead)
      if ($n -le 0) { break }
      $bodyRead += $n
    }

    if ($bodyRead -lt $respLen) {
      throw "Truncated pong payload ($bodyRead of $respLen bytes)."
    }

    $respJson = [System.Text.Encoding]::UTF8.GetString($respBuf)
    $pong = $respJson | ConvertFrom-Json

    if (-not $proc.WaitForExit(5000)) {
      $proc.Kill()
    }

    return $pong
  } finally {
    if (-not $proc.HasExited) {
      try { $proc.Kill() } catch {}
    }
    $proc.Dispose()
  }
}

Write-Host "=== Free Video Downloader Native FFmpeg Companion Installer ==="
Write-Host "Extension directory: $RepoDir"

if (-not (Test-Path $HostMjsPath)) {
  throw "host.mjs not found at $HostMjsPath"
}

# 1. Resolve Node.js
$nodePath = Resolve-NodePath
Write-Host "Node.js: $nodePath"

# 2. Ensure FFmpeg & FFprobe
$ffmpegPath = Find-MediaBinary 'ffmpeg.exe'
$ffprobePath = Find-MediaBinary 'ffprobe.exe'

if (-not $ffmpegPath -or -not $ffprobePath) {
  Write-Host "FFmpeg/FFprobe not found in native-host\bin or PATH. Installing static Windows build..."
  Install-StaticFfmpeg
  $ffmpegPath = Find-MediaBinary 'ffmpeg.exe'
  $ffprobePath = Find-MediaBinary 'ffprobe.exe'
}

if (-not $ffmpegPath -or -not $ffprobePath) {
  throw 'FFmpeg/FFprobe installation failed: binaries not found after download.'
}

Write-Host "FFmpeg : $ffmpegPath"
Write-Host "FFprobe: $ffprobePath"

# 3. Collect Extension IDs (CLI args + auto-detected Chrome/Edge profiles)
$idSet = New-Object System.Collections.Generic.HashSet[string]

foreach ($rawArg in $ExtensionId) {
  if ([string]::IsNullOrWhiteSpace($rawArg)) { continue }
  foreach ($piece in ($rawArg -split '[,;\s]+')) {
    $clean = Clean-ExtensionId $piece
    if ($clean) {
      [void]$idSet.Add($clean)
    } elseif (-not [string]::IsNullOrWhiteSpace($piece)) {
      Write-Warning "Ignoring invalid ExtensionId value: '$piece' (expected 32 lowercase characters a-p)."
    }
  }
}

$detectedIds = Find-UnpackedExtensionIds -TargetRepoDir $RepoDir
foreach ($id in $detectedIds) {
  [void]$idSet.Add($id)
}

# Preserve previously configured origins if nothing new was detected
if ($idSet.Count -eq 0 -and (Test-Path $ManifestPath)) {
  try {
    $existingManifest = ([System.IO.File]::ReadAllText($ManifestPath, [System.Text.Encoding]::UTF8)) | ConvertFrom-Json
    foreach ($origin in @($existingManifest.allowed_origins)) {
      $clean = Clean-ExtensionId $origin
      if ($clean -and $clean -ne 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa') {
        [void]$idSet.Add($clean)
      }
    }
  } catch {
    # Ignore corrupt existing manifest
  }
}

$allowedOrigins = @()
if ($idSet.Count -gt 0) {
  $sortedIds = @($idSet) | Sort-Object
  foreach ($id in $sortedIds) {
    $allowedOrigins += "chrome-extension://$id/"
  }
} else {
  Write-Warning "No loaded unpacked extension matching '$RepoDir' was found in Chrome or Edge profiles."
  Write-Warning "Load the extension as unpacked in chrome://extensions or edge://extensions, then re-run:"
  Write-Warning "  `"$ScriptDir\install-companion.bat`" -ExtensionId <your-32-char-extension-id>"
  $allowedOrigins = @('chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/')
}

# 4. Write host.cmd (ASCII / UTF-8 without BOM)
$hostCmdContent = "@echo off`r`n`"$nodePath`" `"$HostMjsPath`" %*`r`n"
Write-Utf8NoBom -Path $HostCmdPath -Content $hostCmdContent
Write-Host "Wrote launcher: $HostCmdPath"

# 5. Write native messaging manifest JSON (UTF-8 without BOM)
$manifestObj = [ordered]@{
  name            = $HostName
  description     = 'Free Video Downloader Native FFmpeg Companion'
  path            = $HostCmdPath
  type            = 'stdio'
  allowed_origins = $allowedOrigins
}
$manifestJson = ($manifestObj | ConvertTo-Json -Depth 4) + "`r`n"
Write-Utf8NoBom -Path $ManifestPath -Content $manifestJson
Write-Host "Wrote manifest: $ManifestPath"

# 6. Register HKCU keys for Chrome & Edge
$regKeys = @(
  "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
  "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName"
)
foreach ($regKey in $regKeys) {
  if (-not (Test-Path $regKey)) {
    New-Item -Path $regKey -Force | Out-Null
  }
  Set-ItemProperty -Path $regKey -Name '(Default)' -Value $ManifestPath
  Write-Host "Registered    : $regKey -> $ManifestPath"
}

# 7. Live stdio ping self-test through host.cmd
Write-Host "Running live stdio ping self-test via host.cmd ..."
$pong = Test-NativeHostPing -CmdPath $HostCmdPath

if (-not $pong -or $pong.ok -ne $true -or $pong.type -ne 'pong') {
  throw "Live self-test failed. Unexpected response: $($pong | ConvertTo-Json -Compress)"
}

Write-Host ""
Write-Host "SUCCESS: Native FFmpeg Companion is installed and verified!" -ForegroundColor Green
Write-Host "  Host Version   : $($pong.version)"
Write-Host "  FFmpeg Version : $($pong.ffmpegVersion)"
Write-Host "  FFmpeg Path    : $($pong.ffmpegPath)"
Write-Host "  FFprobe Path   : $($pong.ffprobePath)"
Write-Host "  Downloads Dir  : $($pong.downloadsDir)"
Write-Host "  Allowed Origins: $($allowedOrigins -join ', ')"
if ($idSet.Count -eq 0) {
  Write-Host ""
  Write-Host "ACTION NEEDED: Re-run with -ExtensionId <id> after loading the unpacked extension." -ForegroundColor Yellow
}
