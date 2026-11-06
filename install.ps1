# 把 dsh-rtk 装进 dsh profile：源码放权威目录，用 pnpm 的 link: 依赖挂进 profile。
#
# 为什么是 link: 而不是"复制进 node_modules"：profile 的 node_modules 由 pnpm 管理，
# 任何不在 package.json 里的目录都算多余，下一次 pnpm install 会把它挪进
# node_modules\.ignored\（实测会发生），而 cordis.patch.yml 里的 insert 条目还在，
# 于是每次启动都报 Cannot find package 'dsh-rtk'。
#
# 用法：.\install.ps1 [-Profile desktop]
param(
	[string]$Profile = "desktop"
)

$ErrorActionPreference = "Stop"

$source = Split-Path -Parent $PSCommandPath
$profileDir = Join-Path $env:USERPROFILE ".dsh\profiles\$Profile"
if (-not (Test-Path $profileDir)) {
	throw "找不到 profile 目录：$profileDir（确认 dsh 里建过这个 profile）"
}

$canonical = Join-Path $env:USERPROFILE ".dsh\plugins\dsh-rtk"
$linkSpec = "link:" + ($canonical -replace '\\', '/')

# ---- 1. 同步源码到权威目录（跳过 .git 之类的开发残留） ----
New-Item -ItemType Directory -Force -Path $canonical | Out-Null
Get-ChildItem -Force $source |
	Where-Object { $_.Name -notin @('.git', '.gitignore', 'node_modules') } |
	ForEach-Object { Copy-Item -Recurse -Force $_.FullName (Join-Path $canonical $_.Name) }
Write-Host "已同步源码: $canonical"

# ---- 2. 在 profile 的 package.json 里登记 link: 依赖（幂等） ----
$pkgPath = Join-Path $profileDir "package.json"
$pkg = Get-Content $pkgPath -Raw | ConvertFrom-Json
if (-not $pkg.PSObject.Properties.Name.Contains("dependencies")) {
	$pkg | Add-Member -NotePropertyName dependencies -NotePropertyValue ([pscustomobject]@{})
}
$current = $pkg.dependencies.PSObject.Properties.Name -contains "dsh-rtk"
if ($current -and $pkg.dependencies.'dsh-rtk' -eq $linkSpec) {
	Write-Host "package.json 已登记: dsh-rtk -> $linkSpec"
} else {
	$pkg.dependencies | Add-Member -NotePropertyName "dsh-rtk" -NotePropertyValue $linkSpec -Force
	$pkg | ConvertTo-Json -Depth 20 | Set-Content $pkgPath -Encoding utf8
	Write-Host "已登记到 package.json: dsh-rtk -> $linkSpec（原来是: $($pkg.dependencies.'dsh-rtk')）"
}

# ---- 3. 让 pnpm 落盘；运行中的 dsh 会锁住 node_modules，退回"只更新 lockfile + junction" ----
$pnpm = (Get-Command pnpm -ErrorAction SilentlyContinue).Source
if (-not $pnpm) {
	$fallback = "C:\Program Files\nodejs\pnpm.cmd"
	if (Test-Path $fallback) { $pnpm = $fallback }
}
$linkPath = Join-Path $profileDir "node_modules\dsh-rtk"
$resolved = $false

if ($pnpm) {
	Push-Location $profileDir
	try {
		& $pnpm install --lockfile-only 2>&1 | Out-Null
		& $pnpm install 2>&1 | Out-Null
		if ($LASTEXITCODE -eq 0 -and (Test-Path $linkPath)) { $resolved = $true }
	} catch {
		# pnpm 不可用或被锁：走下面的手工兜底
	} finally {
		Pop-Location
	}
}

if (-not $resolved) {
	Write-Host "pnpm 未能落盘（通常是 dsh 正在运行、node_modules 被占用），改用手工 junction："
	if (Test-Path $linkPath) { Remove-Item $linkPath -Recurse -Force }
	New-Item -ItemType Junction -Path $linkPath -Target $canonical | Out-Null
	if (Test-Path $linkPath) { $resolved = $true }
}

if (-not $resolved) { throw "挂载失败：$linkPath 仍不存在" }
Write-Host "已挂载: $linkPath -> $canonical"

# ---- 4. cordis.patch.yml 里的挂载条目 ----
$patch = Join-Path $profileDir "cordis.patch.yml"
if (-not (Test-Path $patch)) {
	New-Item -ItemType File -Force -Path $patch | Out-Null
	Write-Host "已新建空的 profile patch: $patch"
}

$yaml = Get-Content $patch -Raw
if ($yaml -match "(?m)^\s*-\s*id:\s*dsh-rtk\s*$") {
	Write-Host "挂载条目已存在，跳过: $patch"
} else {
	$block = @"

- insert:
    - id: dsh-rtk
      name: dsh-rtk
      config:
        log: true
"@
	Add-Content -Path $patch -Value $block -Encoding utf8
	Write-Host "已追加挂载条目: $patch"
}

Write-Host ""
Write-Host "下一步：dsh 的 HMR 会热加载，等几秒后跑 .\verify.ps1 确认。"
Write-Host "若插件此前加载失败（Cannot find package），改一下 cordis.patch.yml 里任意一个字符触发重载，或重启 dsh。"