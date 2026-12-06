#!/bin/bash
# EC2 user data for Amazon Linux 2023 (arm64 or x86_64).
# Replace __ORBIT_DOMAIN__ (for example 3-91-10-20.sslip.io for Elastic IP 3.91.10.20) before launch.
# The instance needs an IAM role allowing bedrock:InvokeModel* and metadata hop limit 2.
# No secrets live here: Bedrock access comes from the instance role.
# Update later (via SSM Session Manager): sudo /opt/orbit/update.sh
set -euxo pipefail
DOMAIN="__ORBIT_DOMAIN__"

dnf install -y docker git
systemctl enable --now docker
install -d /opt/orbit /opt/orbit/caddy
install -d -o 1000 -g 1000 /opt/orbit/data
git clone --depth 1 https://github.com/yanzaaa/orbit-gateway.git /opt/orbit/src

cat > /opt/orbit/gateway.env <<'EOF'
ORBIT_SUPABASE_URL=https://yhslgttoxxlwpkyzcnpi.supabase.co
ORBIT_AWS_CREDENTIALS=instance
ORBIT_MODELS_JSON=[{"id":"ergo","model":"global.amazon.ergo-1.0","url":"https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1","auth":"aws-sigv4"},{"id":"gpt-oss-120b","model":"openai.gpt-oss-120b-1:0","url":"https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1","auth":"aws-sigv4"},{"id":"gpt-oss-20b","model":"openai.gpt-oss-20b-1:0","url":"https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1","auth":"aws-sigv4"}]
ORBIT_USER_DAILY_LIMIT=50
ORBIT_PAID_DAILY_LIMIT=500
ORBIT_GLOBAL_DAILY_LIMIT=2000
ORBIT_MAX_OUTPUT_TOKENS=4096
ORBIT_CONCURRENCY=8
# Stripe billing (fill in /opt/orbit/gateway.env, then run /opt/orbit/update.sh):
# ORBIT_STRIPE_SECRET_KEY=
# ORBIT_STRIPE_WEBHOOK_SECRET=
# ORBIT_BILLING_RETURN_URL=
# ORBIT_PLANS_JSON=
EOF
chmod 600 /opt/orbit/gateway.env

cat > /opt/orbit/Caddyfile <<EOF
$DOMAIN {
	reverse_proxy orbit-gateway:8787
}
EOF

cat > /opt/orbit/update.sh <<'EOF'
#!/bin/bash
set -euxo pipefail
git -C /opt/orbit/src pull --ff-only
docker build -t orbit-gateway /opt/orbit/src
docker rm -f orbit-gateway || true
docker run -d --name orbit-gateway --restart unless-stopped --network orbit \
  -v /opt/orbit/data:/data --env-file /opt/orbit/gateway.env orbit-gateway
EOF
chmod 700 /opt/orbit/update.sh

docker network create orbit || true
docker build -t orbit-gateway /opt/orbit/src
docker run -d --name orbit-gateway --restart unless-stopped --network orbit \
  -v /opt/orbit/data:/data --env-file /opt/orbit/gateway.env orbit-gateway
docker run -d --name caddy --restart unless-stopped --network orbit -p 80:80 -p 443:443 \
  -v /opt/orbit/Caddyfile:/etc/caddy/Caddyfile:ro -v /opt/orbit/caddy:/data caddy:2
