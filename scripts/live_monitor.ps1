# ==============================================================
#  POLYMARKET BTC 15m - LIVE MONITOR (Multi-Strategy)
#  Tails decision_audit.jsonl with a clean, formatted view
#  Supports champion-challenger strategy framework
# ==============================================================

param(
    [string]$StrategyId = ""
)

# --- Resolve audit paths ---
# Legacy paths (backward compatible)
$legacyAuditPath = "logs\decision_audit.jsonl"
$legacyShadowDbPath = "logs\shadow_trades.json"

# Multi-strategy paths
function Get-StrategyAuditPath([string]$sid) {
    if ($sid) { return "logs\decision_audit_$sid.jsonl" }
    return $legacyAuditPath
}

function Get-StrategyShadowDbPath([string]$sid) {
    if ($sid) { return "logs\shadow_trades_$sid.json" }
    return $legacyShadowDbPath
}

# Auto-detect available strategies
function Get-AvailableStrategies {
    $strategies = @()
    if (Test-Path "logs") {
        $files = Get-ChildItem "logs\shadow_trades_*.json" -ErrorAction SilentlyContinue
        foreach ($f in $files) {
            $name = $f.Name -replace '^shadow_trades_', '' -replace '\.json$', ''
            if ($name) { $strategies += $name }
        }
    }
    # Only include legacy when no multi-strategy files exist.
    # This avoids mixing stale legacy trades into current multi-strategy monitoring.
    if ($strategies.Count -eq 0 -and (Test-Path $legacyShadowDbPath)) {
        $strategies += "legacy"
    }
    return @($strategies | Select-Object -Unique)
}

# If no strategy specified, try to auto-detect
if (-not $StrategyId) {
    $available = @(Get-AvailableStrategies)
    if ($available.Count -gt 0 -and $available[0] -ne "legacy") {
        $StrategyId = $available[0]
    }
}

$auditPath = Get-StrategyAuditPath $StrategyId
$shadowDbPath = Get-StrategyShadowDbPath $StrategyId

if (-not (Test-Path $auditPath)) {
    # Fallback to legacy
    if (Test-Path $legacyAuditPath) {
        $auditPath = $legacyAuditPath
        $shadowDbPath = $legacyShadowDbPath
        $StrategyId = ""
    } else {
        Write-Host ""
        Write-Host "  ERROR: No audit log found." -ForegroundColor Red
        Write-Host "  Checked: $auditPath"
        Write-Host "  Run Shadow Mode first to collect data."
        Write-Host ""
        $avail = @(Get-AvailableStrategies)
        if ($avail.Count -gt 0) {
            Write-Host "  Available strategies: $($avail -join ', ')" -ForegroundColor Yellow
            Write-Host "  Usage: .\scripts\live_monitor.ps1 -StrategyId <strategy_id>" -ForegroundColor Cyan
        }
        Read-Host "  Press Enter to return"
        exit
    }
}

# --- Helper: Parse a single audit line ---
function Format-AuditLine {
    param([string]$jsonLine)
    try {
        $e = $jsonLine | ConvertFrom-Json
    } catch { return $null }
    return $e
}

function Get-ShadowOpenTrades {
    param([string]$dbPath = $shadowDbPath)
    if (-not (Test-Path $dbPath)) { return @() }
    try {
        $db = Get-Content $dbPath -Raw | ConvertFrom-Json
        if ($null -eq $db -or $null -eq $db.trades) { return @() }
        $open = @($db.trades | Where-Object { $_.settled -ne $true })
        return $open
    } catch {
        return @()
    }
}

function Get-AllStrategiesOpenTrades {
    $allTrades = @()
    $available = @(Get-AvailableStrategies)
    foreach ($sid in $available) {
        $dbPath = Get-StrategyShadowDbPath $sid
        if ($sid -eq "legacy") { $dbPath = $legacyShadowDbPath }
        $trades = @(Get-ShadowOpenTrades -dbPath $dbPath)
        foreach ($t in $trades) {
            $t | Add-Member -NotePropertyName "strategyId" -NotePropertyValue $sid -Force -ErrorAction SilentlyContinue
        }
        $allTrades += $trades
    }
    return $allTrades
}

