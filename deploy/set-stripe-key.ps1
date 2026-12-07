# Stores the Stripe secret key in AWS SSM Parameter Store (encrypted) and applies all Orbit
# billing settings to the gateway at once. The key is typed into a hidden prompt; it is never
# printed, written to disk unencrypted, or included in the SSM command text.
#
# Prerequisites already stored in SSM (region us-east-1):
#   /orbit/stripe/webhook-secret (SecureString). The script creates the plan prices in Stripe itself
#   and writes /orbit/stripe/plans-json.
# Usage: powershell -ExecutionPolicy Bypass -File set-stripe-key.ps1 [-UseStoredKey]
#   -UseStoredKey reuses the key already stored in SSM, for example to publish a new plan lineup.
param(
  [string]$InstanceId = 'i-03c98eaf894b66b8b',
  [string]$Region = 'us-east-1',
  [string]$GatewayUrl = 'https://32-193-98-62.sslip.io',
  [string]$Aws = 'C:\Program Files\Amazon\AWSCLIV2\aws.exe',
  [switch]$UseStoredKey
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path $Aws)) { $Aws = 'aws' }
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

if ($UseStoredKey) {
  $key = "$(& $Aws ssm get-parameter --region $Region --name /orbit/stripe/secret-key --with-decryption --query Parameter.Value --output text)".Trim()
  if ($LASTEXITCODE) { throw 'No Stripe key is stored in AWS SSM yet. Run this script without -UseStoredKey.' }
} else {
  $secure = Read-Host 'Paste the Stripe live secret key (sk_live_... or rk_live_...); input is hidden' -AsSecureString
  $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { $key = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr).Trim() }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
}
if ($key -notmatch '^(sk|rk)_live_[A-Za-z0-9]+$') {
  if ($key -match '^pk_') { throw 'That is the publishable key (pk_...). In Stripe > Developers > API keys, click Reveal on the Secret key (sk_live_...) and copy that instead.' }
  if ($key -match '^(sk|rk)_test_') { throw 'That is a test-mode key. Turn off Test mode in Stripe, then copy the live Secret key (sk_live_...).' }
  if ($key -match '^whsec_') { throw 'That is a webhook signing secret. Copy the Secret key (sk_live_...) from Stripe > Developers > API keys.' }
  if ($key -match '^mk_') { throw 'That is the key ID (mk_...), not the key itself. In Stripe > Developers > API keys, click Reveal next to the Secret key and copy the value that starts with sk_live_.' }
  throw 'That is not a Stripe live secret or restricted key. Copy it from Stripe > Developers > API keys.'
}

# Creates (or reuses, by lookup key) the Stripe prices for the current plan lineup and stores the plan list in SSM.
$lineup = @(
  @{ id = 'plus'; name = 'Plus'; description = '150 credits a day (about 150 quick replies), every model.'; mode = 'subscription'; amount = 800; dailyLimit = 150; lookup = 'orbit_plus_monthly_v4' },
  @{ id = 'pro'; name = 'Pro'; description = '400 credits a day for long coding and agent sessions, every model.'; mode = 'subscription'; amount = 2000; dailyLimit = 400; lookup = 'orbit_pro_monthly_v4' },
  @{ id = 'credits-3000'; name = 'Credit Pack'; description = '3,000 credits. One-time; never expire.'; mode = 'payment'; amount = 500; credits = 3000; lookup = 'orbit_credits_3000_v4' },
  @{ id = 'credits-13000'; name = 'Big Credit Pack'; description = '13,000 credits. One-time; never expire.'; mode = 'payment'; amount = 2000; credits = 13000; lookup = 'orbit_credits_13000_v4' }
)
$stripe = @{ Authorization = "Bearer $key" }
$plans = foreach ($plan in $lineup) {
  try {
    $found = Invoke-RestMethod -Headers $stripe "https://api.stripe.com/v1/prices?active=true&lookup_keys[]=$($plan.lookup)"
    $price = $found.data | Select-Object -First 1
    if (-not $price) {
      $form = @{ currency = 'usd'; unit_amount = $plan.amount; lookup_key = $plan.lookup; 'product_data[name]' = "Orbit $($plan.name)" }
      if ($plan.mode -eq 'subscription') { $form['recurring[interval]'] = 'month' }
      $price = Invoke-RestMethod -Method Post -Headers $stripe -Body $form 'https://api.stripe.com/v1/prices'
    }
  } catch {
    $key = $null; $stripe = $null
    throw "Stripe rejected the key while setting up the $($plan.name) price. Use the full Secret key (sk_live_...), or a restricted key with write access to Products and Prices."
  }
  $entry = [ordered]@{ id = $plan.id; name = $plan.name; description = $plan.description; mode = $plan.mode; price = $price.id }
  if ($plan.mode -eq 'subscription') { $entry.dailyLimit = $plan.dailyLimit } else { $entry.credits = $plan.credits }
  [pscustomobject]$entry
}
$stripe = $null
$tmp = [IO.Path]::GetTempFileName()
try {
  $body = @{ Name = '/orbit/stripe/plans-json'; Type = 'String'; Overwrite = $true; Value = (ConvertTo-Json @($plans) -Compress) } | ConvertTo-Json -Compress
  [IO.File]::WriteAllText($tmp, $body, (New-Object Text.UTF8Encoding $false))
  & $Aws ssm put-parameter --region $Region --cli-input-json "file://$tmp" --query Version --output text | Out-Null
  if ($LASTEXITCODE) { throw 'Could not store the plan list in AWS SSM.' }
} finally { Remove-Item $tmp -Force -ErrorAction SilentlyContinue }
Write-Host 'Stripe prices ready: Plus $8/month, Pro $20/month, credit packs $5 and $20.'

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
umask 022
/opt/orbit/update.sh > /tmp/orbit-update.log 2>&1
sleep 5
if ! docker ps --filter name=orbit-gateway --filter status=running -q | grep -q .; then
  echo 'Gateway failed to start; restoring previous settings.'; docker logs --tail 20 orbit-gateway 2>&1 | grep -v -i -E 'sk_|rk_|whsec_' || true
  mv "$f.bak" "$f"; /opt/orbit/update.sh > /tmp/orbit-update.log 2>&1; exit 1
fi
rm -f "$f.bak"; echo 'Gateway restarted with billing enabled.'
'@
$remote = $remote.Replace("`r", '').Replace('REGION', $Region).Replace('GATEWAY', $GatewayUrl)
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
