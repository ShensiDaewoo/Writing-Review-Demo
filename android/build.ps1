param(
  [Parameter(Mandatory=$true)][string]$Jdk,
  [Parameter(Mandatory=$true)][string]$BuildTools,
  [Parameter(Mandatory=$true)][string]$AndroidJar,
  [Parameter(Mandatory=$true)][string]$Work,
  [ValidateSet('writing', 'speak')][string]$App = 'writing',
  [int]$VersionCode = 8,
  [string]$VersionName = '0.8.0'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$env:JAVA_HOME = $Jdk
$env:PATH = (Join-Path $Jdk 'bin') + ';' + $env:PATH
Remove-Item -LiteralPath $Work -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $Work, "$Work\assets", "$Work\res\drawable", "$Work\res\values", "$Work\classes", "$Work\dex" | Out-Null

# Writing app: camera only. Speaking app: microphone only. Each APK carries only its own screens.
if ($App -eq 'writing') {
  $assets = @('index.html', 'style.css', 'coach-core.js', 'paper.js', 'coach-ui.js', 'app.js', 'manifest.webmanifest', 'icon.png') | ForEach-Object { Join-Path $root $_ }
  $icon = Join-Path $root 'icon.png'
  $manifest = "$PSScriptRoot\AndroidManifest.xml"
  $java = "$PSScriptRoot\MainActivity.java"
  $apkName = 'review-demo.apk'
} else {
  $assets = @('style.css', 'coach-core.js', 'speech.js', 'coach-ui.js') | ForEach-Object { Join-Path $root $_ }
  $assets += @('index.html', 'speak-app.js', 'manifest.webmanifest', 'icon.png', 'avatar.mp4', 'avatar.jpg') | ForEach-Object { Join-Path $root "speak\$_" }
  $icon = Join-Path $root 'speak\icon.png'
  $manifest = "$PSScriptRoot\speak\AndroidManifest.xml"
  $java = "$PSScriptRoot\speak\MainActivity.java"
  $apkName = 'speak-demo.apk'
}
foreach ($path in $assets) {
  Copy-Item -LiteralPath $path -Destination (Join-Path $Work 'assets')
}
Copy-Item -LiteralPath $icon -Destination "$Work\res\drawable\ic_launcher.png"
Copy-Item -LiteralPath "$PSScriptRoot\res\values\styles.xml" -Destination "$Work\res\values\styles.xml"

function Run-Tool {
  param([string]$Program, [string[]]$Arguments)
  & $Program @Arguments
  if ($LASTEXITCODE -ne 0) { throw "$Program failed with exit code $LASTEXITCODE" }
}

$aapt = Join-Path $BuildTools 'aapt2.exe'
Run-Tool $aapt @('compile', '--dir', "$Work\res", '-o', "$Work\compiled.zip")
Run-Tool $aapt @('link', '-I', $AndroidJar, '--manifest', $manifest, '-A', "$Work\assets", '--version-code', "$VersionCode", '--version-name', $VersionName, '-o', "$Work\unsigned.apk", "$Work\compiled.zip")
Run-Tool (Join-Path $Jdk 'bin\javac.exe') @('-encoding', 'UTF-8', '-source', '8', '-target', '8', '-bootclasspath', $AndroidJar, '-d', "$Work\classes", $java)
$classes = @(Get-ChildItem -LiteralPath "$Work\classes" -Filter '*.class' -Recurse | ForEach-Object { $_.FullName })
if ($classes.Count -eq 0) { throw 'Java compilation produced no classes' }
Run-Tool (Join-Path $BuildTools 'd8.bat') (@('--lib', $AndroidJar, '--min-api', '26', '--release', '--output', "$Work\dex") + $classes)
Run-Tool (Join-Path $Jdk 'bin\jar.exe') @('-uf', "$Work\unsigned.apk", '-C', "$Work\dex", 'classes.dex')
Run-Tool (Join-Path $BuildTools 'zipalign.exe') @('-f', '4', "$Work\unsigned.apk", "$Work\aligned.apk")

# Same convention as an Android Studio / Gradle debug build: one fixed debug key, so a new build installs over the old one.
$keystore = Join-Path $env:USERPROFILE '.android\debug.keystore'
if (-not (Test-Path -LiteralPath $keystore)) {
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $keystore) | Out-Null
  Run-Tool (Join-Path $Jdk 'bin\keytool.exe') @('-genkeypair', '-keystore', $keystore, '-storetype', 'PKCS12', '-storepass', 'android', '-keypass', 'android', '-alias', 'androiddebugkey', '-keyalg', 'RSA', '-keysize', '2048', '-validity', '10000', '-dname', 'CN=Android Debug,O=Android,C=US', '-noprompt')
}
$signed = Join-Path $Work 'signed.apk'
$apk = Join-Path $root $apkName
Run-Tool (Join-Path $BuildTools 'apksigner.bat') @('sign', '--ks', $keystore, '--ks-key-alias', 'androiddebugkey', '--ks-pass', 'pass:android', '--key-pass', 'pass:android', '--v4-signing-enabled', 'false', '--out', $signed, "$Work\aligned.apk")
Run-Tool (Join-Path $BuildTools 'apksigner.bat') @('verify', '--verbose', '--print-certs', $signed)
Copy-Item -LiteralPath $signed -Destination $apk -Force
Remove-Item -LiteralPath "$apk.idsig" -Force -ErrorAction SilentlyContinue
Write-Output "APK: $apk"
Write-Output "SHA-256: $((Get-FileHash -LiteralPath $apk -Algorithm SHA256).Hash)"