function Show-TradeRow {
    param($e, [bool]$isExecuted = $false)
    $ts = if ($e.ts) { $e.ts.Substring(11, 8) } else { "??:??" }
    $action = ($e.action).PadRight(14)
    $side = if ($e.side) { ($e.side).PadRight(4) } else { "  - " }
    $edge = if ($null -ne $e.netEdgePct) { ("{0,7:F2}%" -f $e.netEdgePct) } else { "    N/A " }
    $bet = if ($null -ne $e.betSizeUsd) { ("`${0:F0}" -f $e.betSizeUsd).PadLeft(6) } else { "   N/A" }
    $sid = if ($e.strategyId) { "[$($e.strategyId)]".PadRight(16) } else { "" }
    $reason = if ($e.rejectionReason) { $e.rejectionReason } elseif ($e.action -match "ENTER") { $e.action } else { "" }
    if ($reason.Length -gt 28) { $reason = $reason.Substring(0, 28) + ".." }

    $typeMarker = if ($isExecuted) { "[EXECUTED]" } else { "[SIGNAL]" }
    $typeColor = if ($isExecuted) { "Green" } else { "Yellow" }

    $color = switch ($e.action) {
        "ENTER"         { "Green" }
        "LAG_ARB_ENTRY" { "Cyan" }
        "PAUSE"         { "Red" }
        default         { "DarkGray" }
    }

    Write-Host "  $ts " -NoNewline -ForegroundColor DarkGray
    Write-Host "$typeMarker" -NoNewline -ForegroundColor $typeColor
    Write-Host " $action" -NoNewline -ForegroundColor $color
    Write-Host "$side " -NoNewline -ForegroundColor White
    Write-Host "$edge " -NoNewline -ForegroundColor Yellow
    Write-Host "$bet " -NoNewline -ForegroundColor White
    if ($sid) { Write-Host "$sid " -NoNewline -ForegroundColor Magenta }
    Write-Host " $reason" -ForegroundColor DarkGray
}

# --- Get-MetaLog with correct filtering logic ---
function Get-MetaLog {
    param([int]$maxAgeMinutes = 60)
    $path = "logs\meta_decisions.jsonl"
    if (-not (Test-Path $path)) { return @() }
    
    # Get enabled strategy IDs from current run (check shadow trade files)
    $enabledStrategies = @()
    if (Test-Path "logs") {
        $files = Get-ChildItem "logs\shadow_trades_*.json" -ErrorAction SilentlyContinue
        foreach ($f in $files) {
            $name = $f.Name -replace '^shadow_trades_', '' -replace '\.json$', ''
            if ($name) { $enabledStrategies += $name }
        }
    }
    
    # If no strategies found, allow all (backward compatible)
    if ($enabledStrategies.Count -eq 0) { $enabledStrategies = @("*") }
    
    $cutoffTime = (Get-Date).AddMinutes(-$maxAgeMinutes)
    $cutoffTs = $cutoffTime.ToUniversalTime().ToString("o")
    
    Get-Content $path -Tail 20 -ErrorAction SilentlyContinue | ForEach-Object { 
        if ($_) {
            try { return $_ | ConvertFrom-Json } catch { return $null }
        }
    } | Where-Object { 
        $entry = $_
        $null -ne $entry -and 
        $entry.ts -ge $cutoffTs -and
        # Filter: keep entry if ANY decision key matches enabled strategies
        ($enabledStrategies.Contains("*") -or (
            $entry.decisions -and 
            (($entry.decisions.PSObject.Properties | ForEach-Object { $_.Name }) -match ($enabledStrategies -join '|'))
        ))
    }
}

