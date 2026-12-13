<#
  Puts ffmpeg.exe and ffprobe.exe into resources/ffmpeg so the installer can bundle them.

    pwsh scripts/fetch-ffmpeg.ps1             # download the pinned FFmpeg 9.0.2 GPL build (BtbN, used by CI)
    pwsh scripts/fetch-ffmpeg.ps1 -FromPath   # copy the ffmpeg already installed on this PC

  The build must include ddagrab (desktop duplication) and the NVENC/AMF/QSV encoders.
  Both gyan.dev "full" and BtbN "gpl" Windows builds do. These builds are GPL licensed:
  see THIRD_PARTY_NOTICES.md for what that means when you distribute the installer.
#>
param([switch]$FromPath)
$ErrorActionPreference = 'Stop'

# Fails the build when the bundled FFmpeg can't run Clutch's commands: the input options it
# passes, the capture sources and the encoders. Runs without a GPU or desktop (CI).
function Test-ClutchFfmpeg([string]$ff) {
  $problems = @()
  $probe = { param($argList) $p = Start-Process -FilePath $ff -ArgumentList $argList -NoNewWindow -Wait -PassThru -RedirectStandardError "$env:TEMP\ffcheck.txt" -RedirectStandardOutput "$env:TEMP\ffcheck.out"; $p.ExitCode }
  # Input queue option, decided the same way as inputQueueArgs() in src/main/capture/ffmpeg.ts:
  # FFmpeg <= 9.0 takes -thread_queue_size before an input; 9.1+ refuses it there, so the recorder drops it.
  $queue = '-thread_queue_size 2048 '
  if ((& $probe "-hide_banner -loglevel error $queue-f lavfi -i anullsrc=r=48000:cl=stereo -t 0.05 -f null -") -ne 0 -and (Get-Content $env:TEMP\ffcheck.txt -Raw) -match 'thread_queue_size') { $queue = '' }
  Write-Host ("Input queue option: " + $(if ($queue) { 'accepted before inputs (FFmpeg <= 9.0), recorder passes it' } else { 'refused before inputs (FFmpeg 9.1+), recorder leaves it out' }))
  # A recording in the recorder's shape: raw s16le audio (as from the system/app audio pipes) and a
  # second audio input, both with the chosen input options, mixed, plus video, into mpegts segments.
  $pcm = "$env:TEMP\ffcheck.pcm"
  [IO.File]::WriteAllBytes($pcm, (New-Object byte[] (48000 * 4)))
  if ((& $probe "-hide_banner -loglevel error -y -f s16le -ar 48000 -ac 2 $queue-i `"$pcm`" -f lavfi $queue-i anullsrc=r=48000:cl=stereo -f lavfi -i testsrc2=s=320x180:r=30 -filter_complex `"[0:a]asetpts=PTS-STARTPTS[a0];[1:a]asetpts=PTS-STARTPTS[a1];[a0][a1]amix=inputs=2:duration=first:normalize=0[a]`" -map 2:v -map [a] -t 1 -c:v libx264 -c:a aac -f segment -segment_time 2 -segment_format mpegts -reset_timestamps 1 `"$env:TEMP\ffcheckq%03d.ts`"") -ne 0) { $problems += "recording with the recorder's input options failed: $(Get-Content $env:TEMP\ffcheck.txt -Raw)" }
  if ((& $probe "-hide_banner -loglevel error -f lavfi -i testsrc2=s=320x180:r=30 -t 1 -c:v libx264 -g 60 -force_key_frames expr:gte(t,n_forced*2) -f segment -segment_time 2 -segment_format mpegts -reset_timestamps 1 `"$env:TEMP\ffcheck%03d.ts`"") -ne 0) { $problems += "segment recording rejected: $(Get-Content $env:TEMP\ffcheck.txt -Raw)" }
  $filters = (& $ff -hide_banner -filters 2>&1) -join "`n"
  foreach ($f in 'ddagrab', 'gfxcapture', 'astats', 'amix') { if ($filters -notmatch "\b$f\b") { $problems += "missing filter $f" } }
  $enc = (& $ff -hide_banner -encoders 2>&1) -join "`n"
  foreach ($e in 'h264_nvenc', 'hevc_nvenc', 'av1_nvenc', 'h264_amf', 'h264_qsv', 'libx264', 'aac') { if ($enc -notmatch "\b$e\b") { $problems += "missing encoder $e" } }
  $dem = (& $ff -hide_banner -demuxers 2>&1) -join "`n"
  if ($dem -notmatch '\bdshow\b') { $problems += 'missing dshow input (microphones)' }
  if ($problems.Count) { throw "This FFmpeg can't run Clutch:`n - " + ($problems -join "`n - ") }
  Write-Host 'FFmpeg check passed: options, capture filters and encoders are all there.'
}
$dest = Join-Path $PSScriptRoot '..\resources\ffmpeg'
New-Item -ItemType Directory -Force $dest | Out-Null

if ($FromPath) {
  $cmd = Get-Command ffmpeg -ErrorAction Stop
  $exe = (Get-Item $cmd.Source).Target
  if (-not $exe) { $exe = $cmd.Source }
  if ($exe -is [array]) { $exe = $exe[0] }
  $bin = Split-Path $exe
  Copy-Item (Join-Path $bin 'ffmpeg.exe'), (Join-Path $bin 'ffprobe.exe') $dest -Force
  $lic = Get-ChildItem (Split-Path $bin) -Filter 'LICENSE*' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($lic) { Copy-Item $lic.FullName (Join-Path $dest 'LICENSE.txt') -Force }
  Write-Host "Copied FFmpeg from $bin"
  Test-ClutchFfmpeg (Join-Path $dest 'ffmpeg.exe')
  exit 0
}

# Pinned to an exact FFmpeg build from a BtbN month-end release (month-end releases are kept
# long-term; the rolling "latest" links get replaced, so never point this at them).
# 9.0.2 is what every Clutch recording so far has been made with. The recorder also works with 9.1,
# which made -thread_queue_size output-only (it probes and leaves the option out, see inputQueueArgs),
# and the same month-end release keeps a 9.1 build for when Clutch moves to it:
#   autobuild-2026-11-30-12-45/ffmpeg-n9.1-7-gb19b76de55-win64-gpl-9.1.zip
$url = 'https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-10-31-12-59/ffmpeg-n9.0.2-39-g7adfbe40dc-win64-gpl-9.0.zip'
$tmp = Join-Path ([IO.Path]::GetTempPath()) ("ffmpeg-" + [guid]::NewGuid())
New-Item -ItemType Directory $tmp | Out-Null
try {
  Write-Host "Downloading $url"
  Invoke-WebRequest $url -OutFile (Join-Path $tmp 'ffmpeg.zip')
  Expand-Archive (Join-Path $tmp 'ffmpeg.zip') $tmp
  $root = Get-ChildItem $tmp -Directory | Where-Object { Test-Path (Join-Path $_.FullName 'bin\ffmpeg.exe') } | Select-Object -First 1
  Copy-Item (Join-Path $root.FullName 'bin\ffmpeg.exe'), (Join-Path $root.FullName 'bin\ffprobe.exe') $dest -Force
  Copy-Item (Join-Path $root.FullName 'LICENSE.txt') $dest -Force -ErrorAction SilentlyContinue
  & (Join-Path $dest 'ffmpeg.exe') -hide_banner -version | Select-Object -First 1
  Test-ClutchFfmpeg (Join-Path $dest 'ffmpeg.exe')
  Write-Host "FFmpeg ready in $dest"
} finally {
  Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
