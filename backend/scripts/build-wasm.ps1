$ErrorActionPreference = "Stop"
$Root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
$NodeExe = if ($NodeCmd) { $NodeCmd.Source } elseif (Test-Path "D:\node.exe") { "D:\node.exe" } else { throw "Node.js not found" }

$builtWithCargo = $false
Push-Location (Join-Path $Root "backend\rust-core")
try {
    Write-Host "[1/3] Running Rust unit tests..."
    cargo test
    if ($LASTEXITCODE -eq 0) {
        Write-Host "[2/3] Building wasm32-unknown-unknown release..."
        rustup target add wasm32-unknown-unknown | Out-Null
        cargo build --target wasm32-unknown-unknown --release
        if ($LASTEXITCODE -eq 0) {
            $WasmDir = Join-Path $Root "frontend\wasm"
            New-Item -ItemType Directory -Force -Path $WasmDir | Out-Null
            Copy-Item "target\wasm32-unknown-unknown\release\money_core.wasm" (Join-Path $WasmDir "money_core.wasm") -Force
            '{"compiled":true,"compiler":"rustc-wasm32-unknown-unknown"}' | Set-Content -Path (Join-Path $WasmDir "manifest.json") -Encoding utf8
            Get-Item (Join-Path $WasmDir "money_core.wasm") | Format-List Name, Length
            $builtWithCargo = $true
        }
    }
}
catch {
    Write-Warning "cargo/rustc unavailable or blocked by Windows Application Control: $($_.Exception.Message)"
}
finally {
    Pop-Location
}

if (-not $builtWithCargo) {
    Write-Host "[Fallback] Building money_core.wasm via portable Node WASM compiler..."
    & $NodeExe (Join-Path $Root "backend\scripts\build-wasm-portable.mjs")
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

Write-Host "[3/3] Running JS & Security self-tests..."
& $NodeExe (Join-Path $Root "backend\scripts\run-tests.mjs")
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