function Show-MetaStatus {
    $meta = @(Get-MetaLog)
    if ($meta.Count -eq 0) { return }

    Write-Host ""
    Write-Host "  ----------------------------------------------------------" -ForegroundColor Yellow
    Write-Host "  META CONTROLLER (Last 5 Ticks)" -ForegroundColor Yellow
    Write-Host "  Time     MarketIdx  Decisions" -ForegroundColor DarkGray
    Write-Host "  ----------------------------------------------------------" -ForegroundColor Yellow

    foreach ($m in $meta) {
        $ts = if ($m.ts) { $m.ts.Substring(11, 8) } else { "??:??" }
        $idx = if ($null -ne $m.marketIndex) { "$($m.marketIndex)".ToString().PadLeft(3) } else { "---" }
        
        Write-Host "  $ts  " -NoNewline -ForegroundColor DarkGray
        Write-Host "[$idx] " -NoNewline -ForegroundColor Cyan
        
        # Summarize decisions
        $blocked = @()
        $allowed = @()
        
        if ($m.decisions) {
            $names = $m.decisions.PSObject.Properties | ForEach-Object { $_.Name }
            foreach ($name in $names) {
                $d = $m.decisions.$name
                if ($d.action -eq "META_BLOCK") {
                    $reason = if ($d.reason) { $d.reason } else { "blocked" }
                    # Shorten reason
                    if ($reason -match "meta_heartbeat_lag_(\d+)ms") { $reason = "Lag($($Matches[1]))" }
                    elseif ($reason -match "meta_drawdown_([\d\.]+)%") { $reason = "DD($($Matches[1]))" }
                    elseif ($reason -match "meta_risk_budget_exhausted") { $reason = "RiskCap" }
                    elseif ($reason -match "meta_priority_cutoff") { $reason = "Priority" }
                    elseif ($reason -match "meta_disagreement_conflict") { $reason = "Conflict" }
                    
                    $blocked += "$name`:$reason"
                } elseif ($d.action -match "ENTER" -or $d.action -match "ENTRY") {
                    $allowed += $name
                }
            }
        }
        
        if ($allowed.Count -gt 0) {
            $aStr = $allowed -join ','
            Write-Host "YES: $aStr  " -NoNewline -ForegroundColor Green
        }
        if ($blocked.Count -gt 0) {
            $bStr = $blocked -join ','
            Write-Host "NO: $bStr  " -NoNewline -ForegroundColor Red
        }
        Write-Host ""
    }
}

