param(
  [int]$Port = 8765,
  [string]$Address = "0.0.0.0"
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$files = @{
  '/' = @('index.html', 'text/html; charset=utf-8')
  '/index.html' = @('index.html', 'text/html; charset=utf-8')
  '/style.css' = @('style.css', 'text/css; charset=utf-8')
  '/coach-core.js' = @('coach-core.js', 'text/javascript; charset=utf-8')
  '/paper.js' = @('paper.js', 'text/javascript; charset=utf-8')
  '/app.js' = @('app.js', 'text/javascript; charset=utf-8')
  '/manifest.webmanifest' = @('manifest.webmanifest', 'application/manifest+json; charset=utf-8')
  '/icon.png' = @('icon.png', 'image/png')
  '/qr.html' = @('qr.html', 'text/html; charset=utf-8')
  '/qr.js' = @('qr.js', 'text/javascript; charset=utf-8')
  '/qrcode.js' = @('qrcode.js', 'text/javascript; charset=utf-8')
  '/android-qr.html' = @('android-qr.html', 'text/html; charset=utf-8')
  '/android-qr.js' = @('android-qr.js', 'text/javascript; charset=utf-8')
  '/review-demo.apk' = @('review-demo.apk', 'application/vnd.android.package-archive')
  '/tests.html' = @('tests.html', 'text/html; charset=utf-8')
  '/tests.js' = @('tests.js', 'text/javascript; charset=utf-8')
  '/qr-scan.html' = @('qr-scan.html', 'text/html; charset=utf-8')
  '/qr-scan.js' = @('qr-scan.js', 'text/javascript; charset=utf-8')
  '/jsQR.js' = @('jsQR.js', 'text/javascript; charset=utf-8')
}
$listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Parse($Address), $Port)
$listener.Start()
Write-Output "Listening on ${Address}:$Port"
try {
  while ($true) {
    $client = $listener.AcceptTcpClient()
    try {
      $client.ReceiveTimeout = 5000
      $client.SendTimeout = 5000
      $stream = $client.GetStream()
      $reader = [System.IO.StreamReader]::new($stream, [System.Text.Encoding]::ASCII, $false, 1024, $true)
      $line = $reader.ReadLine()
      if (-not $line -or $line.Length -gt 2048) { continue }
      $headerCount = 0
      while ($headerCount -lt 100) {
        $headerLine = $reader.ReadLine()
        if ([string]::IsNullOrEmpty($headerLine)) { break }
        $headerCount++
      }
      $parts = $line.Split(' ')
      if ($parts.Length -ne 3) { continue }
      $method = $parts[0]
      $path = $parts[1].Split('?')[0]
      $status = '404 Not Found'
      $contentType = 'text/plain; charset=utf-8'
      $body = [System.Text.Encoding]::UTF8.GetBytes('Not found')
      if (($method -eq 'GET' -or $method -eq 'HEAD') -and $files.ContainsKey($path)) {
        $entry = $files[$path]
        $body = [System.IO.File]::ReadAllBytes((Join-Path $root $entry[0]))
        $contentType = $entry[1]
        $status = '200 OK'
      }
      $header = [System.Text.Encoding]::ASCII.GetBytes("HTTP/1.1 $status`r`nContent-Type: $contentType`r`nContent-Length: $($body.Length)`r`nCache-Control: no-store`r`nX-Content-Type-Options: nosniff`r`nConnection: close`r`n`r`n")
      $stream.Write($header, 0, $header.Length)
      if ($method -ne 'HEAD') { $stream.Write($body, 0, $body.Length) }
      $stream.Flush()
    } catch {
      Write-Warning "요청을 처리하지 못했습니다: $($_.Exception.Message)"
    } finally {
      $client.Close()
    }
  }
} finally {
  $listener.Stop()
}
