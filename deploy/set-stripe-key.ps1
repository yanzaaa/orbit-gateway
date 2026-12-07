# Stores the Stripe secret key in AWS SSM Parameter Store (encrypted) and applies all Orbit
# billing settings to the gateway at once. The key is typed into a hidden prompt; it is never
# printed, written to disk unencrypted, or included in the SSM command text.
#
# Prerequisites already stored in SSM (region us-east-1):
#   /orbit/stripe/webhook-secret (SecureString), /orbit/stripe/plans-json (String)
# Usage: powershell -ExecutionPolicy Bypass -File set-stripe-key.ps1
param(
  [string]$InstanceId = 'i-03c98eaf894b66b8b',
  [string]$Region = 'us-east-1',
  [string]$GatewayUrl = 'https://32-193-98-62.sslip.io',
  [string]$Aws = 'C:\Program Files\Amazon\AWSCLIV2\aws.exe'
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path $Aws)) { $Aws = 'aws' }

$secure = Read-Host 'Paste the Stripe live secret key (sk_live_... or rk_live_...); input is hidden' -AsSecureString
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try { $key = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr).Trim() }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
if ($key -notmatch '^(sk|rk)_live_[A-Za-z0-9]+$') {
  if ($key -match '^pk_') { throw 'That is the publishable key (pk_...). In Stripe > Developers > API keys, click Reveal on the Secret key (sk_live_...) and copy that instead.' }
  if ($key -match '^(sk|rk)_test_') { throw 'That is a test-mode key. Turn off Test mode in Stripe, then copy the live Secret key (sk_live_...).' }
  if ($key -match '^whsec_') { throw 'That is a webhook signing secret. Copy the Secret key (sk_live_...) from Stripe > Developers > API keys.' }
  throw 'That is not a Stripe live secret or restricted key. Copy it from Stripe > Developers > API keys.'
}

$tmp = [IO.Path]::GetTempFileName()
try {
  $body = @{ Name = '/orbit/stripe/secret-key'; Type = 'SecureString'; Overwrite = $true; Value = $key } | ConvertTo-Json -Compress
  [IO.File]::WriteAllText($tmp, $body, (New-Object Text.UTF8Encoding $false))
  & $Aws ssm put-parameter --region $Region --cli-input-json "file://$tmp" --query Version --output text | Out-Null
  if ($LASTEXITCODE) { throw 'Could not store the key in AWS SSM.' }
} finally { Remove-Item $tmp -Force -ErrorAction SilentlyContinue; $key = $null; $body = $null }
Write-Host 'Key stored encrypted in AWS. Applying billing settings to the gateway...'

$remote = @'
set -euo pipefail
get() { aws ssm get-parameter --region REGION --name "$1" --with-decryption --query Parameter.Value --output text; }
SK=$(get /orbit/stripe/secret-key); WH=$(get /orbit/stripe/webhook-secret); PLANS=$(get /orbit/stripe/plans-json)
f=/opt/orbit/gateway.env; umask 077
cp "$f" "$f.bak"
grep -v -E '^(ORBIT_STRIPE_SECRET_KEY|ORBIT_STRIPE_TEST_SECRET|ORBIT_STRIPE_WEBHOOK_SECRET|ORBIT_STRIPE_PRICE_ID|ORBIT_PLANS_JSON|ORBIT_BILLING_RETURN_URL)=' "$f" > "$f.new" || true
{ echo "ORBIT_STRIPE_SECRET_KEY=$SK"; echo "ORBIT_STRIPE_WEBHOOK_SECRET=$WH"; echo "ORBIT_PLANS_JSON=$PLANS";
  echo "ORBIT_BILLING_RETURN_URL=GATEWAY/billing/complete"; } >> "$f.new"
chmod 600 "$f.new"; mv "$f.new" "$f"
/opt/orbit/update.sh > /tmp/orbit-update.log 2>&1
sleep 5
if ! docker ps --filter name=orbit-gateway --filter status=running -q | grep -q .; then
  echo 'Gateway failed to start; restoring previous settings.'; docker logs --tail 20 orbit-gateway 2>&1 | grep -v -i -E 'sk_|rk_|whsec_' || true
  mv "$f.bak" "$f"; /opt/orbit/update.sh > /tmp/orbit-update.log 2>&1; exit 1
fi
rm -f "$f.bak"; echo 'Gateway restarted with billing enabled.'
'@
$remote = $remote.Replace('REGION', $Region).Replace('GATEWAY', $GatewayUrl)
$tmp = [IO.Path]::GetTempFileName()
try {
  [IO.File]::WriteAllText($tmp, (@{ commands = @($remote) } | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding $false))
  $id = & $Aws ssm send-command --region $Region --instance-ids $InstanceId --document-name AWS-RunShellScript `
    --parameters "file://$tmp" --query Command.CommandId --output text
} finally { Remove-Item $tmp -Force -ErrorAction SilentlyContinue }

do {
  Start-Sleep 5
  $status = & $Aws ssm get-command-invocation --region $Region --command-id $id --instance-id $InstanceId --query Status --output text 2>$null
} while ($status -in @('Pending', 'InProgress', 'Delayed', ''))
& $Aws ssm get-command-invocation --region $Region --command-id $id --instance-id $InstanceId --query StandardOutputContent --output text
if ($status -ne 'Success') { throw "Gateway update failed ($status). Previous settings were restored." }

$plans = Invoke-RestMethod "$GatewayUrl/v1/plans"
Write-Host ("Billing enabled: {0}; live: {1}; plans: {2}" -f $plans.billing, $plans.live, (($plans.plans | ForEach-Object { $_.name }) -join ', '))