function Show-Dashboard {
    param([array]$allLines)

    Clear-Host
    Write-Host ""
    Write-Host "  ===========================================================" -ForegroundColor Cyan
    if ($StrategyId) {
        Write-Host "       POLYMARKET BTC 15m  -  LIVE MONITOR [$StrategyId]        " -ForegroundColor Cyan
    } else {
        Write-Host "       POLYMARKET BTC 15m  -  LIVE MONITOR                   " -ForegroundColor Cyan
    }
    Write-Host "  ===========================================================" -ForegroundColor Cyan

    # Show available strategies
    $available = @(Get-AvailableStrategies)
    if ($available.Count -gt 1) {
        Write-Host "  Strategies: $($available -join ', ')" -ForegroundColor Magenta
    }

    # Get the latest entry for cumulative stats
    $latest = $null
    for ($i = $allLines.Count - 1; $i -ge 0; $i--) {
        $parsed = Format-AuditLine $allLines[$i]
        if ($parsed) { $latest = $parsed; break }
    }

    if (-not $latest) {
        Write-Host "   Waiting for data..." -ForegroundColor Yellow
        Write-Host "  ===========================================================" -ForegroundColor Cyan
        return
    }

    # -- Strategy ID display --
    $displaySid = if ($latest.strategyId) { $latest.strategyId } elseif ($StrategyId) { $StrategyId } else { "legacy" }

    # -- Cumulative PnL Block --
    $pnl = if ($null -ne $latest.cumulativePnl) { $latest.cumulativePnl } else { 0 }
    $bankroll = if ($null -ne $latest.cumulativeBankroll) { $latest.cumulativeBankroll } else { "N/A" }
    $wins = if ($null -ne $latest.cumulativeWins) { $latest.cumulativeWins } else { 0 }
    $losses = if ($null -ne $latest.cumulativeLosses) { $latest.cumulativeLosses } else { 0 }
    $totalTrades = $wins + $losses
    $winRate = if ($totalTrades -gt 0) { "{0:F1}%" -f (($wins / $totalTrades) * 100) } else { "N/A" }

    $pnlColor = if ($pnl -ge 0) { "Green" } else { "Red" }
    $pnlSign = if ($pnl -ge 0) { "+" } else { "" }

    Write-Host ""
    Write-Host "  STRATEGY: " -NoNewline -ForegroundColor White
    Write-Host "$displaySid" -ForegroundColor Magenta
    Write-Host "  CUMULATIVE PnL: " -NoNewline -ForegroundColor White
    Write-Host ("{0}`${1:F2}" -f $pnlSign, $pnl) -NoNewline -ForegroundColor $pnlColor
    Write-Host "     BANKROLL: " -NoNewline -ForegroundColor White
    Write-Host ("`${0}" -f $bankroll) -ForegroundColor Yellow

    Write-Host "  Win Rate: $winRate ($wins W / $losses L)" -ForegroundColor White

    # -- Current Edge Block --
    $fairUpValue = if ($null -ne $latest.fairUp) { $latest.fairUp } else { $latest.fairValueUp }
    $fairUp = if ($null -ne $fairUpValue) { "{0:F3}" -f $fairUpValue } else { "N/A" }
    $mktUp = if ($null -ne $latest.marketUp) { "{0:F3}" -f $latest.marketUp } else { "N/A" }
    $netEdge = if ($null -ne $latest.netEdgePct) { "{0:F2}%" -f $latest.netEdgePct } else { "N/A" }
    $volRegime = if ($latest.volRegime) { $latest.volRegime } else { "?" }
    $gamma = if ($latest.highGammaRisk -eq $true) { "YES" } else { "no" }
    $divergent = if ($latest.isDivergent -eq $true) { "YES" } else { "no" }
    $imbalance = if ($null -ne $latest.polyImbalanceCombined) { "{0:F3}" -f $latest.polyImbalanceCombined } else { "N/A" }
    $imbSignal = if ($latest.polyImbalanceSignal) { $latest.polyImbalanceSignal } else { "" }

    Write-Host ""
    Write-Host "  FairUp: $fairUp   MktUp: $mktUp   NetEdge: $netEdge" -ForegroundColor White

    Write-Host "  Vol: $volRegime   " -NoNewline -ForegroundColor White
    Write-Host "Gamma: " -NoNewline -ForegroundColor White
    $gammaColor = if ($gamma -eq "YES") { "Red" } else { "DarkGray" }
    Write-Host "$gamma   " -NoNewline -ForegroundColor $gammaColor
    Write-Host "Divergent: " -NoNewline -ForegroundColor White
    $divColor = if ($divergent -eq "YES") { "Magenta" } else { "DarkGray" }
    Write-Host "$divergent   " -NoNewline -ForegroundColor $divColor
    Write-Host "Imbalance: $imbalance ($imbSignal)" -ForegroundColor White

    # -- Market / Data Quality Block --
    $marketSlug = if ($latest.marketSlug) { $latest.marketSlug } else { "unknown" }
    $minutesLeft = if ($null -ne $latest.minutesLeft) { "{0:F2}" -f $latest.minutesLeft } else { "N/A" }
    $strike = if ($null -ne $latest.strikePrice) { "{0:F2}" -f $latest.strikePrice } else { "N/A" }
    $current = if ($null -ne $latest.currentPrice) { "{0:F2}" -f $latest.currentPrice } else { "N/A" }
    $distance = if ($null -ne $latest.distanceToStrike) { "{0:F4}%" -f $latest.distanceToStrike } else { "N/A" }
    $hbLatency = if ($null -ne $latest.heartbeatLatencyMs) { "$($latest.heartbeatLatencyMs)ms" } else { "N/A" }
    $hbHealthy = if ($latest.heartbeatHealthy -eq $true) { "healthy" } else { "degraded" }
    $hbColor = if ($latest.heartbeatHealthy -eq $true) { "Green" } else { "Red" }

    Write-Host ""
    Write-Host "  Market: $marketSlug" -ForegroundColor White
    Write-Host "  Spot/Strike: $current / $strike   Dist: $distance   Time Left: $minutesLeft min" -ForegroundColor White
    Write-Host "  Heartbeat: " -NoNewline -ForegroundColor White
    Write-Host "$hbHealthy ($hbLatency)" -ForegroundColor $hbColor

    # -- Open Positions Block (with strategy_id) --
    $openTrades = @(Get-AllStrategiesOpenTrades)
    Write-Host ""
    Write-Host "  OPEN POSITIONS: $($openTrades.Count) (all strategies)" -ForegroundColor Cyan

    if ($openTrades.Count -gt 0) {
        Write-Host "  Strategy         Side  Bet    Entry    Mark     U-PnL    SettleIn  Market" -ForegroundColor DarkGray
        foreach ($t in $openTrades) {
            $tSid = if ($t.strategyId) { $t.strategyId.PadRight(16).Substring(0, 16) } else { "legacy".PadRight(16) }
            $side = if ($t.side) { $t.side.PadRight(4) } else { " -  " }
            $bet = if ($null -ne $t.betSize) { ("`${0,5:F2}" -f [double]$t.betSize) } else { "  N/A " }
            $entry = if ($null -ne $t.entryPrice) { ("{0,6:F3}" -f [double]$t.entryPrice) } else { "  N/A " }

            $markPrice = $null
            if ($t.marketSlug -eq $latest.marketSlug) {
                if ($t.side -eq "UP" -and $null -ne $latest.marketUp) { $markPrice = [double]$latest.marketUp }
                if ($t.side -eq "DOWN" -and $null -ne $latest.marketDown) { $markPrice = [double]$latest.marketDown }
            }
            $mark = if ($null -ne $markPrice) { "{0,6:F3}" -f $markPrice } else { "  N/A " }

            $uPnlText = "   N/A "
            $uPnlColor = "DarkGray"
            if ($null -ne $markPrice -and $null -ne $t.entryPrice -and [double]$t.entryPrice -gt 0 -and $null -ne $t.betSize) {
                $shares = [double]$t.betSize / [double]$t.entryPrice
                $uPnl = ($markPrice - [double]$t.entryPrice) * $shares
                $uPnlText = "{0,7:F2}" -f $uPnl
                if ($uPnl -gt 0) { $uPnlColor = "Green" } elseif ($uPnl -lt 0) { $uPnlColor = "Red" }
            }

            $settleIn = "N/A"
            if ($null -ne $t.settlementMs) {
                $mins = [math]::Max(0, ([double]$t.settlementMs - [double][DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) / 60000.0)
                $settleIn = "{0,7:F2}m" -f $mins
            }

            $mSlug = if ($t.marketSlug) { [string]$t.marketSlug } else { "unknown" }
            if ($mSlug.Length -gt 20) { $mSlug = $mSlug.Substring($mSlug.Length - 20) }

            Write-Host "  $tSid " -NoNewline -ForegroundColor Magenta
            Write-Host "$side $bet  $entry  $mark " -NoNewline -ForegroundColor White
            Write-Host "$uPnlText " -NoNewline -ForegroundColor $uPnlColor
            Write-Host "$settleIn  $mSlug" -ForegroundColor DarkGray
        }
        Write-Host "  Note: U-PnL is mark-to-market estimate from current market quote." -ForegroundColor DarkGray
    } else {
        Write-Host "  No open trades." -ForegroundColor DarkGray
    }

    # -- Strategy Leaderboard (if report exists) --
    $reportPath = "logs\strategy_report.json"
    if (Test-Path $reportPath) {
        try {
            $report = Get-Content $reportPath -Raw | ConvertFrom-Json
            if ($report.comparison -and $report.comparison.Count -gt 0) {
                Write-Host ""
                Write-Host "  ----------------------------------------------------------" -ForegroundColor Yellow
                Write-Host "  STRATEGY LEADERBOARD" -ForegroundColor Yellow
                Write-Host "   #  Strategy          PnL       ROI     MaxDD   Sharpe  W/L" -ForegroundColor DarkGray
                Write-Host "  ----------------------------------------------------------" -ForegroundColor Yellow
                foreach ($row in $report.comparison) {
                    $rank = "$($row.rank)".PadLeft(2)
                    $name = "$($row.strategy)".PadRight(16).Substring(0, 16)
                    $pnlStr = "$($row.pnl)".PadLeft(9)
                    $roiStr = "$($row.roi)".PadLeft(7)
                    $ddStr = "$($row.maxDD)".PadLeft(7)
                    $shpStr = "$($row.sharpe)".ToString().PadLeft(7)
                    $wlStr = "$($row.trades)"
                    $wr = "$($row.winRate)"
                    $pnlClr = if ($row.pnl -match '^\$-') { "Red" } else { "Green" }

                    Write-Host "  $rank  " -NoNewline -ForegroundColor White
                    Write-Host "$name " -NoNewline -ForegroundColor Magenta
                    Write-Host "$pnlStr " -NoNewline -ForegroundColor $pnlClr
                    Write-Host "$roiStr $ddStr $shpStr  $wlStr ($wr)" -ForegroundColor DarkGray
                }
            }
        } catch { }
    }

    Write-Host ""
    Write-Host "  ----------------------------------------------------------" -ForegroundColor Cyan
    Write-Host "  LAST DECISIONS" -ForegroundColor Cyan
    Write-Host "  Time     Type        Action         Side Edge       Bet   Strategy           Reason" -ForegroundColor DarkGray
    Write-Host "  ----------------------------------------------------------" -ForegroundColor Cyan
    Write-Host "  NOTE: [SIGNAL] lines are trade signals. Execution requires no existing open position for same strategy+market." -ForegroundColor DarkGray
    Write-Host ""

    $recentTrades = @()
    for ($i = $allLines.Count - 1; $i -ge 0 -and $recentTrades.Count -lt 5; $i--) {
        $parsed = Format-AuditLine $allLines[$i]
        if ($parsed) {
            $recentTrades += $parsed
        }
    }

    [array]::Reverse($recentTrades)
    foreach ($t in $recentTrades) {
        # Check if this trade was actually executed (has open position for same strategy+market)
        $isExecuted = $false
        if ($t.action -match "ENTER" -or $t.action -match "LAG_ARB_ENTRY") {
            $openTrades = @(Get-AllStrategiesOpenTrades)
            foreach ($open in $openTrades) {
                if ($open.strategyId -eq $t.strategyId -and $open.marketSlug -eq $t.marketSlug) {
                    $isExecuted = $true
                    break
                }
            }
        }
        Show-TradeRow $t $isExecuted
    }

    Write-Host "  ===========================================================" -ForegroundColor Cyan
    Write-Host ""
    Write-Host "  Watching for new entries... (Ctrl+C to stop)" -ForegroundColor DarkGray
    if ($available.Count -gt 1) {
        Write-Host "  Switch strategy: .\scripts\live_monitor.ps1 -StrategyId <id>" -ForegroundColor DarkGray
    }
    Write-Host "  ----------------------------------------------------------" -ForegroundColor DarkGray
    
    Show-MetaStatus
}

# ==============================================================
#  MAIN: Show initial dashboard, then tail for new lines
# ==============================================================

$existingLines = @(Get-Content $auditPath -ErrorAction SilentlyContinue)
Show-Dashboard $existingLines

# Track last line count and refresh dashboard periodically
$lastCount = $existingLines.Count
$lastRefresh = Get-Date

try {
    while ($true) {
        Start-Sleep -Seconds 3
        $currentLines = @(Get-Content $auditPath -ErrorAction SilentlyContinue)

        if ($currentLines.Count -gt $lastCount) {
            # New lines arrived
            $newLines = $currentLines[$lastCount..($currentLines.Count - 1)]
            $lastCount = $currentLines.Count

            foreach ($line in $newLines) {
                $e = Format-AuditLine $line
                if ($e) {
                    # Check if this trade was actually executed
                    $isExecuted = $false
                    if ($e.action -match "ENTER" -or $e.action -match "LAG_ARB_ENTRY") {
                        $openTrades = @(Get-AllStrategiesOpenTrades)
                        foreach ($open in $openTrades) {
                            if ($open.strategyId -eq $e.strategyId -and $open.marketSlug -eq $e.marketSlug) {
                                $isExecuted = $true
                                break
                            }
                        }
                    }
                    Show-TradeRow $e $isExecuted
                }
            }

            # Refresh full dashboard every 30 seconds
            $now = Get-Date
            if (($now - $lastRefresh).TotalSeconds -ge 30) {
                $lastRefresh = $now
                Show-Dashboard $currentLines
            }
        }
    }
} catch {
    # Ctrl+C pressed
    Write-Host ""
    Write-Host "  Monitor stopped." -ForegroundColor Yellow
    Write-Host ""
}
