param([Parameter(Mandatory)][ValidateSet("dev","prod")][string]$Environment)
$ErrorActionPreference = "Stop"
$project = if ($Environment -eq "prod") { "owlette-prod-90a12" } else { "owlette-dev-3838a" }
$dev = "owlette-dev-3838a"
$channel = "projects/$dev/notificationChannels/1048804608000008252"
function Invoke-ArchiveMonitor {
    & gcloud.cmd @args --quiet
    if ($LASTEXITCODE -ne 0) { throw "Monitoring setup failed for $project" }
}
$policySpec = Join-Path $PSScriptRoot "audit-archive-alert.json"
$spec = Get-Content -Raw -LiteralPath $policySpec | ConvertFrom-Json
$title = $spec.displayName
$source = Invoke-ArchiveMonitor beta monitoring channels describe $channel --project=$dev --format=json | ConvertFrom-Json
if ($source.type -ne "email" -or !$source.enabled -or !$source.labels.email_address) { throw "Dev monitoring email unavailable" }
if ($Environment -eq "prod") {
    $address = $source.labels.email_address
    $channels = Invoke-ArchiveMonitor beta monitoring channels list --project=$project --format=json | ConvertFrom-Json
    $existing = $channels | Where-Object { $_.enabled -and $_.type -eq "email" -and $_.labels.email_address -eq $address } | Select-Object -First 1
    if ($existing) { $channel = $existing.name } else {
        $channel = Invoke-ArchiveMonitor beta monitoring channels create --project=$project --type=email --display-name="Owlette audit notifications" --channel-labels="email_address=$address" --format="value(name)"
    }
}
$all = Invoke-ArchiveMonitor monitoring policies list --project=$project --format=json | ConvertFrom-Json
$existing = $all | Where-Object { $_.displayName -eq $title } | Select-Object -First 1
if ($existing) { $policy = $existing.name } else {
    $policy = Invoke-ArchiveMonitor monitoring policies create --project=$project --policy-from-file=$policySpec --notification-channels=$channel --format="value(name)"
}
if (!$policy) { throw 'No policy was created' }
# Activate only after a real archive has succeeded. Avoid a false first alert.
$success = Invoke-ArchiveMonitor logging read "resource.type=cloud_run_revision AND resource.labels.service_name=exportauditdaily AND jsonPayload.event=owlette_audit_archive_complete" --project=$project --freshness=24h --limit=1 --format="value(timestamp)"
if (!$success) { throw "Waiting for first confirmed manifest in $project" }
# The success log can precede its Monitoring sample by several minutes. Wait
# for a positive count in the policy's real lookback window before turning it on.
$expression = $spec.conditions[0].conditionPrometheusQueryLanguage.query
if (!$expression.EndsWith(" < 1")) { throw "Unexpected archive alert expression" }
$countQuery = $expression.Substring(0, $expression.Length - 4)
$endpoint = "https://monitoring.googleapis.com/v1/projects/$project/location/global/prometheus/api/v1/query?query=" + [Uri]::EscapeDataString($countQuery)
$deadline = [DateTime]::UtcNow.AddMinutes(15)
while ($true) {
    $access = Invoke-ArchiveMonitor auth print-access-token --project=$project
    try {
        $sample = Invoke-RestMethod -Method Get -Uri $endpoint -Headers @{ Authorization = "Bearer $access" } -MaximumRedirection 0 -TimeoutSec 30
    } finally {
        $access = $null
    }
    if ($sample.status -ne "success") { throw "Could not read the archive metric for $project" }
    $values = @($sample.data.result)
    if ($values.Count -eq 1 -and [double]$values[0].value[1] -ge 1) { break }
    if ([DateTime]::UtcNow -ge $deadline) { throw "Archive metric not visible in $project. Check ingestion and retry." }
    Start-Sleep -Seconds 30
}
if ($existing.enabled -and $existing.notificationChannels -contains $channel) {
    Write-Output "Archive metric confirmed. Existing alert is active in $project."
    return
}
Invoke-ArchiveMonitor monitoring policies update $policy --project=$project --enabled --set-notification-channels=$channel --format="table(displayName,enabled,notificationChannels)"
