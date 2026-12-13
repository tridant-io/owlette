param([Parameter(Mandatory)][ValidateSet("dev","prod")][string]$Environment)
$ErrorActionPreference = "Stop"
$project = if ($Environment -eq "prod") { "owlette-prod-90a12" } else { "owlette-dev-3838a" }
$bucket = "gs://$project-audit-archive"
$account = "audit-archive@$project.iam.gserviceaccount.com"
# Specify seconds because gcloud rounds multi-year day arguments. Match the
# lifecycle boundary exactly and never shorten a longer existing policy.
$lifecycle = Get-Content -Raw -LiteralPath "$PSScriptRoot/audit-archive-lifecycle.json" | ConvertFrom-Json
$days = [int]$lifecycle.rule[0].condition.age
if ($days -ne 2557) { throw "Unexpected audit retention period" }
$retentionSeconds = $days * 86400

function Invoke-ArchiveCloud {
    & gcloud.cmd @args --project=$project --quiet
    if ($LASTEXITCODE -ne 0) { throw "Cloud setup failed for $project" }
}

$bucketNames = Invoke-ArchiveCloud storage buckets list --format="value(name)"
if ($bucketNames -notcontains "$project-audit-archive") {
    Invoke-ArchiveCloud storage buckets create $bucket --location=us-central1 --uniform-bucket-level-access --public-access-prevention --retention-period="${retentionSeconds}s"
}
# Seven calendar years including leap days. Never lock a retention policy from this script.
$settings = Invoke-ArchiveCloud storage buckets describe $bucket --format=json | ConvertFrom-Json
if ($settings.name -ne "$project-audit-archive" -or $settings.retention_policy.isLocked -or $settings.retention_policy.is_locked -or [int64]$settings.retention_policy.retentionPeriod -gt $retentionSeconds) {
    throw "Unexpected bucket, locked retention or longer policy"
}
Invoke-ArchiveCloud storage buckets update $bucket --uniform-bucket-level-access --public-access-prevention --retention-period="${retentionSeconds}s" --lifecycle-file="$PSScriptRoot/audit-archive-lifecycle.json"

$accounts = Invoke-ArchiveCloud iam service-accounts list --format="value(email)"
if ($accounts -notcontains $account) {
    Invoke-ArchiveCloud iam service-accounts create audit-archive --display-name="Owlette audit archive writer"
}
# Read Firestore and prior completion manifests. No update, overwrite or delete grant.
# Newly created identities can take a minute to reach project IAM.
for ($attempt = 0; ; $attempt++) {
    $result = & { $ErrorActionPreference = "Continue"
        gcloud.cmd projects add-iam-policy-binding $project --member="serviceAccount:$account" --role=roles/datastore.viewer --condition=None --format=none --quiet 2>&1
    }
    if ($LASTEXITCODE -eq 0) { break }
    if ($attempt -ge 5 -or "$result" -notmatch 'Service account .* does not exist') {
        throw "Could not grant archive reader access. $result"
    }
    Start-Sleep -Seconds 10
}
foreach ($role in @("roles/storage.objectCreator", "roles/storage.objectViewer")) {
    Invoke-ArchiveCloud storage buckets add-iam-policy-binding $bucket --member="serviceAccount:$account" --role=$role --format=none
}
$metric = "owlette_audit_archive_complete"
$metrics = Invoke-ArchiveCloud logging metrics list --format="value(name)"
if ($metrics -notcontains $metric) {
    Invoke-ArchiveCloud logging metrics create $metric --description="Daily audit archive manifests committed" --log-filter="resource.type=cloud_run_revision AND resource.labels.service_name=exportauditdaily AND jsonPayload.event=owlette_audit_archive_complete"
}
$verified = Invoke-ArchiveCloud storage buckets describe $bucket --format=json | ConvertFrom-Json
if ([int64]$verified.retention_policy.retentionPeriod -ne $retentionSeconds) {
    throw "Archive retention does not match the lifecycle"
}
$verified | Select-Object name, location, retention_policy, lifecycle_config, public_access_prevention, uniform_bucket_level_access
