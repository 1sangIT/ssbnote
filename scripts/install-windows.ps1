# 바탕 화면과 시작 메뉴에 SSBNOTE 바로 가기를 만든다. 제거: 두 바로 가기를 삭제.
$root = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node -ErrorAction Stop).Source
$browser = @("${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe", "$env:ProgramFiles\Google\Chrome\Application\chrome.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $browser) { throw 'Edge 또는 Chrome을 찾을 수 없습니다.' }
$shell = New-Object -ComObject WScript.Shell
foreach ($folder in @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs'))) {
  $link = $shell.CreateShortcut((Join-Path $folder 'SSBNOTE.lnk'))
  $link.TargetPath = $node
  $link.Arguments = "`"$root\scripts\launch.mjs`" `"$browser`""
  $link.WorkingDirectory = $root
  $link.IconLocation = "$root\public\icon.ico"
  $link.WindowStyle = 7
  $link.Description = 'SSBNOTE'
  $link.Save()
  $link.FullName
  Remove-Item (Join-Path $folder 'TOUR NOTE.lnk') -ErrorAction SilentlyContinue # 이전 이름의 바로 가기
}
