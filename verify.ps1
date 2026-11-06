# 检查 dsh-rtk 是否真的装好并在工作：依赖登记、挂载点、加载痕迹、改写日志、rtk 记账、旁路开关。
# 用法：.\verify.ps1 [-Profile desktop]
param(
	[string]$Profile = "desktop"
)

$state = Join-Path $env:USERPROFILE ".dsh\rtk"
$profileDir = Join-Path $env:USERPROFILE ".dsh\profiles\$Profile"
$canonical = Join-Path $env:USERPROFILE ".dsh\plugins\dsh-rtk"

function Show-Step($name, $ok, $detail) {
	$mark = if ($ok) { "OK  " } else { "FAIL" }
	Write-Host ("[{0}] {1}{2}" -f $mark, $name, $(if ($detail) { " — $detail" } else { "" }))
}

# 1. 权威副本
Show-Step "权威副本存在" (Test-Path (Join-Path $canonical "lib\index.js")) $canonical

# 2. package.json 里登记了 link: 依赖（没有它，pnpm 下次就会把包挪走）
$pkgPath = Join-Path $profileDir "package.json"
$dep = $null
if (Test-Path $pkgPath) {
	$pkg = Get-Content $pkgPath -Raw | ConvertFrom-Json
	$dep = $pkg.dependencies.'dsh-rtk'
}
Show-Step "package.json 有 dsh-rtk 依赖" ([bool]$dep) $(if ($dep) { $dep } else { "缺这条 = pnpm install 会把包挪进 .ignored" })

# 3. 挂载点存在，且不是 pnpm 的 .ignored 坟场
$linkPath = Join-Path $profileDir "node_modules\dsh-rtk"
$ignored = Join-Path $profileDir "node_modules\.ignored\dsh-rtk"
Show-Step "node_modules\dsh-rtk 存在" (Test-Path $linkPath) $linkPath
if (-not (Test-Path $linkPath) -and (Test-Path $ignored)) {
	Write-Host "       注意：包在 $ignored —— pnpm 已把它判为多余，重跑 install.ps1" -ForegroundColor Yellow
}
$target = $null
if (Test-Path $linkPath) { $target = (Get-Item $linkPath).Target }
Show-Step "挂载点指向权威目录" ($target -and ($target -join "") -like "*plugins\dsh-rtk*") $target

# 4. cordis.patch.yml 挂载条目
$patch = Join-Path $profileDir "cordis.patch.yml"
$mounted = (Test-Path $patch) -and ((Get-Content $patch -Raw) -match "(?m)^\s*-\s*id:\s*dsh-rtk\s*$")
Show-Step "cordis.patch.yml 有挂载条目" $mounted $patch

# 5. 加载痕迹：时间戳 + 那个 pid 是否还活着
$appliedFile = Join-Path $state "applied.json"
if (Test-Path $appliedFile) {
	$applied = Get-Content $appliedFile -Raw | ConvertFrom-Json
	$age = [int]((Get-Date).ToUniversalTime() - ([datetime]$applied.at).ToUniversalTime()).TotalMinutes
	$alive = [bool](Get-Process -Id $applied.pid -ErrorAction SilentlyContinue)
	Show-Step "插件被 apply 过" $true ("at=$($applied.at) pid=$($applied.pid) 距今 $age 分钟，进程$(if($alive){'在'}else{'已退出'})")
} else {
	Show-Step "插件被 apply 过" $false "没有 $appliedFile：插件没加载，或 dsh 还没重载"
}

# 6. 旁路开关
$off = Join-Path $state "off"
Show-Step "旁路开关未开启" (-not (Test-Path $off)) $off

# 7. 改写日志
$rewrites = Join-Path $state "rewrites.jsonl"
if (Test-Path $rewrites) {
	$last = Get-Content $rewrites -Tail 1
	Show-Step "有改写记录" $true $last
} else {
	Show-Step "有改写记录" $false "还没有 $rewrites（跑一条单行的 git 命令就会产生）"
}

Write-Host ""
Write-Host "提示：多行脚本、含 `$() 或反引号的命令按设计不改写；只能验证单行命令。" -ForegroundColor DarkGray
Write-Host ""
Write-Host "rtk gain:"
try { rtk gain 2>&1 | Select-Object -Skip 3 -First 5 } catch { Write-Host "  （rtk 不在 PATH）" }