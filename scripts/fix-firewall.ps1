# 放行 xiaozhi-esp32-server 的局域网访问
# 【必须在管理员 PowerShell 中运行】
# 作用：1) 允许 WSL (mirrored 网络) 接受来自局域网的入站连接
#      2) 放行 TCP 8000 (WebSocket) 与 8003 (OTA) 入站

$ErrorActionPreference = "Continue"

# 检查是否管理员
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host "当前不是管理员权限，请用『以管理员身份运行』打开 PowerShell 后重新执行。" -ForegroundColor Red
    Read-Host "按回车退出"
    exit 1
}

Write-Host "=== 1. 放行 Hyper-V 防火墙（WSL mirrored 模式入站）===" -ForegroundColor Cyan
try {
    Set-NetFirewallHyperVVMSetting -Name '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}' -DefaultInboundAction Allow -ErrorAction Stop
    Write-Host "[OK] Hyper-V 防火墙已放行" -ForegroundColor Green
} catch {
    Write-Host "[FAIL] $($_.Exception.Message)" -ForegroundColor Yellow
}

Write-Host ""
Write-Host "=== 2. 放行 TCP 8000 / 8003 入站 ===" -ForegroundColor Cyan
foreach ($port in 8000, 8003) {
    $name = "xiaozhi-$port"
    Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
    try {
        New-NetFirewallRule -DisplayName $name -Direction Inbound -Protocol TCP -LocalPort $port -Action Allow -Profile Any -ErrorAction Stop | Out-Null
        Write-Host "[OK] 已放行 TCP $port" -ForegroundColor Green
    } catch {
        Write-Host "[FAIL] TCP ${port}: $($_.Exception.Message)" -ForegroundColor Yellow
    }
}

Write-Host ""
Write-Host "=== 3. 当前状态 ===" -ForegroundColor Cyan
Get-NetFirewallRule -DisplayName "xiaozhi-*" -ErrorAction SilentlyContinue |
    Select-Object DisplayName, Enabled, Direction, Action | Format-Table -AutoSize
Get-NetFirewallHyperVVMSetting -ErrorAction SilentlyContinue |
    Select-Object Name, DefaultInboundAction | Format-Table -AutoSize

Write-Host ""
Write-Host "=== 4. 本机地址 ===" -ForegroundColor Cyan
Get-NetIPAddress -AddressFamily IPv4 |
    Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254.*" } |
    Select-Object IPAddress, InterfaceAlias | Format-Table -AutoSize

Write-Host ""
Write-Host "完成后用手机浏览器打开：http://<上面的IP>:8000/xiaozhi/v1/" -ForegroundColor Cyan
Write-Host "能看到任何响应（哪怕是报错文字）就说明局域网通了。"
Read-Host "按回车退出"
