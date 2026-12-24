# 启动 xiaozhi-esp32-server（WSL2 + Docker + 局域网端口转发）
# 作用：1) 拉起并保持 WSL 会话（否则实例空闲会被回收，docker 随之停止）
#      2) 确保 docker 服务与容器在运行
#      3) 启动 TCP 转发，把 <局域网IP>:8000/8003 转到 127.0.0.1（WSL 只监听回环）
#      4) 输出访问地址
# 用法：powershell -ExecutionPolicy Bypass -File start-xiaozhi.ps1

param(
    [string]$Distro    = "Ubuntu2204",
    [string]$Container = "xiaozhi-esp32-server"
)

$ErrorActionPreference = "Continue"
$root    = Split-Path -Parent $MyInvocation.MyCommand.Path
$logFile = Join-Path $root "start-xiaozhi.log"

function Log($msg) {
    $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
    Write-Host $line
    try { Add-Content -Path $logFile -Value $line -Encoding utf8 } catch {}
}

Log "=== 启动 xiaozhi-esp32-server ==="

# ---------- 1. WSL 保活会话 ----------
$wslProcs = Get-Process -Name "wsl" -ErrorAction SilentlyContinue
if ($wslProcs) {
    Log "已有 wsl 进程，跳过保活创建"
} else {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName        = "$env:SystemRoot\System32\wsl.exe"
    $psi.Arguments       = "-d $Distro -u root -- sleep infinity"
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow  = $true
    try {
        $p = [System.Diagnostics.Process]::Start($psi)
        Log "WSL 保活进程已启动 PID=$($p.Id)"
    } catch {
        Log "保活进程启动失败: $($_.Exception.Message)"
    }
}

# ---------- 2. docker 与容器 ----------
Start-Sleep -Seconds 6
$bash = "systemctl start docker 2>/dev/null; sleep 2; docker start $Container 2>/dev/null; sleep 3; docker ps --format '{{.Names}} | {{.Status}}'"
& wsl -d $Distro -u root -- bash -c $bash 2>&1 | ForEach-Object { Log $_ }

# ---------- 3. 局域网 TCP 转发 ----------
$lanIp = $null
try {
    $defaultRoute = Get-NetRoute -DestinationPrefix "0.0.0.0/0" -ErrorAction Stop |
        Sort-Object RouteMetric | Select-Object -First 1
    $lanIp = (Get-NetIPAddress -AddressFamily IPv4 -InterfaceIndex $defaultRoute.ifIndex -ErrorAction Stop |
        Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254.*" } |
        Select-Object -First 1).IPAddress
} catch {}
if (-not $lanIp) { $lanIp = "127.0.0.1" }
Log "本机局域网 IP: $lanIp"

$forwarder = Get-CimInstance Win32_Process -Filter "Name = 'python.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like "*tcp-forward.py*" }
if ($forwarder) {
    Log "TCP 转发器已在运行 PID=$($forwarder.ProcessId)，先结束旧进程"
    Stop-Process -Id $forwarder.ProcessId -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 1
}

$py     = "tcp-forward.py"
$pyPath = Join-Path $root $py
if (Test-Path -LiteralPath $pyPath) {
    $outLog = Join-Path $root "forward.log"
    $errLog = Join-Path $root "forward.err"
    try {
        $fp = Start-Process -FilePath "python" `
            -ArgumentList $py, "--listen-ip", $lanIp, "--ports", "8000,8003" `
            -WorkingDirectory $root `
            -RedirectStandardOutput $outLog -RedirectStandardError $errLog `
            -WindowStyle Hidden -PassThru
        Log "TCP 转发器已启动 PID=$($fp.Id)  $lanIp`:8000/8003 -> 127.0.0.1"
    } catch {
        Log "TCP 转发器启动失败: $($_.Exception.Message)"
    }
} else {
    Log "未找到 $pyPath，跳过转发"
}

# ---------- 4. 等待服务就绪并输出 ----------
Start-Sleep -Seconds 20
$status = & wsl -d $Distro -u root -- bash -c "docker inspect --format '{{.State.Status}}' $Container" 2>&1
Log "容器状态: $status"

$ok8000 = $false
$ok8003 = $false
try {
    $r = Invoke-WebRequest -Uri "http://$lanIp`:8000/xiaozhi/v1/" -TimeoutSec 6 -SkipHttpErrorCheck
    $ok8000 = $true
    Log "8000 探测: HTTP $($r.StatusCode)"
} catch { Log "8000 探测失败: $($_.Exception.Message)" }
try {
    $r2 = Invoke-WebRequest -Uri "http://$lanIp`:8003/xiaozhi/ota/" -TimeoutSec 6 -SkipHttpErrorCheck
    $ok8003 = $true
    Log "8003 探测: HTTP $($r2.StatusCode)"
} catch { Log "8003 探测失败: $($_.Exception.Message)" }

Log "---------------------------------------------"
Log "OTA 接口   : http://${lanIp}:8003/xiaozhi/ota/"
Log "WebSocket  : ws://${lanIp}:8000/xiaozhi/v1/"
Log "本机回环   : http://127.0.0.1:8003/xiaozhi/ota/"
Log "---------------------------------------------"
if ($ok8000 -and $ok8003) { Log "启动完成，服务可用" } else { Log "启动完成，但探测未全通，请查看日志" }
